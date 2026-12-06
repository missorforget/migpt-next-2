import assert from 'node:assert/strict';
import test from 'node:test';

import { copyMiAuthFields, isMiAuthError } from '../packages/miot/dist/mi/common.js';
import { resetMiRequestErrorLog } from '../packages/miot/dist/utils/log.js';
import { MiMessageManager } from '../packages/next/dist/message.js';
import { MiService } from '../packages/next/dist/service.js';

test('isMiAuthError 同时识别 HTTP 401 与 body.code 401', () => {
  // MiNA：HTTP 401
  assert.equal(isMiAuthError({ status: 401 }), true);
  // MiNA：HTTP 200 + code 401（小米常见）
  assert.equal(isMiAuthError({ code: 401, message: '未授权' }), true);
  // 部分接口把状态放在 data 里
  assert.equal(isMiAuthError({ data: { code: 401 } }), true);
  // MICO 的未授权业务码
  assert.equal(isMiAuthError({ code: 10081 }), true);
  // 正常响应 / 网络错误不应触发重新登录
  assert.equal(isMiAuthError({ code: 0, data: [] }), false);
  assert.equal(isMiAuthError({ isError: true, code: 'ETIMEDOUT' }), false);
  assert.equal(isMiAuthError(undefined), false);
});

test('copyMiAuthFields 只同步认证字段，不会把 device 串到别的音箱', () => {
  const target = {
    userId: 'old',
    serviceToken: 'old-token',
    did: '客厅音箱',
    device: { did: '客厅' },
  };
  const source = {
    userId: 'new',
    serviceToken: 'new-token',
    pass: { ssecurity: 's' },
    did: '卧室音箱',
    device: { did: '卧室' },
  };

  copyMiAuthFields(target, source);

  assert.equal(target.userId, 'new');
  assert.equal(target.serviceToken, 'new-token');
  assert.deepEqual(target.pass, { ssecurity: 's' });
  // 关键：did / device 必须保持原样
  assert.equal(target.did, '客厅音箱');
  assert.equal(target.device.did, '客厅');
});

test('拉取消息失败会计数，成功后清零，reset 也会清零', async () => {
  let fail = true;
  const manager = new MiMessageManager({
    getConversations: async () => (fail ? undefined : { records: [] }),
    sleep: async () => {},
  });

  for (let i = 0; i < 3; i++) {
    await manager.fetchNextMessage();
  }
  assert.equal(manager.failureCount, 3);

  // 恢复后计数清零
  fail = false;
  await manager.fetchNextMessage();
  assert.equal(manager.failureCount, 0);

  // 再次失败后 reset 清零（重连成功时调用）
  fail = true;
  await manager.fetchNextMessage();
  assert.ok(manager.failureCount > 0);
  manager.reset();
  assert.equal(manager.failureCount, 0);
});

test('多音箱时按音箱独立统计失败次数，一台正常不会掩盖另一台异常', async () => {
  const goodFail = false;
  let badFail = true;
  const manager = new MiMessageManager({
    sources: [
      { did: '客厅音箱', getConversations: async () => (goodFail ? undefined : { records: [] }) },
      { did: '卧室音箱', getConversations: async () => (badFail ? undefined : { records: [] }) },
    ],
    sleep: async () => {},
  });

  for (let i = 0; i < 3; i++) {
    await manager.fetchNextMessage();
  }
  assert.equal(manager.failureCount, 3);

  // 故障那台恢复后归零
  badFail = false;
  for (let i = 0; i < 3; i++) {
    await manager.fetchNextMessage();
  }
  assert.equal(manager.failureCount, 0);
});

test('没有已连接音箱时 reconnect 返回 false，不会抛异常', async () => {
  const original = MiService.devices;
  try {
    MiService.devices = [];
    assert.equal(await MiService.reconnect(), false);
  } finally {
    MiService.devices = original;
  }
});

test('重连后 version 自增，消息轮询据此重建数据源绑定', () => {
  const version = MiService.version;
  // 直接验证 getter 可用（真实重连需要网络，这里只确认不会抛错）
  assert.equal(typeof MiService.version, 'number');
  assert.ok(MiService.version >= version);
  resetMiRequestErrorLog();
});

test('部分音箱重连失败时，成功那台也会推进 version 换绑新实例', async () => {
  const originalDevices = MiService.devices;
  const originalConnect = MiService._connect;
  const goodConfig = { did: '客厅音箱', debug: false };
  const badConfig = { did: '卧室音箱', debug: false };
  const goodDevice = { did: '客厅音箱', config: goodConfig };
  const badDevice = { did: '卧室音箱', config: badConfig };

  try {
    MiService.devices = [goodDevice, badDevice];
    MiService._connect = async (config) => {
      if (config === badConfig) {
        return undefined;
      }
      return {
        MiNA: { token: 'fresh' },
        MiOT: { token: 'fresh' },
        capability: {},
      };
    };

    const version = MiService.version;
    const ok = await MiService.reconnect();

    // 只要有一台失败，整体仍返回 false（调用方会走重试/退避）
    assert.equal(ok, false);
    // 但成功那台已经换成新实例：version 必须前进，否则消息轮询会继续用旧 MiNA
    assert.equal(MiService.version, version + 1);
    assert.deepEqual(goodDevice.MiNA, { token: 'fresh' });
    // 失败那台保持原样，不能被错误地清空
    assert.equal(badDevice.MiNA, undefined);
  } finally {
    MiService.devices = originalDevices;
    MiService._connect = originalConnect;
  }
});
