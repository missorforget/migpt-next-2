import path from 'node:path';

/**
 * 运行数据目录
 *
 * 三样东西都落在同一个目录里：
 * - `.mi.json`：登录缓存（deviceId / serviceToken），丢了就要重新登录，容易被判异地
 * - `.migpt-throttle.json`：限流冷却截止时间，丢了重启后三台会一起打满
 * - `.migpt-budget.json`：自适应模式下学到的额度（仅自适应模式写）
 *
 * 配置优先级：`config.js` 的 `storeDir` > 环境变量 `MIGPT_STORE_DIR` > 启动目录。
 * 以前只能靠环境变量，Docker 里要写 `-e MIGPT_STORE_DIR=/app/data`，容易漏；
 * 现在写在 config.js 里即可，环境变量只在配置没写时兜底（老部署仍可用）。
 */
let storeDir = process.env.MIGPT_STORE_DIR?.trim() ?? '';

/**
 * 设置数据目录（config.js 注入）
 *
 * 配置里显式写了就覆盖环境变量——否则「改了 config.js 不生效」会很难查。
 * 空值忽略，保留环境变量/默认。
 */
export function setStoreDir(dir?: string) {
  // 只接受字符串：写成 `storeDir: true` / `{}` 时 `dir.trim` 会直接抛
  // 「dir.trim is not a function」，而这条栈信息完全看不出是哪一个配置项写错了，
  // 表现是服务起不来。宁可忽略这个值、退回默认目录，也不要让进程挂掉。
  if (typeof dir !== 'string') {
    if (dir !== undefined && dir !== null) {
      console.warn(`⚠️ storeDir 应该是字符串（服务器上的绝对路径），已忽略：${String(dir)}`);
    }
    return;
  }
  const next = dir.trim();
  if (next) {
    storeDir = next;
  }
}

/** 当前数据目录（空字符串表示「未配置，用启动目录」） */
export function getStoreDir() {
  return storeDir;
}

/**
 * 数据文件路径
 *
 * 未配置目录时退化为「启动目录下的同名文件」，和旧行为完全一致——
 * 不会因为升级把已有的 `.mi.json` 挪走，导致重新登录。
 */
export function storeFile(name: string, fallbackDir?: string) {
  if (storeDir) {
    return path.join(storeDir, name);
  }
  return fallbackDir ? path.join(fallbackDir, name) : name;
}
