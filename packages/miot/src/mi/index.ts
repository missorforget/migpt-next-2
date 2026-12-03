import { uuid } from '../utils/hash.js';
import { readJSON, writeJSON } from '../utils/io.js';
import { storeFile } from '../utils/store.js';
import { getAccount } from './account.js';
import { MiNA } from './mina.js';
import { MIoT } from './miot.js';
import type { MiAccount } from './typing.js';

interface Store {
  miot?: MiAccount;
  mina?: MiAccount;
}

/**
 * 登录缓存文件（`.mi.json`）
 *
 * 里面存着 `deviceId` 和 `serviceToken`。**一定要让它落在持久化目录里**：
 * - `deviceId` 每次重新生成，小米就会认为「又来了一台新设备登录」，多台音箱
 *   反复重启时非常容易被判定异常（典型表现就是对话记录接口一直 999）；
 * - 有缓存时重启不必重新走完整登录，也能减少 passToken 校验次数。
 *
 * 容器里默认工作目录是 `/app`，容器一旦重建 `.mi.json` 就丢了，
 * 所以推荐挂一个数据卷，并在 config.js 里写 `storeDir: 'data'`
 * （Docker 里就是 `-v "$(pwd)/data:/app/data"` + `storeDir: '/app/data'`）。
 */
const configFile = () => storeFile('.mi.json');

export async function getMiService(config: {
  service: 'miot' | 'mina';
  userId?: string;
  password?: string;
  passToken?: string;
  did?: string;
  relogin?: boolean;
}) {
  const { service, relogin, ...rest } = config;
  const overrides: any = relogin ? {} : rest;
  if (overrides.passToken) {
    overrides.pass = {
      ...overrides.pass,
      passToken: overrides.passToken,
    };
  }
  const randomDeviceId = `android_${uuid()}`;
  const store: Store = (await readJSON(configFile())) ?? {};
  let account = {
    deviceId: randomDeviceId,
    ...store[service],
    ...overrides,
    sid: service === 'miot' ? 'xiaomiio' : 'micoapi',
  };
  if (!account.passToken && (!account.userId || !account.password)) {
    console.error('❌ 没有找到账号或密码，请检查是否已配置相关参数：userId, password');
    return;
  }
  account = await getAccount(account);
  if (!account?.serviceToken || !account.pass?.ssecurity) {
    return undefined;
  }
  store[service] = account;
  // 0600：里面是 deviceId / serviceToken / passToken，别让同机其他用户读到
  await writeJSON(configFile(), store, 0o600);
  return service === 'miot' ? new MIoT(account as any) : new MiNA(account as any);
}
