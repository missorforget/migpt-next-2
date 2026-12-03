import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  acquireBudgetSlot,
  getBudgetPacingMs,
  hasBudgetSlot,
  reportBudgetThrottle,
  resetBudgets,
  setBudgetRate,
} from '../packages/miot/dist/utils/budget.js';

/**
 * `hasBudgetSlot`：只看不取
 *
 * 轮询循环用它决定「这一轮要不要慢下来」：桶里还有令牌就按心跳跑，
 * 把空闲期攒下的余额换成「刚说完话、接着追问」这几秒的低延迟；
 * 令牌用光才退回额度节奏。所以它必须**不消耗**令牌，否则看一次就少一个名额。
 */

const t0 = Date.now();

test('hasBudgetSlot 只看不取：连续查询不会把令牌耗掉', async () => {
  resetBudgets();
  const key = 'peek-user';
  // 默认 60 次/分钟，桶容量 10（60/6，上限 12）
  for (let i = 0; i < 50; i++) {
    assert.equal(hasBudgetSlot(key, t0), true, `第 ${i + 1} 次查询仍应有余量`);
  }
  // 50 次查询后仍能取到 10 个名额（容量上限）
  let taken = 0;
  for (let i = 0; i < 20; i++) {
    if (await acquireBudgetSlot(key, 0, t0)) {
      taken += 1;
    }
  }
  assert.equal(taken, 10, '容量仍是 10，查询没有偷偷扣令牌');
  assert.equal(hasBudgetSlot(key, t0), false, '取光后应报告没有名额');
});

test('静置一段时间后令牌回补，hasBudgetSlot 重新为真', async () => {
  resetBudgets();
  const key = 'refill-user';
  for (let i = 0; i < 10; i++) {
    await acquireBudgetSlot(key, 0, t0);
  }
  assert.equal(hasBudgetSlot(key, t0), false);
  // 60 次/分钟 = 每秒 1 个，等 1 秒就有 1 个
  assert.equal(hasBudgetSlot(key, t0 + 1_000), true);
});

test('排满后最多等 1 秒能拿到令牌，而不是整轮跳过', async () => {
  resetBudgets();
  const key = 'wait-user';
  // 100 次/分钟 → 容量 12、每 0.6 秒补一个令牌
  setBudgetRate(key, 100);
  for (let i = 0; i < 12; i++) {
    assert.equal(await acquireBudgetSlot(key, 0), true, `第 ${i + 1} 个名额应立即拿到`);
  }
  assert.equal(await acquireBudgetSlot(key, 0), false, '取光后立即取应当失败');

  const started = Date.now();
  assert.equal(await acquireBudgetSlot(key, 1_000), true, '等 1 秒内应能拿到令牌');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 300, `应当真的等了一会儿（实际 ${elapsed}ms）`);
  assert.ok(elapsed < 1_500, `不应等超过 1.5 秒（实际 ${elapsed}ms）`);
});

test('冷却期间即使桶里有令牌也算没有名额', () => {
  const { warn } = console;
  console.warn = () => {};
  try {
    resetBudgets();
    const key = 'cooling-user';
    // 连续 6 次 999 → 固定节奏下整体短停 30 秒
    for (let i = 0; i < 6; i++) {
      reportBudgetThrottle(key, t0 + i * 1_000);
    }
    assert.equal(hasBudgetSlot(key, t0 + 5_000), false, '冷却中不给名额（哪怕令牌是满的）');
    assert.ok(getBudgetPacingMs(key, 3) >= 25_000, '冷却期间的轮询间隔等于剩余时间');
    assert.equal(hasBudgetSlot(key, t0 + 40_000), true, '冷却结束、令牌回补后恢复');
  } finally {
    console.warn = warn;
  }
});
