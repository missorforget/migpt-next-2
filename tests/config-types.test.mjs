/**
 * config.js 的字段名 / 类型必须和 MiGPTConfig 对得上
 *
 * 为什么单独测这个：配置字段写错（`maxrate`、`idleHeartBeat`、把数字写成字符串）
 * 时**运行时不会报错**，底层只是拿不到值，然后安静地退回默认值。
 * 现场表现就是「我明明改成 100 了，日志里还是 60」——最难查的一类问题。
 *
 * 靠 JSDoc 的 `@type` 让 tsc 检查整个文件即可，这里只是把它变成一个测试。
 * 注意 JSDoc 用相对路径 `./packages/next/dist/index.js`：根 node_modules
 * 没有链接 workspace 包，写成 `@mi-gpt/next` 会解析失败、检查静默失效。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('config.js 通过 MiGPTConfig 类型检查（字段名写错会在这里失败）', (t) => {
  const dts = resolve(root, 'packages/next/dist/index.d.ts');
  if (!existsSync(dts)) {
    // 还没构建过：类型是编译产物，跳过而不是误报
    t.skip('packages/next/dist 不存在，先跑 pnpm build');
    return;
  }
  try {
    execFileSync(
      process.execPath,
      [
        resolve(root, 'node_modules/typescript/bin/tsc'),
        '--allowJs',
        '--checkJs',
        '--noEmit',
        '--target',
        'es2022',
        '--module',
        'esnext',
        '--moduleResolution',
        'bundler',
        'config.js',
      ],
      { cwd: root, encoding: 'utf8', stdio: 'pipe' },
    );
  } catch (error) {
    const detail = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim();
    assert.fail(`config.js 类型检查没通过：\n${detail}`);
  }
});
