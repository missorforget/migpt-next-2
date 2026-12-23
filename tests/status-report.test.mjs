import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatBriefStatusReport,
  formatRuntime,
  formatStatusReport,
  isStatusAbnormal,
  kStatusQuietIntervalMs,
  pickStatusReport,
} from '../packages/next/dist/status-report.js';

/**
 * 周期状态日志以前每 5 分钟必打一条完整行，长跑一天几百行；
 * 现在稳态降到每小时一条精简行，异常时才打完整行。
 */

function baseInput(overrides = {}) {
  return {
    minutes: 1190,
    accountCount: 1,
    rate: 100,
    ceiling: 100,
    measured: 81,
    intervalLabel: '约 1.4 秒',
    speakers: 2,
    coolingMs: 0,
    throttles: 0,
    adaptive: false,
    msgCount: 25,
    processingCount: 0,
    ...overrides,
  };
}

test('稳态 5 分钟内不重复打印，超过 1 小时才打精简行', () => {
  const input = baseInput();
  const t0 = 1_000_000;

  const early = pickStatusReport(input, { lastQuietAt: t0, now: t0 + 5 * 60_000 });
  assert.equal(early.kind, 'none', '稳态下每 5 分钟不应打印');

  const idle = pickStatusReport(input, {
    lastQuietAt: t0,
    now: t0 + kStatusQuietIntervalMs - 1000,
  });
  assert.equal(idle.kind, 'none', '未满 1 小时继续静默');

  const hourly = pickStatusReport(input, { lastQuietAt: t0, now: t0 + kStatusQuietIntervalMs });
  assert.equal(hourly.kind, 'brief', '满 1 小时打一条精简行');
  assert.equal(hourly.text, '📊 运行 19 小时 50 分 · 2 台 · 零异常 · 收到消息 25 条');
  assert.equal(hourly.text.includes('额度'), false, '精简行不再带额度细节');
});

test('有 999 或账号冷却时立即打完整状态行（不受 1 小时静默限制）', () => {
  const t0 = 1_000_000;
  const throttled = pickStatusReport(baseInput({ throttles: 3 }), {
    lastQuietAt: t0,
    now: t0 + 5 * 60_000,
  });
  assert.equal(throttled.kind, 'full');
  assert.match(throttled.text, /近 5 分钟 999 共 3 次/);
  assert.match(throttled.text, /额度 100\/100 次\/分钟（实测 81）/);

  const cooling = pickStatusReport(baseInput({ coolingMs: 12_000 }), {
    lastQuietAt: t0,
    now: t0 + 5 * 60_000,
  });
  assert.equal(cooling.kind, 'full');
  assert.match(cooling.text, /账号冷却中，还有 12 秒/);

  assert.equal(isStatusAbnormal({ coolingMs: 0, throttles: 0 }), false);
  assert.equal(isStatusAbnormal({ coolingMs: 0, throttles: 1 }), false, '偶发 1 次 999 属正常限流');
  assert.equal(isStatusAbnormal({ coolingMs: 0, throttles: 2 }), false);
  assert.equal(
    isStatusAbnormal({ coolingMs: 0, throttles: 3 }),
    true,
    '近 5 分钟 999 达到 3 次才算异常',
  );
  assert.equal(isStatusAbnormal({ coolingMs: 1, throttles: 0 }), true);

  // 单次 999 不应触发完整状态行，也不打破稳态静默
  const singleThrottle = pickStatusReport(baseInput({ throttles: 1 }), {
    lastQuietAt: t0,
    now: t0 + 5 * 60_000,
  });
  assert.equal(singleThrottle.kind, 'none', '偶发 1 次 999 不单独打完整行');
});

test('运行时长长跑时按小时显示，短时仍按分钟显示', () => {
  assert.equal(formatRuntime(1), '1 分钟');
  assert.equal(formatRuntime(59), '59 分钟');
  assert.equal(formatRuntime(60), '1 小时');
  assert.equal(formatRuntime(1190), '19 小时 50 分');
});

test('完整状态行保留原有异常信息与正在回答台数', () => {
  const text = formatStatusReport(
    baseInput({ throttles: 2, adaptive: true, processingCount: 1, accountCount: 2 }),
  );
  assert.match(
    text,
    /^📊 运行 19 小时 50 分 · 2 个账号独立额度 · 额度 100\/100 次\/分钟（实测 81）/,
  );
  assert.match(text, /2 个账号共 2 台，首个账号每台 约 1.4 秒轮询/);
  assert.match(text, /近 5 分钟 999 共 2 次（额度会自动适配）/);
  assert.match(text, /正在回答 1 台/);
  assert.equal(
    formatBriefStatusReport(baseInput({ minutes: 30 })),
    '📊 运行 30 分钟 · 2 台 · 零异常 · 收到消息 25 条',
  );
});
