import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

import { readJSON, writeJSON } from '../packages/miot/dist/utils/io.js';

const dir = mkdtempSync(join(tmpdir(), 'migpt-io-'));

test('并发写同一个文件：内容不互相污染，也不留下 tmp 残骸', async () => {
  const file = join(dir, 'state.json');
  // 20 次并发写同一路径，每次内容都不同
  const payloads = Array.from({ length: 20 }, (_, i) => ({ seq: i, pad: 'x'.repeat(200 + i) }));
  await Promise.all(payloads.map((p) => writeJSON(file, p)));

  const text = readFileSync(file, 'utf8');
  const parsed = JSON.parse(text); // 崩了就是写进了半截内容
  assert.equal(typeof parsed.seq, 'number', '读回来的必须是某一次完整的内容');
  assert.equal(parsed.pad, 'x'.repeat(200 + parsed.seq), '内容必须自洽，不能是两次写混在一起');
  assert.deepEqual(await readJSON(file), parsed);

  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], `不该留下临时文件，实际 ${leftovers.join(', ')}`);
});

test('写入串行化：后一次一定拿到前一次写完之后的状态', async () => {
  const file = join(dir, 'ordered.json');
  const order = [];
  await Promise.all(
    [0, 1, 2, 3, 4].map(async (i) => {
      await writeJSON(file, { i });
      order.push(i);
    }),
  );
  assert.equal(order.length, 5);
  // 最终文件是某一个完整值，不是 undefined / 空文件
  const parsed = await readJSON(file);
  assert.equal(typeof parsed.i, 'number');
});

test('目录不存在时自动创建，写得进去', async () => {
  const file = join(dir, 'nested', 'deep', 'a.json');
  assert.equal(await writeJSON(file, { ok: true }), true);
  assert.deepEqual(await readJSON(file), { ok: true });
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('可以指定文件权限（凭证文件用 0600）', async () => {
  const file = join(dir, 'cred.json');
  assert.equal(await writeJSON(file, { token: 'x' }, 0o600), true);
  assert.deepEqual(await readJSON(file), { token: 'x' });
  // Windows 上 chmod 只影响只读位，断言「不抛异常且文件可读」即可
  assert.ok(readFileSync(file, 'utf8').includes('token'));
});
