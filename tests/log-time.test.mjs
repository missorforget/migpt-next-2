import assert from 'node:assert/strict';
import { test } from 'node:test';

import { installLogTimestamp, logTimestamp } from '../packages/utils/dist/log-time.js';

/**
 * 日志时间戳
 *
 * 常驻服务排障时 `docker logs` 不加 `-t` 就只有内容，配合 `🔥 现在几点了`
 * 这类业务日志完全对不上时间，所以统一在 console 上包一层。
 */

/**
 * 取一份独立的模块实例并装上时间戳，同时收集它的输出
 *
 * 安装标记是模块级的、`console.log` 是全局的，两者都要隔离，
 * 否则用例之间会互相污染（这也是真实运行时「只装一次」的语义）。
 */
async function captureWithInstall(tag, fn) {
  const mod = await import(`../packages/utils/dist/log-time.js?case=${tag}`);
  const previous = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.map((arg) => String(arg)).join(' '));
  try {
    mod.installLogTimestamp();
    await fn(mod);
  } finally {
    console.log = previous;
  }
  return lines;
}

test('日志默认带 MM-DD HH:mm:ss 时间戳', async () => {
  const lines = await captureWithInstall('default', () => {
    console.log('🔥 现在几点了');
  });
  assert.match(lines[0], /^\[\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] 🔥 现在几点了$/);
});

test('重复安装不会叠加多层时间戳', async () => {
  const lines = await captureWithInstall('idempotent', (mod) => {
    mod.installLogTimestamp();
    mod.installLogTimestamp();
    console.log('只有一层');
  });
  assert.equal(lines[0].match(/\[\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/g).length, 1);
});

test('带格式化占位符时仍能正确替换，不会被打乱', async () => {
  const lines = await captureWithInstall('format', () => {
    console.log('值：%s，次数 %d', 'abc', 3);
  });
  assert.match(lines[0], /\] 值：abc，次数 3$/);
});

test('MIGPT_LOG_TIME=off 时不加时间戳', async () => {
  process.env.MIGPT_LOG_TIME = 'off';
  try {
    const lines = await captureWithInstall('off', () => {
      console.log('纯文本');
    });
    assert.deepEqual(lines, ['纯文本']);
  } finally {
    delete process.env.MIGPT_LOG_TIME;
  }
});

test('logTimestamp 始终返回可排序的时间字符串', () => {
  assert.match(logTimestamp(), /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // 基础实例本身还没装过时间戳，这里只验证函数可用，不改变全局 console
  assert.equal(typeof installLogTimestamp, 'function');
});
