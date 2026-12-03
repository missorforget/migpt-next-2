/**
 * config.js 里的运行参数是否真的注入了底层
 *
 * 这几项以前只能靠环境变量（MIGPT_MAX_RATE / MIGPT_ADAPTIVE / MIGPT_STORE_DIR /
 * MIGPT_MI_PROXY），搬进 config.js 之后必须验证：
 * 1. config.js 写了就生效；
 * 2. config.js 与残留的环境变量冲突时，**以 config.js 为准**
 *    （反过来的话「改了配置没生效」几乎没法排查）；
 * 3. 配置里没写时，环境变量仍然能兜底（老部署不至于坏掉）。
 */

// 先清掉可能从外面带进来的环境变量，保证测的是 config.js 这条路
for (const key of [
  'MIGPT_MAX_RATE',
  'MIGPT_ADAPTIVE',
  'MIGPT_STORE_DIR',
  'MIGPT_MI_PROXY',
  'MIGPT_LOG_TIME',
  'MIGPT_LOG_TZ',
]) {
  delete process.env[key];
}

const { applyRuntimeConfig } = await import('../packages/next/dist/index.js');
const { getBudgetMaxRate, isAdaptiveMode } = await import(
  '../packages/miot/dist/utils/budget.js'
);
const { getStoreDir } = await import('../packages/miot/dist/utils/store.js');
const { MiProxyInfo } = await import('../packages/miot/dist/utils/http.js');

const { test } = await import('node:test');
const assert = await import('node:assert/strict');
const { execFileSync } = await import('node:child_process');

test('config.js 的 maxRate / storeDir / miProxy 会注入底层', () => {
  applyRuntimeConfig({
    maxRate: 100,
    adaptive: false,
    storeDir: 'data-from-config',
    miProxy: false,
  });
  assert.equal(getBudgetMaxRate(), 100, 'maxRate 应生效');
  assert.equal(isAdaptiveMode(), false, 'adaptive: false 应生效');
  assert.equal(getStoreDir(), 'data-from-config', 'storeDir 应生效');
  assert.equal(MiProxyInfo.enabled, false, 'miProxy: false 应表示直连');
});

test('config.js 优先于残留的环境变量（改了配置就该生效）', () => {
  process.env.MIGPT_MAX_RATE = '33';
  process.env.MIGPT_ADAPTIVE = '1';
  try {
    applyRuntimeConfig({ maxRate: 100, adaptive: false });
    assert.equal(getBudgetMaxRate(), 100, '写了 maxRate 就不该被 -e MIGPT_MAX_RATE 压住');
    assert.equal(isAdaptiveMode(), false, '写了 adaptive 就不该被 -e MIGPT_ADAPTIVE 压住');
  } finally {
    delete process.env.MIGPT_MAX_RATE;
    delete process.env.MIGPT_ADAPTIVE;
  }
});

test('配置里没写时，环境变量仍然兜底（老部署不受影响）', () => {
  const budgetUrl = new URL('../packages/miot/dist/utils/budget.js', import.meta.url).href;
  const script = `import(${JSON.stringify(budgetUrl)}).then((m) => {
    console.log(m.getBudgetMaxRate(), m.isAdaptiveMode());
  });`;
  const env = { ...process.env, MIGPT_MAX_RATE: '33', MIGPT_ADAPTIVE: '1' };
  const out = execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }).trim();
  assert.equal(out, '33 true', '没注入 config 时应读环境变量');
});

test('maxRate 超出 1~600 会被夹住，不会把账号打到爆炸', () => {
  delete process.env.MIGPT_MAX_RATE;
  applyRuntimeConfig({ maxRate: 5000 });
  assert.equal(getBudgetMaxRate(), 600, '上限 600');
  applyRuntimeConfig({ maxRate: 0 });
  // 0 视为「没写」，保持上一次的值（不会被当成不限速）
  assert.equal(getBudgetMaxRate(), 600);
});
