import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  acquireBudgetSlot,
  getBudgetCeiling,
  getBudgetCooldownMs,
  getBudgetPacingMs,
  getBudgetRate,
  getBudgetStats,
  reportBudgetSuccess,
  reportBudgetThrottle,
  resetBudgets,
} from '../packages/miot/dist/utils/budget.js';

/**
 * 默认模式：固定节奏（不学习、不降速）
 *
 * 对照结论：原版 migpt-next 固定 1 秒轮询、失败直接当「这轮没消息」；xiaogpt 同样；
 * 多设备方案 xiaoai-console 也是 N 台 = N 次轮询。而现场日志里 999 只占 1~3%，
 * 额度从 90 降到 21 失败率反而升高 —— 说明偶发失败不是「速率饱和」的信号。
 * 所以默认把额度写死，失败只跳过，连续失败才短停。
 */

const silence = (fn) => {
  const { warn, log } = console;
  console.warn = () => {};
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
    console.log = log;
  }
};

const t0 = Date.now();

test('默认是固定额度，不会因为一次 999 就降速', () => {
  resetBudgets();
  const key = 'fixed-rate-user';
  assert.equal(getBudgetRate(key), 60, '默认 60 次/分钟（MIGPT_MAX_RATE 可调）');
  assert.equal(getBudgetCeiling(key), 60, '固定模式下没有「上限估计」这回事');

  for (let i = 0; i < 5; i++) {
    silence(() => reportBudgetThrottle(key, t0 + i * 1_000));
    assert.equal(getBudgetRate(key), 60, '偶发 999 不该改变额度');
    assert.equal(getBudgetCooldownMs(key, t0 + i * 1_000), 0, '也没到要停手的地步');
  }
});

test('连续 6 次失败才整体短停 30 秒，且不影响额度', () => {
  resetBudgets();
  const key = 'fixed-stop-user';
  for (let i = 0; i < 6; i++) {
    silence(() => reportBudgetThrottle(key, t0 + i * 1_000));
  }
  assert.equal(getBudgetCooldownMs(key, t0 + 5_000), 30_000, '连续 6 次 → 停 30 秒');
  assert.equal(getBudgetRate(key), 60, '停手也不改额度，恢复后仍是固定节奏');
  assert.ok(getBudgetPacingMs(key, 3) >= 29_000, '冷却期间轮询间隔等于剩余时间');
  assert.equal(getBudgetCooldownMs(key, t0 + 5_000 + 31_000), 0, '30 秒后自动恢复');
});

test('中间成功过一次就重新计数，不会被历史失败拖累', () => {
  resetBudgets();
  const key = 'fixed-reset-user';
  for (let i = 0; i < 5; i++) {
    silence(() => reportBudgetThrottle(key, t0 + i * 1_000));
  }
  silence(() => reportBudgetSuccess(key, t0 + 6_000));
  for (let i = 0; i < 5; i++) {
    silence(() => reportBudgetThrottle(key, t0 + 7_000 + i * 1_000));
  }
  assert.equal(
    getBudgetCooldownMs(key, t0 + 12_000),
    0,
    '5 次失败 + 1 次成功 + 5 次失败，不该停手',
  );
});

test('固定节奏的轮询间隔按台数平分额度', () => {
  resetBudgets();
  const key = 'fixed-pacing-user';
  // 60 次/分钟、3 台平分：每台 3 秒（再乘 1.05 的安全余量）
  assert.equal(getBudgetPacingMs(key, 3), 3_150);
  assert.equal(getBudgetPacingMs(key, 1), 1_050);
});

test('额度仍是硬约束：突发取号会被令牌桶挡住', async () => {
  resetBudgets();
  const key = 'fixed-bucket-user';
  let ok = 0;
  for (let i = 0; i < 20; i++) {
    if (await acquireBudgetSlot(key, 0, t0)) {
      ok++;
    }
  }
  // 容量 = min(12, 60/6=10, 60) = 10：瞬时最多放行一个桶容量，第 11 个必须被挡
  assert.ok(ok >= 8 && ok <= 12, `瞬时最多放行一个桶容量（8~12），实际 ${ok}`);
});

test('状态快照仍然统计 999 次数，方便判断「只是噪声」还是「真挂了」', () => {
  resetBudgets();
  const key = 'fixed-stats-user';
  for (let i = 0; i < 3; i++) {
    silence(() => reportBudgetThrottle(key, t0 + i * 1_000));
  }
  assert.equal(getBudgetStats(key, t0 + 4_000).throttles, 3);
  assert.equal(getBudgetStats(key, t0 + 4_000).rate, 60);
});
