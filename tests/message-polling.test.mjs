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
