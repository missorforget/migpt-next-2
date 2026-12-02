/**
 * Dockerfile.standalone 的启动入口
 *
 * 读取运行时挂载进来的 /app/config.js（可用 MIGPT_CONFIG 指定其他路径），
 * 然后调用 MiGPT.start(config)。
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 容器里本文件就在 /app/start.mjs；本地调试时在 docker/ 下，向上一级即为仓库根目录
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const configPath = resolve(process.env.MIGPT_CONFIG ?? '/app/config.js');

if (!existsSync(configPath)) {
  console.error(`❌ 找不到配置文件：${configPath}`);
  console.error(
    '   请用 -v "$(pwd)/config.js:/app/config.js" 把配置文件挂载进容器（Windows PowerShell 用 -v "${PWD}/config.js:/app/config.js"）',
  );
  process.exit(1);
}

let config;
try {
  const mod = await import(pathToFileURL(configPath).href);
  config = mod.default ?? mod;
} catch (error) {
  console.error(`❌ 读取配置文件失败：${configPath}`);
  console.error('   请确认它是 ESM 写法（export default { ... }），且语法没有错误');
  console.error(error);
  process.exit(1);
}

if (!config || typeof config !== 'object' || Object.keys(config).length === 0) {
  console.error(`❌ 配置文件没有导出有效内容：${configPath}`);
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n👋 收到 ${signal}，正在退出…`);
    process.exit(0);
  });
}

// 进程级兜底：避免个别未捕获异常把常驻服务直接干掉
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ 未处理的 Promise 异常（已忽略，服务继续运行）：', reason);
});

const { MiGPT } = await loadNext();
await MiGPT.start(config);

/**
 * 加载 @mi-gpt/next
 *
 * 镜像里 pnpm 工作区的根 node_modules 不一定软链了 @mi-gpt/next
 * （它不是根 package.json 的直接依赖），所以优先用源码目录里的产物，
 * 取不到再退回按包名解析（官方基础镜像就是这种情况）。
 */
async function loadNext() {
  const entry = resolve(appRoot, 'packages/next/dist/index.js');
  if (existsSync(entry)) {
    return import(pathToFileURL(entry).href);
  }
  return import('@mi-gpt/next');
}
