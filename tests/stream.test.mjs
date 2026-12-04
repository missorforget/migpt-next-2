import assert from 'node:assert/strict';
import test from 'node:test';

import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * StreamResponse 回归
 *
 * README 的用法是 `new StreamResponse()` / `StreamResponse.chunk(text)`，
 * 但旧实现：构造函数不合并默认配置；短文本的 chunk() 返回 undefined；
 * flush()/result()/cancel() 永远返回空字符串。
 */

test('构造函数自动补齐默认配置（无需先 init）', () => {
  const stream = new StreamResponse();
  assert.equal(stream.config.maxReplyLength, 200);
  assert.equal(stream.config.firstReplyTimeout, 500);
  assert.equal(stream.config.sentenceEndings, '。？！；?!;');
});

test('chunk() 对短文本也返回可读取的 stream', () => {
  const stream = StreamResponse.chunk('你好。世界。', {
    firstReplyTimeout: 5,
    maxReplyLength: 3,
  });
  assert.ok(stream instanceof StreamResponse);
  const chunks = [];
  while (true) {
    const { next, noMore } = stream.read();
    if (next) {
      chunks.push(next);
    }
    if (noMore) {
      break;
    }
  }
  assert.deepEqual(chunks, ['你好。', '世界。']);
  assert.equal(stream.flush(), '你好。世界。');
});

test('flush / result / cancel 返回真实文本，而不是空字符串', async () => {
  const stream = new StreamResponse({ firstReplyTimeout: 5 });
  stream.write('第一句。第二句。');
  assert.equal(stream.flush(), '第一句。第二句。');
  assert.equal(await stream.result(), '第一句。第二句。');
  assert.equal(stream.cancel(), '第一句。第二句。');

  const empty = StreamResponse.chunk('没有标点的短文本', { firstReplyTimeout: 5 });
  assert.equal(empty.flush(), '没有标点的短文本');
});
