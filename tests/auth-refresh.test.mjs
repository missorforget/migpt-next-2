import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MiNA } from '../packages/miot/dist/index.js';
import { setBudgetRate } from '../packages/miot/dist/utils/budget.js';
import {
  refreshMiAccount,
  resetAuthRefreshStateForTest,
  setAuthRefreshLoaderForTest,
  waitMiAccountRefresh,
} from '../packages/miot/dist/utils/http.js';
import { setStoreDir } from '../packages/miot/dist/utils/store.js';

/**
 * 认证刷新冷却回归
 *
 * 旧实现只有「同账号并发重入保护」，没有任何时间冷却：一旦密码失效或
 * 重登后接口仍返回 401/10081，每个轮询周期都会触发一次完整登录（3 台共号时
 * 相当于每分钟上百次登录请求），把小米风控越顶越高，也把 `.mi.json` 写爆。
 */

setStoreDir(mkdtempSync(join(tmpdir(), 'migpt-auth-refresh-')));

async function silence(fn) {
  const { warn, error, log } = console;
  console.warn = () => {};
  console.error = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.warn = warn;
    console.error = error;
    console.log = log;
  }
}

function cleanup() {
  setAuthRefreshLoaderForTest();
  resetAuthRefreshStateForTest();
}

test('登录失败后进入冷却，401 不会每个轮询周期都触发完整登录', async () => {
  resetAuthRefreshStateForTest();
  const realNow = Date.now;
  let now = realNow();
  let calls = 0;
  Date.now = () => now;
  setAuthRefreshLoaderForTest(async () => {
    calls += 1;
    throw new Error('bad credentials');
  });
  try {
    await silence(async () => {
      const account = { userId: 'auth-fail-user' };
      for (let i = 0; i < 5; i++) {
        assert.equal(await refreshMiAccount('mina', account), undefined);
      }
      assert.equal(calls, 1, '冷却期内连续 5 次刷新请求只应触发 1 次登录');

      now += 30_001;
      assert.equal(await refreshMiAccount('mina', account), undefined);
      assert.equal(calls, 2, '首次冷却到期后应再给一次机会');

      // 第二次失败后冷却翻倍到 60 秒
      now += 30_001;
      assert.equal(await refreshMiAccount('mina', account), undefined);
      assert.equal(calls, 2, '30 秒还没到，不应再次登录');
      now += 30_000;
      assert.equal(await refreshMiAccount('mina', account), undefined);
      assert.equal(calls, 3, '累计满 60 秒后才会再次尝试登录');
    });
  } finally {
    Date.now = realNow;
    cleanup();
  }
});

test('登录成功也保留一段冷却，防止「换了新 token 仍被拒」时形成登录风暴', async () => {
  resetAuthRefreshStateForTest();
  let calls = 0;
  setAuthRefreshLoaderForTest(async () => {
    calls += 1;
    return { account: { serviceToken: 'token-new', userId: 'auth-ok-user' } };
  });
  try {
    const account = { userId: 'auth-ok-user' };
    const first = await refreshMiAccount('miot', account);
    assert.equal(first?.serviceToken, 'token-new');

    const second = await refreshMiAccount('miot', account);
    assert.equal(second, undefined, '冷却期内不应重复完整登录');
    assert.equal(calls, 1);
  } finally {
    cleanup();
  }
});

test('并发重登时后来者等待同一次登录，而不是各自再登一遍', async () => {
  resetAuthRefreshStateForTest();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  setAuthRefreshLoaderForTest(async (config) => {
    calls += 1;
    await gate;
    return { account: { serviceToken: 'shared-token', userId: config.userId } };
  });
  try {
    const account = { userId: 'auth-shared-user' };
    const owner = refreshMiAccount('mina', account);
    // 让 owner 真正进入 loader
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(await refreshMiAccount('mina', account), undefined, '重入期间直接返回 undefined');
    const same = waitMiAccountRefresh('mina', account, 0);
    const waited = waitMiAccountRefresh('mina', account, 5000);
    release();

    assert.equal((await owner)?.serviceToken, 'shared-token');
    assert.equal((await same)?.serviceToken, 'shared-token', 'timeout=0 直接复用同一个登录任务');
    assert.equal((await waited)?.serviceToken, 'shared-token', '等待者应拿到同一个刷新结果');
    assert.equal(calls, 1, '同一个账号只应真正登录一次');
  } finally {
    cleanup();
  }
});

