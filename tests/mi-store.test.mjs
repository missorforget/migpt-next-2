import assert from 'node:assert/strict';
import test from 'node:test';

import {
  miAccountCacheKey,
  rememberMiAccount,
  resolveMiAccountConfig,
} from '../packages/miot/dist/mi/index.js';

/**
 * `.mi.json` 多账号缓存回归
 *
 * 现场问题：`relogin: true` 时把显式传入的 userId/password/did 一起丢掉，
 * 结果 diag 脚本指定的账号被缓存里的旧账号覆盖；多账号场景下还会拿 A 账号的
 * serviceToken/passToken 去登 B 账号。
 */

const legacyStore = () => ({
  mina: {
    deviceId: 'cached-device',
    userId: '111',
    password: 'old-password',
    serviceToken: 'old-service-token',
    pass: { passToken: 'old-pass-token', ssecurity: 'old-ssecurity' },
    did: 'old-did',
    device: { did: 'old-did', name: '旧音箱' },
  },
});

test('relogin 保留显式 userId/password/did，只丢弃派生登录态', () => {
  const { account } = resolveMiAccountConfig(
    {
      service: 'mina',
      relogin: true,
      userId: '111',
      password: 'new-password',
      did: 'new-did',
    },
    legacyStore(),
    'random-device',
  );

  assert.equal(account.userId, '111', '显式 userId 不能被丢掉');
  assert.equal(account.password, 'new-password', '显式密码必须覆盖缓存');
  assert.equal(account.did, 'new-did', '显式 did 必须覆盖缓存');
  assert.equal(account.deviceId, 'cached-device', 'deviceId 要复用，避免被当成新设备');
  assert.equal(account.serviceToken, undefined, 'relogin 不应复用旧 serviceToken');
  assert.equal(account.pass, undefined, 'relogin 不应复用旧 pass/ssecurity');
  assert.equal(account.device, undefined, 'relogin 不应复用旧设备绑定');
});

test('显式账号变化时不会继承旧账号的 token / 设备', () => {
  const { account, key } = resolveMiAccountConfig(
    {
      service: 'mina',
      userId: 222,
      password: 123456,
      did: 'b-speaker',
    },
    legacyStore(),
    'random-device',
  );

  assert.equal(key, 'uid:222', '数字 userId 也要归一化成字符串 key');
  assert.equal(account.userId, '222');
  assert.equal(account.password, '123456');
  assert.equal(account.deviceId, 'random-device', '不同账号不能复用 deviceId');
  assert.equal(account.serviceToken, undefined);
  assert.equal(account.pass, undefined);
  assert.equal(account.device, undefined);
});

test('同账号新缓存按 key 命中，旧版单槽仍可兼容读取', () => {
  const store = legacyStore();
  rememberMiAccount(
    store,
    'mina',
    {
      deviceId: 'cached-device',
      userId: '222',
      password: 'p',
      serviceToken: 'token-222',
      pass: { passToken: 'pass-222', ssecurity: 'ssecurity-222' },
      did: 'b',
    },
    'uid:222',
  );

  assert.equal(miAccountCacheKey({ userId: 222 }), 'uid:222');
  assert.equal(store.accounts['uid:222'].mina.serviceToken, 'token-222');

  const { account } = resolveMiAccountConfig(
    { service: 'mina', userId: '222', password: 'p' },
    store,
    'random-device',
  );
  assert.equal(account.serviceToken, 'token-222', '同账号应复用缓存的登录态');
  assert.equal(account.pass.ssecurity, 'ssecurity-222');

  // 旧版只有 store.mina 时，同 userId 仍能读到，避免升级后无谓重登一次
  const { account: legacyAccount } = resolveMiAccountConfig(
    { service: 'mina', userId: '111' },
    legacyStore(),
    'random-device',
  );
  assert.equal(legacyAccount.serviceToken, 'old-service-token');
});
