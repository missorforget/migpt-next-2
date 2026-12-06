import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { MiGPTEngine } from '../packages/engine/dist/index.js';

test('supports a non-streaming AI reply for web-search requests', async () => {
  const originalChat = ChatBot.chat;
  const originalChatWithStream = ChatBot.chatWithStream;
  const calls = [];

  try {
    ChatBot.chat = async (message) => {
      calls.push(['chat', message.text]);
      return '联网回答';
    };
    ChatBot.chatWithStream = async (message) => {
      calls.push(['chatWithStream', message.text]);
      return { status: 'pending' };
    };

    const engine = new MiGPTEngine();
    const message = {
      id: 'web-search-message',
      sender: 'user',
      text: '今天黄金价格是多少',
      timestamp: 1,
    };

    const reply = await engine.askAI(message, { stream: false });

    assert.deepEqual(calls, [['chat', message.text]]);
    assert.deepEqual(reply, { text: '联网回答' });
  } finally {
    ChatBot.chat = originalChat;
    ChatBot.chatWithStream = originalChatWithStream;
  }
});

test('多音箱时，消息与回复日志都带来源音箱', async () => {
  class DummyEngine extends MiGPTEngine {
    speaker = {
      abortXiaoAI: async () => true,
      play: async () => true,
    };

    async askAI() {
      return { text: '好的' };
    }
  }

  const engine = new DummyEngine();
  engine.config = { callAIKeywords: [''] };
  engine.status = 'running';
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.map((item) => String(item)).join(' '));
  try {
    await engine.onMessage({
      id: 'did-message',
      sender: 'user',
      text: '现在几点啦',
      timestamp: 1,
      metadata: { did: '150795291' },
    });
  } finally {
    console.log = originalLog;
  }

  assert.ok(logs.includes('🔥 音箱（150795291） 现在几点啦'), '用户消息要带来源音箱');
  assert.ok(logs.includes('🔊 音箱（150795291） 好的'), '回复内容要带来源音箱');
});
