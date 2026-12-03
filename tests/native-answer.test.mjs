import assert from 'node:assert/strict';
import test from 'node:test';

import * as NextModule from '../packages/next/dist/index.js';

test('extracts native TTS and LLM answers from Xiaomi conversation records', () => {
  const extractNativeAnswer = NextModule.extractNativeAnswer;
  assert.equal(typeof extractNativeAnswer, 'function');

  assert.deepEqual(
    extractNativeAnswer?.({ answers: [{ type: 'TTS', tts: { text: '  今天杭州晴天  ' } }] }),
    { text: '今天杭州晴天', type: 'TTS' },
  );
  assert.deepEqual(
    extractNativeAnswer?.({ answers: [{ type: 'LLM', llm: { text: '小爱的模型回答' } }] }),
    { text: '小爱的模型回答', type: 'LLM' },
  );
  assert.equal(extractNativeAnswer?.({ answers: [] }), undefined);
});

test('畸形记录不抛异常（answers 缺失/为 null、text 不是字符串）', () => {
  const extractNativeAnswer = NextModule.extractNativeAnswer;
  // 一条畸形记录只要抛异常，整页记录解析失败、游标永远推不动——那台音箱就哑了
  const cases = [
    {},
    { answers: null },
    { answers: [] },
    { answers: [{ type: 'TTS' }] },
    { answers: [{ type: 'TTS', tts: {} }] },
    { answers: [{ type: 'TTS', tts: null }] },
    { answers: [{ type: 'TTS', tts: { text: 123 } }] },
    { answers: [{ type: 'LLM', llm: { text: '' } }] },
    { answers: [{ type: 'TTS', tts: { text: '   ' } }] },
  ];
  for (const input of cases) {
    assert.equal(extractNativeAnswer?.(input), undefined, JSON.stringify(input));
  }
});
