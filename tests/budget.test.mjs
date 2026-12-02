import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  acquireBudgetSlot,
  getBudgetCeiling,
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
  assert.equal(getBudgetRate(key), 19, '22 被拒 → 19（比上限估计再降一档，不砍半）');
  silence(() => reportBudgetThrottle(key, wave(1)));
  assert.equal(getBudgetRate(key), 16);
  silence(() => reportBudgetThrottle(key, wave(2)));
  assert.equal(getBudgetRate(key), 14);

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
  assert.equal(getBudgetRate(key), 19, '一次风控只该降一档，不能连环砸到地板');
});

test('额度用尽时直接跳过本轮，不会硬发请求', async () => {
  resetBudgets();
  const key = 'budget-exhaust-user';
  silence(() => reportBudgetThrottle(key)); // tokens 清零

  const ok = await acquireBudgetSlot(key, 50);
  assert.equal(ok, false, '等不到名额应当返回 false');
});

test('稳定 45 秒后额度按比例回升', () => {
  resetBudgets();
  const key = 'budget-increase-user';
  silence(() => reportBudgetThrottle(key, t0));
  assert.equal(getBudgetRate(key), 19);

  // 还没到提升间隔：不应变化
  silence(() => reportBudgetSuccess(key, t0 + 10_000));
  assert.equal(getBudgetRate(key), 19);

  // 超过 45 秒：按 15% 回升，但不能越过上限估计（21）
  silence(() => reportBudgetSuccess(key, t0 + 50_000));
  assert.equal(getBudgetRate(key), 21, '回升要按比例，且停在撞墙前的位置');
});

test('撞墙后记住上限，但上限会随稳定时间放宽（墙会移动）', () => {
  resetBudgets();
  const key = 'budget-ceiling-user';
  // 现场：38 次/分钟被拒，33、36 都稳
  setBudgetRate(key, 38);
  silence(() => reportBudgetThrottle(key, t0));
  assert.equal(getBudgetRate(key), 32, '38 被拒 → 降到 32');
  assert.equal(getBudgetCeiling(key), 36, '上限估计压到 36（38 × 0.95）');

  // 45 秒后回到上限估计，不再冲回 38（避免每两分钟撞一次墙）
  silence(() => reportBudgetSuccess(key, t0 + 46_000));
  assert.equal(getBudgetRate(key), 36, '爬回上限估计就停');

  // 关键：上限估计是软的。现场同一账号 38 连撞四次后，风控窗口一过
  // 60 次/分钟反而稳稳跑了三分钟 —— 所以贴着上限时必须缓慢往上试探，
  // 否则会被一个早已过期的估计永久压住。
  silence(() => reportBudgetSuccess(key, t0 + 92_000));
  assert.equal(getBudgetRate(key), 36, '3 分钟内不再动，避免频繁试探');

  silence(() => reportBudgetSuccess(key, t0 + 240_000));
  assert.equal(getBudgetRate(key), 40, '待够 3 分钟后按 10% 往上试一格');
  assert.equal(getBudgetCeiling(key), 40, '上限估计跟着抬，安全区重新划定');
});

test('撞墙 15 分钟后仍稳定，就解除旧上限（墙会移动）', () => {
  resetBudgets();
  const key = 'budget-wall-expire-user';
  setBudgetRate(key, 38);
  silence(() => reportBudgetThrottle(key, t0));
  assert.equal(getBudgetCeiling(key), 36);

  // 一直稳定到 16 分钟：先按 3 分钟一格往上试，15 分钟后旧上限作废
  let t = t0;
  for (let i = 0; i < 22; i++) {
    t += 46_000;
    silence(() => reportBudgetSuccess(key, t));
  }
  assert.ok(t - t0 >= 15 * 60_000, '模拟时长要跨过 15 分钟');
  assert.equal(getBudgetCeiling(key), 90, '旧上限作废后回到硬上限');
  assert.ok(getBudgetRate(key) > 36, `额度应当继续往上走，实际 ${getBudgetRate(key)}`);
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
