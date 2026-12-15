import assert from 'node:assert/strict';
import test from 'node:test';

import { TokenRefresher, refreshRequestCookies } from '../packages/miot/dist/utils/http.js';

/**
 * 401 刷新锁回归
 *
 * 旧实现用一个全局 `isRefreshing`：A 账号重登会阻塞 B 账号；
 * refreshToken 抛异常后标记永远不复位，后续 401 全部被吞掉。
 */

function unauthorized(userId) {
  return {
    config: {
      url: 'https://api2.mina.mi.com/remote/ubus',
      method: 'post',
      account: { userId },
    },
    response: { status: 401 },
  };
}

test('不同账号的刷新互不阻塞', async () => {
  const refresher = new TokenRefresher();
  let releaseA;
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  const calls = [];
  refresher.refreshToken = async (err) => {
    const userId = err.config.account.userId;
    calls.push(userId);
    if (userId === 'A') {
      await gateA;
    }
    return { serviceToken: `token-${userId}` };
  };
  refresher.retry = async () => ({ ok: true });

  const pendingA = refresher.refreshTokenAndRetry(unauthorized('A'), 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const resultB = await refresher.refreshTokenAndRetry(unauthorized('B'), 1);

  assert.deepEqual(calls, ['A', 'B'], 'A 还在重登时 B 也应该能刷新');
  assert.deepEqual(resultB, { ok: true });

  releaseA();
  assert.deepEqual(await pendingA, { ok: true });
});

test('刷新抛异常后锁会复位，不会永久吞掉后续 401', async () => {
  const refresher = new TokenRefresher();
  refresher.refreshToken = async () => {
    throw new Error('network down');
  };

  await assert.rejects(refresher.refreshTokenAndRetry(unauthorized('A'), 1), /network down/);

  let calls = 0;
  refresher.refreshToken = async () => {
    calls += 1;
    return { serviceToken: 'recovered' };
  };
  refresher.retry = async () => ({ ok: true });

  const result = await refresher.refreshTokenAndRetry(unauthorized('A'), 1);
  assert.equal(calls, 1, '异常后第二次 401 仍应尝试刷新');
  assert.deepEqual(result, { ok: true });
});

test('刷新后的账号没有 device 时，更新 cookies 不会抛异常', () => {
  const cookies = {
    serviceToken: 'old-token',
    deviceSNProfile: 'old-profile',
  };

  assert.doesNotThrow(() => {
    refreshRequestCookies(cookies, { serviceToken: 'new-token' });
  });
  assert.equal(cookies.serviceToken, 'new-token');
  assert.equal(cookies.deviceSNProfile, 'old-profile', '没有新值时保留原 cookie');
});

test('刷新后的账号带 device 时，deviceSNProfile 会同步更新', () => {
  const cookies = {
    serviceToken: 'old-token',
    deviceSNProfile: 'old-profile',
  };

  refreshRequestCookies(cookies, {
    serviceToken: 'new-token',
    device: { deviceSNProfile: 'new-profile' },
  });

  assert.equal(cookies.serviceToken, 'new-token');
  assert.equal(cookies.deviceSNProfile, 'new-profile');
});

test('刷新失败或仍在冷却期时只尝试一次，不再空等 3 秒循环', async () => {
  const refresher = new TokenRefresher();
  let calls = 0;
  refresher.refreshToken = async () => {
    calls += 1;
    return undefined;
  };
  const originalError = console.error;
  console.error = () => {};
  const startedAt = Date.now();
  try {
    const result = await refresher.refreshTokenAndRetry(unauthorized('A'), 3);
    assert.equal(result, undefined);
  } finally {
    console.error = originalError;
  }
  assert.equal(calls, 1, '冷却期内的后续重试注定失败，不应再调用 refreshToken');
  assert.ok(Date.now() - startedAt < 1000, '不应再空等两次 3 秒');
});
