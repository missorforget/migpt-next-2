import { jsonEncode } from '@mi-gpt/utils/parse';
import { uuid } from '../utils/hash.js';
import { readJSON, writeJSON } from '../utils/io.js';
import { storeFile } from '../utils/store.js';
import { getAccount } from './account.js';
import { MiNA } from './mina.js';
import { MIoT } from './miot.js';
import type { MiAccount } from './typing.js';

type MiServiceName = 'miot' | 'mina';

interface Store {
  /** 旧版单槽缓存：只在「配置里没有任何账号身份」时兜底读取 */
  miot?: MiAccount;
  mina?: MiAccount;
  /** 按账号分桶的缓存：不同小米账号不能互相复用 pass / serviceToken / device */
  accounts?: Record<string, Partial<Record<MiServiceName, MiAccount>>>;
}

export interface MiServiceStore extends Store {}

/** 把可能写成数字的账号字段归一化 */
function toText(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = String(value).trim();
  return text || undefined;
}

/**
 * 账号缓存 key
 *
 * userId 优先；只有 passToken 时用尾号（避免把完整凭证写进 key / 日志）。
 */
export function miAccountCacheKey(account: {
  userId?: unknown;
  passToken?: unknown;
  pass?: { passToken?: unknown } | null;
}): string {
  const userId = toText(account?.userId);
  if (userId) {
    return `uid:${userId}`;
  }
  const passToken = toText(account?.passToken ?? account?.pass?.passToken);
  if (passToken) {
    return `pass:${passToken.slice(-12)}`;
  }
  return '';
}

/**
 * 解析登录缓存（纯函数，便于测试）
 *
 * 关键规则：
 * 1. `relogin: true` 只丢弃**派生的登录态**（pass / serviceToken / device / did），
 *    保留显式传入的 userId / password / passToken / did —— 以前直接 `{}`，
 *    导致 `tools/diag-mina.mjs` 里指定的账号和 did 被缓存里的旧值覆盖。
 * 2. 不同账号的缓存严格分桶：显式 userId 变化时，绝不继承旧账号的 pass/device。
 * 3. deviceId 始终复用缓存里的值：它代表「同一台设备登录」，每次换新很容易被判异常。
 */
export function resolveMiAccountConfig(
  config: {
    service: MiServiceName;
    userId?: unknown;
    password?: unknown;
    passToken?: unknown;
    did?: unknown;
    relogin?: boolean;
    [key: string]: unknown;
  },
  store: Store,
  randomDeviceId: string,
): { account: any; key: string } {
  const { service, relogin, userId, password, passToken, did } = config;
  const explicit: any = {};
  for (const [key, value] of Object.entries({ userId, password, passToken, did })) {
    const text = toText(value);
    if (text !== undefined) {
      explicit[key] = text;
    }
  }

  const key = miAccountCacheKey(explicit);
  const bucket = key ? store.accounts?.[key]?.[service] : undefined;
  const legacy = store[service];
  // 没有显式身份时才允许读取旧版单槽；有身份但桶里没记录时，只有能确认
  // 旧槽就是同一个账号（userId / passToken 尾号一致）才兼容读取。
  const legacyMatches =
    !!legacy &&
    (!key ||
      (explicit.userId && toText((legacy as any).userId) === explicit.userId) ||
      (!explicit.userId &&
        toText((legacy as any).passToken ?? (legacy as any).pass?.passToken) ===
          toText(explicit.passToken)));
  const cached = bucket ?? (legacyMatches ? legacy : undefined);

  const account: any = {
    deviceId: cached?.deviceId ?? randomDeviceId,
  };
  if (relogin) {
    // 只保留「重新登录需要的身份信息」和 deviceId，丢弃旧 token / 旧设备绑定
    const cachedIdentity = {
      userId: (cached as any)?.userId,
      password: (cached as any)?.password,
      passToken: (cached as any)?.passToken ?? (cached as any)?.pass?.passToken,
    };
    for (const [field, value] of Object.entries(cachedIdentity)) {
      const text = toText(value);
      if (text !== undefined) {
        account[field] = text;
      }
    }
  } else if (cached) {
    Object.assign(account, cached);
  }
  Object.assign(account, explicit);
  if (explicit.passToken) {
    account.pass = {
      ...(relogin ? {} : account.pass),
      passToken: explicit.passToken,
    };
  }
  account.sid = service === 'miot' ? 'xiaomiio' : 'micoapi';
  return { account, key };
}

