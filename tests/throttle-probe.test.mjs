import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MiNA } from '../packages/miot/dist/index.js';
import { setBudgetRate } from '../packages/miot/dist/utils/budget.js';
import { setStoreDir } from '../packages/miot/dist/utils/store.js';

/**
 * 限流熔断的「恢复期」行为
 *
 * 现场问题：3 台音箱连续 999 → 账号冷却 → 冷却一到期 3 台同时探活 → 又 999，
 * 于是永远走不出风控（日志里表现为「冷却→解除→再冷却」无限循环）。
 * 这里锁定两件事：
 * 1. 冷却结束后只允许**一台**先探活，其余音箱在这期间不发请求；
 * 2. 冷却是落盘的，容器重启不会清零后立刻三台打满。
 */

// 别写仓库根目录的 `.migpt-throttle.json`：整套测试是并行多进程，
// 和 throttle-cooldown.test.mjs 会同时读写同一个文件、互相覆盖（偶发失败）。
const storeDir = mkdtempSync(join(tmpdir(), 'migpt-throttle-probe-'));
setStoreDir(storeDir);
const throttleFile = join(storeDir, '.migpt-throttle.json');

function createSpeaker(userId, did) {
  return new MiNA({
    userId,
    did,
    serviceToken: 'token-1',
    device: { hardware: 'S12A', deviceId: `device-${did}`, name: did },
  });
}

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

const ok = { code: 0, data: '{"records":[]}' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('冷却到期后只允许一台音箱探活，其余音箱不发请求', async () => {
  MiNA.resetThrottleState();
  const userId = 'probe-lease-user';
  // 本文件只测「探活」，放开自适应预算，避免预算把探活请求挡掉
  setBudgetRate(userId, 0);

  // 模拟「上次运行留下、200ms 后到期」的冷却状态
  writeFileSync(
    throttleFile,
    JSON.stringify({ [userId]: { cooldownUntil: Date.now() + 200, cooldownLevel: 1, streak: 3 } }),
  );

  let callsA = 0;
  let callsB = 0;
  let callsC = 0;

  const a = createSpeaker(userId, '客厅音箱');
  a.requestConversations = async () => {
    callsA++;
    return ok;
  };

  const b = createSpeaker(userId, '卧室音箱');
  b.requestConversations = async () => {
    callsB++;
    // 探活请求故意慢一点，制造「正在探活」的窗口
    await sleep(150);
    return ok;
  };

  const c = createSpeaker(userId, '书房音箱');
  c.requestConversations = async () => {
    callsC++;
    return ok;
  };

  await silence(async () => {
    // 冷却还没到期：一台都不许发请求
    await a.getConversations({ limit: 1 });
    assert.equal(callsA, 0, '冷却期内不应发请求');

    await sleep(250);

    // B 先醒过来，拿到探活资格（请求挂起中）
    const pendingB = b.getConversations({ limit: 1 });
    await sleep(30);
    assert.equal(callsB, 1, '探活音箱应当发出请求');

    // C 在这期间不许跟着冲
    await c.getConversations({ limit: 1 });
    assert.equal(callsC, 0, '探活期间其他音箱不应发请求');
    assert.match(c.getLastError()?.message ?? '', /探活/);

    await pendingB;
    assert.equal(b.getLastError(), undefined, '探活成功应清空错误');
  });

  // 探活成功后，其余音箱恢复
  await silence(async () => {
    await c.getConversations({ limit: 1 });
    assert.equal(callsC, 1, '探活成功后其余音箱应恢复轮询');
  });

  rmSync(throttleFile, { force: true });
});

test('999 熔断状态会落盘，重启后继续冷却而不是立刻打满', async () => {
  MiNA.resetThrottleState();
  MiNA.throttleStreakWindowMs = 0;
  const userId = 'persist-cooldown-user';
  setBudgetRate(userId, 0);
  const speaker = createSpeaker(userId, '客厅音箱');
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

  assert.equal(calls, 3);
  assert.ok(existsSync(throttleFile), '冷却状态应当写入磁盘');

  const saved = JSON.parse(readFileSync(throttleFile, 'utf8'))[userId];
  assert.ok(saved.cooldownUntil > Date.now(), '落盘的冷却截止时间应当在未来');

  // 模拟「容器重启」：内存状态清空，但磁盘文件还在
  MiNA.resetThrottleState();
  writeFileSync(throttleFile, JSON.stringify({ [userId]: saved }));

  const restarted = createSpeaker(userId, '客厅音箱');
  let callsAfterRestart = 0;
  restarted.requestConversations = async () => {
    callsAfterRestart++;
    return ok;
  };
  await silence(() => restarted.getConversations({ limit: 1 }));

  assert.equal(callsAfterRestart, 0, '重启后应继续等冷却，不应立刻请求');
  assert.match(restarted.getLastError()?.message ?? '', /冷却/);

  rmSync(throttleFile, { force: true });
});
