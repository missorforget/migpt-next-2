import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  acquireBudgetSlot,
  getBudgetPacingMs,
  getBudgetRate,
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

test('被 999 拒绝后额度打七折，不会低于下限', () => {
  resetBudgets();
  const key = 'budget-decrease-user';
  assert.equal(getBudgetRate(key), 22, '初始额度取实测稳住的 22 次/分钟');

  silence(() => reportBudgetThrottle(key, wave(0)));
  assert.equal(getBudgetRate(key), 15, '22 → 15（打七折，不是砍半）');
  silence(() => reportBudgetThrottle(key, wave(1)));
  assert.equal(getBudgetRate(key), 11);
  silence(() => reportBudgetThrottle(key, wave(2)));
  assert.equal(getBudgetRate(key), 8);

  for (let i = 4; i < 12; i++) {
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
  assert.equal(getBudgetRate(key), 15, '一次风控只该降一档，不能连环砸到地板');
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
  assert.equal(getBudgetRate(key), 15);

  // 还没到提升间隔：不应变化
  silence(() => reportBudgetSuccess(key, t0 + 10_000));
  assert.equal(getBudgetRate(key), 15);

  // 超过 45 秒：按 15% 回升（15 → 17）
  silence(() => reportBudgetSuccess(key, t0 + 50_000));
  assert.equal(getBudgetRate(key), 17, '额度低时也要按比例回升，不能只 +2');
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
