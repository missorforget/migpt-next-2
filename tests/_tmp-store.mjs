/**
 * 让每个测试进程用自己的运行数据目录
 *
 * 全套测试是并行跑的（每个文件一个进程），而 `.migpt-throttle.json` /
 * `.migpt-budget.json` 默认落在**同一个**工作目录里。多个进程同时
 * 「读整个文件 → 改 → 写回」会互相覆盖，表现为某个用例单独跑一定通过、
 * 整套跑偶尔失败——这种 flake 比真 bug 更浪费时间。
 *
 * 用法：在测试文件的第一行 `import './_tmp-store.mjs';`
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setStoreDir } from '../packages/miot/dist/utils/store.js';

setStoreDir(mkdtempSync(join(tmpdir(), 'migpt-test-')));
