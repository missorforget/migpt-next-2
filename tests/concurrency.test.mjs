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

test('stop() 会取消排队中的 AI 请求，不会排进下一次会话', async () => {
  const originalChat = ChatBot.chat;
  const originalConfig = MiGPT.config;
  const originalStatus = MiGPT.status;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  ChatBot.chat = async (msg) => {
    calls.push(msg.text);
    if (msg.text === '第一个') {
      await gate;
    }
    return `答：${msg.text}`;
  };

  try {
    MiGPT.config = { ...originalConfig, llmConcurrency: 1 };
    const first = MiGPT.askAI({ id: 'q1', sender: 'user', text: '第一个', timestamp: 1 });
    await sleep(10);
    const second = MiGPT.askAI({ id: 'q2', sender: 'user', text: '第二个', timestamp: 1 });
    // 立即挂上处理函数，避免 stop() 放行排队任务时触发 unhandled rejection
    const secondOutcome = second.then(
      () => 'resolved',
      (error) => error,
    );
    await sleep(10);
    assert.deepEqual(calls, ['第一个'], '上限为 1 时第二个请求应在排队');

    await MiGPT.stop();
    const outcome = await secondOutcome;
    assert.ok(outcome instanceof Error, '排队中的请求应当被拒绝');
    assert.match(outcome.message, /服务已停止，取消排队的 AI 请求/);
    assert.equal(calls.length, 1, '被取消的排队请求不应调用 LLM');
    assert.equal(MiGPT.runningAICount, 0, '停服后名额计数应清零');

    release();
    assert.equal((await first).text, '答：第一个');
  } finally {
    release?.();
    ChatBot.chat = originalChat;
    MiGPT.config = originalConfig;
    MiGPT.status = originalStatus;
  }
});

test('stop() 后立刻重新 start() 不会残留上一代的轮询循环', async () => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const { MiMessage: Message } = await import('../packages/next/dist/message.js');

  const original = {
    init: Service.init,
    devices: Service.devices,
    fetch: Message.fetchNextMessageFor,
    failures: Message.failureCountFor,
    lastError: Message.lastErrorFor,
    busy: Message.busyCountFor,
    noteFailure: Message.noteFailure,
    config: MiGPT.config,
    status: MiGPT.status,
  };
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  let calls = 0;
  let first;
  let second;
  try {
    Service.init = async () => {
      Service.devices = [{ did: '音箱A', config: { heartbeat: 500 } }];
    };
    Service.devices = [];
    Message.fetchNextMessageFor = async () => {
      calls += 1;
      return undefined;
    };
    Message.failureCountFor = () => 0;
    Message.lastErrorFor = () => undefined;
    Message.busyCountFor = () => 0;
    Message.noteFailure = () => {};

    first = MiGPT.start({});
    first.catch(() => {});
    // 让第一代循环完成一次拉取、进入 ~500ms 的退避 sleep
    await sleep(20);
    await MiGPT.stop();

    second = MiGPT.start({});
    second.catch(() => {});
    // 两代叠加时旧循环会在 ~500ms / ~1000ms 各多拉一次（共 6 次左右）
    await sleep(1100);
    const observed = calls;
    await MiGPT.stop();
    await Promise.race([first.catch(() => {}), sleep(500)]);
    await Promise.race([second.catch(() => {}), sleep(500)]);

    assert.ok(
      observed <= 4,
      `只有新一代循环在拉取（首次 1 次 + 1100ms 内约 3 次），实际 ${observed} 次，疑似旧循环没退出`,
    );
  } finally {
    Service.init = original.init;
    Service.devices = original.devices;
    Message.fetchNextMessageFor = original.fetch;
    Message.failureCountFor = original.failures;
    Message.lastErrorFor = original.lastError;
    Message.busyCountFor = original.busy;
    Message.noteFailure = original.noteFailure;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
});

test('同数量重新初始化后，设备索引按 version 失效并返回新实例', async () => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const originalDevices = Service.devices;
  const originalVersion = Service.version;
  try {
    const oldDevice = { did: '音箱A', name: '客厅音箱', MiNA: { account: { userId: 'u1' } } };
    Service.devices = [oldDevice];
    Service.version = 10;
    assert.equal(Service.getDevice('客厅音箱'), oldDevice);

    // 模拟 init()：同一个数组原地清空再 push 同数量设备，数组引用和长度都不变
    const newDevice = { did: '音箱A', name: '客厅音箱', MiNA: { account: { userId: 'u2' } } };
    Service.devices.length = 0;
    Service.devices.push(newDevice);
    Service.version = 11;

    assert.equal(Service.getDevice('客厅音箱'), newDevice, '版本变化后不能返回上一轮的旧实例');
    assert.equal(Service.accountKeyOf('音箱A'), 'u2');
  } finally {
    Service.devices = originalDevices;
    Service.version = originalVersion;
  }
});

