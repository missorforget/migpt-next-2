import assert from 'node:assert/strict';
import test from 'node:test';

import config from '../config.js';

function createEngine(calls, { abortResult = true } = {}) {
  return {
    config,
    speaker: {
      async abortXiaoAI() {
        calls.push(['abort']);
        return abortResult;
      },
    },
    MiOT: {
      async doAction(siid, aiid, text) {
        calls.push(['tts', siid, aiid, text]);
        return true;
      },
    },
    async askAI(receivedMessage, options) {
      calls.push(['askAI', receivedMessage.text, options]);
      return { text: '这是豆包返回的答案' };
    },
  };
}

test('enables model-directed web search', () => {
  assert.equal(config.openai.webSearch?.enabled, true);
  assert.equal(config.openai.webSearch?.strategy, 'hybrid');
});

test('uses the L05B MIoT text action for thinking and the AI answer', async () => {
  const calls = [];
  const message = {
    id: 'message-1',
    sender: 'user',
    text: '华为是一家什么样的公司',
    timestamp: 1,
    metadata: { xiaoAIAnswer: '这个问题我不知道', xiaoAIAnswerType: 'TTS' },
  };
  const engine = createEngine(calls);

  const reply = await config.onMessage(engine, message);

  assert.deepEqual(calls, [
    ['abort'],
    ['tts', 5, 3, '正在思考中'],
    ['askAI', message.text, { stream: false }],
    ['tts', 5, 3, '这是豆包返回的答案'],
  ]);
  assert.deepEqual(reply, { handled: true });
});

test('keeps a useful native XiaoAI answer without interrupting it', async () => {
  const calls = [];
  const message = {
    id: 'message-native',
    sender: 'user',
    text: '今天杭州天气怎么样',
    timestamp: 2,
    metadata: {
      xiaoAIAnswer: '今天杭州晴到多云，最高气温三十八度。',
      xiaoAIAnswerType: 'TTS',
    },
  };

  const reply = await config.onMessage(createEngine(calls), message);

  assert.deepEqual(calls, []);
  assert.deepEqual(reply, { handled: true });
});

test('uses the external LLM for explicit XiaoAI failure answers', async () => {
  const failures = [
    '这个我不知道',
    '抱歉，我暂时无法回答',
    '这个问题我回答不了',
    '我没听懂你说什么',
    '你可以换个问题',
    '被你问住了，看来要更努力学习了',
    '每个问题你都问住了，看来我要更努力学习了',
    '本设备暂不支持该功能，请前往手机小爱查询',
    '这个我暂时还回答不上诶，我要再学习学习',
    '这个问题把我难住了，我会继续努力的',
    '被难住了诶，看我还要再学习一下',
    '这个问题落到我的盲区了，我要加紧学习了',
    '这个问题难倒我了',
  ];

  for (const [index, xiaoAIAnswer] of failures.entries()) {
    const calls = [];
    const message = {
      id: `message-failure-${index}`,
      sender: 'user',
      text: '这是一个小爱不会的问题',
      timestamp: 3 + index,
      metadata: { xiaoAIAnswer, xiaoAIAnswerType: 'TTS' },
    };

    await config.onMessage(createEngine(calls), message);

    assert.deepEqual(calls, [
      ['abort'],
      ['tts', 5, 3, '正在思考中'],
      ['askAI', message.text, { stream: false }],
      ['tts', 5, 3, '这是豆包返回的答案'],
    ]);
  }
});

test('正常回答里出现「学习 / 盲区」不会被误判成小爱失败', async () => {
  const answers = [
    '学习一门语言需要长期坚持，多听多说多练。',
    '汽车盲区是指驾驶员视线看不到的区域，变道前要扭头确认。',
    '我们应该继续学习新知识，保持好奇心。',
    // 旧实现把裸的「需要」也当成失败话术：这两句会被误判成小爱认输
    '孩子需要再学习一下基础知识，别着急。',
    '你需要再学习吗？我可以帮你制定学习计划。',
  ];

  for (const [index, xiaoAIAnswer] of answers.entries()) {
    const calls = [];
    const reply = await config.onMessage(createEngine(calls), {
      id: `message-normal-answer-${index}`,
      sender: 'user',
      text: '这是正常问题',
      timestamp: 50 + index,
      metadata: { xiaoAIAnswer, xiaoAIAnswerType: 'TTS' },
    });

    assert.deepEqual(calls, [], `${xiaoAIAnswer} 是正常回答，不该转 LLM`);
    assert.deepEqual(reply, { handled: true });
  }
});

test('continues to the thinking prompt when native playback cannot be stopped', async () => {
  const calls = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await config.onMessage(createEngine(calls, { abortResult: false }), {
      id: 'message-stop-failed',
      sender: 'user',
      text: '小爱不会的问题',
      timestamp: 99,
      metadata: { xiaoAIAnswer: '被你问住了', xiaoAIAnswerType: 'TTS' },
    });
  } finally {
    console.warn = originalWarn;
  }

  assert.match(warnings[0], /未能确认已停止小爱原生播报/);
  assert.deepEqual(calls, [
    ['abort'],
    ['tts', 5, 3, '正在思考中'],
    ['askAI', '小爱不会的问题', { stream: false }],
    ['tts', 5, 3, '这是豆包返回的答案'],
  ]);
});

