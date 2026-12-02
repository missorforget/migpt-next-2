import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MiNA } from '../packages/miot/dist/index.js';
import { setBudgetRate } from '../packages/miot/dist/utils/budget.js';

function createSpeaker(userId) {
  return new MiNA({
    userId,
    did: '客厅音箱',
    serviceToken: 'token-1',
    device: { hardware: 'LX06', deviceId: 'device-1', name: '客厅音箱' },
  });
}

function silence(fn) {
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
}

test('连续 3 次 999 后进入账号级冷却，冷却期间不再发请求', async () => {
  MiNA.resetThrottleState();
  // 本文件只测「熔断冷却」，把自适应预算放开，保证每次调用都真的发请求
  setBudgetRate('diag-cooldown-user', 0);
  const speaker = createSpeaker('diag-cooldown-user');
  let calls = 0;
  speaker.requestConversations = async () => {
    calls++;
    return { code: 999, message: '' };
  };

  await silence(async () => {
    for (let i = 0; i < 3; i++) {
      await speaker.getConversations({ limit: 1 });
    }
  });

  assert.equal(calls, 3, '前三次应当真的发出请求');
  assert.equal(speaker.getLastError()?.code, 999);

  // 第 4 次：处于冷却窗口内，不应再打接口
  await silence(() => speaker.getConversations({ limit: 1 }));
  assert.equal(calls, 3, '冷却期间不应再发请求');
  assert.match(speaker.getLastError()?.message ?? '', /冷却/);
});

test('请求成功后清空连续失败计数，不会误触发冷却', async () => {
  MiNA.resetThrottleState();
  setBudgetRate('diag-recover-user', 0);
  const speaker = createSpeaker('diag-recover-user');
  const responses = [
    { code: 999, message: '' },
    { code: 0, data: '{"records":[]}' },
    { code: 999, message: '' },
    { code: 999, message: '' },
  ];
  let calls = 0;
  speaker.requestConversations = async () => {
    const res = responses[calls] ?? { code: 0, data: '{"records":[]}' };
    calls++;
    return res;
  };

  const result = await silence(async () => {
    const first = await speaker.getConversations({ limit: 1 });
    const second = await speaker.getConversations({ limit: 1 });
    const third = await speaker.getConversations({ limit: 1 });
    const fourth = await speaker.getConversations({ limit: 1 });
    return [first, second, third, fourth];
  });

  assert.equal(calls, 4, '成功一次后计数清零，后两次失败不足以触发冷却');
  assert.equal(result[1]?.records.length, 0);
  assert.equal(result[3], undefined);
});
