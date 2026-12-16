import assert from 'node:assert/strict';
import test from 'node:test';

import { MiGPT } from '../packages/next/dist/index.js';
import { MiMessage } from '../packages/next/dist/message.js';
import { MiService } from '../packages/next/dist/service.js';

/**
 * 重复 start() 会起两套轮询循环：同一台音箱被拉取两次、消息可能处理两次。
 */

test('服务运行中重复 start() 被忽略，不会重复初始化', async () => {
  const originalInit = MiService.init;
  const originalStatus = MiGPT.status;
  const originalConfig = MiGPT.config;
  const originalFetch = MiMessage.fetchNextMessageFor;
  const originalFailures = MiMessage.failureCountFor;
  const originalLastError = MiMessage.lastErrorFor;
  const originalBusy = MiMessage.busyCountFor;
  const originalNoteFailure = MiMessage.noteFailure;
  let initCalls = 0;
  let first;

  try {
    MiService.init = async () => {
      initCalls += 1;
      MiService.devices = [];
    };
    MiMessage.fetchNextMessageFor = async () => undefined;
    MiMessage.failureCountFor = () => 0;
    MiMessage.lastErrorFor = () => undefined;
    MiMessage.busyCountFor = () => 0;
    MiMessage.noteFailure = () => {};

    first = MiGPT.start({});
    // 让第一次 start 越过 super.start()，进入轮询循环
    await new Promise((resolve) => setTimeout(resolve, 20));
    await MiGPT.start({});

    assert.equal(initCalls, 1, '第二次 start 不应再次初始化账号/设备');
  } finally {
    MiGPT.status = 'stopped';
    await first?.catch(() => {});
    await MiGPT.stop();
    MiService.init = originalInit;
    MiGPT.status = originalStatus;
    MiGPT.config = originalConfig;
    MiMessage.fetchNextMessageFor = originalFetch;
    MiMessage.failureCountFor = originalFailures;
    MiMessage.lastErrorFor = originalLastError;
    MiMessage.busyCountFor = originalBusy;
    MiMessage.noteFailure = originalNoteFailure;
  }
});

test('MiService.init 期间 stop()：start() 醒来后直接退出，不再安装轮询', async () => {
  const originalInit = MiService.init;
  const originalDevices = MiService.devices;
  const originalFetch = MiMessage.fetchNextMessageFor;
  const originalFailures = MiMessage.failureCountFor;
  const originalLastError = MiMessage.lastErrorFor;
  let fetchCalls = 0;
  let releaseInit;
  try {
    MiService.devices = [];
    MiMessage.fetchNextMessageFor = async () => {
      fetchCalls += 1;
      return undefined;
    };
    MiMessage.failureCountFor = () => 0;
    MiMessage.lastErrorFor = () => undefined;
    MiService.init = () =>
      new Promise((resolve) => {
        releaseInit = resolve;
      });

    const starting = MiGPT.start({});
    while (!releaseInit) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await MiGPT.stop();
    releaseInit();
    await starting;

    assert.equal(fetchCalls, 0, 'stop() 之后旧一代 start 不能再启动轮询循环');
    assert.notEqual(MiGPT.status, 'running', '已停服时 status 不能停在 running');
  } finally {
    await MiGPT.stop();
    MiService.init = originalInit;
    MiService.devices = originalDevices;
    MiMessage.fetchNextMessageFor = originalFetch;
    MiMessage.failureCountFor = originalFailures;
    MiMessage.lastErrorFor = originalLastError;
  }
});

test('MiService.init 抛错时 start() 回滚为 stopped，之后还能重新启动', async () => {
  const originalInit = MiService.init;
  const originalDevices = MiService.devices;
  const originalFetch = MiMessage.fetchNextMessageFor;
  const originalFailures = MiMessage.failureCountFor;
  const originalLastError = MiMessage.lastErrorFor;
  let initCalls = 0;
  try {
    MiService.devices = [];
    MiMessage.fetchNextMessageFor = async () => undefined;
    MiMessage.failureCountFor = () => 0;
    MiMessage.lastErrorFor = () => undefined;
    MiService.init = async () => {
      initCalls += 1;
      if (initCalls === 1) {
        throw new Error('登录失败');
      }
    };

    await assert.rejects(MiGPT.start({}), /登录失败/);
    assert.equal(MiGPT.status, 'stopped', '启动失败后 status 必须回滚，否则再也无法重新 start');

    const second = MiGPT.start({});
    while (initCalls < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(initCalls, 2, '回滚后允许再次 start 并重新 init');
    await MiGPT.stop();
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 50))]);
  } finally {
    await MiGPT.stop();
    MiService.init = originalInit;
    MiService.devices = originalDevices;
    MiMessage.fetchNextMessageFor = originalFetch;
    MiMessage.failureCountFor = originalFailures;
    MiMessage.lastErrorFor = originalLastError;
  }
});
