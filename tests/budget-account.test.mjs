import assert from 'node:assert/strict';
import test from 'node:test';

import {
  configureBudget,
  getBudgetMaxRate,
  getBudgetPacingMs,
  resetBudgets,
  setBudgetRate,
} from '../packages/miot/dist/utils/budget.js';
import { MiGPT } from '../packages/next/dist/index.js';
import { MiService } from '../packages/next/dist/service.js';

/**
 * 多账号额度隔离
 *
 * 现场问题：轮询循环固定读 `MiService.MiNA`（第一台音箱）的 userId，
 * B 账号的音箱也被按 A 账号的额度/设备数限速，日志里账号也是错的。
 */

test('每个账号用自己的 userId 与同账号设备数计算 pacing', () => {
  const original = MiService.devices;
  resetBudgets();
  try {
    MiService.devices = [
      { did: '客厅', MiNA: { account: { userId: '111' } } },
      { did: '卧室', MiNA: { account: { userId: '222' } } },
      { did: '书房', MiNA: { account: { userId: '111' } } },
    ];

    assert.equal(MiService.accountKeyOf('客厅'), '111');
    assert.equal(MiService.accountKeyOf('卧室'), '222');
    assert.equal(MiService.accountSpeakerCountOf('客厅'), 2, '111 账号下有两台');
    assert.equal(MiService.accountSpeakerCountOf('卧室'), 1, '222 账号下只有一台');

    setBudgetRate('111', 100);
    setBudgetRate('222', 20);

    const a = MiGPT.getBudgetSnapshot('客厅');
    const b = MiGPT.getBudgetSnapshot('卧室');
    assert.equal(a.rate, 100, '客厅应读 111 账号的额度');
    assert.equal(b.rate, 20, '卧室应读 222 账号的额度');
    assert.equal(a.pacingMs, getBudgetPacingMs('111', 2));
    assert.equal(b.pacingMs, getBudgetPacingMs('222', 1));
    assert.ok(a.pacingMs < b.pacingMs, '各账号 pacing 不应互相串号');
  } finally {
    MiService.devices = original;
    resetBudgets();
  }
});

test('拿不到账号时退回全部设备数，不会把单台额度算成 1 台', () => {
  const original = MiService.devices;
  try {
    MiService.devices = [{ did: 'A' }, { did: 'B' }, { did: 'C' }];
    assert.equal(MiService.accountKeyOf('A'), undefined);
    assert.equal(MiService.accountSpeakerCountOf('A'), 3);
  } finally {
    MiService.devices = original;
  }
});

test('configureBudget 接受字符串形式的 maxRate（体检脚本也接受）', () => {
  configureBudget({ maxRate: '37' });
  try {
    assert.equal(getBudgetMaxRate(), 37);
  } finally {
    configureBudget({ maxRate: 60 });
  }
});
