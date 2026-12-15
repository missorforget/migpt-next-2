import assert from 'node:assert/strict';
import test from 'node:test';

import { OpenAI } from '../packages/openai/dist/index.js';

/**
 * 中止回调表清理回归
 *
 * 旧实现只在正常走到函数末尾时 `delete this._abortCallbacks[requestId]`：
 * 非流式请求抛错、联网搜索异常回退……任何提前离开的路径都会在表里永久留下
 * 一个闭包（连带 AbortController、signal 以及被引用的外部状态）。长时间运行
 * 后表越来越大，每个 chunk 还要 `Object.keys(...)` 扫全表。
 */

async function silence(fn) {
  const { error, warn, log } = console;
  console.error = () => {};
  console.warn = () => {};
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
    console.warn = warn;
    console.log = log;
  }
}

function withClient(client, config, fn) {
  const originalConfig = OpenAI.config;
  const originalClient = OpenAI._client;
  const originalCallbacks = OpenAI._abortCallbacks;
  OpenAI.config = config;
  OpenAI._client = client;
  OpenAI._abortCallbacks = {};
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      OpenAI.config = originalConfig;
      OpenAI._client = originalClient;
      OpenAI._abortCallbacks = originalCallbacks;
    });
}

test('非流式请求抛错时清掉中止回调，并把错误交给调用方', async () => {
  await withClient(
    {
      chat: {
        completions: {
          create: async () => {
            throw new Error('boom');
          },
        },
      },
    },
    { model: 'test-model' },
    async () => {
      await silence(async () => {
        await assert.rejects(
          OpenAI.chat({
            requestId: 'req-fail',
            createParams: { messages: [{ role: 'user', content: '你好' }] },
          }),
          /boom/,
        );
      });
      assert.equal(
        Object.keys(OpenAI._abortCallbacks).length,
        0,
        '失败的请求不能在中止回调表里留下闭包',
      );
    },
  );
});

test('联网搜索失败回退普通回答后也不残留中止回调', async () => {
  await withClient(
    {
      responses: {
        create: async () => {
          throw new Error('web-search down');
        },
      },
      chat: {
        completions: {
          create: async () => ({ choices: [{ message: { content: '普通回答' } }] }),
        },
      },
    },
    { model: 'test-model', webSearch: { enabled: true, strategy: 'auto' } },
    async () => {
      const result = await silence(() =>
        OpenAI.chat({
          requestId: 'req-web',
          createParams: { messages: [{ role: 'user', content: '今天天气怎么样' }] },
        }),
      );
      assert.equal(result, '普通回答');
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 0);
    },
  );
});

test('流式取消后立刻停止消费后续分块，并清理回调表', async () => {
  async function* chunks() {
    yield { choices: [{ delta: { content: '第一段' } }] };
    yield { choices: [{ delta: { content: '第二段' } }] };
  }
  await withClient(
    {
      chat: {
        completions: {
          create: async () => chunks(),
        },
      },
    },
    { model: 'test-model' },
    async () => {
      const received = [];
      const result = await OpenAI.chat({
        requestId: 'req-stream',
        createParams: { stream: true, messages: [{ role: 'user', content: '讲个故事' }] },
        onStream: (text) => {
          received.push(text);
          OpenAI.cancel('req-stream');
        },
      });
      assert.equal(result, '', '取消后的半截回答不能当成完整回复返回');
      assert.deepEqual(received, ['第一段'], '取消后不应再收到后续分块');
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 0);
    },
  );
});

test('dispose() 会中止仍在途的请求并清空回调表', async () => {
  let capturedSignal;
  await withClient(
    {
      chat: {
        completions: {
          create: async (_params, options) => {
            capturedSignal = options.signal;
            return new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => reject(new Error('aborted')));
            });
          },
        },
      },
    },
    { model: 'test-model' },
    async () => {
      const pending = OpenAI.chat({
        requestId: 'req-dispose',
        createParams: { messages: [{ role: 'user', content: '慢问题' }] },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(capturedSignal?.aborted, false);
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 1);

      OpenAI.dispose();
      assert.equal(capturedSignal?.aborted, true, '停服时要中止在途 HTTP 请求');
      assert.equal(await pending, '', '被中止的请求按空回答收尾，不能抛到调用方');
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 0);
    },
  );
});
