/**
 * 多音箱会话隔离 + 历史裁剪
 *
 * 现场是 3 台音箱共用一个机器人：客厅问「现在几点」、卧室问「明天天气」，
 * 如果共用一份 history，两台的问题会互相串进对方的上下文，
 * 回答就会莫名其妙（甚至把另一台的问题当成当前对话的前文）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';

ChatBot.init({
  prompt: { system: '', user: '{msg}', assistant: '{msg}' },
  context: { vars: {}, historyMaxLength: 10 },
});

const userMsg = (id, did, text) => ({
  id,
  text,
  timestamp: Date.now(),
  sender: 'user',
  metadata: { did },
});

test('两台音箱的对话历史互不污染', () => {
  ChatBot.dispose();

  // A 先说一句
  ChatBot._getMessages(userMsg('a1', '音箱A', '客厅的问题'));
  // B 再说一句
  const bMessages = ChatBot._getMessages(userMsg('b1', '音箱B', '卧室的问题'));

  assert.equal(bMessages.length, 1, 'B 的上下文里只该有 B 自己那句话');
  assert.equal(bMessages[0].content, '卧室的问题');
  assert.ok(!bMessages.some((m) => m.content.includes('客厅')), 'B 的上下文里不能出现 A 的对话');

  // A 追问时仍然能看到自己的上一句，但看不到 B 的
  const aMessages = ChatBot._getMessages(userMsg('a2', '音箱A', '客厅的追问'));
  assert.equal(aMessages.length, 2);
  assert.ok(aMessages.some((m) => m.content === '客厅的问题'));
  assert.ok(!aMessages.some((m) => m.content.includes('卧室')));
});

test('没有 did 的老调用方仍然共用全局 history（行为不变）', () => {
  ChatBot.dispose();
  const first = ChatBot._getMessages({ id: 'x1', text: '第一句', timestamp: 1, sender: 'user' });
  const second = ChatBot._getMessages({ id: 'x2', text: '第二句', timestamp: 2, sender: 'user' });
  assert.equal(first.length, 1);
  assert.equal(second.length, 2, '单音箱场景下历史应该继续累积');
  assert.deepEqual(
    second.map((m) => m.content),
    ['第一句', '第二句'],
  );
});

test('historyMaxLength 调小后旧消息会被裁掉（等值判断会卡死）', () => {
  ChatBot.dispose();
  ChatBot.config = {
    ...ChatBot.config,
    context: { vars: {}, historyMaxLength: 10 },
  };
  for (let i = 0; i < 10; i++) {
    ChatBot._getMessages({ id: `h${i}`, text: `第${i}句`, timestamp: i, sender: 'user' });
  }
  assert.equal(ChatBot.history.length, 10);

  // 上限从 10 调到 4：旧实现用 `length === max` 判断，10 永远不等于 4，
  // 于是既不删也不加，历史会一直停在 10 条
  ChatBot.config = {
    ...ChatBot.config,
    context: { vars: {}, historyMaxLength: 4 },
  };
  ChatBot._getMessages({ id: 'h10', text: '第10句', timestamp: 10, sender: 'user' });
  assert.equal(ChatBot.history.length, 4, '应该裁剪到新的上限');
  assert.equal(ChatBot.history.at(-1).text, '第10句');
});

test('LLM 请求抛错时撤回刚写入的用户消息，不留无回答的残问', async () => {
  ChatBot.dispose();
  ChatBot.config = {
    ...ChatBot.config,
    prompt: { system: '', user: '{msg}', assistant: '{msg}' },
    context: { vars: {}, historyMaxLength: 10 },
  };
  const { OpenAI } = await import('../packages/openai/dist/index.js');
  const originalChat = OpenAI.chat;
  OpenAI.chat = async () => {
    throw new Error('boom');
  };
  try {
    await assert.rejects(
      ChatBot.chat({ id: 'fail-1', text: '会失败的问题', timestamp: Date.now(), sender: 'user' }),
      /boom/,
    );
    const messages = ChatBot._getMessages({
      id: 'next-1',
      text: '下一句',
      timestamp: Date.now(),
      sender: 'user',
    });
    assert.equal(messages.length, 1, '失败的那条提问应从历史中撤回，只保留当前这一句');
  } finally {
    OpenAI.chat = originalChat;
  }
});
