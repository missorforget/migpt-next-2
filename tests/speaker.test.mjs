import assert from 'node:assert/strict';
import test from 'node:test';

import { acquireProbeSlot, resetBudgets } from '../packages/miot/dist/utils/budget.js';
import { MiService } from '../packages/next/dist/service.js';
import { MiSpeaker } from '../packages/next/dist/speaker.js';

test('abortXiaoAI returns the underlying MiNA stop result', async () => {
  const original = MiService.MiNA;
  try {
    MiService.MiNA = { stop: async () => true };
    assert.equal(await MiSpeaker.abortXiaoAI(), true);

    MiService.MiNA = { stop: async () => false };
    assert.equal(await MiSpeaker.abortXiaoAI(), false);
  } finally {
    MiService.MiNA = original;
  }
});

test('探针预算用光时打断后按固定值等待，不会空转到超时', async () => {
  const original = MiService.MiNA;
  resetBudgets();
  // 取光探针预算：之后每次 isPlaying 都只会拿到 { denied: true }
  while (acquireProbeSlot()) {
    // drain
  }
  try {
    // 设备一直「在播」：如果把 denied 当成 playing，会每 250ms 问一次直到 1.5s 超时
    MiService.MiNA = {
      stop: async () => true,
      getStatus: async () => ({ status: 'playing' }),
    };
    const startedAt = Date.now();
    assert.equal(await MiSpeaker.abortXiaoAI(), true);
    const cost = Date.now() - startedAt;
    assert.ok(cost < 1_200, `预算被拒不等于还在播，应按 500ms 兜底返回，实际 ${cost}ms`);
  } finally {
    MiService.MiNA = original;
    resetBudgets();
  }
});
