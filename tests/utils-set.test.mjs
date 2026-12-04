import assert from 'node:assert/strict';
import test from 'node:test';

import { toSet } from '../packages/utils/dist/index.js';

test('toSet 按 byKey 去重时不能返回空数组', () => {
  // 旧实现里内层 `const items: T[] = []` 遮蔽了参数，循环遍历的是空数组，
  // `toSet(list, keyFn)` 永远返回 []。
  const list = [
    { id: 1, name: 'A' },
    { id: 2, name: 'B' },
    { id: 1, name: 'A2' },
  ];
  assert.deepEqual(
    toSet(list, (item) => item.id),
    [
      { id: 1, name: 'A' },
      { id: 2, name: 'B' },
    ],
  );
  assert.equal(toSet([1, 2, 1, 3]).length, 3, '不传 byKey 时仍按 Set 去重');
});
