import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MiNA } from '../packages/miot/dist/index.js';
import { setBudgetRate } from '../packages/miot/dist/utils/budget.js';
import {
  resetAuthRefreshStateForTest,
  setAuthRefreshLoaderForTest,
} from '../packages/miot/dist/utils/http.js';
import { setStoreDir } from '../packages/miot/dist/utils/store.js';

// 每个测试进程用自己的临时目录：全套测试是并行跑的，多个进程会同时读写
// `.migpt-throttle.json`，共用仓库根目录时偶发互相覆盖（表现为这个文件
// 偶尔失败、单独跑又一定通过）。
const storeDir = mkdtempSync(join(tmpdir(), 'migpt-throttle-test-'));
setStoreDir(storeDir);
const throttleFile = join(storeDir, '.migpt-throttle.json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createSpeaker(userId) {
  return new MiNA({
    userId,
    did: '客厅音箱',
    serviceToken: 'token-1',
    device: { hardware: 'LX06', deviceId: 'device-1', name: '客厅音箱' },
  });
}

/**
 * 静音执行
 *
 * 必须 await：以前写的是同步版，`silence(async () => {...})` 会在 Promise
 * 还没 settle 时就把 console 换回来，等于没静音（测试输出里能看到一堆 ⚠️）。
 */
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

