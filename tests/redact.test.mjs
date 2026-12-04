import assert from 'node:assert/strict';
import test from 'node:test';

import { MiGPTEngine } from '../packages/engine/dist/index.js';
import { redactSensitive, redactSensitiveText } from '../packages/utils/dist/redact.js';

/**
 * 敏感信息脱敏
 *
 * debug 配置、HTTP 失败日志里包含小米密码 / passToken / serviceToken、
 * OpenAI apiKey 和 Cookie；这些日志经常被贴到 issue / 群里排障。
 */

test('递归脱敏密码、token、Cookie 与 apiKey，且不修改原对象', () => {
  const input = {
    userId: '123',
    password: 'p@ssw0rd',
    passToken: 'pt-123456',
    openai: { apiKey: 'sk-live-secret', model: 'gpt-4o' },
    headers: { Cookie: 'serviceToken=abc', Authorization: 'Bearer xyz' },
    nested: [{ serviceToken: 'token-1', safe: 'ok' }],
  };
  const output = redactSensitive(input);

  assert.equal(output.password, '***');
  assert.equal(output.passToken, '***');
  assert.equal(output.openai.apiKey, '***');
  assert.equal(output.openai.model, 'gpt-4o', '非敏感字段保持原样');
  assert.equal(output.headers.Cookie, '***');
  assert.equal(output.headers.Authorization, '***');
  assert.equal(output.nested[0].serviceToken, '***');
  assert.equal(output.nested[0].safe, 'ok');

  assert.equal(input.password, 'p@ssw0rd', '不能修改调用方传入的配置');
  assert.equal(input.openai.apiKey, 'sk-live-secret');
});

test('字符串里的 key=value 也会被脱敏', () => {
  const text = 'password=secret&passToken=abc123&serviceToken=tok&apiKey=sk-1&normal=1';
  const redacted = redactSensitiveText(text);
  assert.doesNotMatch(redacted, /secret|abc123|tok|sk-1/);
  assert.match(redacted, /normal=1/);
});

test('engine debug 日志不会打印真实凭证', async () => {
  class DummyEngine extends MiGPTEngine {
    speaker = {
      abortXiaoAI: async () => true,
      play: async () => true,
    };
    async onMessage() {}
    async askAI() {
      return { text: '' };
    }
  }

  const engine = new DummyEngine();
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.map((item) => String(item)).join(' '));
  try {
    await engine.start({
      debug: true,
      userId: '1234567',
      password: 'super-secret-password',
      passToken: 'real-pass-token',
      openai: { apiKey: 'sk-real-key', model: 'gpt-4o-mini' },
    });
  } finally {
    console.log = originalLog;
    await engine.stop();
  }

  const output = logs.join('\n');
  assert.match(output, /\*\*\*/, '应当出现脱敏占位符');
  assert.doesNotMatch(output, /super-secret-password/);
  assert.doesNotMatch(output, /real-pass-token/);
  assert.doesNotMatch(output, /sk-real-key/);
});
