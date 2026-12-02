import assert from 'node:assert/strict';
import test from 'node:test';

import { resetGates, runWithGate } from '../packages/miot/dist/utils/gate.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('serializes requests of the same account', async () => {
  resetGates();
  const order = [];

  await Promise.all([
    runWithGate('account-a', async () => {
      order.push('first-start');
      await sleep(20);
      order.push('first-end');
    }),
    runWithGate('account-a', async () => {
      order.push('second-start');
    }),
  ]);

  // 第二个请求必须等第一个跑完才开始（不再并发打接口）
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start']);
});

test('keeps a minimum gap between requests of the same account', async () => {
  resetGates();
  const startedAt = Date.now();

  await runWithGate('account-b', async () => {});
  await runWithGate('account-b', async () => {});

  // 两次请求之间至少间隔 250ms，避免瞬间连发
  assert.ok(
    Date.now() - startedAt >= 240,
    `两次同账号请求间隔过短：${Date.now() - startedAt}ms`,
  );
});

test('different accounts do not block each other', async () => {
  resetGates();
  const order = [];

  await Promise.all([
    runWithGate('account-c', async () => {
      await sleep(50);
      order.push('slow-account');
    }),
    runWithGate('account-d', async () => {
      order.push('fast-account');
    }),
  ]);

  assert.deepEqual(order, ['fast-account', 'slow-account']);
});

test('a failed request does not block the queue', async () => {
  resetGates();
  const order = [];

  const failed = runWithGate('account-e', async () => {
    throw new Error('boom');
  });
  await assert.rejects(failed, /boom/);

  await runWithGate('account-e', async () => {
    order.push('after-failure');
  });
  assert.deepEqual(order, ['after-failure']);
});
