import './adaptive-env.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  acquireBudgetSlot,
  extendBudgetCooldown,
  getBudgetCeiling,
  getBudgetCooldownMs,
  getBudgetPacingMs,
  getBudgetRate,
  getBudgetStats,
  reportBudgetSuccess,
  reportBudgetThrottle,
  resetBudgets,
  setBudgetRate,
} from '../packages/miot/dist/utils/budget.js';
import { MiMessageManager } from '../packages/next/dist/message.js';

/**
 * 账号级自适应请求预算（AIMD）
 *
 * 现场：3 台音箱里偶尔有一台能拉到消息（日志出现 `🔥 现在几点了`），
 * 其余全 999 —— 不是封号，是速率超过账号当前额度，且「成功一次就满速」
 * 会让账号反复抖动。这里锁定降额 / 合并 / 回升 / 换算节奏四条行为。
 */

const silence = (fn) => {
  const { warn, error, log } = console;
  console.warn = () => {};
  console.error = () => {};
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
    console.error = error;
    console.log = log;
  }
};

const t0 = Date.now();
/** 超过「同一风控窗口」的时间点（30 秒以上才算新的一次） */
const wave = (n) => t0 + n * 35_000;

test('被 999 拒绝后额度降一档，不会低于下限', () => {
  resetBudgets();
  const key = 'budget-decrease-user';
  assert.equal(getBudgetRate(key), 22, '初始额度取实测稳住的 22 次/分钟');

  silence(() => reportBudgetThrottle(key, wave(0)));
  assert.equal(getBudgetRate(key), 18, '22 被拒 → 实测 22 × 0.8 = 18（按实测速率降，不按名义值）');
  silence(() => reportBudgetThrottle(key, wave(1)));
  assert.equal(getBudgetRate(key), 15);
  silence(() => reportBudgetThrottle(key, wave(2)));
  assert.equal(getBudgetRate(key), 13);

  for (let i = 3; i < 14; i++) {
    silence(() => reportBudgetThrottle(key, wave(i)));
  }
  assert.equal(getBudgetRate(key), 6, '再被拒也不会低到不可用');
});

test('同一次风控窗口内连续被拒只降一次', () => {
  resetBudgets();
  const key = 'budget-coalesce-user';
  // 现场实测：26 次/分钟被拒后降到 13，14 秒后 13 次/分钟又被拒 —— 这不是
  // 「13 还是太快」，而是第一次触发的风控窗口还没过，此时降到多慢都会被拒。
  for (const offset of [0, 250, 2_000, 14_000, 20_000]) {
    silence(() => reportBudgetThrottle(key, t0 + offset));
  }
  assert.equal(getBudgetRate(key), 18, '一次风控只该降一档，不能连环砸到地板');
});

test('额度用尽时直接跳过本轮，不会硬发请求', async () => {
  resetBudgets();
  const key = 'budget-exhaust-user';
  silence(() => reportBudgetThrottle(key)); // tokens 清零

  const ok = await acquireBudgetSlot(key, 50);
  assert.equal(ok, false, '等不到名额应当返回 false');
});

test('被拒后冷静 3 分钟才回升，不会两分钟后又撞同一堵墙', () => {
  resetBudgets();
  const key = 'budget-increase-user';
  // 现场：86 被拒 → 降到 73 → 45 秒后又爬回 86 → 又被拒，每两分钟白挨一次 999。
  silence(() => reportBudgetThrottle(key, t0));
  assert.equal(getBudgetRate(key), 18);

  // 还没到冷静期：不上调
  silence(() => reportBudgetSuccess(key, t0 + 50_000));
  assert.equal(getBudgetRate(key), 18, '50 秒太短，风控窗口还没过');

  // 冷静期满：按 15% 回升，但不能越过上限估计（21）
  silence(() => reportBudgetSuccess(key, t0 + 3 * 60_000 + 1_000));
  assert.equal(getBudgetRate(key), 21, '冷静期过后才回升，且停在撞墙前的位置');
});

test('降额按实测速率算：静默期心跳把真实请求压到 45 次/分钟', async () => {
  resetBudgets();
  const key = 'budget-measured-user';
  setBudgetRate(key, 60);
  // 3 台按 4 秒静默节奏轮询，账号实际每分钟只看到 45 次；
  // 额度写着 60 只是「允许」，不是「发生」。按名义值降额会降不到实处。
  const start = Date.now();
  for (let i = 0; i < 45; i++) {
    assert.equal(await acquireBudgetSlot(key, 0, start + i * 1_333), true);
  }
  silence(() => reportBudgetThrottle(key, start + 60_000));
  // 旧逻辑按 60 降 → 48，pacing 3.15 秒仍比 4 秒心跳快，等于没限速
  assert.equal(getBudgetRate(key), 36, '按实测 45 × 0.8 = 36，pacing 5.25 秒才真的把关');
  assert.equal(getBudgetCeiling(key), 43, '上限估计也按实测值算（45 × 0.95）');
});