test('stop() 后旧代循环迟到的消息不会再处理', async () => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const { MiMessage: Message } = await import('../packages/next/dist/message.js');
  const original = {
    init: Service.init,
    devices: Service.devices,
    fetch: Message.fetchNextMessageFor,
    failures: Message.failureCountFor,
    lastError: Message.lastErrorFor,
    busy: Message.busyCountFor,
    noteFailure: Message.noteFailure,
    onMessage: MiGPT.onMessage,
    config: MiGPT.config,
    status: MiGPT.status,
  };
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const processed = [];
  let fetchCalls = 0;
  let first;
  let second;
  try {
    Service.init = async () => {
      Service.devices = [{ did: '音箱A', config: { heartbeat: 500 } }];
    };
    Service.devices = [];
    Message.fetchNextMessageFor = async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        await gate;
        return {
          id: 'late',
          sender: 'user',
          text: '迟到的消息',
          timestamp: 1,
          metadata: { did: '音箱A' },
        };
      }
      return undefined;
    };
    Message.failureCountFor = () => 0;
    Message.lastErrorFor = () => undefined;
    Message.busyCountFor = () => 0;
    Message.noteFailure = () => {};
    MiGPT.onMessage = async (msg) => {
      processed.push(msg.id);
    };

    first = MiGPT.start({});
    first.catch(() => {});
    await sleep(20); // 第一代卡在 fetchNextMessageFor
    await MiGPT.stop();
    second = MiGPT.start({});
    second.catch(() => {});
    await sleep(20); // 第二代已启动并进入自己的循环
    release(); // 旧代的 fetch 此时才带着消息返回
    await sleep(60);
    await MiGPT.stop();
    await Promise.race([first.catch(() => {}), sleep(500)]);
    await Promise.race([second.catch(() => {}), sleep(500)]);

    assert.deepEqual(processed, [], '旧代迟到的消息必须丢弃，不能触发 onMessage/播报');
  } finally {
    release?.();
    Service.init = original.init;
    Service.devices = original.devices;
    Message.fetchNextMessageFor = original.fetch;
    Message.failureCountFor = original.failures;
    Message.lastErrorFor = original.lastError;
    Message.busyCountFor = original.busy;
    Message.noteFailure = original.noteFailure;
    MiGPT.onMessage = original.onMessage;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
});

test('stop() 会取消正在处理中的消息并释放处理锁', async () => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const { MiMessage: Message } = await import('../packages/next/dist/message.js');
  const original = {
    init: Service.init,
    devices: Service.devices,
    fetch: Message.fetchNextMessageFor,
    failures: Message.failureCountFor,
    lastError: Message.lastErrorFor,
    busy: Message.busyCountFor,
    noteFailure: Message.noteFailure,
    onMessage: MiGPT.onMessage,
    config: MiGPT.config,
    status: MiGPT.status,
  };
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  let captured;
  let fetchCalls = 0;
  let first;
  try {
    Service.init = async () => {
      Service.devices = [{ did: '音箱A', config: { heartbeat: 500 } }];
    };
    Service.devices = [];
    Message.fetchNextMessageFor = async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return {
          id: 'in-flight',
          sender: 'user',
          text: '处理中的消息',
          timestamp: 1,
          metadata: { did: '音箱A' },
        };
      }
      return undefined;
    };
    Message.failureCountFor = () => 0;
    Message.lastErrorFor = () => undefined;
    Message.busyCountFor = () => 0;
    Message.noteFailure = () => {};
    MiGPT.onMessage = async (msg) => {
      const signal = MiGPT.getProcessSignal(msg);
      captured = signal;
      await new Promise((resolve) => {
        if (signal?.aborted) {
          resolve();
        } else {
          signal?.addEventListener('abort', resolve, { once: true });
        }
      });
    };

    first = MiGPT.start({});
    first.catch(() => {});
    await sleep(20);
    assert.ok(captured, '处理中的消息应能拿到取消信号');
    assert.equal(captured.aborted, false);
    assert.equal(MiGPT.processingCount, 1);

    await MiGPT.stop();
    await sleep(20);
    assert.equal(captured.aborted, true, 'stop() 应触发正在处理消息的取消信号');
    assert.equal(MiGPT.processingCount, 0, '取消后应释放处理锁');
    await Promise.race([first.catch(() => {}), sleep(500)]);
  } finally {
    Service.init = original.init;
    Service.devices = original.devices;
    Message.fetchNextMessageFor = original.fetch;
    Message.failureCountFor = original.failures;
    Message.lastErrorFor = original.lastError;
    Message.busyCountFor = original.busy;
    Message.noteFailure = original.noteFailure;
    MiGPT.onMessage = original.onMessage;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
});

