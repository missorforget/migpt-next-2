import assert from 'node:assert/strict';
import test from 'node:test';

import { createTtsStatusProbe, waitForTtsPlayback } from '../packages/next/dist/tts-status.js';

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
