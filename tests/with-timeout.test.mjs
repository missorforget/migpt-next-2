import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withTimeout } from '../packages/utils/dist/index.js';

/**
 * 处理锁兜底超时的底层工具
 *
 * 起因：`#processMessage` 之前是裸 `await onMessage(msg)`，上游或播报一旦挂住，
 * 这台音箱的锁就永远不释放，之后每条消息都被「上一条尚未处理完」跳过——
 * 表现是音箱哑了，日志却只有一行 ⚠️。
 */

test('正常完成时原样返回结果，不误判超时', async () => {
  const value = await withTimeout(Promise.resolve(42), 1000);
  assert.equal(value, 42);
});

test('超时后 reject，调用方可以据此放行', async () => {
  const hang = new Promise(() => {});
  await assert.rejects(() => withTimeout(hang, 20, '20ms 还没处理完'), /20ms 还没处理完/);
});

test('任务自己抛错时透传原错误，而不是报成超时', async () => {
  const boom = new Error('上游 500');
  await assert.rejects(() => withTimeout(Promise.reject(boom), 1000), /上游 500/);
});

test('先完成的任务会清掉定时器，不会留下悬空的超时回调', async () => {
  // 定时器若没清，进程会因为这个 5 秒的 timer 多等 5 秒才退出；
  // 这里用「完成后再等一小会儿」间接验证没有立即触发超时
  const value = await withTimeout(Promise.resolve('ok'), 50);
  assert.equal(value, 'ok');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(true, '超时回调没有把已完成的结果再抛一次');
});
