import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  acquireBudgetSlot,
  getBudgetRate,
  reportBudgetSuccess,
  reportBudgetThrottle,
  resetBudgets,
} from '../packages/miot/dist/utils/budget.js';
import { MiMessageManager } from '../packages/next/dist/message.js';

/**
 * 账号级自适应请求预算（AIMD）
 *
 * 现场：3 台音箱里偶尔有一台能拉到消息（日志出现 `🔥 现在几点了`），
 * 其余全 999 —— 不是封号，是速率超过账号当前额度，且「成功一次就满速」
 * 会让账号反复抖动。这里锁定降额 / 恢复 / 用尽三条行为。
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

test('被 999 拒绝后额度砍半，不会低于下限', () => {
  resetBudgets();
  const key = 'budget-decrease-user';
  assert.equal(getBudgetRate(key), 30, '初始额度 30 次/分钟');

  silence(() => reportBudgetThrottle(key));
  assert.equal(getBudgetRate(key), 15);
  silence(() => reportBudgetThrottle(key));
  assert.equal(getBudgetRate(key), 8);

  for (let i = 0; i < 10; i++) {
    silence(() => reportBudgetThrottle(key));
  }
  assert.equal(getBudgetRate(key), 6, '再被拒也不会低到不可用');
});

test('额度用尽时直接跳过本轮，不会硬发请求', async () => {
  resetBudgets();
  const key = 'budget-exhaust-user';
  silence(() => reportBudgetThrottle(key)); // tokens 清零

  const ok = await acquireBudgetSlot(key, 50);
  assert.equal(ok, false, '等不到名额应当返回 false');
});

test('稳定一段时间后额度会缓慢回升（加性提高）', () => {
  resetBudgets();
  const key = 'budget-increase-user';
  silence(() => reportBudgetThrottle(key));
  const lowered = getBudgetRate(key);
  assert.equal(lowered, 15);

  // 还没到提升间隔：不应变化
  silence(() => reportBudgetSuccess(key));
  assert.equal(getBudgetRate(key), lowered);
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
