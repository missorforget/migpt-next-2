import assert from 'node:assert/strict';
import test from 'node:test';

import {
  acquireProbeSlot,
  configureBudget,
  getProbeStats,
  resetBudgets,
} from '../packages/miot/dist/utils/budget.js';
import {
  createTtsStatusProbe,
  createTtsWaiter,
  readProbeAnswer,
  waitForTtsPlayback,
} from '../packages/next/dist/tts-status.js';

function createClock() {
  let time = 0;
  const waits = [];
  return {
    now: () => time,
    wait: async (ms) => {
      waits.push(ms);
      time += ms;
    },
    waits,
  };
}

function probeOf(source, statuses) {
  let index = 0;
  return {
    source,
    isPlaying: async () => statuses[Math.min(index++, statuses.length - 1)],
  };
}

test('看到 playing 后再变成停止，按真实结束时间放行', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(probeOf('mina', [true, true, false]), 10_000, {
    checkAfterMs: 3000,
    checkIntervalMs: 1000,
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.waitedMs, 5000, '3 秒后连续看到 2 次 playing，第 5 秒停止');
  assert.equal(result.sawPlaying, true);
  assert.equal(result.source, 'mina');
  assert.equal(result.timedOut, false);
  assert.deepEqual(clock.waits, [3000, 1000, 1000]);
});

test('TTS 启动较慢：先 idle 再 playing，也不会提前放行', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(probeOf('mina', [false, false, true, false]), 10_000, {
    checkAfterMs: 3000,
    checkIntervalMs: 1000,
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.sawPlaying, true);
  assert.equal(result.waitedMs, 6000);
});

test('状态接口连续失败时退回估算等待，不会无限轮询', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(
    probeOf('mina', [undefined, undefined, undefined]),
    10_000,
    {
      checkAfterMs: 3000,
      checkIntervalMs: 1000,
      now: clock.now,
      wait: clock.wait,
    },
  );

  assert.equal(result.waitedMs, 10_000);
  assert.equal(result.sawPlaying, false);
  assert.equal(result.timedOut, false);
  assert.deepEqual(clock.waits, [3000, 1000, 1000, 5000]);
});

test('状态一直是 playing 时有等待上限，不会把音箱永久占住', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(probeOf('mina', [true]), 2000, {
    checkAfterMs: 2000,
    checkIntervalMs: 1000,
    maxWaitMs: 5000,
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.waitedMs, 5000);
  assert.equal(result.sawPlaying, true);
  assert.equal(result.timedOut, true);
});

test('没有状态探针时按估算等待', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(undefined, 4000, {
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.waitedMs, 4000);
  assert.equal(result.source, 'estimate');
  assert.deepEqual(clock.waits, [4000]);
});

test('playingCommand 优先用 MIoT 属性，并能关闭状态回读', async () => {
  resetBudgets();
  const values = [1, 0, undefined];
  let index = 0;
  const device = {
    capability: { playingCommand: [3, 1, 1] },
    MiOT: {
      getProperty: async () => values[Math.min(index++, values.length - 1)],
    },
  };

  const probe = createTtsStatusProbe(device);
  assert.equal(probe.source, 'miot');
  assert.equal(await probe.isPlaying(), true);
  assert.equal(await probe.isPlaying(), false);
  assert.equal(await probe.isPlaying(), undefined);

  assert.equal(createTtsStatusProbe({ ...device, config: { ttsStatusCheck: false } }), undefined);
});

test('未配置 playingCommand 时优先用 MiNA 播放状态', async () => {
  resetBudgets();
  const statuses = [{ status: 'playing' }, { status: 'idle' }, undefined];
  let index = 0;
  const probe = createTtsStatusProbe({
    capability: {},
    MiNA: {
      getStatus: async () => statuses[Math.min(index++, statuses.length - 1)],
    },
  });

  assert.equal(probe.source, 'mina');
  assert.equal(await probe.isPlaying(), true);
  assert.equal(await probe.isPlaying(), false);
  assert.equal(await probe.isPlaying(), undefined);
});