/**
 * 把登录结果写回缓存
 *
 * 同时保留旧版 `store[service]`，让降级回旧版本时仍能直接使用登录态；
 * 新版本读取时优先按账号 key 取，避免多账号串号。
 */
export function rememberMiAccount(
  store: Store,
  service: MiServiceName,
  account: MiAccount,
  key?: string,
) {
  store[service] = account;
  const accountKey = miAccountCacheKey(account);
  const keys = [...new Set([key, accountKey].filter(Boolean))] as string[];
  if (keys.length === 0) {
    return '';
  }
  if (!store.accounts) {
    store.accounts = {};
  }
  const accounts = store.accounts;
  for (const item of keys) {
    accounts[item] = { ...(accounts[item] ?? {}), [service]: account };
  }
  return accountKey || key || '';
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

/**
 * 串行化对 `.mi.json` 的「读最新 → 合并 → 有变化才写」
 *
 * 多账号 / 多服务（MiNA + MIoT）并发登录时，旧实现各自在登录前读一份 store，
 * 登录完再整份写回：后写的那份带着旧快照，会把先写进去的另一个账号缓存覆盖掉，
 * 导致下次启动/刷新丢登录态。这里用一条 Promise 链把合并与写入串起来，
 * 登录（getAccount）本身仍在临界区外并发执行，不会因为不同账号互相等待。
 */
let miStoreUpdates: Promise<unknown> = Promise.resolve();

export function updateMiStore(apply: (store: Store) => void): Promise<boolean> {
  const task = miStoreUpdates.then(async () => {
    const store: Store = (await readJSON(configFile())) ?? {};
    const before = jsonEncode(store);
    apply(store);
    if (jsonEncode(store) === before) {
      return false;
    }
    // 0600：里面是 deviceId / serviceToken / passToken，别让同机其他用户读到
    return writeJSON(configFile(), store, 0o600);
  });
  // 某次更新失败（读/写异常）不能堵死后面所有更新
  miStoreUpdates = task.catch(() => undefined);
  return task;
}

export async function getMiService(config: {
  service: 'miot' | 'mina';
  userId?: string;
  password?: string;
  passToken?: string;
  did?: string;
  relogin?: boolean;
}) {
  const { service } = config;
  const randomDeviceId = `android_${uuid()}`;
  const store: Store = (await readJSON(configFile())) ?? {};
  const resolved = resolveMiAccountConfig(config, store, randomDeviceId);
  let account = resolved.account;
  if (!account.passToken && (!account.userId || !account.password)) {
    console.error('❌ 没有找到账号或密码，请检查是否已配置相关参数：userId, password');
    return;
  }
  account = await getAccount(account);
  if (!account?.serviceToken || !account.pass?.ssecurity) {
    return undefined;
  }
  const validAccount = account;
  // 只有登录态真的变了才写盘：以前每进一次 getMiService 就原子写一遍 .mi.json
  // （临时文件 + rename + chmod），凭证反复失效时会把磁盘写放大成高频写入。
  // 合并在临界区里重新读盘后进行，不能拿登录前那份旧快照整份覆盖。
  await updateMiStore((latest) => {
    rememberMiAccount(latest, service, validAccount, resolved.key);
  });
  return service === 'miot' ? new MIoT(validAccount as any) : new MiNA(validAccount as any);
}
