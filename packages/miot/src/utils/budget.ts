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
 * - 每次被 999 拒绝 → 额度砍半（最低 6 次/分钟）；
 * - 连续一分钟没被拒 → 额度 +2（最高 60 次/分钟）。
 * 最终会稳定在「刚好不触发风控」的频率上，3 台音箱按额度排队取号，
 * 总请求量永远不超过账号当前能承受的值。
 */

/** 初始额度（次/分钟）：3 台音箱约等于每台 6 秒一次 */
const kInitialRate = 30;

/** 额度下限：再低就没法用了，此时应该靠账号冷却而不是继续压 */
const kMinRate = 6;

/** 额度上限 */
const kMaxRate = 60;

/** 被 999 时的乘性降低系数 */
const kDecreaseFactor = 0.5;

/** 稳定后每次加性提高的步长（次/分钟） */
const kIncreaseStep = 2;

/** 两次「提高额度」之间的最小间隔，也用来判定「这段时间没被拒」 */
const kIncreaseIntervalMs = 60_000;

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
          `⏳ 账号（${key}）的请求预算已用尽（当前 ${budget.rate} 次/分钟），本轮跳过、稍后自动恢复；若一直这样，说明这个账号带 ${budget.rate} 次/分钟都吃力，减少音箱数量或彻底停服一段时间`,
        );
      }
      return false;
    }
    // 等到「攒够一个令牌」或者本次等待的剩余时间，取小值
    const waitForToken = Math.ceil(((1 - budget.tokens) * 60_000) / budget.rate);
    await sleep(Math.max(50, Math.min(waitForToken, deadline - now, 1000)));
  }
}

/** 请求成功：连续稳定一段时间后小幅提高额度，慢慢摸到账号的真实上限 */
export function reportBudgetSuccess(key: string) {
  const budget = getBudget(key);
  const now = Date.now();
  if (
    now - budget.lastDecreaseAt < kIncreaseIntervalMs ||
    now - budget.lastIncreaseAt < kIncreaseIntervalMs
  ) {
    return;
  }
  if (budget.rate >= kMaxRate) {
    return;
  }
  budget.rate = Math.min(kMaxRate, budget.rate + kIncreaseStep);
  budget.lastIncreaseAt = now;
  console.log(`🩺 账号请求预算上调到 ${budget.rate} 次/分钟（最近一分钟没被限流）`);
}

/** 被 999 / 429 拒绝：额度砍半并立刻刹车 */
export function reportBudgetThrottle(key: string) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return;
  }
  const now = Date.now();
  budget.lastDecreaseAt = now;
  budget.tokens = 0;
  const next = Math.max(kMinRate, Math.round(budget.rate * kDecreaseFactor));
  if (next < budget.rate) {
    budget.rate = next;
    console.warn(
      `🩺 账号请求预算下调到 ${budget.rate} 次/分钟（刚被 999，按台数分摊后每次请求至少间隔 ${(
        60 / budget.rate
      ).toFixed(1)} 秒）`,
    );
  }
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
  budget.lastIncreaseAt = Date.now();
}

/** 重置预算状态（测试用） */
export function resetBudgets() {
  budgets.clear();
}