test('探针预算用光时不再发状态查询，返回 denied', async () => {
  resetBudgets();
  let calls = 0;
  const probe = createTtsStatusProbe({
    capability: {},
    MiNA: {
      getStatus: async () => {
        calls += 1;
        return { status: 'playing' };
      },
    },
  });

  // 探针预算 35 次/分钟、突发容量 6：前 6 次真查，之后被拦下
  let allowed = 0;
  while (true) {
    const answer = await probe.isPlaying();
    if (answer === true) {
      allowed += 1;
      continue;
    }
    // 必须明确告诉调用方「是预算挡的」，不能和「接口查不到」混成同一个值
    assert.deepEqual(answer, { denied: true }, '预算用光后应返回 denied');
    break;
  }
  assert.equal(allowed, 6, '突发容量应为 6 次');
  assert.equal(calls, 6, '超预算的查询不能真的发出去');
  assert.deepEqual(await probe.isPlaying(), { denied: true });
  assert.equal(calls, 6, '拦下之后依旧不能发请求');
});

test('探针预算和轮询额度互相独立', async () => {
  resetBudgets();
  // 主预算建一个很小的桶（1 次/分钟）——如果探针共用它，这里立刻就没号了
  const { setBudgetRate } = await import('../packages/miot/dist/utils/budget.js');
  setBudgetRate('main', 1);
  while (acquireProbeSlot()) {
    // 把探针预算取光
  }
  assert.equal(acquireProbeSlot(), false, '探针预算耗尽');

  setBudgetRate('main', 1);
  const { acquireBudgetSlot } = await import('../packages/miot/dist/utils/budget.js');
  assert.equal(await acquireBudgetSlot('main', 0), true, '主预算不受探针影响');
  assert.equal(await acquireBudgetSlot('main', 0), false, '主预算是自己的 1 次/分钟');
});

test('短块不做状态回读，直接按估算等待', async () => {
  const clock = createClock();
  let probes = 0;
  const result = await waitForTtsPlayback(
    {
      source: 'mina',
      isPlaying: async () => {
        probes += 1;
        return true;
      },
    },
    4000,
    { now: clock.now, wait: clock.wait },
  );

  assert.equal(result.source, 'estimate');
  assert.equal(probes, 0, '短块不该花探针预算');
  assert.deepEqual(clock.waits, [4000]);
});

