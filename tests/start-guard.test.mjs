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
