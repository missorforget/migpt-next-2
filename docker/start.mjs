/**
 * Dockerfile.standalone 的启动入口
 *
 * 读取运行时挂载进来的 /app/config.js（可用 MIGPT_CONFIG 指定其他路径），
 * 然后调用 MiGPT.start(config)。
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 本文件可能出现在两个位置：
// - 仓库里：<repo>/docker/start.mjs → 仓库根目录是它的上一级
// - 镜像里：/app/start.mjs（见 Dockerfile.standalone 的 COPY）→ 上一级是 `/`，
//   再往上找包就会指到 /packages，等于永远找不到。所以两个候选都要试。
const here = dirname(fileURLToPath(import.meta.url));
const appRoots = [here, resolve(here, '..')];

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

// 信号与未捕获异常统一交给 @mi-gpt/next 处理（它会打时间戳、落盘学到的额度、
// 并在日志里明确区分「正常停止」和「崩溃退出」），这里不再重复注册，
// 否则同一件事会打两行、而且先注册的那个会抢在落盘之前退出。

const { MiGPT } = await loadNext();

try {
  // 正常启动后 start() 不会返回（每台音箱一个常驻轮询循环），所以这里不需要
  // 后续代码；但**启动失败必须退出**：@mi-gpt/next 内部给 unhandledRejection
  // 装了「记录后继续运行」的钩子，登录失败 / did 填错时进程会一直挂着却什么都不做，
  // 容器看起来是 healthy，实际一条消息都不会回。
  await MiGPT.start(config);
} catch (error) {
  console.error('❌ 启动失败，进程退出（容器会自动重启；请按上面的报错修配置）');
  console.error(error);
  process.exit(1);
}

/**
 * 加载 @mi-gpt/next
 *
 * 镜像里 pnpm 工作区的根 node_modules 不一定软链了 @mi-gpt/next
 * （它不是根 package.json 的直接依赖），所以优先用源码目录里的产物，
 * 取不到再退回按包名解析（官方基础镜像就是这种情况）。
 */
async function loadNext() {
  for (const root of appRoots) {
    const entry = resolve(root, 'packages/next/dist/index.js');
    if (existsSync(entry)) {
      return import(pathToFileURL(entry).href);
    }
  }
  return import('@mi-gpt/next');
}