test('实际语速快于估算时，不会空等到完整估算时间', async () => {
  const clock = createClock();
  const probe = {
    source: 'mina',
    // 800ms 启动，5 秒念完；10 秒的估算明显偏长
    isPlaying: async () => {
      const at = clock.now();
      return at >= 500 && at < 5000;
    },
  };

  const result = await waitForTtsPlayback(probe, 10_000, {
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.sawPlaying, true, '1.5 秒的早期确认应该看到 playing');
  assert.equal(result.waitedMs, 7000, '应贴着真实结束时间放行，而不是等到 10 秒');
  assert.ok(result.waitedMs < 10_000);
});

test('TTS 启动慢于早期确认时，也不会误判为已结束', async () => {
  const clock = createClock();
  const probe = {
    source: 'mina',
    // 4 秒才开始播，11 秒结束：早期确认和 3 秒重试都会看到 idle
    isPlaying: async () => {
      const at = clock.now();
      return at >= 4000 && at < 11_000;
    },
  };

  const result = await waitForTtsPlayback(probe, 10_000, {
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.sawPlaying, true);
  assert.equal(result.waitedMs, 11_000, '看到 playing 后应等到真正停止');
  assert.equal(result.timedOut, false);
});

test('探针预算按账号隔离，一个账号用光不影响另一个', () => {
  resetBudgets();
  while (acquireProbeSlot('uid:a')) {
    // 取光账号 A 的探针预算
  }
  assert.equal(acquireProbeSlot('uid:a'), false, '账号 A 已用光');
  assert.equal(acquireProbeSlot('uid:b'), true, '账号 B 仍有自己的预算');
  assert.equal(acquireProbeSlot(), true, '无账号信息的全局桶也独立');
});

test('configureBudget 不会把探针预算抬到轮询额度', () => {
  resetBudgets();
  // 先让探针桶真正建出来，才能验证 configureBudget 会跳过它
  assert.equal(getProbeStats().rate, 35);
  configureBudget({ maxRate: 100 });
  assert.equal(getProbeStats().rate, 35, '探针预算固定 35 次/分钟');

  // 用光突发容量后仍然按 35 次/分钟拦下，而不是跟着 maxRate=100 放开
  while (acquireProbeSlot()) {
    // 取光全局探针预算
  }
  assert.equal(acquireProbeSlot(), false);
  assert.equal(getProbeStats().rate, 35);
});

test('探针预算用光时不再白等 3 秒，按估算放行', async () => {
  const clock = createClock();
  // 1.5 秒确认到 playing，之后预算见底，再也查不到
  const probe = {
    source: 'mina',
    isPlaying: async () => (clock.now() < 2000 ? true : { denied: true }),
  };

  const result = await waitForTtsPlayback(probe, 10_000, {
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.sawPlaying, true);
  // 预算原因只留一个查询间隔（800ms），不是 3 秒
  assert.equal(result.waitedMs, 10_800, '预算用光不该多等 3 秒');
  assert.ok(result.waitedMs < 12_000, '不能退化成 fallback + 3000');
});

test('接口真的查不到时仍保留 3 秒余量，避免截断尾音', async () => {
  const clock = createClock();
  // 1.5 秒看到 playing，随后接口一直报错（不是预算问题）
  const probe = {
    source: 'mina',
    isPlaying: async () => (clock.now() < 2000 ? true : undefined),
  };

  const result = await waitForTtsPlayback(probe, 10_000, {
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.sawPlaying, true);
  assert.equal(result.waitedMs, 13_000, '接口不可用才需要 3 秒余量');
  assert.equal(result.timedOut, true);
});

test('接口查不到时的 3 秒余量不会越过 maxWaitMs 上限', async () => {
  const clock = createClock();
  const probe = {
    source: 'mina',
    isPlaying: async () => (clock.now() < 2000 ? true : undefined),
  };

  const result = await waitForTtsPlayback(probe, 10_000, {
    now: clock.now,
    wait: clock.wait,
    maxWaitMs: 11_000,
  });

  assert.equal(result.waitedMs, 11_000, 'target 应被 maxWaitMs 截断，不能冲到 13000');
});

test('探针返回非布尔值（null / 数字）时按查不到处理，不会漏进 playing 判断', () => {
  for (const value of [null, 0, 1, 'playing']) {
    const reading = readProbeAnswer(value);
    assert.equal(reading.playing, undefined, `${String(value)} 应视为查不到`);
    assert.equal(reading.denied, false);
  }
  assert.equal(readProbeAnswer({ denied: true }).denied, true);
  assert.equal(readProbeAnswer({ playing: true }).playing, true);
});

test('hardMaxWaitMs 能把状态回读的等待截在整段播报的剩余预算内', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(probeOf('mina', [true]), 5000, {
    checkAfterMs: 3000,
    checkIntervalMs: 1000,
    maxWaitMs: 5000,
    hardMaxWaitMs: 1500,
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.waitedMs, 1500, '探针一直报 playing 也不能超过墙钟上限');
  assert.equal(result.timedOut, true);
  assert.equal(result.sawPlaying, false, '截断前还没到查询点，不应假装看到过 playing');
  assert.deepEqual(clock.waits, [1500]);
});

test('hardMaxWaitMs 对没有探针的估算等待同样生效，且可小于 fallbackMs', async () => {
  const clock = createClock();
  const result = await waitForTtsPlayback(undefined, 4000, {
    hardMaxWaitMs: 1000,
    now: clock.now,
    wait: clock.wait,
  });

  assert.equal(result.waitedMs, 1000);
  assert.equal(result.timedOut, true);
  assert.equal(result.source, 'estimate');
  assert.deepEqual(clock.waits, [1000]);
});

test('剩余预算为 0 时立即放行，不再调探针也不睡满估算时长', async () => {
  const device = {
    did: '音箱（测试）',
    capability: { playingCommand: [2, 1, 1] },
    config: { ttsStatusCheck: true },
    MiOT: { getProperty: async () => 1 },
  };
  const waiter = createTtsWaiter(device, '音箱（测试）');
  assert.equal(typeof waiter, 'function');

  const startedAt = Date.now();
  const waited = await waiter('这是一块很长的文本', 8000, 0, 0, 0);
  const elapsed = Date.now() - startedAt;

  assert.equal(waited, 0, 'remainingMs=0 应当作为墙钟上限传进 waitForTtsPlayback');
  assert.ok(elapsed < 500, `应立即返回，实际耗时 ${elapsed}ms`);
});

test('取消信号触发后立即结束等待，不再继续查询播放状态', async () => {
  const controller = new AbortController();
  let probes = 0;
  const probe = {
    source: 'mina',
    isPlaying: async () => {
      probes++;
      return true;
    },
  };
  setTimeout(() => controller.abort(), 20);
  const startedAt = Date.now();
  const result = await waitForTtsPlayback(probe, 8000, {
    checkAfterMs: 500,
    checkIntervalMs: 500,
    maxWaitMs: 600,
    signal: controller.signal,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 300, `取消后应立刻返回，实际耗时 ${elapsed}ms`);
  assert.equal(result.timedOut, true);
  assert.equal(probes, 0, '取消后不应再发起状态查询');
});
