import assert from 'node:assert/strict';
import test from 'node:test';

import * as MessageModule from '../packages/next/dist/message.js';

const answeredRecord = (requestId, time, query, text) => ({
  requestId,
  time,
  query,
  answers: [{ type: 'TTS', tts: { text } }],
});

const pendingRecord = (requestId, time, query) => ({
  requestId,
  time,
  query,
  answers: [],
});

function createConversationSource(responses) {
  let index = 0;
  return async () => responses[Math.min(index++, responses.length - 1)];
}

test('fast-polls a new pending conversation until its native answer appears', async () => {
  const MiMessageManager = MessageModule.MiMessageManager;
  assert.equal(typeof MiMessageManager, 'function');

  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  const answered = answeredRecord('new', 2, '新问题', '被你问住了');
  const sleeps = [];
  const manager = new MiMessageManager({
    getConversations: createConversationSource([
      { records: [oldRecord] },
      { records: [pending, oldRecord] },
      { records: [pending, oldRecord] },
      { records: [answered, oldRecord] },
    ]),
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    pendingPollInterval: 100,
    pendingPollTimeout: 500,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  const message = await manager.fetchNextMessage();

  assert.equal(message.id, 'new');
  assert.equal(message.text, '新问题');
  assert.deepEqual(message.metadata, {
    xiaoAIAnswer: '被你问住了',
    xiaoAIAnswerType: 'TTS',
  });
  // 递增间隔：0.1s → 0.3s，第二次探测就拿到了回答
  assert.deepEqual(sleeps, [100, 300]);
});

test('does not consume a pending conversation when fast polling times out', async () => {
  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  const answered = answeredRecord('new', 2, '新问题', '稍后出现的答案');
  let ready = false;
  let calls = 0;
  const sleeps = [];
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => {
      calls += 1;
      return calls === 1
        ? { records: [oldRecord] }
        : { records: [ready ? answered : pending, oldRecord] };
    },
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);
  // 递增间隔 0.1s → 期望 0.3s，但只剩 0.1s 就到期：最后一睡只睡到超时为止
  assert.deepEqual(sleeps, [100, 100]);

  ready = true;
  const message = await manager.fetchNextMessage();
  assert.equal(message.id, 'new');
  assert.equal(message.metadata.xiaoAIAnswer, '稍后出现的答案');
});

test('caps native-answer probes per round and never sleeps past the timeout', async () => {
  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  let calls = 0;
  let phase = 0;
  const sleeps = [];
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => {
      calls += 1;
      // 首轮只给旧消息，好让游标停在 old 上；之后才出现 pending，触发等回答
      return { records: phase === 0 ? [oldRecord] : [pending, oldRecord] };
    },
    sleep: async (milliseconds) => sleeps.push(milliseconds),
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  phase = 1;
  calls = 0;
  sleeps.length = 0;
  assert.equal(await manager.fetchNextMessage(), undefined);

  // 首拉 1 次 + 探测 3 次（默认 400 / 1200 / 1200），累计 2800ms 不超过 3000ms。
  // 以前按整段间隔睡会变成 4 次探测、4000ms——多烧一次请求还多等 1 秒。
  assert.equal(calls, 4, `一轮最多 1 次首拉 + 3 次探测，实际 ${calls} 次`);
  assert.deepEqual(sleeps, [400, 1200, 1200]);
  const waited = sleeps.reduce((sum, ms) => sum + ms, 0);
  assert.ok(waited <= 3000, `等待不能超过配置的 3 秒超时，实际 ${waited}ms`);
});

test('畸形记录（缺 answers / query 不是字符串 / 无时间戳）不会卡死游标', async () => {
  // 小米偶尔会返回这类记录：未应答消息没有 answers、query 可能缺失。
  // 以前 e.answers[0] 会抛异常 → 整页解析失败 → 这台音箱再也不推进游标。
  const broken = { requestId: 'bad', time: 5, query: 123 };
  const noTime = {
    requestId: 'notime',
    answers: [{ type: 'TTS', tts: { text: 'x' } }],
    query: '无时间',
  };
  const ok = {
    requestId: 'ok',
    time: 1,
    query: '旧问题',
    answers: [{ type: 'TTS', tts: { text: '旧答案' } }],
  };
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => ({ records: [broken, noTime, ok] }),
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  // 不抛异常是底线；第一轮建立游标，后面能正常继续
  await manager.fetchNextMessage();
  const next = await manager.fetchNextMessage();
  if (next) {
    assert.equal(typeof next.text, 'string', 'text 必须是字符串，不能是 undefined/数字');
    assert.equal(typeof next.timestamp, 'number');
  }
});

test('records 是对象 / 含 null 时不抛异常，并计入失败次数触发健康检查', async () => {
  // 现场：`records: {}` 会在 `.filter` 处抛 “filter is not a function”，
  // `records: [null]` 会在 `e.answers` 处抛；外层只打一行 ❌、不累计失败，
  // 这台音箱就永远停在当前页，再也拉不到新消息。
  for (const records of [{}, [null], { records: '不是数组' }]) {
    const manager = new MessageModule.MiMessageManager({
      getConversations: async () => ({ records }),
      sleep: async () => {},
      pendingPollInterval: 100,
      pendingPollTimeout: 200,
    });

    assert.equal(await manager.fetchNextMessage(), undefined, '不应抛异常');
    assert.equal(manager.failureCountFor(), 1, '格式异常要计入失败次数，不能静默吞掉');
    assert.equal(manager.lastErrorFor()?.code, 'parse');
  }
});

test('数组里的坏记录只跳过本身，好记录仍能正常解析', async () => {
  const old = answeredRecord('old', 1, '旧问题', '旧答案');
  const next = answeredRecord('new', 2, '正常问题', '正常答案');
  let index = 0;
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => ({
      records: index++ === 0 ? [null, undefined, 42, old] : [next, null, old],
    }),
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  // 第一轮建立游标（filterAnswer=false）
  await manager.fetchNextMessage();
  const message = await manager.fetchNextMessage();
  assert.equal(message?.id, 'new');
  assert.equal(message?.text, '正常问题');
});

test('records 缺失 / null 属于正常的空对话，不误报失败', async () => {
  for (const records of [undefined, null]) {
    const manager = new MessageModule.MiMessageManager({
      getConversations: async () => ({ records }),
      sleep: async () => {},
      pendingPollInterval: 100,
      pendingPollTimeout: 200,
    });
    assert.equal(await manager.fetchNextMessage(), undefined);
    assert.equal(manager.failureCountFor(), 0, '空对话不是格式错误');
  }
});

test('启动阶段 999 后第一次成功拉取不会把新消息当历史吞掉', async () => {
  const now = Date.now();
  const old = answeredRecord('old', now - 60_000, '启动前的问题', '旧答案');
  const fresh = answeredRecord('fresh', now + 1_000, '启动后才说的话', '新答案');
  let calls = 0;

  const manager = new MessageModule.MiMessageManager({
    sources: [
      {
        did: '音箱A',
        getConversations: async ({ limit } = {}) => {
          calls++;
          // 启动第一次请求遇到限流，没有建立游标
          if (calls === 1) {
            return undefined;
          }
          // 恢复后：新消息和一条启动前历史一起返回
          return { records: limit === 1 ? [fresh] : [fresh, old] };
        },
      },
    ],
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessageFor('音箱A'), undefined);
  const message = await manager.fetchNextMessageFor('音箱A');

  assert.equal(message?.id, 'fresh', '启动阶段的新消息不能被当成历史游标吞掉');
  assert.equal(message?.metadata?.did, '音箱A');
});

test('对话记录按时间倒序整理后再推进游标，乱序页面不会漏消息', async () => {
  const old = answeredRecord('old', 1, '旧问题', '旧答案');
  const latest = answeredRecord('latest', 10, '最新问题', '最新答案');
  let calls = 0;

  const manager = new MessageModule.MiMessageManager({
    getConversations: async ({ limit } = {}) => {
      calls++;
      if (calls === 1) {
        return { records: [old] };
      }
      // 故意把最新消息放在数组末尾：上游接口理论上新→旧，但异常页不能卡死。
      return { records: limit === 1 ? [old] : [old, latest] };
    },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  const message = await manager.fetchNextMessage();
  assert.equal(message?.id, 'latest');
});

test('时间戳是数字字符串时仍能解析并推进游标', async () => {
  const old = { ...answeredRecord('old', 1, '旧问题', '旧答案'), time: '1' };
  const fresh = { ...answeredRecord('fresh', 2, '新问题', '新答案'), time: '2' };
  let calls = 0;

  const manager = new MessageModule.MiMessageManager({
    getConversations: async ({ limit } = {}) => {
      calls++;
      return { records: calls === 1 ? [old] : limit === 1 ? [fresh] : [fresh, old] };
    },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  const message = await manager.fetchNextMessage();

  assert.equal(message?.id, 'fresh');
  assert.equal(message?.text, '新问题');
  assert.equal(message?.timestamp, 2);
});

test('整页记录都没有有效时间戳时计入失败，不再静默 0 条', async () => {
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => ({
      records: [
        { requestId: 'bad-time', time: 'not-a-number', query: '问题一', answers: [] },
        { requestId: 'no-time', query: '问题二', answers: [] },
      ],
    }),
    sleep: async () => {},
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(manager.failureCountFor(), 1, '整页无时间戳应计入失败');
  assert.match(manager.lastErrorFor()?.message ?? '', /时间戳/);
});

test('等不到原生回答时按上限放行，按「小爱已本地处理」交给 onMessage', async () => {
  // 设备本地指令（停止 / 切歌 / 定闹钟…）不写回答，必然等不到。
  // 不能无限等（游标会被永久钉住），也不能放弃后转交外接 LLM——放行时
  // 没有 xiaoAIAnswer，onMessage 会视为已本地处理、不接话。
  // 上限是 2 轮（以前 4 轮）：每轮 1 次首拉 + 2 次探测（100ms 超时 200ms）。
  const old = answeredRecord('old', 1, '旧问题', '旧答案');
  const stop = pendingRecord('stop', 2, '停止');
  let calls = 0;
  const sleeps = [];
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));

  try {
    const manager = new MessageModule.MiMessageManager({
      getConversations: async () => {
        calls++;
        return { records: calls === 1 ? [old] : [stop, old] };
      },
      sleep: async (milliseconds) => sleeps.push(milliseconds),
      pendingPollInterval: 100,
      pendingPollTimeout: 200,
    });

    assert.equal(await manager.fetchNextMessage(), undefined, '第 1 次只建立游标');
    assert.equal(await manager.fetchNextMessage(), undefined, '第 1 轮还没到上限，先不放行');
    const message = await manager.fetchNextMessage();

    assert.equal(message?.id, 'stop');
    assert.equal(message?.metadata?.xiaoAIAnswer, undefined, '等不到就没有原生回答');
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(calls, 7, '建立游标 1 次 + 2 轮 ×（首拉 1 + 探测 2），到了上限必须放行');
  assert.equal(sleeps.length, 4, '两轮各探测两次后放弃');
  assert.deepEqual(
    warned,
    [],
    '按上限放行是本地指令的正常路径，不应再打 ⚠️ 告警（说明交给 onMessage 的 ⏳ 行）',
  );
});

test('启动时「启动后」的消息超过 2 条判定为时钟偏差，只建游标不重播', async () => {
  // 本机时钟慢 N 秒时，启动前 N 秒的历史会被算成「启动后才到达」，
  // 现场见过一次重播 6 条旧问题：音箱把几分钟前的对话又答了一遍。
  const now = Date.now();
  const records = [1, 2, 3, 4, 5, 6].map((i) =>
    answeredRecord(`m${i}`, now + i * 1000, `旧问题${i}`, `旧答案${i}`),
  );
  let calls = 0;
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));

  try {
    const manager = new MessageModule.MiMessageManager({
      sources: [
        {
          did: '音箱A',
          getConversations: async () => {
            calls++;
            return { records };
          },
        },
      ],
      sleep: async () => {},
      pendingPollInterval: 100,
      pendingPollTimeout: 200,
    });

    assert.equal(
      await manager.fetchNextMessageFor('音箱A'),
      undefined,
      '6 条历史问题不能当成启动积压重播一遍',
    );
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(calls, 2, '第 1 次判定、第 2 次数条数，判定成立后不该进入补答流程');
  assert.match(warned.join('\n'), /时钟偏差/);
});

test('启动时只有 1 条「启动后」的消息仍然照常补答', async () => {
  const now = Date.now();
  const old = answeredRecord('old', now - 60_000, '启动前的问题', '旧答案');
  const fresh = answeredRecord('fresh', now + 1_000, '刚说完就重启', '新答案');

  const manager = new MessageModule.MiMessageManager({
    sources: [
      {
        did: '音箱A',
        getConversations: async () => ({ records: [fresh, old] }),
      },
    ],
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  const message = await manager.fetchNextMessageFor('音箱A');
  assert.equal(message?.id, 'fresh', '正常的启动补答不能被上限误杀');
});

test('积压分页不会漏掉「无原生回答」和「TTS+Audio 双 answer」的记录', async () => {
  // 旧实现曾默认开启答案过滤：没有原生回答（设备指令 / 等超时放行）或
  // TTS+Audio 双 answer 的记录会被整条滤掉，游标直接越过它们——恢复后少答
  // 一条，日志里毫无痕迹。现在所有链路（首拉 / 等待 / 翻页）都不再过滤。
  const old = answeredRecord('m1', 10, '旧问题', '旧答案');
  const noAnswer = pendingRecord('m2', 20, '没回答的问题');
  const dualAnswer = {
    requestId: 'm25',
    time: 25,
    query: '带音乐的问题',
    answers: [
      { type: 'TTS', tts: { text: '这是回答' } },
      { type: 'Audio', audio: {} },
    ],
  };
  const third = answeredRecord('m3', 30, '问题3', '答案3');
  const fourth = answeredRecord('m4', 40, '问题4', '答案4');

  const pageCalls = [];
  const manager = new MessageModule.MiMessageManager({
    getConversations: async (options = {}) => {
      pageCalls.push({ ...options });
      if (options.limit === 1) {
        return { records: [old] };
      }
      if (options.limit === 2) {
        return { records: [fourth, third] };
      }
      if (options.timestamp === 30) {
        return { records: [third, dualAnswer, noAnswer, old] };
      }
      return { records: [] };
    },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined, '首次只建立游标');

  const texts = [];
  for (let i = 0; i < 4; i++) {
    const msg = await manager.fetchNextMessage();
    assert.ok(msg, `第 ${i + 1} 条积压消息不应丢失`);
    texts.push(msg.text);
  }

  assert.deepEqual(
    texts,
    ['没回答的问题', '带音乐的问题', '问题3', '问题4'],
    '积压消息必须按旧→新完整返回，不能跳过无回答 / 双 answer 的记录',
  );
  const paging = pageCalls.find((call) => call.timestamp === 30);
  assert.ok(paging, '应按时间戳翻页拉取积压消息');
  assert.equal(paging?.limit, 10, '翻页请求每页 10 条');
});

test('持续畸形响应时失败数会累计并标记为 parse，正常响应后清零', async () => {
  // 旧实现一拿到 truthy 响应就把 failures 清 0，畸形页再加 1：
  // 连轮都是 0 → 1，永远累计不起来，音箱会一直静默漏消息。
  // 现在还必须带 kind: 'parse'，让轮询循环认出「格式问题」而不是凭证失效——
  // 否则连续 3 次畸形就会触发一次完整重新登录，陷入每 5 秒重登的无限循环。
  let malformed = true;
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => (malformed ? { records: {} } : { records: [] }),
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(manager.failureCountFor(), 1, '第 1 次畸形响应');
  assert.equal(manager.lastErrorFor()?.kind, 'parse', '格式异常必须标记为 parse');
  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(manager.failureCountFor(), 2, '第 2 次畸形响应应在上一次基础上累计');
  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(manager.failureCountFor(), 3, '第 3 次达到普通失败阈值');
  assert.equal(manager.lastErrorFor()?.kind, 'parse');

  malformed = false;
  await manager.fetchNextMessage();
  assert.equal(manager.failureCountFor(), 0, '响应恢复正常后失败计数清零');
  assert.equal(manager.lastErrorFor(), undefined);
});

test('积压翻页遇到空页 / 请求失败时立刻停止，不再连打到最大页数', async () => {
  // 旧实现翻页返回 [] 时不区分「空页」与「请求失败」，会一路翻到 maxPage=3：
  // 一次网络抖动被放大成 3 次请求、3 次失败计数。
  const old = answeredRecord('m1', 10, '旧问题', '旧答案');
  const second = answeredRecord('m2', 20, '问题2', '答案2');
  const third = answeredRecord('m3', 30, '问题3', '答案3');
  const fourth = answeredRecord('m4', 40, '问题4', '答案4');
  const pageCalls = [];

  const manager = new MessageModule.MiMessageManager({
    getConversations: async (options = {}) => {
      pageCalls.push({ ...options });
      if (options.limit === 1) {
        return { records: [old] };
      }
      if (options.limit === 2) {
        return { records: [fourth, third] };
      }
      if (options.timestamp === 30) {
        // 翻页接口返回空页（或失败）：提前结束本轮翻页
        return { records: [] };
      }
      return { records: [second, old] };
    },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined, '首次只建立游标');
  const first = await manager.fetchNextMessage();
  assert.equal(first?.text, '问题3', '暂存消息仍要正常返回，不能因翻页结束而丢失');
  const timestampCalls = pageCalls.filter((call) => call.timestamp === 30);
  assert.equal(
    timestampCalls.length,
    1,
    `空页后不应继续翻页，实际翻了 ${timestampCalls.length} 页`,
  );
});

test('等待原生回答期间取消信号触发后立刻结束，不再继续探测', async () => {
  const old = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  let calls = 0;
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => {
      calls++;
      return { records: calls === 1 ? [old] : [pending, old] };
    },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 3000,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  calls = 0;
  const controller = new AbortController();
  let probeCalls = 0;
  const originalGet = manager._fetchHistoryMsgs.bind(manager);
  const timer = setTimeout(() => controller.abort(), 60);
  const startedAt = Date.now();
  try {
    manager._fetchHistoryMsgs = async (...args) => {
      probeCalls += 1;
      return originalGet(...args);
    };
    const msg = await manager.fetchNextMessageFor(undefined, controller.signal);
    assert.equal(msg, undefined, '取消后不推进游标、也不放行这条消息');
  } finally {
    clearTimeout(timer);
    manager._fetchHistoryMsgs = originalGet;
  }
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 500, `取消后应立刻返回，实际等待 ${elapsed}ms`);
  assert.equal(probeCalls, 1, `取消后不应再发探测请求，实际发了 ${probeCalls} 次`);
});
