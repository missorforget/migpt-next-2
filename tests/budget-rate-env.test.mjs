import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const budgetUrl = new URL('../packages/miot/dist/utils/budget.js', import.meta.url).href;

/**
 * 在独立进程里读一次额度配置
 *
 * `kMaxRate` 是模块级常量，导入时就求值了，同一进程里改环境变量没用，
 * 所以必须起子进程。顺带也验证了「构建产物真的读这个环境变量」。
 */
function readRateWithEnv(value) {
  const env = { ...process.env };
  if (value === undefined) {
    delete env.MIGPT_MAX_RATE;
  } else {
    env.MIGPT_MAX_RATE = value;
  }
  env.MIGPT_ADAPTIVE = '';
  const script = `import(${JSON.stringify(budgetUrl)}).then((m) => {
    console.log(m.getBudgetMaxRate(), m.getBudgetRate('probe'), m.isAdaptiveMode());
  });`;
  return execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }).trim();
}

test('MIGPT_MAX_RATE 调小时必须真的变小，不能静默退回 60', () => {
  // 旧实现的判断是「≥ 6 才生效，否则当作 60」：想把频率压到 3 次/分钟的人
  // 设了 MIGPT_MAX_RATE=3，反而拿到 60（比不设还快），而且日志里毫无提示。
  assert.equal(readRateWithEnv('3'), '3 3 false');
  assert.equal(readRateWithEnv('1'), '1 1 false');
  assert.equal(readRateWithEnv('20'), '20 20 false');
});

test('MIGPT_MAX_RATE 未设置 / 非法 / 0 时回到默认 60', () => {
  assert.equal(readRateWithEnv(undefined), '60 60 false');
  assert.equal(readRateWithEnv('abc'), '60 60 false');
  assert.equal(readRateWithEnv('0'), '60 60 false');
  assert.equal(readRateWithEnv('-5'), '60 60 false');
});

test('上限有天花板：填 9999 也只到 600', () => {
  assert.equal(readRateWithEnv('9999'), '600 600 false');
});
