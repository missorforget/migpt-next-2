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

test('releases a message that never gets a native answer instead of stalling the cursor', async () => {
  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  // 新消息永远停在 answers: []（音箱被静音 / 回答没写进记录）
  const pending = pendingRecord('new', 2, '新问题');

  const manager = new MessageModule.MiMessageManager({
    getConversations: async ({ limit } = {}) =>
      limit === 1 ? { records: [oldRecord] } : { records: [pending, oldRecord] },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  // 第一次只建立游标
  assert.equal(await manager.fetchNextMessage(), undefined);

  // 前几次都按「等原生回答」处理（游标不动，消息不丢）
  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);

  // 等够 4 轮后放行：没有 xiaoAIAnswer，交给外接 LLM，游标继续前进
  const message = await manager.fetchNextMessage();
  assert.equal(message?.id, 'new');
  assert.equal(message?.text, '新问题');
  assert.equal(message?.metadata?.xiaoAIAnswer, undefined);
});

test('requestId 缺失（id 每次都变）时仍然要在有限轮内放行', async () => {
  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  // 小米的对话记录不保证有 requestId；缺省时映射会用 randomUUID() 兜底，
  // 同一条消息每轮拿到的 id 都不一样。如果「放弃等待」只比 id，
  // tries 永远停在 1，这台音箱就会永久卡在这条消息上（重启才恢复）。
  const pending = { time: 2, query: '新问题', answers: [] };

  const manager = new MessageModule.MiMessageManager({
    getConversations: async ({ limit } = {}) =>
      limit === 1 ? { records: [oldRecord] } : { records: [pending, oldRecord] },
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 200,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);

  // 第 5 次必须放行（否则游标不动 = 永久哑巴）
  const message = await manager.fetchNextMessage();
  assert.equal(message?.text, '新问题');
  assert.equal(message?.metadata?.xiaoAIAnswer, undefined);
});

test('gives up waiting as soon as the request is skipped by the local budget', async () => {
  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  let calls = 0;
  const sleeps = [];
  let budgetError;

  const manager = new MessageModule.MiMessageManager({
    sources: [
      {
        did: '音箱A',
        getConversations: async () => {
          calls += 1;
          if (calls === 1) {
            return { records: [oldRecord] };
          }
          if (calls === 2) {
            return { records: [pending, oldRecord] };
          }
          // 之后额度用尽：请求根本没发出去（不是被小米限流）
          budgetError = { kind: 'budget', code: 999, message: '预算已用尽', at: Date.now() };
          return undefined;
        },
        getLastError: () => budgetError,
      },
    ],
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    pendingPollInterval: 100,
    pendingPollTimeout: 2000,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  assert.equal(await manager.fetchNextMessage(), undefined);

  // 2000ms 的等待窗口里只该醒一次：第一次被 budget 跳过就立刻收手，
  // 不要在接下来 1.9 秒里继续 400ms 一轮地空转
  assert.equal(sleeps.length, 1);
});

test('限流/预算跳过的等待不消耗放弃轮次，恢复后仍能等原生回答', async () => {
  const oldRecord = answeredRecord('old', 1, '旧问题', '旧答案');
  const pending = pendingRecord('new', 2, '新问题');
  const answered = answeredRecord('new', 2, '新问题', '小爱原生回答');
  let budgetExhausted = true;
  let waitingForAnswer = false;
  let budgetError;

  const manager = new MessageModule.MiMessageManager({
    sources: [
      {
        did: '音箱A',
        getConversations: async ({ limit } = {}) => {
          if (limit === 1) {
            return { records: [oldRecord] };
          }
          if (!budgetExhausted) {
            budgetError = undefined;
            return { records: [answered, oldRecord] };
          }
          // 每轮先拿到 pending，随后等待探测被本机预算跳过
          if (!waitingForAnswer) {
            waitingForAnswer = true;
            return { records: [pending, oldRecord] };
          }
          waitingForAnswer = false;
          budgetError = { kind: 'budget', code: 999, message: '预算已用尽', at: Date.now() };
          return undefined;
        },
        getLastError: () => budgetError,
      },
    ],
    sleep: async () => {},
    pendingPollInterval: 100,
    pendingPollTimeout: 500,
  });

  assert.equal(await manager.fetchNextMessage(), undefined);
  // 连续 4 轮都只是被限流/预算跳过，不能因此把 pending 当成「等不到回答」
  for (let i = 0; i < 4; i++) {
    assert.equal(await manager.fetchNextMessage(), undefined, `第 ${i + 1} 轮不应放行`);
  }

  budgetExhausted = false;
  const message = await manager.fetchNextMessage();
  assert.equal(message?.id, 'new');
  assert.equal(message?.metadata?.xiaoAIAnswer, '小爱原生回答');
});
