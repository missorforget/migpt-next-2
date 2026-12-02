import { sleep } from '@mi-gpt/utils';

/**
 * 账号级「自适应请求预算」（AIMD 令牌桶）
 *
 * 现场现象：3 台音箱共用一个小米账号，`getConversations` 大部分返回 999，
 * 但偶尔又能成功拉到消息（日志里会突然冒出一条 `🔥 现在几点了`）。
 * 说明接口本身可用，只是**请求速率超过账号当前允许的额度**。
 *
 * 这种抖动没法用「固定的 heartbeat」解决：
 * - 写死 1.8 秒：超额度，一直 999；
 * - 写死 10 秒：账号明明能承受 5 秒，白白变慢。
 *
 * 所以按 TCP 拥塞控制的思路做：**乘性降低、加性提高**
 * - 每次被 999 拒绝 → 额度打 7 折（最低 6 次/分钟），同一波连续拒绝只算一次；
 * - 连续 45 秒没被拒 → 额度按 15% 回升（最高 60 次/分钟）。
 * 最终会稳定在「刚好不触发风控」的频率上，3 台音箱按额度排队取号，
 * 总请求量永远不超过账号当前能承受的值。
 *
 * 另外提供 `getBudgetPacingMs()`：把额度换算成「每台音箱该隔多久轮询一次」，
 * 让轮询循环直接按这个节奏跑，而不是每轮都去取号、失败、空转。
 */

/**
 * 初始额度（次/分钟）
 *
 * 现场实测：3 台共用一个账号，从 8 一路升到 22 次/分钟、连续 8 分钟零 999，
 * 再往上没验证过；而 30 次/分钟时确实被拒过。所以起步值取实测稳住的 22，
 * 而不是 30 —— 少一次「刚启动就挨一下 999、额度掉回 15」的锯齿。
 */
const kInitialRate = 22;

/** 额度下限：再低就没法用了，此时应该靠账号冷却而不是继续压 */
const kMinRate = 6;

/** 额度上限 */
const kMaxRate = 60;

/**
 * 被 999 时的乘性降低系数
 *
 * 0.5 太狠了：现场日志里两次孤立的 999（间隔 33 秒）就把额度从 30 打到 8，
 * 而恢复只有 +2/分钟，要十几分钟才能爬回来，中间一直很慢。
 * 0.7 让一次抖动只掉 30%，配合下面的「同一波只降一次」，恢复代价小很多。
 */
const kDecreaseFactor = 0.7;

/** 稳定后按比例加性提高：每次 +15%，最少 +2 次/分钟 */
const kIncreaseRatio = 0.15;
const kMinIncreaseStep = 2;

/** 两次「提高额度」之间的最小间隔，也用来判定「这段时间没被拒」 */
const kIncreaseIntervalMs = 45_000;

/**
 * 同一波请求的合并窗口
 *
 * 账号级闸门是 250ms 串行的，风控一旦触发，往往 3 台音箱连着都被拒。
 * 如果每台都降一次额，一次抖动就直接砸到地板，所以 2 秒内的连续拒绝只算一次。
 */
const kThrottleCoalesceMs = 2_000;

/**
 * 两次「降额」之间的最小间隔
 *
 * 等同于「一次风控窗口只降一次」。现场是 14 秒内两次 999（26 → 13 → 7），
 * 第二次并不是 13 还太快，而是风控窗口没过；不加这个限制会连环跌到地板。
 */
const kMinDecreaseIntervalMs = 30_000;

/**
 * 单次取号最多等多久
 *
 * 默认 0：拿不到名额就**立刻**返回 false，让上层按自己的心跳再来一次。
 * 不在这里阻塞，是因为 3 台音箱各自有轮询循环，一旦都挂在这个队列上，
 * 「限流是否解除」反而感知不到；由心跳节奏天然限速更稳。
 */
const kDefaultWaitMs = 0;

/** 同一账号「预算用尽」的提示最多多久打一次 */
const kBudgetNoticeIntervalMs = 60_000;

interface BudgetState {
  /** 当前额度（次/分钟） */
  rate: number;
  /** 桶里剩余的请求数 */
  tokens: number;
  /** 上次补充令牌的时间 */
  lastRefillAt: number;
  /** 上次被拒（降额）的时间 */
  lastDecreaseAt: number;
  /** 上次被拒的时间（不管有没有真的降额，用于合并同一波拒绝） */
  lastThrottleAt: number;
  /** 上次提高额度的时间 */
  lastIncreaseAt: number;
  /** 上次打印「预算用尽」的时间 */
  lastNoticeAt: number;
}

const budgets = new Map<string, BudgetState>();

/** 桶容量：约等于 5 秒的额度，允许多台音箱偶尔一起发，但不能形成尖峰 */
function capacityOf(rate: number) {
  return Math.max(2, Math.min(8, Math.round(rate / 6)));
}

function getBudget(key: string): BudgetState {
  let budget = budgets.get(key);
  if (!budget) {
    const now = Date.now();
    const rate = kInitialRate;
    budget = {
      rate,
      tokens: capacityOf(rate),
      lastRefillAt: now,
      lastDecreaseAt: 0,
      lastThrottleAt: 0,
      lastIncreaseAt: now,
      lastNoticeAt: 0,
    };
    budgets.set(key, budget);
  }
  return budget;
}

function refill(budget: BudgetState, now: number) {
  const elapsed = Math.max(0, now - budget.lastRefillAt);
  budget.lastRefillAt = now;
  budget.tokens = Math.min(
    capacityOf(budget.rate),
    budget.tokens + (elapsed * budget.rate) / 60_000,
  );
}

/**
 * 取一个请求名额
 *
 * @param maxWaitMs 最多等待多久（默认 0 = 拿不到就立刻返回）
 */