test('等待并发重登有超时兜底，不会被卡死的登录拖住轮询', async () => {
  resetAuthRefreshStateForTest();
  setAuthRefreshLoaderForTest(() => new Promise(() => {}));
  try {
    const account = { userId: 'auth-hang-user' };
    refreshMiAccount('mina', account);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const startedAt = Date.now();
    // 超时定时器是 unref 的（不拖住进程退出），这里用一个 ref 的定时器保活事件循环
    const result = await Promise.race([
      waitMiAccountRefresh('mina', account, 30),
      new Promise((resolve) => setTimeout(() => resolve('still-waiting'), 500)),
    ]);
    assert.equal(result, undefined, '超时应返回 undefined，由调用方按本轮失败处理');
    assert.ok(Date.now() - startedAt < 1000, '超时应当按指定毫秒数返回');

    assert.equal(await waitMiAccountRefresh('mina', { userId: 'nobody' }), undefined);
  } finally {
    cleanup();
  }
});

test('401 冷却生效后，持续 401 不会每个轮询周期都重登一次', async () => {
  MiNA.resetThrottleState();
  resetAuthRefreshStateForTest();
  const userId = 'auth-401-user';
  setBudgetRate(userId, 0);
  let loaderCalls = 0;
  setAuthRefreshLoaderForTest(async () => {
    loaderCalls += 1;
    throw new Error('relogin failed');
  });
  const speaker = new MiNA({
    userId,
    did: '客厅音箱',
    serviceToken: 'token-1',
    device: { hardware: 'LX06', deviceId: 'device-1', name: '客厅音箱' },
  });
  speaker.requestConversations = async () => ({ code: 401, message: 'unauthorized' });
  try {
    await silence(async () => {
      for (let i = 0; i < 5; i++) {
        assert.equal(await speaker.getConversations({ limit: 1 }), undefined);
      }
    });
    assert.equal(loaderCalls, 1, '5 轮 401 只应触发 1 次完整登录');
  } finally {
    cleanup();
    MiNA.resetThrottleState();
  }
});

test('刷新成功后把新认证字段同步给同账号的其它音箱实例', async () => {
  resetAuthRefreshStateForTest();
  setAuthRefreshLoaderForTest(async () => ({
    account: { serviceToken: 'shared-value-new', userId: 'auth-broadcast-user' },
  }));
  try {
    const speakerA = new MiNA({
      userId: 'auth-broadcast-user',
      did: '客厅音箱',
      serviceToken: 'old-a',
      device: { hardware: 'LX06', deviceId: 'device-a', name: '客厅音箱' },
    });
    const speakerB = new MiNA({
      userId: 'auth-broadcast-user',
      did: '卧室音箱',
      serviceToken: 'old-b',
      device: { hardware: 'LX06', deviceId: 'device-b', name: '卧室音箱' },
    });

    const refreshed = await refreshMiAccount('mina', speakerA.account);
    assert.equal(refreshed?.serviceToken, 'shared-value-new');
    assert.equal(speakerB.account.serviceToken, 'shared-value-new', '兄弟实例应立刻拿到新凭证');
    assert.equal(speakerB.account.did, '卧室音箱', '只同步认证字段，不能把 B 串成 A 的设备');
    assert.equal(speakerB.account.device?.deviceId, 'device-b', '设备绑定不能被覆盖');
  } finally {
    cleanup();
  }
});
