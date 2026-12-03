import assert from 'node:assert/strict';
import test from 'node:test';

import { isMiThrottleError } from '../packages/miot/dist/index.js';
import { MiMessageManager } from '../packages/next/dist/message.js';

function createSource(did, handler) {
  let lastError;
  return {
    did,
    getConversations: async (options) => {
      const result = await handler(options);
      if (result === 'throttle') {
        lastError = { code: 999, message: '', at: Date.now() };
        return undefined;
      }
      lastError = undefined;
      return result;
    },
    getLastError: () => lastError,
  };
}

test('isMiThrottleError recognizes 999 and 429', () => {
  assert.equal(isMiThrottleError({ code: 999 }), true);
  assert.equal(isMiThrottleError({ status: 429 }), true);
  assert.equal(isMiThrottleError({ code: 401 }), false);
  assert.equal(isMiThrottleError({ code: 0 }), false);
  assert.equal(isMiThrottleError(undefined), false);
});

test('999 is counted as throttling, not as a credential failure signal', async () => {
  let mode = 'throttle';
  const manager = new MiMessageManager({
    sources: [
      createSource('音箱A', async () => (mode === 'throttle' ? 'throttle' : { records: [] })),
    ],
    pendingPollInterval: 10,
    pendingPollTimeout: 20,
  });

  // 首次拉取只建立游标，这里构造的数据源固定返回限流
  for (let i = 1; i <= 3; i++) {
    assert.equal(await manager.fetchNextMessageFor('音箱A'), undefined);
    assert.equal(manager.busyCountFor('音箱A'), i);
    assert.equal(manager.failureCountFor('音箱A'), i);
    assert.equal(manager.lastErrorFor('音箱A')?.code, 999);
  }

  // 限流恢复后计数清零
  mode = 'ok';
  await manager.fetchNextMessageFor('音箱A');
  assert.equal(manager.busyCountFor('音箱A'), 0);
  assert.equal(manager.failureCountFor('音箱A'), 0);
  assert.equal(manager.lastErrorFor('音箱A'), undefined);
});

test('throttling on one speaker does not affect others', async () => {
  const manager = new MiMessageManager({
    sources: [
      createSource('客厅', async () => 'throttle'),
      createSource('卧室', async () => ({ records: [] })),
    ],
  });

  await manager.fetchNextMessageFor('客厅');
  await manager.fetchNextMessageFor('卧室');

  assert.equal(manager.busyCountFor('客厅'), 1);
  assert.equal(manager.busyCountFor('卧室'), 0);
  assert.equal(manager.failureCountFor('卧室'), 0);
});

test('reset clears throttling counters of a single speaker', async () => {
  const manager = new MiMessageManager({
    sources: [createSource('客厅', async () => 'throttle')],
  });

  await manager.fetchNextMessageFor('客厅');
  assert.equal(manager.busyCountFor('客厅'), 1);

  manager.reset('客厅');
  assert.equal(manager.busyCountFor('客厅'), 0);
  assert.equal(manager.failureCountFor('客厅'), 0);
});
