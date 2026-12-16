import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { rememberMiAccount, updateMiStore } from '../packages/miot/dist/mi/index.js';
import { readJSON, writeJSON } from '../packages/miot/dist/utils/io.js';
import { setStoreDir, storeFile } from '../packages/miot/dist/utils/store.js';

/**
 * `.mi.json` 并发写回归
 *
 * 旧实现：每个 getMiService 在登录前读一份 store，登录完（可能几秒后）再把自己那份
 * 整份写回。两个账号/两个服务几乎同时刷新时，后写的那份带着旧快照，会把先写进去的
 * 另一个账号缓存覆盖掉。现在「重新读盘 → 合并 → 有变化才写」在同一临界区串行执行。
 */

setStoreDir(mkdtempSync(join(tmpdir(), 'migpt-mi-store-')));

const OLD_VALUE = 'cache-old';
const A_MINA = 'cache-a-mina';
const A_MIOT = 'cache-a-miot';
const B_MIOT = 'cache-b-miot';

function remember(store, service, userId, value) {
  rememberMiAccount(store, service, { userId, serviceToken: value }, `uid:${userId}`);
}

test('并发更新 .mi.json 时不会互相覆盖其它账号的缓存', async () => {
  const file = storeFile('.mi.json');
  await writeJSON(
    file,
    {
      accounts: {
        'uid:old': { mina: { userId: 'old', serviceToken: OLD_VALUE } },
      },
    },
    0o600,
  );

  const writes = [
    updateMiStore((store) => remember(store, 'mina', 'a', A_MINA)),
    updateMiStore((store) => remember(store, 'miot', 'b', B_MIOT)),
    updateMiStore((store) => remember(store, 'miot', 'a', A_MIOT)),
  ];

  const savedFlags = await Promise.all(writes);
  assert.deepEqual(savedFlags, [true, true, true], '每次新增账号缓存都应写盘');

  const saved = await readJSON(file);
  assert.equal(saved.accounts['uid:old'].mina.serviceToken, OLD_VALUE, '原有账号不能被覆盖丢失');
  assert.equal(saved.accounts['uid:a'].mina.serviceToken, A_MINA);
  assert.equal(saved.accounts['uid:b'].miot.serviceToken, B_MIOT);
  assert.equal(saved.accounts['uid:a'].miot.serviceToken, A_MIOT);
});

test('内容没有变化时不重复写盘', async () => {
  const file = storeFile('.mi.json');
  const before = await readJSON(file);

  const flags = await Promise.all([
    updateMiStore((store) => remember(store, 'mina', 'a', A_MINA)),
    updateMiStore((store) => remember(store, 'miot', 'a', A_MIOT)),
  ]);

  assert.deepEqual(flags, [false, false], '内容没变不该反复落盘');
  assert.deepEqual(await readJSON(file), before);
});