test('stop() 会中止在途 LLM 请求，askAI 返回空回答且不残留并发计数', async () => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const { MiMessage: Message } = await import('../packages/next/dist/message.js');
  const original = {
    init: Service.init,
    devices: Service.devices,
    fetch: Message.fetchNextMessageFor,
    failures: Message.failureCountFor,
    lastError: Message.lastErrorFor,
    busy: Message.busyCountFor,
    noteFailure: Message.noteFailure,
    onMessage: MiGPT.onMessage,
    config: MiGPT.config,
    status: MiGPT.status,
    chat: ChatBot.chat,
  };
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  const llmSignals = [];
  const replies = [];
  let fetchCalls = 0;
  let first;
  try {
    Service.init = async () => {
      Service.devices = [{ did: '音箱A', config: { heartbeat: 500 } }];
    };
    Service.devices = [];
    Message.fetchNextMessageFor = async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return {
          id: 'llm-in-flight',
          sender: 'user',
          text: '在途的大模型问题',
          timestamp: 1,
          metadata: { did: '音箱A' },
        };
      }
      return undefined;
    };
    Message.failureCountFor = () => 0;
    Message.lastErrorFor = () => undefined;
    Message.busyCountFor = () => 0;
    Message.noteFailure = () => {};
    ChatBot.chat = async (_msg, options) => {
      const signal = options?.signal;
      llmSignals.push(signal);
      await new Promise((resolve) => {
        if (signal?.aborted) {
          resolve();
        } else {
          signal?.addEventListener('abort', resolve, { once: true });
        }
      });
      return '';
    };
    MiGPT.onMessage = async (msg) => {
      replies.push(await MiGPT.askAI(msg, { stream: false }));
    };

    first = MiGPT.start({});
    first.catch(() => {});
    await sleep(20);
    assert.equal(llmSignals.length, 1, '应已进入 LLM 请求');
    assert.equal(llmSignals[0]?.aborted, false);

    await MiGPT.stop();
    await sleep(20);
    assert.equal(llmSignals[0]?.aborted, true, 'stop() 应中止在途 LLM 请求');
    assert.deepEqual(replies, [{ text: '' }], '被中止的请求应返回空回答，不触发错误话术');
    assert.equal(MiGPT.runningAICount, 0, '停服后并发计数应清零');
    await Promise.race([first.catch(() => {}), sleep(500)]);
  } finally {
    Service.init = original.init;
    Service.devices = original.devices;
    Message.fetchNextMessageFor = original.fetch;
    Message.failureCountFor = original.failures;
    Message.lastErrorFor = original.lastError;
    Message.busyCountFor = original.busy;
    Message.noteFailure = original.noteFailure;
    MiGPT.onMessage = original.onMessage;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
    ChatBot.chat = original.chat;
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
});

