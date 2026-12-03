import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isMiNetworkError } from '../packages/miot/dist/mi/common.js';
import { MiMessageManager } from '../packages/next/dist/message.js';

/**
 * 网络层错误不能被当成「账号被限流」
 *
 * 现场日志：`getConversations：ECONNRESET socket hang up`，20 秒后才出现一次 999。
 * 前者是 keep-alive 复用了服务端已关闭的连接，重发一次就能过；如果按 999 处理，
 * 会白白降额、还可能触发重新登录，把一次网络抖动放大成账号异常。
 */

test('连接层错误会被识别为网络问题', () => {
  assert.equal(
    isMiNetworkError({ isError: true, code: 'ECONNRESET', message: 'socket hang up' }),
    true,
  );
  assert.equal(isMiNetworkError({ isError: true, code: 'ETIMEDOUT', message: 'timeout' }), true);
  assert.equal(isMiNetworkError({ isError: true, code: '未知', message: 'socket hang up' }), true);
  assert.equal(isMiNetworkError(undefined), true, '连响应都没有，按网络问题重试');
});

test('小米业务错误不会被误判成网络问题', () => {
  assert.equal(
    isMiNetworkError({ code: 999, message: '请求过于频繁' }),
    false,
    '999 是限流，不能重试',
  );
  assert.equal(isMiNetworkError({ code: 401 }), false, '401 要走重新登录');
  assert.equal(
    isMiNetworkError({ isError: true, code: 500, message: 'Internal Server Error' }),
    false,
  );
  assert.equal(isMiNetworkError({ code: 0, data: '{}' }), false, '正常响应');
});

test('网络错误只算一次失败，不算被限流', async () => {
  const manager = new MiMessageManager({
    sources: [
      {
        did: '客厅音箱',
        getConversations: () => undefined,
        getLastError: () => ({
          kind: 'network',
          code: 'ECONNRESET',
          message: 'socket hang up',
          at: Date.now(),
        }),
      },
    ],
    sleep: async () => {},
  });

  await manager.fetchNextMessageFor('客厅音箱');
  assert.equal(manager.failureCountFor('客厅音箱'), 1, '算一次失败，够阈值才考虑重连');
  assert.equal(manager.busyCountFor('客厅音箱'), 0, '不进入限流退避，下一轮照常轮询');
});
