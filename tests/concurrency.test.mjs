import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatBot } from '../packages/chat/dist/index.js';
import { MiGPT } from '../packages/next/dist/index.js';
import { MiMessageManager } from '../packages/next/dist/message.js';

/** 一条带小爱原生回答的记录（会被消息轮询正常识别为可处理消息） */
const answered = (requestId, time, query, text = '小爱回答') => ({
  requestId,
  time,
  query,
  answers: [{ type: 'TTS', tts: { text } }],
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 构造一个只用内存数据的 MiMessageManager（不依赖 MiService / 网络）
 */
function createManager(handlers) {
  const calls = [];
  const sources = Object.entries(handlers).map(([did, handler]) => ({
    did,
    getConversations: async (options) => {
      calls.push({ did, options });
      return handler(options, calls.filter((e) => e.did === did).length);
    },
  }));
  const manager = new MiMessageManager({
    sources,
    sleep: async () => {},
    pendingPollInterval: 10,
    pendingPollTimeout: 20,
  });
  return { manager, calls };
}

test('fetchNextMessageFor only polls the given speaker', async () => {
  const { manager, calls } = createManager({
    音箱A: () => ({ records: [answered('a1', 1, 'A 旧问题')] }),
    音箱B: () => ({ records: [answered('b1', 1, 'B 旧问题')] }),
  });

  // 首次调用只是建立游标
  assert.equal(await manager.fetchNextMessageFor('音箱A'), undefined);
  assert.deepEqual(
    calls.map((e) => e.did),
    ['音箱A'],
  );

  calls.length = 0;
  assert.equal(await manager.fetchNextMessageFor('音箱B'), undefined);
  assert.deepEqual(
    calls.map((e) => e.did),
    ['音箱B'],
  );
});

test('fetchNextMessageFor tags the message with its source did', async () => {
  let stage = 0;
  const { manager } = createManager({
    音箱A: () => {
      stage++;
      return stage === 1
        ? { records: [answered('a1', 1, 'A 旧问题')] }
        : { records: [answered('a2', 5, 'A 新问题'), answered('a1', 1, 'A 旧问题')] };
    },
  });

  assert.equal(await manager.fetchNextMessageFor('音箱A'), undefined);
  const msg = await manager.fetchNextMessageFor('音箱A');
  assert.equal(msg?.text, 'A 新问题');
  assert.equal(msg.metadata.did, '音箱A');
});

test('two speakers are polled concurrently instead of one after another', async () => {
  let started = 0;
  let releaseBarrier;
  const barrier = new Promise((resolve) => {
    releaseBarrier = resolve;
  });

  const makeHandler = () => {
    let phase = 0;
    return async () => {
      phase++;
      if (phase === 1) {
        return { records: [answered('old', 1, '旧问题')] };
      }
      // 第二阶段：只有两台音箱都在拉取时才会放行，
      // 如果轮询是串行的，第一台会永远卡在这里
      started++;
      if (started === 2) {
        releaseBarrier();
      }
      await barrier;
      return { records: [answered('old', 1, '旧问题')] };
    };
  };

  const { manager } = createManager({ 音箱A: makeHandler(), 音箱B: makeHandler() });

  await manager.fetchNextMessageFor('音箱A');
  await manager.fetchNextMessageFor('音箱B');

  const timeout = sleep(2000).then(() => {
    throw new Error('轮询被串行化了：第二台音箱在等第一台结束');
  });
  await Promise.race([
    Promise.all([manager.fetchNextMessageFor('音箱A'), manager.fetchNextMessageFor('音箱B')]),
    timeout,
  ]);
  assert.equal(started, 2);
});

test('failure count is tracked per speaker and can be reset individually', async () => {
  let aFail = true;
  const { manager } = createManager({
    音箱A: () => (aFail ? undefined : { records: [answered('a1', 1, 'A 问题')] }),
    音箱B: () => ({ records: [answered('b1', 1, 'B 问题')] }),
  });

  await manager.fetchNextMessageFor('音箱A');
  await manager.fetchNextMessageFor('音箱A');
  await manager.fetchNextMessageFor('音箱B');

  assert.equal(manager.failureCountFor('音箱A'), 2);
  assert.equal(manager.failureCountFor('音箱B'), 0);
  assert.equal(manager.failureCount, 2);

  manager.reset('音箱A');
  assert.equal(manager.failureCountFor('音箱A'), 0);

  aFail = false;
  await manager.fetchNextMessageFor('音箱B');
  assert.equal(manager.failureCountFor('音箱B'), 0);
});

test('AI requests are throttled by llmConcurrency without dropping any', async () => {
  const originalChat = ChatBot.chat;
  const originalConfig = MiGPT.config;

  let active = 0;
  let maxActive = 0;
  ChatBot.chat = async (msg) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(20);
    active--;
    return `答：${msg.text}`;
  };

  try {
    MiGPT.config = { ...originalConfig, llmConcurrency: 2 };
    assert.equal(MiGPT.aiConcurrency, 2);

    const texts = ['问题1', '问题2', '问题3', '问题4'];
    const replies = await Promise.all(
      texts.map((text) => MiGPT.askAI({ id: text, sender: 'user', text, timestamp: 1 })),
    );

    assert.deepEqual(
      replies.map((e) => e.text),
      texts.map((text) => `答：${text}`),
    );
    assert.equal(maxActive, 2, '同时进行的 AI 请求不应超过上限');
    assert.equal(MiGPT.runningAICount, 0, '全部完成后应释放所有名额');

    // 上限设为 1 时完全串行
    MiGPT.config = { ...originalConfig, llmConcurrency: 1 };
    maxActive = 0;
    await Promise.all(
      texts.map((text) => MiGPT.askAI({ id: text, sender: 'user', text, timestamp: 1 })),
    );
    assert.equal(maxActive, 1);
  } finally {
    ChatBot.chat = originalChat;
    MiGPT.config = originalConfig;
  }
});

test('start(): a slow reply on speaker A does not block speaker B', async () => {
  const { MiService } = await import('../packages/next/dist/service.js');
  const { MiMessage } = await import('../packages/next/dist/message.js');

  const original = {
    init: MiService.init,
    devices: MiService.devices,
    fetch: MiMessage.fetchNextMessageFor,
    failures: MiMessage.failureCountFor,
    reset: MiMessage.reset,
    onMessage: MiGPT.onMessage,
    config: MiGPT.config,
    status: MiGPT.status,
  };

  const events = [];

  try {
    MiService.init = async () => {
      MiService.devices = [
        { did: '音箱A', config: {} },
        { did: '音箱B', config: {} },
      ];
    };
    MiService.devices = [];

    const delivered = new Set();
    MiMessage.fetchNextMessageFor = async (did) => {
      if (delivered.has(did)) return undefined;
      delivered.add(did);
      return { id: did, sender: 'user', text: `来自 ${did}`, timestamp: 1, metadata: { did } };
    };
    MiMessage.failureCountFor = () => 0;
    MiMessage.reset = () => {};

    MiGPT.onMessage = async (msg) => {
      const did = msg.metadata.did;
      events.push(`${did}-start`);
      // A 模拟「逐句播放一条长回复」
      //
      // 这里必须明显长于多台启动的错开间隔（kStartupStaggerMs=300ms × 第 index 台）：
      // 第二台音箱（B）的循环本身就要先 sleep(300) 才开始，如果 A 的慢回复也是
      // 300ms，两者就是「两个 300ms 定时器赛跑」——机器一忙就可能反过来，
      // 断言随机变红（单独跑永远通过、整套跑偶尔失败，极难查）。
      if (did === '音箱A') {
        await sleep(900);
      }
      events.push(`${did}-end`);
      if (events.filter((e) => e.endsWith('-end')).length >= 2) {
        MiGPT.status = 'stopped';
      }
    };

    await MiGPT.start({});
  } finally {
    MiService.init = original.init;
    MiService.devices = original.devices;
    MiMessage.fetchNextMessageFor = original.fetch;
    MiMessage.failureCountFor = original.failures;
    MiMessage.reset = original.reset;
    MiGPT.onMessage = original.onMessage;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
  }

  const aEnd = events.indexOf('音箱A-end');
  const bEnd = events.indexOf('音箱B-end');
  assert.notEqual(aEnd, -1, 'A 音箱应完成处理');
  assert.notEqual(bEnd, -1, 'B 音箱应完成处理');
  assert.ok(
    bEnd < aEnd,
    `B 音箱应在 A 的慢回复结束前就完成处理（实际顺序：${events.join(' → ')}）`,
  );
});

test('reconnect keeps polling cursors so messages during reconnect are not lost', async () => {
  const { MiService } = await import('../packages/next/dist/service.js');
  const originalDevices = MiService.devices;
  const originalVersion = MiService.version;

  const recordsOf = (list) => async () => ({ records: list });
  const oldRecords = [answered('a1', 1, '旧问题')];
  const newRecords = [answered('a2', 5, '重连期间的新问题'), ...oldRecords];

  try {
    MiService.devices = [{ did: '音箱A', MiNA: { getConversations: recordsOf(oldRecords) } }];
    MiService.version = 1;

    const manager = new MiMessageManager({ sleep: async () => {}, pendingPollInterval: 10 });
    assert.equal(await manager.fetchNextMessageFor('音箱A'), undefined, '首次只建立游标');

    // 模拟重连：换了新的 MiNA 实例，版本号自增
    MiService.devices = [{ did: '音箱A', MiNA: { getConversations: recordsOf(newRecords) } }];
    MiService.version = 2;

    const msg = await manager.fetchNextMessageFor('音箱A');
    assert.equal(
      msg?.text,
      '重连期间的新问题',
      '重连后应沿用旧游标，把重连期间的新消息补上，而不是直接跳到最新',
    );
  } finally {
    MiService.devices = originalDevices;
    MiService.version = originalVersion;
  }
});