test('单条消息超过兜底超时后触发取消信号，旧任务不再占锁', async (t) => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const { MiMessage: Message } = await import('../packages/next/dist/message.js');
  const original = {
    init: Service.init,
    devices: Service.devices,
    fetch: Message.fetchNextMessageFor,
    failures: Message.failureCountFor,
    lastError: Message.lastErrorFor,
    busy: Message.busyCountFor,
    noteFailure: Message.noteFailure,
    onMessage: MiGPT.onMessage,
    config: MiGPT.config,
    status: MiGPT.status,
  };
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let captured;
  let abortedBySignal = false;
  let fetchCalls = 0;
  let first;
  try {
    Service.init = async () => {
      Service.devices = [{ did: '音箱A', config: { heartbeat: 500 } }];
    };
    Service.devices = [];
    Message.fetchNextMessageFor = async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return {
          id: 'hung',
          sender: 'user',
          text: '卡住的消息',
          timestamp: 1,
          metadata: { did: '音箱A' },
        };
      }
      return undefined;
    };
    Message.failureCountFor = () => 0;
    Message.lastErrorFor = () => undefined;
    Message.busyCountFor = () => 0;
    Message.noteFailure = () => {};
    MiGPT.onMessage = async (msg) => {
      const signal = MiGPT.getProcessSignal(msg);
      captured = signal;
      await new Promise((resolve) => {
        if (signal?.aborted) {
          abortedBySignal = true;
          resolve();
        } else {
          signal?.addEventListener(
            'abort',
            () => {
              abortedBySignal = true;
              resolve();
            },
            { once: true },
          );
        }
      });
    };

    first = MiGPT.start({});
    first.catch(() => {});
    await flush();
    await flush();
    assert.ok(captured, '消息应已进入处理');
    assert.equal(captured.aborted, false);
    assert.equal(MiGPT.processingCount, 1);

    // 还没到兜底超时：不取消
    t.mock.timers.tick(240_000 - 1);
    await flush();
    assert.equal(captured.aborted, false);

    t.mock.timers.tick(1);
    await flush();
    await flush();
    assert.equal(captured.aborted, true, '超过兜底超时后应触发取消信号');
    assert.equal(abortedBySignal, true);
    assert.equal(MiGPT.processingCount, 0, '取消后应释放处理锁');

    await MiGPT.stop();
    await first.catch(() => {});
  } finally {
    Service.init = original.init;
    Service.devices = original.devices;
    Message.fetchNextMessageFor = original.fetch;
    Message.failureCountFor = original.failures;
    Message.lastErrorFor = original.lastError;
    Message.busyCountFor = original.busy;
    Message.noteFailure = original.noteFailure;
    MiGPT.onMessage = original.onMessage;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
});

test('解析失败只计数告警，不会触发重连（避免每 3 轮重新登录的死循环）', async () => {
  const { MiService: Service } = await import('../packages/next/dist/service.js');
  const { MiMessage: Message } = await import('../packages/next/dist/message.js');
  const original = {
    init: Service.init,
    devices: Service.devices,
    reconnect: Service.reconnect,
    fetch: Message.fetchNextMessageFor,
    failures: Message.failureCountFor,
    lastError: Message.lastErrorFor,
    busy: Message.busyCountFor,
    noteFailure: Message.noteFailure,
    reset: Message.reset,
    onMessage: MiGPT.onMessage,
    config: MiGPT.config,
    status: MiGPT.status,
  };
  const { log, warn, error } = console;
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};

  let reconnectCalls = 0;
  let fetchCalls = 0;
  let first;
  try {
    Service.init = async () => {
      Service.devices = [{ did: '音箱A', config: { heartbeat: 500 } }];
    };
    Service.devices = [];
    Service.reconnect = async () => {
      reconnectCalls += 1;
      return true;
    };
    Message.fetchNextMessageFor = async () => {
      fetchCalls += 1;
      return undefined;
    };
    Message.failureCountFor = () => 5;
    Message.lastErrorFor = () => ({
      kind: 'parse',
      code: 'parse',
      message: '对话记录格式异常（records 不是有效数组）',
      at: Date.now(),
    });
    Message.busyCountFor = () => 0;
    Message.noteFailure = () => {};
    Message.reset = () => {};
    MiGPT.onMessage = async () => {};

    first = MiGPT.start({});
    first.catch(() => {});
    // 轮询间隔最小 500ms，等够两轮以上
    await sleep(1300);
    await MiGPT.stop();
    await Promise.race([first.catch(() => {}), sleep(500)]);
  } finally {
    Service.init = original.init;
    Service.devices = original.devices;
    Service.reconnect = original.reconnect;
    Message.fetchNextMessageFor = original.fetch;
    Message.failureCountFor = original.failures;
    Message.lastErrorFor = original.lastError;
    Message.busyCountFor = original.busy;
    Message.noteFailure = original.noteFailure;
    Message.reset = original.reset;
    MiGPT.onMessage = original.onMessage;
    MiGPT.config = original.config;
    MiGPT.status = original.status;
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
  assert.ok(fetchCalls >= 2, `轮询应至少进行 2 轮，实际 ${fetchCalls} 次`);
  assert.equal(reconnectCalls, 0, '解析失败不能触发重新登录 / 重连');
});
