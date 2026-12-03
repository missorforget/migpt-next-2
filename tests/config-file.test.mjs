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
const { getBudgetMaxRate, isAdaptiveMode } = await import('../packages/miot/dist/utils/budget.js');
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

/**
 * 启动横幅不能说反话
 *
 * `storeDir: ''` / `logTz: ''` 这类空值，底层 setter 会忽略、继续读环境变量。
 * 如果横幅按 `!== undefined` 判断，就会打出「环境变量已被 config.js 覆盖」——
 * 实际用的还是环境变量。这种假消息会让人以为配置没生效，排查时绕很久。
 */
test('config.js 里写成空串时，横幅不能声称覆盖了环境变量', () => {
  const nextUrl = new URL('../packages/next/dist/index.js', import.meta.url).href;
  const storeUrl = new URL('../packages/miot/dist/utils/store.js', import.meta.url).href;
  const script = `
    const next = await import(${JSON.stringify(nextUrl)});
    const store = await import(${JSON.stringify(storeUrl)});
    const logs = [];
    const orig = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    next.applyRuntimeConfig({ storeDir: '' });
    console.log = orig;
    orig(JSON.stringify({ dir: store.getStoreDir(), logs }));
  `;
  const env = { ...process.env, MIGPT_STORE_DIR: 'data-from-env' };
  const out = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env,
      encoding: 'utf8',
    }).trim(),
  );
  assert.equal(out.dir, 'data-from-env', '空串应视为没写，继续用环境变量');
  assert.equal(
    out.logs.some((line) => line.includes('MIGPT_STORE_DIR') && line.includes('已被')),
    false,
    '不该说「MIGPT_STORE_DIR 已被 config.js 覆盖」',
  );
});

test('config.js 写了具体值时，横幅明确说以配置文件为准', () => {
  const nextUrl = new URL('../packages/next/dist/index.js', import.meta.url).href;
  const storeUrl = new URL('../packages/miot/dist/utils/store.js', import.meta.url).href;
  const script = `
    const next = await import(${JSON.stringify(nextUrl)});
    const store = await import(${JSON.stringify(storeUrl)});
    const logs = [];
    const orig = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    next.applyRuntimeConfig({ storeDir: '/from/config' });
    console.log = orig;
    orig(JSON.stringify({ dir: store.getStoreDir(), logs }));
  `;
  const env = { ...process.env, MIGPT_STORE_DIR: 'data-from-env' };
  const out = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env,
      encoding: 'utf8',
    }).trim(),
  );
  assert.equal(out.dir, '/from/config', '写了就以 config.js 为准');
  assert.equal(
    out.logs.some((line) => line.includes('MIGPT_STORE_DIR') && line.includes('已被')),
    true,
    '应明确提示环境变量被配置覆盖',
  );
});
