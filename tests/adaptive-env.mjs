/**
 * 让 AIMD 相关测试运行在「自适应模式」下
 *
 * 默认模式已经改成固定节奏（见 budget.ts 顶部说明），所以这些测试要显式打开
 * `MIGPT_ADAPTIVE=1`。ESM 的依赖按 import 语句顺序求值，只要在本文件里赋值、
 * 并且在导入 budget 模块**之前** import 它，就能生效。
 */
process.env.MIGPT_ADAPTIVE = '1';
