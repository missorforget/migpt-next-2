import * as fs from 'node:fs';
import * as path from 'node:path';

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
 * 所以按 TCP 拥塞控制的思路做：**记住上限、乘性降低、加性提高**
 * - 被 999 拒绝 → 降到「上限估计」的 85%，并把上限估计压到失败额度的 95%；
 *   一次风控窗口（30 秒）内只降一档，避免连环砸到地板；
 * - 稳定 45 秒没被拒 → 按 15% 回升，但**最多爬回上限估计就停**（不重复撞墙）；
 * - 贴着上限估计时每 3 分钟按 10% 往上试探——上限估计是软的，
 *   小米的风控窗口过去后账号能承受更高频率（现场 38 撞墙、60 却稳）；
 * - 学到的额度落盘到 `MIGPT_STORE_DIR/.migpt-budget.json`，重启不用从 22 重新爬。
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

/**
 * 额度上限
 *
 * 现场实测：同一账号在 15:32~15:36 一路从 38 升到 60 次/分钟，**连续三分钟零 999**，
 * 说明 60 远不是账号的真实上限（此前「临界点 36」的判断只是风控窗口内的假象）。
 * 上限放到 90，让 3 台音箱的轮询间隔能压到 2 秒左右，接近 heartbeat。
 *
 * 但也要考虑「总请求量」型的风控：同一账号 60 次/分钟跑了 26 分钟后才开始被拒，
 * 说明还有累计配额在起作用。这种情况可以把 `MIGPT_MAX_RATE` 调到 50~60，
 * 用一点响应速度换长期稳定。
 */
const kMaxRate = (() => {
  const configured = Number(process.env.MIGPT_MAX_RATE);
  return Number.isFinite(configured) && configured >= kMinRate
    ? Math.min(600, Math.round(configured))
    : 90;
})();

/**
 * 被 999 时相对「上限估计」的降低系数
 *
 * 现场实测：33、36 次/分钟都稳，38 次/分钟立刻被拒。旧逻辑每次按当前值的
 * 7 折降，降完又一路爬回 38 再撞一次——每两分钟白打一次 999，而每次 999
 * 都会延长小米的风控窗口。所以改成「记住那堵墙」（见 kCeilingFactor）。
 */
const kCutFromCeilingFactor = 0.85;

/** 撞墙后把「上限估计」压到失败额度的 95%（38 失败 → 上限估成 36） */
const kCeilingFactor = 0.95;

/** 稳定后按比例加性提高：每次 +15%，最少 +2 次/分钟 */
const kIncreaseRatio = 0.15;
const kMinIncreaseStep = 2;

/** 两次「提高额度」之间的最小间隔，也用来判定「这段时间没被拒」 */
const kIncreaseIntervalMs = 45_000;

/**
 * 已经贴着上限估计时，多久试探一次「再多给一点」
 *
 * 上限估计是**软**的：现场的「墙」会随小米风控窗口移动——同一账号在 38 次/分钟
 * 连撞四次，风控窗口过去后 60 次/分钟反而稳稳跑了三分钟。所以撞墙后不能永久
 * 封顶，必须持续低风险地往上探。
 */
const kProbeIntervalMs = 3 * 60_000;

/** 试探步长：上限估计的 10%（最少 +2），36 → 40 → 44… 约 18 分钟能摸到 60 */
const kProbeStepRatio = 0.1;
const kMinProbeStep = 2;

/**
 * 「那堵墙」的记忆时长
 *
 * 小米的 999 往往来自一次**持续几分钟的风控窗口**，窗口过后账号能承受的频率反而
 * 高得多：现场 38 次/分钟连撞四次，15:32 之后 38 → 60 却稳稳跑了三分钟。
 * 所以撞墙 15 分钟后仍一直稳定，就认为墙已失效，重新放开上限估计去试探；
 * 真的又撞上，就按新位置重新记一次，代价只有一次 999。
 */
const kWallMemoryMs = 15 * 60_000;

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

/**
 * 学到的额度落盘路径
 *
 * 只在显式指定 `MIGPT_STORE_DIR` 时启用：Docker 里那是持久卷，重启后不该从
 * 22 次/分钟重新爬一遍——每次重爬都要拿真实请求去试，等于每次重启都多打账号一轮。
 * 本地开发不设该变量，就退化为纯内存，避免往仓库里写状态文件。
 */
const kBudgetFile = (() => {
  const dir = process.env.MIGPT_STORE_DIR?.trim();
  return dir ? path.join(dir, '.migpt-budget.json') : '';
})();

interface BudgetRecord {
  rate: number;
  ceiling: number;
  updatedAt?: number;
}