test('连续 3 次 999 后进入账号级冷却，冷却期间不再发请求', async () => {
  MiNA.resetThrottleState();
  // 这条验的是「升级之后」的行为，把时间跨度关掉，免得为了凑满 8 秒去 sleep
  MiNA.throttleStreakWindowMs = 0;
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

test('重新登录成功后即使 serviceToken 没变化，也先重试一次再谈限流', async () => {
  // 参考 xiaogpt：同一次会话重登拿到同一个 serviceToken 是正常的，
  // 旧实现拿「token 字符串没变」当判据，会直接判定「999 不是凭证问题」并冷却。
  MiNA.resetThrottleState();
  MiNA.throttleStreakWindowMs = 0;
  setBudgetRate('diag-relogin-user', 0);
  const speaker = createSpeaker('diag-relogin-user');

  let calls = 0;
  speaker.requestConversations = async () => {
    calls++;
    // 前三次 999，重登之后（第四次）恢复
    return calls <= 3 ? { code: 999, message: '' } : { code: 0, data: '{"records":[]}' };
  };
  let reloads = 0;
  speaker._reloadAccount = async () => {
    reloads++;
    // 同一个 serviceToken：模拟「重登成功但会话没换」
    return { serviceToken: 'token-1', userId: 'diag-relogin-user' };
  };

  const results = await silence(async () => {
    const out = [];
    for (let i = 0; i < 3; i++) {
      out.push(await speaker.getConversations({ limit: 1 }));
    }
    return out;
  });

  assert.equal(reloads, 1, '连续 3 次 999 应当触发重新登录');
  assert.equal(calls, 4, '重登后必须立刻重试一次');
  assert.deepEqual(results[2]?.records, [], '重试成功就恢复正常，不该进入冷却');
  assert.equal(speaker.getLastError(), undefined);
});

test('3 台共号时几秒内各失败一次，不算「持续失败」，不重登也不冷却', async () => {
  MiNA.resetThrottleState();
  // 生产值 8 秒；这里用真实值，验证「凑够 3 次但跨度不够」不会升级
  MiNA.throttleStreakWindowMs = 8_000;
  setBudgetRate('diag-burst-user', 0);

  let relogins = 0;
  let calls = 0;
  const speakers = ['客厅', '卧室', '书房'].map(
    (did) =>
      new MiNA({
        userId: 'diag-burst-user',
        did,
        serviceToken: 'token-1',
        device: { hardware: 'S12A', deviceId: `device-${did}`, name: did },
      }),
  );
  for (const speaker of speakers) {
    speaker._reloadAccount = async () => {
      relogins++;
      return undefined;
    };
    speaker.requestConversations = async () => {
      calls++;
      return { code: 999, message: '' };
    };
  }

  await silence(async () => {
    // 三台各失败一次：前后只隔毫秒，正是现场「三台齐发」的形态
    for (const speaker of speakers) {
      await speaker.getConversations({ limit: 1 });
    }
    // 再打一次：如果刚才被误判成账号级限流，这一轮会被冷却拦住，calls 停在 3
    await speakers[0].getConversations({ limit: 1 });
  });

  assert.equal(relogins, 0, '3 次失败只隔毫秒，不该触发重新登录');
  assert.equal(calls, 4, '不该进入 30 秒冷却，第 4 次仍应真的发请求');
});

test('冷却到期后第一次探活失败，不会立刻再次进入冷却', async () => {
  MiNA.resetThrottleState();
  MiNA.throttleStreakWindowMs = 0;
  setBudgetRate('diag-cooldown-recovery-user', 0);
  const speaker = createSpeaker('diag-cooldown-recovery-user');
  let calls = 0;
  speaker.requestConversations = async () => {
    calls++;
    return { code: 999, message: '' };
  };
  speaker._reloadAccount = async () => undefined;

  const realNow = Date.now;
  let now = realNow();
  try {
    Date.now = () => now;
    await silence(async () => {
      for (let i = 0; i < 3; i++) {
        await speaker.getConversations({ limit: 1 });
      }
    });
    assert.equal(calls, 3);

    // 冷却 30 秒后，第一台探活仍然失败：只应跳过这一轮，
    // 不能把冷却前的 streak 直接继承过来、刚醒就再关 30 秒。
    now += 30_001;
    await silence(() => speaker.getConversations({ limit: 1 }));
    assert.equal(calls, 4);
    await silence(() => speaker.getConversations({ limit: 1 }));
    assert.equal(calls, 5, '冷却后的连续探活应真的发出请求');
  } finally {
    Date.now = realNow;
    MiNA.throttleStreakWindowMs = 8_000;
  }
});

test('同账号两台同时触发重登时，后一台等前一台的结果，不会提前写冷却', async () => {
  MiNA.resetThrottleState();
  resetAuthRefreshStateForTest();
  const userId = 'concurrent-relogin-user';
  setBudgetRate(userId, 0);
  // 预置「已经连续失败 3 次、跨度足够」的状态，让两台第一次 999 就同时升级到重登
  writeFileSync(
    throttleFile,
    JSON.stringify({
      [userId]: {
        streak: 3,
        streakSince: Date.now() - 60_000,
        cooldownUntil: 0,
        cooldownLevel: 0,
      },
    }),
  );

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let reloads = 0;
  setAuthRefreshLoaderForTest(async (config) => {
    reloads += 1;
    await gate;
    return { account: { serviceToken: 'token-new', userId: config.userId } };
  });

  const create = (did) => {
    const speaker = new MiNA({
      userId,
      did,
      serviceToken: 'token-1',
      device: { hardware: 'S12A', deviceId: `device-${did}`, name: did },
    });
    let calls = 0;
    speaker.requestConversations = async () => {
      calls += 1;
      return calls === 1 ? { code: 999, message: '' } : { code: 0, data: '{"records":[]}' };
    };
    return { speaker, calls: () => calls };
  };
  const a = create('客厅音箱');
  const b = create('卧室音箱');
  const pending = silence(() =>
    Promise.all([
      a.speaker.getConversations({ limit: 1 }),
      b.speaker.getConversations({ limit: 1 }),
    ]),
  );
  pending.catch(() => {});

  try {
    // 等两台都进入 999 分支：其中一台开始重登并卡在 gate，另一台在等它
    await sleep(30);
    release();
    const results = await pending;

    assert.deepEqual(results[0]?.records, [], '第一台重登后重试应成功');
    assert.deepEqual(results[1]?.records, [], '第二台等重登结束后重试也应成功');
    assert.equal(reloads, 1, '同一个账号只应真正登录一次');
    assert.equal(a.calls(), 2, '第一台：1 次 999 + 重登成功后的 1 次重试');
    assert.equal(b.calls(), 2, '第二台：1 次 999 + 重登成功后的 1 次重试');
  } finally {
    release();
    setAuthRefreshLoaderForTest();
    resetAuthRefreshStateForTest();
    MiNA.resetThrottleState();
  }
});
