/**
 * 轮询节奏仿真（用真实的 budget 令牌桶，不连小米接口）
 *
 * 目的：在改配置之前先算出「3 台到底多久轮询一次、账号实际发多少请求、
 * 用户说完话平均等多久」，而不是上线跑一小时再靠肉眼数 📊。
 *
 * 复刻的是 packages/next/src/index.ts#runPollingLoop 的决策顺序：
 *   1. 用 hasBudgetSlot() 看桶里还有没有令牌 —— 有就按 heartbeat（快档）
 *   2. 没有就退回 getBudgetPacingMs()（慢档，= 60/rate×台数×1.05）
 *   3. 到点后再 acquireBudgetSlot() 真正扣令牌（扣不到就是白跑一轮）
 *
 * 用法：
 *   MIGPT_MAX_RATE=60 node tools/sim-poll.mjs --idle=0 --minutes=60
 *   node tools/sim-poll.mjs --rate=60 --idle=4000 --minutes=60   # rate 也可命令行给
 */

import {
  acquireBudgetSlot,
  configureBudget,
  getBudgetPacingMs,
  getBudgetTokens,
} from '../packages/miot/dist/utils/budget.js';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : fallback;
};

const minutes = arg('minutes', 60);
const idleCap = arg('idle', 0);
const speakerCount = arg('speakers', 3);
// 命令行优先、环境变量兜底（之前只读 env，于是 `--rate=300` 纯粹是打印用，
// 真正跑的仍是模块默认 60 —— 参数写了不生效，最坑的那种）
const rate = arg('rate', Number(process.env.MIGPT_MAX_RATE) || 60);
// 必须显式注入：budget 模块在 import 时就已经按 env/默认值定好额度了
configureBudget({ maxRate: rate, adaptive: false });

/** 与 index.ts 的 #heartbeatOf 保持一致：3 台 → min(2000, 1000+2×400) = 1800ms */
const heartbeat = Math.min(2000, 1000 + (speakerCount - 1) * 400);
const KEY = 'sim-user';
const base = Date.now();

const speakers = Array.from({ length: speakerCount }, (_, i) => ({
  name: `音箱${String.fromCharCode(65 + i)}`,
  // 三台独立循环跑一段时间后，相位会自然摊开（启动错开 + 网络耗时不同）。
  // 这里直接按「均匀分布在额度窗口内」初始化，避免三台同相位抢令牌——
  // 同相位是启动瞬间的极端情况，不代表稳态。
  next: (i * getBudgetPacingMs(KEY, speakerCount)) / speakerCount,
  sentAt: [],
  lastAt: null,
  gaps: [],
}));

/** 用户说话的随机时刻：3 分钟后开始，每 2~4 分钟一次 */
const talks = [];
{
  let t = 3 * 60_000;
  let i = 0;
  while (t < minutes * 60_000) {
    talks.push({ at: t, sp: speakers[i % speakerCount] });
    t += (2 + Math.random() * 2) * 60_000;
    i += 1;
  }
}

const until = minutes * 60_000;
/** 稳态快档间隔：有 idleCap 时会被它放大到 max(idleCap, heartbeat) */
const effectiveHeartbeat = idleCap > 0 ? Math.max(idleCap, heartbeat) : heartbeat;
/** 额度间隔恒定（rate 固定、不触发冷却），循环外算一次即可 */
const pacing = getBudgetPacingMs(KEY, speakerCount);
let requests = 0;
let sleeps = 0;
const gapAll = [];
/** 前 N 秒的三台时间线（--trace=30 时输出，用来肉眼对比谁在什么时候醒） */
const traceUntil = arg('trace', 0) * 1000;
const trace = [];

// 取不到令牌时 budget 会打 ⏳，仿真跑几万轮会刷屏，这里临时静音
const realWarn = console.warn;
console.warn = () => {};

// 事件驱动地推进虚拟时钟：每次让「最早醒来」的那台音箱跑一轮
while (true) {
  speakers.sort((a, b) => a.next - b.next);
  const sp = speakers[0];
  if (sp.next > until) {
    break;
  }
  const t = sp.next;
  const now = base + t;

  // 决策（和 runPollingLoop 一样：先看余额再决定这一轮等多久）
  const hasSlot = getBudgetTokens(KEY, now) >= 2;

  // 到点后才真正发请求、扣令牌
  const ok = await acquireBudgetSlot(KEY, 0, now);
  if (ok && traceUntil > 0 && t <= traceUntil) {
    trace.push({ t, name: sp.name, lane: hasSlot ? '快' : '慢' });
  }
  if (ok) {
    requests += 1;
    sp.sentAt.push(t);
    if (sp.lastAt !== null) {
      const gap = t - sp.lastAt;
      sp.gaps.push(gap);
      gapAll.push(gap);
    }
    sp.lastAt = t;
  } else {
    sleeps += 1;
  }

  // 有余额 → 快档（心跳，受 idleCap 限制）；没余额 → 慢档（额度间隔）
  const target = hasSlot ? effectiveHeartbeat : Math.max(effectiveHeartbeat, pacing);
  sp.next = t + target * (0.9 + Math.random() * 0.2); // ±10% 抖动
}

console.warn = realWarn;

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

// 响应延迟：假设用户在 talks[i].at 说话，该台下一次成功请求才算拿到消息
const latencies = talks.map(({ at, sp }) => {
  const hit = sp.sentAt.find((x) => x >= at);
  return hit === undefined ? 0 : hit - at;
});

const out = {
  rate,
  idleCap,
  speakers: speakerCount,
  heartbeat,
  pacing,
  minutes,
  requests,
  measuredRate: Math.round((requests / minutes) * 10) / 10,
  sleeps,
  avgGap: gapAll.length ? Math.round(gapAll.reduce((a, b) => a + b, 0) / gapAll.length) : 0,
  p50Gap: pct(gapAll, 0.5),
  p90Gap: pct(gapAll, 0.9),
  p50Latency: pct(latencies, 0.5),
  p90Latency: pct(latencies, 0.9),
  perSpeaker: speakers.map((s) => ({
    name: s.name,
    requests: s.sentAt.length,
    avgGap: s.gaps.length ? Math.round(s.gaps.reduce((a, b) => a + b, 0) / s.gaps.length) : 0,
  })),
};

if (argv.includes('--json')) {
  console.log(JSON.stringify(out));
} else {
  const s = (ms) => `${(ms / 1000).toFixed(2)}s`;
  console.log(
    `rate=${rate}/min idle=${idleCap || '关闭'} 台数=${speakerCount} → ` +
      `账号实测 ${out.measuredRate} 次/分钟，每台平均间隔 ${s(out.avgGap)}（P90 ${s(out.p90Gap)}），` +
      `说话到被听见 P50 ${s(out.p50Latency)} / P90 ${s(out.p90Latency)}，白跑 ${sleeps} 轮`,
  );
  console.log(
    `   每台：${out.perSpeaker.map((x) => `${x.name} ${x.requests} 次 / 平均 ${s(x.avgGap)}`).join('，')}`,
  );
  if (trace.length) {
    console.log('   前几秒三台轮询时间线：');
    for (const row of trace) {
      console.log(
        `     +${(row.t / 1000).toFixed(2)}s  ${row.name}  ${row.lane === '快' ? '快档（心跳）' : '慢档（额度）'}`,
      );
    }
  }
}
