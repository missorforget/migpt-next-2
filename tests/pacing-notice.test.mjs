import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describePacingNotice } from '../packages/next/dist/index.js';

/**
 * 「到底什么在拖慢响应」这行提示的回归测试
 *
 * 这里出过一次真漏报：阈值写成 heartbeat × 1.5，而 5 台时额度换算出的间隔
 * 正好等于心跳的 1.5 倍（3.0s vs 2.0s），「严格大于」不成立，于是明明被额度
 * 压了一倍、还有轮次取号失败空转，启动却一句提示都没有。
 */

/** 按台数推心跳，和 index.ts 的 #heartbeatOf 一致：1→1000 / 2→1400 / 3→1800 / 4+→2000 */
const heartbeatOf = (count) => Math.min(2000, 1000 + (count - 1) * 400);

/** 按额度和台数推 pacing，和 budget 的 getBudgetPacingMs 一致（含 5% 余量） */
const pacingOf = (rate, count) => Math.ceil((60_000 / rate) * count * 1.05);

const notice = (count, rate, idleCap = 0) => {
  const heartbeat = heartbeatOf(count);
  const pacing = pacingOf(rate, count);
  return describePacingNotice({
    heartbeat,
    pacing,
    idleCap,
    effectiveHeartbeat: idleCap > 0 ? Math.max(idleCap, heartbeat) : heartbeat,
    count,
    rate,
  });
};

test('3 台 100 次/分钟：额度刚好够，不打扰用户', () => {
  // 1.8s 心跳 + 1.89s 额度间隔，差 5%，属于正常留余量
  assert.equal(notice(3, 100), undefined);
});

test('3 台 90 次/分钟：主动留余量，也不该刷提示', () => {
  assert.equal(notice(3, 90), undefined);
});

test('3 台 60 次/分钟：明确说出「想快就提到 100」', () => {
  const text = notice(3, 60);
  assert.ok(text, '应该给出提示');
  assert.match(text, /账号额度 60 次\/分钟/);
  assert.match(text, /maxRate 调到 100/);
});

test('5 台 100 次/分钟：额度不够必须说出来（曾经漏报）', () => {
  // 5 台心跳 2.0 秒，需要 150 次/分钟；额度只有 100 时每台被压到 3.0 秒
  const text = notice(5, 100);
  assert.ok(text, '5 台被额度压制时必须提示，而不是静默变慢');
  assert.match(text, /账号额度 100 次\/分钟/);
  assert.match(text, /需要 150 次\/分钟/);
  assert.match(text, /空转/);
});

test('静默上限才是瓶颈时，指向 idleHeartbeat 而不是 maxRate', () => {
  const text = notice(3, 100, 6000);
  assert.ok(text);
  assert.match(text, /idleHeartbeat=6000ms/);
  assert.match(text, /调大 maxRate 没用/);
});

test('单台跑满心跳：不需要提示', () => {
  assert.equal(notice(1, 100), undefined);
});