test('消息级日志带上来源音箱，不再只有 🔥 一行', async () => {
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.map((item) => String(item)).join(' '));
  try {
    // 1. 保留小爱原生回答
    await config.onMessage(createEngine([]), {
      id: 'did-native',
      sender: 'user',
      text: '今天天气怎么样',
      timestamp: 200,
      metadata: { did: '客厅音箱', xiaoAIAnswer: '今天晴', xiaoAIAnswerType: 'TTS' },
    });

    // 2. 小爱无法回答，切外接 LLM
    const calls = [];
    await config.onMessage(createEngine(calls), {
      id: 'did-failure',
      sender: 'user',
      text: '酒精是危险物品吗',
      timestamp: 201,
      metadata: { did: '卧室音箱', xiaoAIAnswer: '这个我不知道', xiaoAIAnswerType: 'TTS' },
    });

    // 3. 未匹配关键词，直接跳过
    const skipEngine = createEngine([]);
    skipEngine.config = { ...config, callAIKeywords: [] };
    await config.onMessage(skipEngine, {
      id: 'did-skip',
      sender: 'user',
      text: '现在几点啦',
      timestamp: 202,
      metadata: { did: '书房音箱' },
    });
  } finally {
    console.log = originalLog;
  }

  assert.ok(
    logs.includes('🔈 音箱（客厅音箱） 保留小爱原生回答：今天晴'),
    '保留原生回答要带来源音箱',
  );
  assert.ok(
    logs.includes('🤖 音箱（卧室音箱） 小爱无法回答，切换外接 LLM：这个我不知道'),
    '切外接 LLM 要带来源音箱',
  );
  assert.ok(logs.includes('🔊 音箱（卧室音箱） 这是豆包返回的答案'), '播报内容要带来源音箱');
  assert.ok(
    logs.includes('💤 音箱（书房音箱） 未匹配 callAIKeywords，跳过：现在几点啦'),
    '跳过消息也要带来源音箱',
  );
});

test('没有原生回答时视为小爱已本地处理：不打断、不播报、不调用 LLM', async () => {
  // 只处理「音箱原生处理不了的」= 只有小爱自己说了失败话术才接管。
  // 没有原生回答可能是停止 / 切歌 / 定闹钟 / 开关灯……不再靠词表去猜，
  // 一律不接话：不 abort（「继续」会被这一刀重新停掉）、不 TTS、不调 LLM。
  const texts = [
    '停止',
    '暂停',
    '继续',
    '下一首',
    '下一个',
    '继续播放',
    '停止播放音乐吧',
    '明天早上七点叫我起床',
    '把客厅的灯打开',
    '暂停是什么意思',
    '今天杭州天气怎么样',
    '',
  ];

  for (const [index, text] of texts.entries()) {
    const calls = [];
    const message = {
      id: `message-no-answer-${index}`,
      sender: 'user',
      text,
      timestamp: 300 + index,
    };

    const reply = await config.onMessage(createEngine(calls), message);

    assert.deepEqual(calls, [], `${text} 不应该触发 abort / TTS / askAI`);
    assert.deepEqual(reply, { handled: true });
  }
});

test('没有原生回答的日志带来源音箱，说明不接话', async () => {
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.map((item) => String(item)).join(' '));
  try {
    await config.onMessage(createEngine([]), {
      id: 'message-no-answer-did',
      sender: 'user',
      text: '下一个',
      timestamp: 600,
      metadata: { did: '客厅音箱' },
    });
  } finally {
    console.log = originalLog;
  }

  assert.ok(logs.includes('⏳ 音箱（客厅音箱） 没有原生回答，视为小爱已本地处理，不接话：下一个'));
});

test('消息处理被取消（超时/停服）后不再播报报错话术', async () => {
  const controller = new AbortController();
  const calls = [];
  const engine = {
    config,
    speaker: {
      async abortXiaoAI() {
        calls.push(['abort']);
        return true;
      },
    },
    MiOT: {
      async doAction(siid, aiid, text) {
        calls.push(['tts', siid, aiid, text]);
        return true;
      },
    },
    getProcessSignal: () => controller.signal,
    async askAI(_msg, options) {
      calls.push(['askAI', options]);
      // 模拟请求被取消后抛错
      controller.abort();
      throw new Error('服务已停止');
    },
  };

  const reply = await config.onMessage(engine, {
    id: 'message-cancelled',
    sender: 'user',
    text: '小爱不会的问题',
    timestamp: 700,
    metadata: { xiaoAIAnswer: '这个问题我不知道', xiaoAIAnswerType: 'TTS' },
  });

  assert.deepEqual(calls, [
    ['abort'],
    ['tts', 5, 3, '正在思考中'],
    ['askAI', { stream: false, signal: controller.signal }],
  ]);
  assert.deepEqual(reply, { handled: true });
});

test('askAI 返回后、播报前被取消时不再播报答案', async () => {
  const controller = new AbortController();
  const calls = [];
  const engine = {
    config,
    speaker: {
      async abortXiaoAI() {
        calls.push(['abort']);
        return true;
      },
    },
    MiOT: {
      async doAction(siid, aiid, text) {
        calls.push(['tts', siid, aiid, text]);
        return true;
      },
    },
    getProcessSignal: () => controller.signal,
    async askAI() {
      controller.abort();
      return { text: '这段答案不应该被念出来' };
    },
  };

  const reply = await config.onMessage(engine, {
    id: 'message-cancelled-before-speak',
    sender: 'user',
    text: '小爱不会的问题',
    timestamp: 701,
    metadata: { xiaoAIAnswer: '这个问题我不知道', xiaoAIAnswerType: 'TTS' },
  });

  assert.deepEqual(calls, [['abort'], ['tts', 5, 3, '正在思考中']]);
  assert.deepEqual(reply, { handled: true });
});