export async function acquireBudgetSlot(key: string, maxWaitMs = kDefaultWaitMs): Promise<boolean> {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    // 不限速（排障/测试用）
    return true;
  }
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  while (true) {
    const now = Date.now();
    refill(budget, now);
    if (budget.tokens >= 1) {
      budget.tokens -= 1;
      return true;
    }
    if (now >= deadline) {
      if (now - budget.lastNoticeAt >= kBudgetNoticeIntervalMs) {
        budget.lastNoticeAt = now;
        console.warn(
          `⏳ 账号（${key}）当前额度（${budget.rate} 次/分钟）已排满，本轮跳过；额度会自行回升，不用重启`,
        );
      }
      return false;
    }
    // 等到「攒够一个令牌」或者本次等待的剩余时间，取小值
    const waitForToken = Math.ceil(((1 - budget.tokens) * 60_000) / budget.rate);
    await sleep(Math.max(50, Math.min(waitForToken, deadline - now, 1000)));
  }
}

/** 请求成功：连续稳定一段时间后按比例提高额度，慢慢摸到账号的真实上限 */
export function reportBudgetSuccess(key: string, now = Date.now()) {
  const budget = getBudget(key);
  if (
    now - budget.lastDecreaseAt < kIncreaseIntervalMs ||
    now - budget.lastIncreaseAt < kIncreaseIntervalMs
  ) {
    return;
  }
  if (budget.rate >= kMaxRate) {
    return;
  }
  // 按比例回升：额度高时步子大（30→32→35…），额度低时步子小（8→10→12…），
  // 固定 +2 会让「被砸下去之后」恢复得比降下来慢一个数量级。
  const step = Math.max(kMinIncreaseStep, Math.round(budget.rate * kIncreaseRatio));
  const before = budget.rate;
  budget.rate = Math.min(kMaxRate, budget.rate + step);
  budget.lastIncreaseAt = now;
  console.log(
    `🩺 账号请求预算上调到 ${budget.rate} 次/分钟（最近 ${Math.round(
      kIncreaseIntervalMs / 1000,
    )} 秒没被限流，+${budget.rate - before}）`,
  );
}

/**
 * 被 999 / 429 拒绝：额度打折并立刻刹车
 *
 * 现场日志：额度爬到 26 次/分钟被拒一次（→13），14 秒后 13 次/分钟又被拒（→7）。
 * 第二次显然不是「13 还是太快」，而是**第一次触发的风控窗口还没过**——
 * 这个窗口内降到多慢都会继续被拒。所以同一窗口内只降一次额，
 * 否则一次风控就把额度连环砸到地板，之后要十几分钟才爬回来。
 *
 * @param now 仅供测试注入时间，生产代码不要传
 */
export function reportBudgetThrottle(key: string, now = Date.now()) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return;
  }
  const sinceLastThrottle = now - budget.lastThrottleAt;
  const sinceLastDecrease = now - budget.lastDecreaseAt;
  budget.lastThrottleAt = now;
  budget.tokens = 0;
  if (sinceLastThrottle < kThrottleCoalesceMs || sinceLastDecrease < kMinDecreaseIntervalMs) {
    // 同一次风控窗口内的重复拒绝：照样刹车（清空令牌），但不再降额
    return;
  }
  budget.lastDecreaseAt = now;
  const next = Math.max(kMinRate, Math.round(budget.rate * kDecreaseFactor));
  if (next < budget.rate) {
    budget.rate = next;
    console.warn(
      `🩺 账号请求预算下调到 ${budget.rate} 次/分钟（被 999，账号级平均每 ${(
        60 / budget.rate
      ).toFixed(1)} 秒可发一次请求；稳定后会自动回升）`,
    );
  }
}

/**
 * 轮询节奏的安全余量
 *
 * 如果严格按「60/rate × 台数」秒轮询，令牌桶会被压在 0 附近：只要某台因为
 * ±10% 抖动早到一点，就会取号失败、白等一整轮（延迟直接翻倍）。
 * 留 5% 余量让桶里始终有点存量，用 5% 的速度换「不随机跳轮」，很划算。
 */
const kPacingSafetyFactor = 1.05;

/**
 * 每台音箱应有的最小轮询间隔（毫秒）
 *
 * 额度是**账号级**的，N 台音箱平分：每台间隔 = 60/rate × N 秒（再乘安全余量）。
 * 让轮询循环直接按这个间隔跑，就不会出现「心跳 1.8 秒、额度 8 次/分钟」
 * 这种每轮都取号失败、空转刷日志的情况。
 *
 * @returns 0 表示不限速（调用方退回只用 heartbeat）
 */
export function getBudgetPacingMs(key: string, speakers = 1) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return 0;
  }
  const count = Math.max(1, Math.floor(speakers) || 1);
  return Math.ceil((60_000 / budget.rate) * count * kPacingSafetyFactor);
}

/** 当前额度（次/分钟），用于日志与测试 */
export function getBudgetRate(key: string) {
  return getBudget(key).rate;
}

/**
 * 直接指定额度
 *
 * - `rate <= 0`：**不限速**（排障时想临时放开、或单元测试需要真实发请求）
 * - 正常值：1~600 次/分钟
 */
export function setBudgetRate(key: string, rate: number) {
  const budget = getBudget(key);
  budget.rate = Math.min(600, Math.trunc(rate));
  budget.tokens = budget.rate <= 0 ? 0 : capacityOf(budget.rate);
  budget.lastRefillAt = Date.now();
  budget.lastDecreaseAt = 0;
  budget.lastThrottleAt = 0;
  budget.lastIncreaseAt = Date.now();
}

/** 重置预算状态（测试用） */
export function resetBudgets() {
  budgets.clear();
}
