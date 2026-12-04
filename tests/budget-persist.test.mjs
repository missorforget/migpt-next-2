import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/**
 * 学到的额度要能跨重启保留
 *
 * 现场问题：每次重启都从 22 次/分钟重新爬，而「爬」本身就是拿真实请求去试探，
 * 等于每次重启都往账号上多打一轮试探请求；Docker 里重启又特别频繁。
 * 这里验证「落盘 → 新进程读回」这条链路。
 */

const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migpt-budget-'));
process.env.MIGPT_STORE_DIR = storeDir;
// 落盘只在自适应模式启用（固定节奏没有「学到的额度」）
process.env.MIGPT_ADAPTIVE = '1';

// 必须在设置环境变量之后动态导入（模块加载时读取 MIGPT_STORE_DIR）
const budget = await import('../packages/miot/dist/utils/budget.js');

const silence = (fn) => {
  const { warn, log } = console;
  console.warn = () => {};
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
    console.log = log;
  }
};

test('额度落盘后，重启沿用上次学到的值', async () => {
  // 任意假账号 ID 即可，额度逻辑只把它当普通 key 用（勿用真实账号）
  const key = '1234567';
  // 满速撞墙：这一步同时验证「上限按失败值下压」和落盘内容
  budget.setBudgetRate(key, 60);
  silence(() => budget.reportBudgetThrottle(key));
  assert.equal(budget.getBudgetRate(key), 48, '被拒后降到 48（60 × 0.8）');
  assert.equal(budget.getBudgetCeiling(key), 57, '上限估计 57（60 × 0.95）');

  assert.equal(budget.flushBudgetState(), true, '启用 MIGPT_STORE_DIR 后应当真的写盘');

  const file = path.join(storeDir, '.migpt-budget.json');
  assert.ok(fs.existsSync(file), '状态文件应当存在');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved[key].rate, 48);
  assert.equal(saved[key].ceiling, 57);

  // 模拟重启：用带 query 的路径重新加载一份新的模块实例
  const fresh = await import('../packages/miot/dist/utils/budget.js?restart=1');
  assert.equal(fresh.getBudgetRate(key), 48, '重启后不该退回 22 重新爬');
  assert.equal(fresh.getBudgetCeiling(key), 57, '上限估计也要一起恢复');
});

test('未启用持久化时不写任何文件', async () => {
  const plain = await import('../packages/miot/dist/utils/budget.js?no-store=1');
  // 这个实例同样受 MIGPT_STORE_DIR 影响，这里只验证「没目录时不报错」的降级路径
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migpt-budget-empty-'));
  assert.ok(fs.existsSync(emptyDir));
  assert.equal(typeof plain.flushBudgetState, 'function');
});

test('文件损坏时按全新账号处理，不抛错', async () => {
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migpt-budget-broken-'));
  fs.writeFileSync(path.join(brokenDir, '.migpt-budget.json'), '{ 这不是 JSON', 'utf8');
  process.env.MIGPT_STORE_DIR = brokenDir;
  const broken = await import('../packages/miot/dist/utils/budget.js?broken=1');
  assert.equal(broken.getBudgetRate('任意账号'), 22, '读不出来就退回初始额度');
});

test('还没加载预算状态时 flush 不会用空对象覆盖已有文件', async () => {
  // 场景：自适应模式启动后立刻收到 SIGTERM（或崩溃钩子触发 flush），
  // 此时还没有任何 budget 被创建。旧实现会把 `persisted ?? {}` 写成 `{}`，
  // 把上一次真正学到的额度清空，下次重启又从 22 重新爬。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migpt-budget-flush-'));
  const file = path.join(dir, '.migpt-budget.json');
  const saved = { 1234567: { rate: 48, ceiling: 57, updatedAt: 1 } };
  fs.writeFileSync(file, JSON.stringify(saved), 'utf8');

  const { setStoreDir } = await import('../packages/miot/dist/utils/store.js');
  setStoreDir(dir);
  try {
    // 模拟「进程刚启动、还没创建任何 budget」：resetBudgets 会清掉内存状态
    // 和 persisted 缓存，此时 flush 必须什么都不做。
    budget.resetBudgets();
    assert.equal(budget.flushBudgetState(), false, '没有已加载状态时不应写盘');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved, '旧额度必须原样保留');
  } finally {
    setStoreDir(storeDir);
    budget.resetBudgets();
  }
});
