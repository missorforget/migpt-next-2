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

test('外部取消信号触发后中止在途请求并返回空串', async () => {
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
      const controller = new AbortController();
      const pending = OpenAI.chat({
        requestId: 'req-external-signal',
        signal: controller.signal,
        createParams: { messages: [{ role: 'user', content: '慢问题' }] },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(capturedSignal?.aborted, false);

      controller.abort();
      assert.equal(capturedSignal?.aborted, true, '外部信号要传递到在途 HTTP 请求');
      assert.equal(await pending, '');
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 0, '取消后不能残留回调');
    },
  );
});

test('进入时外部取消信号已经触发：不发起请求并返回空串', async () => {
  let calls = 0;
  await withClient(
    {
      chat: {
        completions: {
          create: async () => {
            calls++;
            return { choices: [{ message: { content: '不应该被调用' } }] };
          },
        },
      },
    },
    { model: 'test-model' },
    async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await OpenAI.chat({
        requestId: 'req-already-aborted',
        signal: controller.signal,
        createParams: { messages: [{ role: 'user', content: '你好' }] },
      });
      assert.equal(result, '');
      assert.equal(calls, 0);
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 0);
    },
  );
});

test('chatWithStream 取消流时立刻中止上游请求，不等下一条分块', async () => {
  const { ChatBot } = await import('../packages/chat/dist/index.js');
  ChatBot.init({
    prompt: { system: '', user: '{msg}', assistant: '{msg}' },
    context: { vars: {}, historyMaxLength: 10 },
  });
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
      const msg = {
        id: 'req-stream-cancel',
        text: '讲个长故事',
        timestamp: Date.now(),
        sender: 'user',
      };
      const stream = await ChatBot.chatWithStream(msg);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(capturedSignal?.aborted, false, '请求应已经发出且在途');
      stream.cancel();
      assert.equal(capturedSignal?.aborted, true, '取消流要立刻中止上游 OpenAI 请求');
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(Object.keys(OpenAI._abortCallbacks).length, 0, '取消后不能残留中止回调');
      assert.equal(ChatBot.history.length, 0, '取消且空回答时应撤回刚写入的用户消息');
    },
  );
});

test('dispose() 销毁代理连接池并清空引用，反复重启不漏连接', () => {
  const prevClient = OpenAI._client;
  const prevAgent = OpenAI._httpAgent;
  const prevConfig = OpenAI.config;
  try {
    OpenAI._client = undefined;
    OpenAI._httpAgent = undefined;
    OpenAI.init({ enableProxy: true, apiKey: 'test-key', baseURL: 'http://127.0.0.1:9' });
    const agent = OpenAI._httpAgent;
    assert.ok(agent, '开启代理时应创建 ProxyAgent');
    let destroyed = 0;
    agent.destroy = () => {
      destroyed += 1;
    };
    OpenAI.dispose();
    assert.equal(destroyed, 1, 'dispose 必须销毁 ProxyAgent');
    assert.equal(OpenAI._httpAgent, undefined, 'dispose 后不能残留 agent 引用');
    assert.equal(OpenAI._client, undefined, 'dispose 后不能残留 client 引用');
  } finally {
    OpenAI.dispose();
    OpenAI._client = prevClient;
    OpenAI._httpAgent = prevAgent;
    OpenAI.config = prevConfig;
  }
});
