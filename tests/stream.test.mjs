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

test('取消后首次批处理定时器不会再把缓存文本写进流', async () => {
  const stream = new StreamResponse({ firstReplyTimeout: 10, maxReplyLength: 5 });
  stream.write('这段文本还没到首次提交时间');
  assert.equal(stream.cancel(), '', '取消时还没有已提交的内容');

  await new Promise((resolve) => setTimeout(resolve, 30));
  const { next, noMore } = stream.read();
  assert.equal(next, undefined, '取消后不能再冒出缓存文本');
  assert.equal(noMore, true);
});

test('取消后 read() 不再返回已经排队的旧分块', async () => {
  const stream = new StreamResponse({ firstReplyTimeout: 5, maxReplyLength: 4 });
  stream.write('第一句。第二句。第三句。');
  await new Promise((resolve) => setTimeout(resolve, 20));

  const first = stream.read();
  assert.equal(first.next, '第一句。');
  assert.equal(first.noMore, false);

  stream.cancel();
  const afterCancel = stream.read();
  assert.equal(afterCancel.next, undefined, '取消后旧分块必须停止播放');
  assert.equal(afterCancel.noMore, true);
});

test('cancel() 立即触发取消回调（中止上游请求），正常结束后不再触发', () => {
  const stream = new StreamResponse({ firstReplyTimeout: 5 });
  let canceled = 0;
  stream.onCancel(() => {
    canceled += 1;
  });
  stream.write('第一句。');
  stream.cancel();
  assert.equal(canceled, 1, 'cancel() 应立即通知上游中止，而不是等下一条分块');
  stream.cancel();
  assert.equal(canceled, 1, '重复 cancel 不应重复触发回调');

  const done = new StreamResponse({ firstReplyTimeout: 5 });
  let lateCancel = 0;
  done.onCancel(() => {
    lateCancel += 1;
  });
  done.write('已经答完。');
  done.flush();
  done.cancel();
  assert.equal(lateCancel, 0, '正常结束的流不应再触发取消回调');

  const already = new StreamResponse({ firstReplyTimeout: 5 });
  already.cancel();
  let firedNow = 0;
  already.onCancel(() => {
    firedNow += 1;
  });
  assert.equal(firedNow, 1, '已经取消的流注册回调时应立即触发');
});
