/**
 * 配置项「写错类型」时会发生什么
 *
 * 这几项的共同点是：写错不报错，但行为会变得非常诡异，而且日志上看不出来——
 *
 * - `callAIKeywords: '请'`（少了方括号）：每条消息都在 🔥 之后抛
 *   `keyword.some is not a function`，日志里只剩 ❌；
 * - `heartbeat: NaN`（比如 `Number('1.8s')`）：`sleep(NaN)` 被当成 0ms，
 *   变成不带间隔地猛打接口，几分钟就能把账号打成 999；
 * - `llmConcurrency: 'auto'`：`#aiRunning < NaN` 永远为 false，所有 AI 请求
 *   排进一个永远不会释放的队列，每台音箱都只有 🔥 没有回复；
 * - `storeDir: true`：`dir.trim` 直接抛，服务根本起不来。
 *
 * 所以这层要保证「写错也不至于崩 / 不至于死循环」，并且尽量说清楚写错在哪。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { normalizeCallAIKeywords, MiGPT } = await import('../packages/next/dist/index.js');
const { getStoreDir, setStoreDir } = await import('../packages/miot/dist/utils/store.js');

test('callAIKeywords 写成字符串会被当成单元素数组，不会让 .some 抛错', () => {
  assert.deepEqual(normalizeCallAIKeywords('请'), ['请']);
  // 空串是「全部触发」的写法，不能变成 []（那是「一条都不答」）
  assert.deepEqual(normalizeCallAIKeywords(''), ['']);
});

test('callAIKeywords 里的非字符串项被过滤掉，其余照常', () => {
  assert.deepEqual(normalizeCallAIKeywords(['请', 1, null, '你']), ['请', '你']);
  // 没配置时返回 undefined：让引擎自己的默认值（['请','你']）生效
  assert.equal(normalizeCallAIKeywords(undefined), undefined);
  assert.deepEqual(normalizeCallAIKeywords(["''"]), ["''"]);
});

test('llmConcurrency 写成非数字时退回默认值（否则所有 AI 请求会永久排队）', () => {
  const engine = MiGPT;
  const original = engine.config;
  try {
    engine.config = { llmConcurrency: 'auto' };
    assert.equal(engine.aiConcurrency, 2, 'NaN 必须退回默认 2');
    engine.config = { llmConcurrency: Number('abc') };
    assert.equal(engine.aiConcurrency, 2);
    engine.config = { llmConcurrency: 0 };
    assert.equal(engine.aiConcurrency, 1, '0 夹到 1，不能变成 0 个名额');
    engine.config = { llmConcurrency: '3' };
    assert.equal(engine.aiConcurrency, 3, '数字字符串按数字处理');
    engine.config = {};
    assert.equal(engine.aiConcurrency, 2, '没写就是默认值');
    engine.config = { llmConcurrency: 2.7 };
    assert.equal(engine.aiConcurrency, 2, '小数向下取整');
  } finally {
    engine.config = original;
  }
});

test('storeDir 写成非字符串不会把启动流程炸掉', () => {
  const before = getStoreDir();
  // 以前这里会抛 "dir.trim is not a function"，栈信息里看不出是哪个配置项
  assert.doesNotThrow(() => setStoreDir(true));
  assert.doesNotThrow(() => setStoreDir({ dir: '/app/data' }));
  assert.equal(getStoreDir(), before, '非法值不能改动当前目录');

  setStoreDir('  /tmp/migpt-store  ');
  assert.equal(getStoreDir(), '/tmp/migpt-store', '字符串要 trim 后生效');
  assert.doesNotThrow(() => setStoreDir(''));
  assert.equal(getStoreDir(), '/tmp/migpt-store', '空串表示「没写」，保留原值');
});

test('did 忘了加引号（写成数字）也能启动', async () => {
  const { normalizeSpeakerConfigs } = await import('../packages/next/dist/service.js');
  // 小爱的 did 是一串数字，手写配置时非常容易漏引号。
  // 以前数字 did 能通过全部检查，直到 `item.did.trim()` 才抛
  // "item.did.trim is not a function"，服务直接起不来。
  const list = normalizeSpeakerConfigs({
    speaker: [{ did: 111222333 }, { did: '  444555666  ' }],
  });
  assert.equal(list.length, 2);
  assert.equal(list[0].did, '111222333');
  assert.equal(typeof list[0].did, 'string', '必须转成字符串，后面才有 .trim/.toLowerCase');
  assert.equal(list[1].did, '444555666', '字符串 did 要去掉首尾空格');
});

test('miProxy 写成数字不会抛错（布尔语义仍然生效）', async () => {
  const { setMiProxy, MiProxyInfo } = await import('../packages/miot/dist/utils/http.js');
  assert.doesNotThrow(() => setMiProxy(1));
  assert.equal(MiProxyInfo.enabled, true, '1 应当被当作 true');
  assert.doesNotThrow(() => setMiProxy(0));
  assert.equal(MiProxyInfo.enabled, false, '0 应当被当作 false');
  assert.doesNotThrow(() => setMiProxy(false));
});

test('反复设置 miProxy 会销毁旧的 ProxyAgent，不把连接池留在后台', async () => {
  const { default: proxyAgentPkg } = await import(
    new URL('../packages/miot/node_modules/proxy-agent/dist/index.js', import.meta.url).href
  );
  const { setMiProxy } = await import('../packages/miot/dist/utils/http.js');
  const originalDestroy = proxyAgentPkg.ProxyAgent.prototype.destroy;
  let destroyed = 0;
  proxyAgentPkg.ProxyAgent.prototype.destroy = function patchedDestroy(...args) {
    destroyed += 1;
    return originalDestroy.apply(this, args);
  };
  try {
    setMiProxy('http://127.0.0.1:7890');
    assert.equal(destroyed, 0, '首次设置没有旧 agent 可销毁');
    setMiProxy('http://127.0.0.1:7891');
    assert.ok(destroyed >= 1, '换代理时必须销毁旧 ProxyAgent');
    setMiProxy(false);
    assert.ok(destroyed >= 2, '关掉代理时也要销毁旧 ProxyAgent');
  } finally {
    proxyAgentPkg.ProxyAgent.prototype.destroy = originalDestroy;
    setMiProxy(0);
  }
});