/** 落盘内容的缓存（懒加载），只在 kBudgetFile 非空时使用 */
let persisted: Record<string, BudgetRecord> | undefined;

function loadPersisted(): Record<string, BudgetRecord> {
  if (persisted) {
    return persisted;
  }
  let loaded: Record<string, BudgetRecord> = {};
  if (kBudgetFile) {
    try {
      const data = JSON.parse(fs.readFileSync(kBudgetFile, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        loaded = data;
      }
    } catch {
      // 没有文件 / 内容坏了：按全新账号处理
    }
  }
  persisted = loaded;
  return loaded;
}

interface BudgetState {
  /** 当前额度（次/分钟） */
  rate: number;
  /**
   * 上限估计（次/分钟）
   *
   * 撞过墙之后就知道「再往上会被拒」，爬回来时到这儿就停，不再重复撞同一堵墙。
   * 初始为最大值，撞墙时按失败额度打折，之后每 5 分钟只 +1 试探。
   */
  ceiling: number;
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
  /** 最近的被拒时间点（用于状态日志统计「近 5 分钟 999 次数」） */
  throttleTimes: number[];
}

const budgets = new Map<string, BudgetState>();

let saveTimer: NodeJS.Timeout | undefined;

/**
 * 立即把学到的额度写盘
 *
 * 正常运行时由 `scheduleSave` 延迟 5 秒合并写；这个同步版本给「进程即将退出」
 * 和单元测试用，保证刚调整过的额度不会丢。
 *
 * @returns 是否真的写了文件（未启用持久化时返回 false）
 */
export function flushBudgetState() {
  if (!kBudgetFile) {
    return false;
  }
  try {
    fs.mkdirSync(path.dirname(kBudgetFile), { recursive: true });
    const tmp = `${kBudgetFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(persisted ?? {}, null, 2), 'utf8');
    fs.renameSync(tmp, kBudgetFile);
    return true;
  } catch {
    // 磁盘只读 / 无权限：退化为纯内存自适应，不影响轮询
    return false;
  }
}

function scheduleSave(key: string, budget: BudgetState) {
  if (!kBudgetFile) {
    return;
  }
  loadPersisted()[key] = {
    rate: budget.rate,
    ceiling: budget.ceiling,
    updatedAt: Date.now(),
  };
  if (saveTimer) {
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    flushBudgetState();
  }, 5_000);
  // 别为了写一个状态文件把进程留住
  saveTimer.unref?.();
}

/** 桶容量：约等于 5 秒的额度，允许多台音箱偶尔一起发，但不能形成尖峰 */
function capacityOf(rate: number) {
  return Math.max(2, Math.min(8, Math.round(rate / 6)));
}

function getBudget(key: string): BudgetState {
  let budget = budgets.get(key);
  if (!budget) {
    const now = Date.now();
    const saved = loadPersisted()[key];
    // 重启后沿用上次学到的额度，不再从 22 重新爬（重爬本身就是一次探测风暴）
    const rate =
      typeof saved?.rate === 'number' && saved.rate >= kMinRate
        ? Math.min(kMaxRate, Math.round(saved.rate))
        : kInitialRate;
    const ceiling =
      typeof saved?.ceiling === 'number' && saved.ceiling >= rate
        ? Math.min(Math.max(kMaxRate, rate), Math.round(saved.ceiling))
        : kMaxRate;
    budget = {
      rate,
      ceiling,
      tokens: capacityOf(rate),
      lastRefillAt: now,
      lastDecreaseAt: 0,
      lastThrottleAt: 0,
      lastIncreaseAt: now,
      lastNoticeAt: 0,
      throttleTimes: [],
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

/** 请求成功：连续稳定一段时间后提高额度，贴着上限估计走 */
export function reportBudgetSuccess(key: string, now = Date.now()) {
  const budget = getBudget(key);
  // 撞墙是 15 分钟前的事且之后一直稳：那堵墙大概率只是当时的风控窗口，
  // 不该永久压着额度，放开上限估计重新试探。
  if (budget.lastDecreaseAt > 0 && now - budget.lastDecreaseAt >= kWallMemoryMs) {
    budget.lastDecreaseAt = 0;
    if (budget.ceiling < kMaxRate) {
      budget.ceiling = kMaxRate;
      console.log(
        '🩺 距离上次被限流已超过 15 分钟且一直稳定，解除旧的上限估计，重新摸这个账号的真实额度',
      );
    }
  }
  const atCeiling = budget.rate >= budget.ceiling;
  const interval = atCeiling ? kProbeIntervalMs : kIncreaseIntervalMs;
  if (now - budget.lastDecreaseAt < kIncreaseIntervalMs || now - budget.lastIncreaseAt < interval) {
    return;
  }
  if (budget.rate >= kMaxRate) {
    return;
  }
  const before = budget.rate;
  if (atCeiling) {
    const step = Math.max(kMinProbeStep, Math.round(budget.rate * kProbeStepRatio));
    budget.rate = Math.min(kMaxRate, budget.rate + step);
    budget.lastIncreaseAt = now;
    // 上限估计跟着抬上去：这不是「突破已知安全区」，而是「重新划定安全区」
    budget.ceiling = Math.max(budget.ceiling, budget.rate);
    scheduleSave(key, budget);
    console.log(
      `🩺 试探性提到 ${budget.rate} 次/分钟（在估计上限附近稳住 ${Math.round(
        kProbeIntervalMs / 60_000,
      )} 分钟，往上再试一格；若被拒会退回这里并重新记上限）`,
    );
    return;
  }
  // 按比例回升：额度高时步子大（30→35→40…），额度低时步子小（8→10→12…）；
  // 但不能越过上限估计——那堵墙刚刚撞过，爬回去只为了再撞一次没有意义。
  const step = Math.max(kMinIncreaseStep, Math.round(budget.rate * kIncreaseRatio));
  budget.rate = Math.min(kMaxRate, budget.rate + step, budget.ceiling);
  budget.lastIncreaseAt = now;
  scheduleSave(key, budget);
  console.log(
    `🩺 账号请求预算上调到 ${budget.rate} 次/分钟（最近 ${Math.round(
      kIncreaseIntervalMs / 1000,
    )} 秒没被限流，+${budget.rate - before}${budget.rate >= budget.ceiling ? '，已到估计上限' : ''}）`,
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
  // 记时间点用于状态日志统计（「近 5 分钟 999 几次」），超过 10 分钟的清掉
  budget.throttleTimes.push(now);
  if (budget.throttleTimes.length > 200) {
    budget.throttleTimes.splice(0, budget.throttleTimes.length - 200);
  }
  if (sinceLastThrottle < kThrottleCoalesceMs || sinceLastDecrease < kMinDecreaseIntervalMs) {
    // 同一次风控窗口内的重复拒绝：照样刹车（清空令牌），但不再降额
    return;
  }
  budget.lastDecreaseAt = now;
  // 刚失败的这个额度就是「不安全」的：把上限估计压到它下面一点，
  // 之后回升到这儿就停（不会再一路爬回 38 去撞同一堵墙）。
  const failed = Math.min(budget.rate, budget.ceiling);
  budget.ceiling = Math.max(kMinRate, Math.round(failed * kCeilingFactor));
  const next = Math.max(kMinRate, Math.round(failed * kCutFromCeilingFactor));
  budget.rate = Math.min(budget.rate, next);
  scheduleSave(key, budget);
  if (next < failed) {
    console.warn(
      `🩺 账号请求预算下调到 ${budget.rate} 次/分钟（${failed} 次/分钟被 999 拒绝，` +
        `上限估计改为 ${budget.ceiling}；账号级平均每 ${(60 / budget.rate).toFixed(
          1,
        )} 秒可发一次请求，稳定后回升到上限估计就停）`,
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

/** 上限估计（次/分钟），用于日志与测试 */
export function getBudgetCeiling(key: string) {
  return getBudget(key).ceiling;
}

/**
 * 预算状态快照（给周期状态日志用）
 *
 * 长时间稳定运行时**一条日志都不打**，这正是「日志里 15:36 之后什么都没有」的原因：
 * 用户分不清「稳了」还是「挂了」。所以每 5 分钟主动汇报一次额度与近 5 分钟的 999 次数。
 */
export function getBudgetStats(key: string, now = Date.now()) {
  const budget = getBudget(key);
  const windowStart = now - 5 * 60_000;
  budget.throttleTimes = budget.throttleTimes.filter((at) => at > now - 30 * 60_000);
  const throttles = budget.throttleTimes.filter((at) => at >= windowStart).length;
  return {
    rate: budget.rate,
    ceiling: budget.ceiling,
    throttles,
    lastThrottleAt: budget.throttleTimes.at(-1) ?? 0,
  };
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
  budget.ceiling = Math.max(kMaxRate, budget.rate);
  budget.tokens = budget.rate <= 0 ? 0 : capacityOf(budget.rate);
  budget.lastRefillAt = Date.now();
  budget.lastDecreaseAt = 0;
  budget.lastThrottleAt = 0;
  budget.lastIncreaseAt = Date.now();
  budget.throttleTimes = [];
}

/** 重置预算状态（测试用） */
export function resetBudgets() {
  budgets.clear();
  persisted = undefined;
}
