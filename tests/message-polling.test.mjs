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

test('设备控制词不等原生回答：一轮就放行，不做探测', async () => {
  // 现场：每次说「停止」都要耗满 4 轮探测（约 12 次请求）才放行，
  // 那台音箱被卡住 5~6 秒，日志里还会先写「交给外接 LLM」再写「本地执行」。
  const old = answeredRecord('old', 1, '旧问题', '旧答案');
  const stop = pendingRecord('stop', 2, '停止');
  let calls = 0;
  const sleeps = [];
  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => {
      calls++;
      return { records: calls === 1 ? [old] : [stop, old] };
    },
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    pendingPollInterval: 100,
    pendingPollTimeout: 500,
    isDeviceControlText: (text) => text === '停止',
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  const message = await manager.fetchNextMessage();

  assert.equal(message?.id, 'stop');
  assert.equal(message?.metadata?.xiaoAIAnswer, undefined, '控制词本来就没有原生回答');
  assert.deepEqual(sleeps, [], '控制词不该进入「等原生回答」的探测循环');
  assert.equal(calls, 2, '建立游标 1 次 + 放行 1 次，不该有探测请求');
});

test('控制词判定函数抛异常时不拖垮轮询', async () => {
  const old = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  const answered = answeredRecord('new', 2, '新问题', '稍后才有的答案');
  let calls = 0;

  const manager = new MessageModule.MiMessageManager({
    getConversations: async () => {
      calls++;
      if (calls === 1) {
        return { records: [old] };
      }
      return { records: [calls > 2 ? answered : pending, old] };
    },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
    isDeviceControlText: () => {
      throw new Error('用户配置的判定函数写坏了');
    },
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  const message = await manager.fetchNextMessage();
  assert.equal(message?.id, 'new');
  assert.equal(
    message?.metadata?.xiaoAIAnswer,
    '稍后才有的答案',
    '判定函数抛错要当作「不是控制词」',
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