/** 一路成功，把额度爬到硬上限（模拟空闲期 22 → 60 的爬坡） */
function climbToMax(key, startAt) {
  let t = startAt;
  for (let i = 0; i < 20; i++) {
    if (getBudgetRate(key) >= 60) {
      break;
    }
    t += 50_000;
    silence(() => reportBudgetSuccess(key, t));
  }
  return t;
}

test('爬到上限后撞墙：上限按失败值下压一档', () => {
  resetBudgets();
  const key = 'budget-ceiling-user';
  const t = climbToMax(key, t0);
  assert.equal(getBudgetRate(key), 60, '一路爬到硬上限');
  assert.equal(getBudgetCeiling(key), 60);

  silence(() => reportBudgetThrottle(key, t + 10_000));
  assert.equal(getBudgetRate(key), 48, '60 被拒 → 48（实测 60 × 0.8）');
  assert.equal(getBudgetCeiling(key), 57, '上限估计压到 57（60 × 0.95）');
});

test('风控窗口内被拒只收窄额度，不再砸上限（17:04 崩塌回归）', () => {
  resetBudgets();
  const key = 'budget-window-user';
  const t = climbToMax(key, t0);
  // 第一次撞墙：额度已经低于上限估计，之后每个 999 都只是「窗口还在」
  silence(() => reportBudgetThrottle(key, t + 10_000));
  assert.equal(getBudgetCeiling(key), 57);

  const ceilings = [];
  let u = t + 10_000;
  for (let i = 0; i < 4; i++) {
    u += 45_000;
    silence(() => reportBudgetThrottle(key, u));
    ceilings.push(getBudgetCeiling(key));
  }
  // 旧逻辑在这里是 57 → 54 → 51 → 48：拿「窗口内的拒绝」当新证据，把
  // 已知安全的上限一路砸下去，额度跟着 90 → 37，十分钟爬不回来。
  assert.deepEqual(ceilings, [57, 57, 57, 57], '窗口内的 999 不能改上限估计');
  assert.ok(getBudgetRate(key) < 48, '但额度仍然要往下收：此刻这个频率确实不被接受');
});

test('5 分钟内 3 次 999 就整体停手，而不是降一点再试', () => {
  resetBudgets();
  const key = 'budget-cooldown-user';
  // 现场 17:04:25 / 17:05:21 / 17:05:34 连着三个 999，之后十分钟每次请求都被拒。
  silence(() => reportBudgetThrottle(key, t0));
  silence(() => reportBudgetThrottle(key, t0 + 56_000));
  assert.equal(getBudgetCooldownMs(key, t0 + 56_000), 0, '两个 999 还只是边际抖动，不停手');

  silence(() => reportBudgetThrottle(key, t0 + 69_000));
  assert.ok(getBudgetCooldownMs(key, t0 + 69_000) > 0, '第三个 999 说明进了风控窗口，整体暂停');

  // 冷却期间的轮询间隔必须是「还要等多久」，让三台一起安静下来
  const pacing = getBudgetPacingMs(key, 3);
  assert.ok(pacing >= 50_000, `冷却期间应当按冷却剩余时间轮询，实际 ${pacing}`);

  // 冷却结束后重启递增档位
  assert.equal(getBudgetCooldownMs(key, t0 + 69_000 + 61_000), 0, '1 分钟冷却应当自动结束');
});

test('长时间风控后先按保守额度恢复，不直接爬回被打回来的频率', () => {
  resetBudgets();
  const key = 'budget-recovery-user';
  // 现场：冷却结束 45 秒就爬回上限，结果 25、24、22 每次只撑一两分钟又被拒
  silence(() => reportBudgetThrottle(key, t0));
  silence(() => reportBudgetThrottle(key, t0 + 56_000));
  silence(() => reportBudgetThrottle(key, t0 + 69_000));
  assert.equal(getBudgetCooldownMs(key, t0 + 69_000), 60_000, '第 1 档停 1 分钟');

  // 冷却一结束又被拒：窗口还在，第 2 档停 5 分钟，并把额度压到恢复值
  silence(() => reportBudgetThrottle(key, t0 + 130_000));
  assert.equal(getBudgetCooldownMs(key, t0 + 130_000), 5 * 60_000, '第 2 档停 5 分钟');
  assert.ok(
    getBudgetRate(key) <= 14,
    `恢复时先按 14 次/分钟跑（3 台约 13 秒一轮），实际 ${getBudgetRate(key)}`,
  );
});

test('额度已经很低还被拒：判定为惩罚期，直接停手而不是滑到地板', () => {
  resetBudgets();
  const key = 'budget-penalty-user';
  // 现场 17:44~17:50：额度 27、25、24、22 时仍然每 1~2 分钟挨一次 999。
  // 更隐蔽的是「低频版本」：额度掉到 11 之后，999 的间隔被拉长到 3 分钟以上，
  // 「5 分钟 3 次」这条线永远摸不到 —— 脚本按 3 分钟一次的节奏跑 60 分钟，
  // 结果额度一路滑到 6 次/分钟的地板，每 3 分钟继续被拒，再也没恢复过。
  let t = t0;
  let cooledAt = 0;
  for (let i = 0; i < 12; i++) {
    t += 3 * 60_000;
    silence(() => reportBudgetThrottle(key, t));
    if (getBudgetCooldownMs(key, t) > 0) {
      cooledAt = i;
      break;
    }
  }
  assert.ok(cooledAt > 0, '低频持续被拒也必须触发整体停手，不能一直降额度');
  assert.ok(getBudgetRate(key) > 6, `停手时不该已经滑到地板，实际 ${getBudgetRate(key)}`);
});

test('账号级冷却同步进预算：pacing 与状态日志不会显示假健康', () => {
  resetBudgets();
  const key = 'budget-sync-user';
  // MiNA 层判定要停 20 分钟（它自己那套 30s~60min 的熔断）
  const until = t0 + 20 * 60_000;
  silence(() => extendBudgetCooldown(key, until));
  assert.equal(getBudgetCooldownMs(key, t0), 20 * 60_000, '预算层要知道账号在冷却');
  // pacing 内部用 Date.now() 计算剩余时间；模块加载到本用例执行之间会过去几秒，
  // 不能拿 t0 的 20 分钟整去比较（等 8 秒后必然差 8 秒，属于测试自身的抖动）。
  const coolingNow = getBudgetCooldownMs(key);
  assert.ok(
    getBudgetPacingMs(key, 3) >= coolingNow - 50,
    `冷却期间轮询间隔必须等于剩余时间，实际 ${getBudgetPacingMs(key, 3)}`,
  );
  assert.ok(Math.abs(getBudgetStats(key).cooldownMs - coolingNow) <= 50, '📊 要能报出冷却');

  // 只允许延长，不允许被较短的冷却「覆盖缩短」
  silence(() => extendBudgetCooldown(key, t0 + 60_000));
  assert.equal(getBudgetCooldownMs(key, t0), 20 * 60_000, '较短的冷却不能缩短已有的停手时间');
});

test('撞墙 15 分钟后仍稳定，就解除旧上限（墙会移动）', () => {
  resetBudgets();
  const key = 'budget-wall-expire-user';
  silence(() => reportBudgetThrottle(key, t0));
  assert.equal(getBudgetCeiling(key), 21);

  // 一直稳定到 16 分钟：先按 3 分钟一格往上试，15 分钟后旧上限作废
  let t = t0;
  for (let i = 0; i < 22; i++) {
    t += 46_000;
    silence(() => reportBudgetSuccess(key, t));
  }
  assert.ok(t - t0 >= 15 * 60_000, '模拟时长要跨过 15 分钟');
  assert.equal(getBudgetCeiling(key), 60, '旧上限作废后回到硬上限');
  assert.ok(getBudgetRate(key) > 21, `额度应当继续往上走，实际 ${getBudgetRate(key)}`);
});

test('状态快照能统计近 5 分钟的 999 次数', () => {
  resetBudgets();
  const key = 'budget-stats-user';
  const now = t0 + 20 * 60_000;
  // 三分钟前的两次、十分钟前的一次（不该计入 5 分钟窗口）
  silence(() => reportBudgetThrottle(key, now - 10 * 60_000));
  silence(() => reportBudgetThrottle(key, now - 3 * 60_000));
  silence(() => reportBudgetThrottle(key, now - 2 * 60_000));

  const stats = getBudgetStats(key, now);
  assert.equal(stats.throttles, 2, '只统计近 5 分钟');
  assert.equal(stats.lastThrottleAt, now - 2 * 60_000);
  assert.ok(stats.rate > 0 && stats.ceiling >= stats.rate, '额度与上限估计都要能读到');
});

test('额度能换算成每台音箱的轮询间隔', () => {
  resetBudgets();
  const key = 'budget-pacing-user';
  setBudgetRate(key, 12);
  // 12 次/分钟被 3 台平分 → 每台约 15 秒；
  // 再多留 5% 余量（15750ms），避免抖动造成取号失败、白等一轮
  assert.equal(getBudgetPacingMs(key, 3), 15_750);
  assert.equal(getBudgetPacingMs(key, 1), 5_250);
  assert.ok(getBudgetPacingMs(key, 3) > (60_000 / 12) * 3, '必须比理论间隔略大，不能让水桶见底');

  setBudgetRate(key, 0); // 不限速（排障用）
  assert.equal(getBudgetPacingMs(key, 3), 0);
});

test('因预算跳过的一轮不算失败，不会触发重连', async () => {
  const manager = new MiMessageManager({
    sources: [
      {
        did: '客厅音箱',
        getConversations: () => undefined,
        getLastError: () => ({ kind: 'budget', code: 999, message: '预算已用尽', at: Date.now() }),
      },
    ],
    sleep: async () => {},
  });

  for (let i = 0; i < 5; i++) {
    assert.equal(await manager.fetchNextMessageFor('客厅音箱'), undefined);
  }
  assert.equal(manager.failureCountFor('客厅音箱'), 0, '预算跳过不算失败');
  assert.equal(manager.busyCountFor('客厅音箱'), 0, '预算跳过不算被限流');
});
