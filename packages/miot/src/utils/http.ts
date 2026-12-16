import { isNotEmpty } from '@mi-gpt/utils/is';
import { jsonEncode } from '@mi-gpt/utils/parse';
import { redactSensitive, redactSensitiveText } from '@mi-gpt/utils/redact';
import axios, { type AxiosRequestConfig, type CreateAxiosDefaults } from 'axios';
import { ProxyAgent } from 'proxy-agent';
import { copyMiAuthFields } from '../mi/common.js';
import { getMiService } from '../mi/index.js';
import type { MiAccount } from '../mi/typing.js';
import { Debugger } from './debug.js';

const kProxyEnvKeys = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
] as const;

/**
 * 小米接口的代理策略：**默认直连**
 *
 * 以前这里会自动跟随 HTTP_PROXY / HTTPS_PROXY。但很多人设代理只是为了访问
 * OpenAI（`openai.enableProxy: true`），结果小米的登录、对话记录请求也一起
 * 从代理出口出去 —— 出口 IP 一变，小米就会判定「异地登录 / 异常设备」，
 * 直接回 `code 999`，而且重登录、调心跳都没用。
 *
 * 所以现在改成：默认直连；确实需要代理（例如人在海外、账号在国内）时，
 * 显式设置 `MIGPT_MI_PROXY=1`（读取环境里的代理）或
 * `MIGPT_MI_PROXY=http://127.0.0.1:7890`（指定代理地址）。
 */
let miProxySetting = process.env.MIGPT_MI_PROXY?.trim();
const kEnvProxyKey = kProxyEnvKeys.find((key) => process.env[key]);

function createMiProxyAgent(setting?: string) {
  if (!setting || setting === '0' || setting === 'false') {
    return undefined;
  }
  return setting === '1' || setting === 'true'
    ? new ProxyAgent()
    : new ProxyAgent({ getProxyForUrl: () => setting });
}

let proxyAgent = createMiProxyAgent(miProxySetting);

/**
 * 小米接口的代理状态（供启动时打印一次，避免在模块加载期输出）
 */
export const MiProxyInfo = {
  /** 是否给小米请求启用了代理 */
  enabled: !!proxyAgent,
  /** 当前生效的代理设置（config.js 的 miProxy 或 MIGPT_MI_PROXY） */
  setting: miProxySetting,
  /** 环境里检测到的代理变量名（HTTP_PROXY 等） */
  envProxyKey: kEnvProxyKey,
};

/**
 * 运行时设置小米接口代理（由 config.js 的 `miProxy` 注入）
 *
 * 不用重建 axios 实例：改 `defaults` 就够了，已有的拦截器和连接池都保留。
 *
 * @param value true = 用环境里的代理，false/0 = 直连，字符串 = 指定代理地址
 */
export function setMiProxy(value?: string | boolean) {
  if (value === undefined || value === null) {
    return;
  }
  // 配置里写了就听配置的（未写时保留模块加载时读到的环境变量）
  //
  // 只认 boolean / string：写成 `miProxy: 1` 时 `value.trim` 会抛
  // 「value.trim is not a function」，而报错里完全看不出是哪个配置项，
  // 表现是服务起不来。数字按「有没有值」处理，其他类型直接忽略。
  let next: string;
  if (typeof value === 'boolean') {
    next = value ? '1' : '0';
  } else if (typeof value === 'string') {
    next = value.trim();
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    next = value ? '1' : '0';
  } else {
    console.warn(`⚠️ miProxy 应该是布尔值或代理地址，已忽略：${String(value)}`);
    return;
  }
  const prevAgent = proxyAgent;
  miProxySetting = next;
  proxyAgent = createMiProxyAgent(next);
  MiProxyInfo.enabled = !!proxyAgent;
  MiProxyInfo.setting = next;
  _http.defaults.httpAgent = proxyAgent;
  _http.defaults.httpsAgent = proxyAgent;
  // 旧 ProxyAgent 带有 keep-alive 连接池：不销毁的话反复设置代理（重启 / 热更新）
  // 会把旧连接和它的底层代理客户端留在后台
  if (prevAgent && prevAgent !== proxyAgent) {
    destroyProxyAgent(prevAgent);
  }
}

/** 销毁代理 agent（失败不影响主流程） */
function destroyProxyAgent(agent: { destroy?: () => void }) {
  try {
    agent.destroy?.();
  } catch {
    // 忽略：旧 agent 销毁失败不能影响配置生效
  }
}

/** 打印一次代理策略说明（由 MiService.init 调用） */
export function logMiProxyPolicy() {
  if (MiProxyInfo.enabled) {
    console.log(
      `ℹ️ 小米接口走代理（${miProxySetting}）：若出现 999 / 异地登录提示，请确认代理出口 IP 稳定`,
    );
  } else if (kEnvProxyKey) {
    console.log(
      `ℹ️ 检测到 ${kEnvProxyKey}：小米接口默认直连（只影响 AI 请求，避免被判定异地登录）。如需代理请设置 config.js 的 miProxy: true`,
    );
  }
}

const _baseConfig: CreateAxiosDefaults = {
  proxy: false,
  httpAgent: proxyAgent,
  httpsAgent: proxyAgent,
  decompress: true,
  headers: {
    'Accept-Encoding': 'gzip, deflate',
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent':
      'Dalvik/2.1.0 (Linux; U; Android 10; RMX2111 Build/QP1A.190711.020) APP/xiaomi.mico APPV/2004040 MK/Uk1YMjExMQ== PassportSDK/3.8.3 passport-ui/3.8.3',
  },
};

const _http = axios.create(_baseConfig);

interface HttpError {
  isError: true;
  error: any;
  code: string;
  message: string;
}

type RequestConfig = AxiosRequestConfig<any> & {
  account?: MiAccount;
  setAccount?: (newAccount: any) => void;
  rawResponse?: boolean;
  cookies?: Record<string, string | number | boolean | undefined>;
};

_http.interceptors.response.use(
  (res: any) => {
    if (res.config.rawResponse) {
      return res;
    }
    return res.data;
  },
  async (err) => {
    // 401 登录凭证过期后，自动刷新 token
    const newResult = await tokenRefresher.refreshTokenAndRetry(err);
    if (newResult) {
      return newResult;
    }
    const error = err.response?.data?.error || err.response?.data;
    const request = {
      method: err.config.method,
      url: err.config.url,
      headers: redactSensitiveText(jsonEncode(err.config.headers)),
      data: redactSensitiveText(jsonEncode({ body: err.config.data })),
    };
    const response = !err.response
      ? undefined
      : {
          url: err.config.url,
          status: err.response.status,
          headers: redactSensitiveText(jsonEncode(err.response.headers)),
          data: redactSensitiveText(jsonEncode({ body: err.response.data })),
        };
    return {
      isError: true,
      code: error?.code || err.response?.status || err.code || '未知',
      message: error?.message || err.response?.statusText || err.message || '未知',
      error: { request, response },
    };
  },
);

class HTTPClient {
  // 默认 5 秒超时
  timeout = 5 * 1000;

  async get<T = any>(
    url: string,
    _query?: Record<string, string | number | boolean | undefined> | RequestConfig,
    _config?: RequestConfig,
  ): Promise<T | HttpError> {
    let query = _query;
    let config = _config;
    if (_config === undefined) {
      config = _query;
      query = undefined;
    }
    return _http.get<T>(HTTPClient.buildURL(url, query), HTTPClient.buildConfig(config)) as any;
  }

  async post<T = any>(url: string, data?: any, config?: RequestConfig): Promise<T | HttpError> {
    return _http.post<T>(url, data, HTTPClient.buildConfig(config)) as any;
  }

  static buildURL = (url: string, query?: Record<string, any>) => {
    const _url = new URL(url);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (isNotEmpty(value)) {
        _url.searchParams.append(key, value.toString());
      }
    }
    return _url.href;
  };

  static buildConfig = (config?: RequestConfig) => {
    if (config?.cookies) {
      config.headers = {
        ...config.headers,
        Cookie: Object.entries(config.cookies)
          .map(([key, value]) => `${key}=${value == null ? '' : value.toString()};`)
          .join(' '),
      };
    }
    if (config && !config.timeout) {
      config.timeout = Http.timeout; // 默认超时时间为 5 秒
    }
    return config;
  };
}

export const Http = new HTTPClient();

/**
 * 重新登录并返回最新账号信息
 *
 * 运行几天后 serviceToken 会过期，小米接口会用 401 拒绝请求。
 * 原实现只在 axios 拦截器里处理 MiNA 的 HTTP 401，MIoT 因为
 * `validateStatus: () => true` 永远不会走到错误分支，导致凭证过期后
 * 所有请求静默失败、且无法自愈。这里提供统一的重新登录入口，
 * 由 MiNA / MIoT 的请求封装在检测到 401 时调用，并用新凭证重试。
 *
 * @param account 当前请求所属账号（多账号场景下必须传，否则会刷新到
 *                `.mi.json` 里缓存的那个账号上去）
 */
const refreshingAccounts = new Map<string, Promise<MiAccount | undefined>>();

/**
 * 认证刷新用的账号键
 *
 * userId 优先；只配置 passToken 时用尾号（不把完整凭证写进 key / 日志）。
 * 以前回退到固定的 `default`，多个只用 passToken 的账号会共享同一把刷新锁
 * 与冷却，一个账号 401 会挡住另一个账号。
 */
function authAccountKey(service: 'mina' | 'miot', account?: any) {
  const userId = account?.userId == null ? '' : String(account.userId).trim();
  if (userId) {
    return `${service}:uid:${userId}`;
  }
  const passToken = account?.passToken ?? account?.pass?.passToken;
  const tail = passToken == null ? '' : String(passToken).trim().slice(-12);
  return `${service}:${tail ? `pass:${tail}` : 'default'}`;
}

/**
 * 同账号在用的账号对象登记表（按 service + 账号键分桶）
 *
 * 每台音箱的 MiNA / MIoT 各持有一份独立的 account 对象。重新登录成功后
 * 只更新当前实例时，同账号的兄弟音箱仍拿着旧 serviceToken：下一次 401 被
 * 刷新冷却挡住，继续失败后又会各自触发重连。这里用弱引用登记，刷新成功时
 * 统一把新认证字段同步给同账号的所有实例。
 */
const authAccountRefs = new Map<string, Set<WeakRef<object>>>();

export function registerMiAuthAccount(service: 'mina' | 'miot', account?: any) {
  if (!account || typeof account !== 'object') {
    return;
  }
  const key = authAccountKey(service, account);
  let refs = authAccountRefs.get(key);
  if (!refs) {
    refs = new Set();
    authAccountRefs.set(key, refs);
  }
  for (const ref of refs) {
    if (!ref.deref()) {
      refs.delete(ref);
    }
  }
  refs.add(new WeakRef(account));
}

function broadcastMiAuthFields(service: 'mina' | 'miot', source: any, exclude?: any) {
  const refs = authAccountRefs.get(authAccountKey(service, source));
  if (!refs) {
    return;
  }
  for (const ref of refs) {
    const target = ref.deref();
    if (!target) {
      refs.delete(ref);
      continue;
    }
    if (target === exclude || target === source) {
      continue;
    }
    copyMiAuthFields(target, source);
  }
}

/**
 * 认证刷新冷却：同一个账号两次完整登录之间至少隔这么久
 *
 * 只有并发重入保护、没有时间冷却时，一旦密码失效或重登后接口仍返回
 * 401/10081，每个轮询周期都会触发一次完整登录（serviceLogin + serviceToken
 * + 设备列表 + 写 `.mi.json`），3 台共号时相当于每分钟上百次登录请求，
 * 既把小米风控越顶越高，也把磁盘写爆。失败按指数退避，成功也留一小段
 * 冷却（防止「登录成功但新 token 仍被拒」时形成登录风暴）。
 */
const kAuthRefreshBaseCooldownMs = 30_000;
const kAuthRefreshMaxCooldownMs = 10 * 60_000;

const authRefreshCooldowns = new Map<string, { until: number; failures: number }>();

function recordAuthRefresh(key: string, ok: boolean) {
  const prev = authRefreshCooldowns.get(key);
  if (ok) {
    authRefreshCooldowns.set(key, { until: Date.now() + kAuthRefreshBaseCooldownMs, failures: 0 });
    return;
  }
  const failures = (prev?.failures ?? 0) + 1;
  const delay = Math.min(
    kAuthRefreshMaxCooldownMs,
    kAuthRefreshBaseCooldownMs * 2 ** (failures - 1),
  );
  authRefreshCooldowns.set(key, { until: Date.now() + delay, failures });
}

/**
 * 认证刷新入口（测试可替换）
 *
 * 默认就是 `getMiService`（完整登录）；抽成变量是为了单测能模拟
 * 「登录一直失败 / 一直返回 401」而不真的打小米接口。
 */
type MiServiceLoader = (config: any) => Promise<{ account?: MiAccount } | undefined>;
const defaultMiServiceLoader: MiServiceLoader = (config) => getMiService(config) as any;
let loadMiServiceForAuthRefresh: MiServiceLoader = defaultMiServiceLoader;

/** 替换认证刷新使用的登录实现（不传则恢复真实 getMiService） */
export function setAuthRefreshLoaderForTest(loader?: MiServiceLoader) {
  loadMiServiceForAuthRefresh = loader ?? defaultMiServiceLoader;
}

/** 清空认证刷新冷却与在途记录（测试用，避免用例之间互相影响） */
export function resetAuthRefreshStateForTest() {
  refreshingAccounts.clear();
  authRefreshCooldowns.clear();
  authAccountRefs.clear();
}

export async function refreshMiAccount(service: 'mina' | 'miot', account?: any) {
  const key = authAccountKey(service, account);
  if (refreshingAccounts.has(key)) {
    // 同一个账号正在重新登录：本次直接放弃，避免重入
    // （重新登录的过程本身也会发请求，若再次触发刷新会互相等待形成死锁）
    return undefined;
  }
  const cooling = authRefreshCooldowns.get(key);
  if (cooling && cooling.until > Date.now()) {
    // 冷却期内不再发起完整登录：调用方会按「本次没刷新成功」处理（重试/等待）
    return undefined;
  }

  const task = (async () => {
    try {
      const client = await loadMiServiceForAuthRefresh({
        service,
        userId: account?.userId,
        password: account?.password,
        passToken: account?.passToken ?? account?.pass?.passToken,
        did: account?.did,
      } as any);
      const refreshed = (client as any)?.account as MiAccount | undefined;
      recordAuthRefresh(key, !!refreshed);
      if (refreshed) {
        // 同步给同账号的其它音箱实例，避免它们继续拿旧 token 撞 401
        broadcastMiAuthFields(service, refreshed, account);
      }
      return refreshed;
    } catch (error) {
      recordAuthRefresh(key, false);
      console.warn(`⚠️ 刷新 ${service} 登录凭证失败：`, redactSensitive(error));
      return undefined;
    } finally {
      refreshingAccounts.delete(key);
    }
  })();
  refreshingAccounts.set(key, task);
  return task;
}

/**
 * 等待「另一个调用正在进行的重新登录」结束
 *
 * 多台音箱共用账号时，三台几乎是同一瞬间收到 999，第一台会触发重新登录，
 * 后两台拿到的是 `undefined`（重入保护）。旧实现把这声 `undefined` 当成
 * 「重登没换来新 token」，直接判定「999 不是凭证问题」并进入冷却——三台里
 * 有两台白挨一刀。这里让后来者等前一次重登结束（带超时，避免登录卡死拖住轮询）。
 *
 * 只给「业务层判断要不要重试」用；401 拦截器那条路不能调用，会与自己形成环。
 */
export async function waitMiAccountRefresh(
  service: 'mina' | 'miot',
  account?: any,
  timeoutMs = 8000,
): Promise<MiAccount | undefined> {
  const key = authAccountKey(service, account);
  const pending = refreshingAccounts.get(key);
  if (!pending) {
    return undefined;
  }
  const ms = Math.max(0, timeoutMs);
  if (ms === 0) {
    return pending;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        // 超时定时器不应该拖住进程退出（重登通常 1~3 秒就结束）
        timer.unref?.();
      }),
    ]);
  } finally {
    // pending 先结束时把 8 秒定时器清掉，别让它和闭包白白滞留到超时
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class TokenRefresher {
  /**
   * 按账号隔离的刷新锁
   *
   * 以前是一个全局 boolean：A 账号 401 正在重登时，B 账号的 401 直接被丢掉，
   * 表现为「一台正常、另一台凭证过期后再也恢复不了」。异常路径没有 finally，
   * 还会把标记永久留在 true。
   */
  private refreshing = new Set<string>();

  private refreshKey(err: any) {
    const service = err?.config?.url?.includes('mina.mi.com') ? 'mina' : 'miot';
    return authAccountKey(service, err?.config?.account);
  }

  /**
   * 自动刷新过期的凭证，并重新发送请求
   */
  async refreshTokenAndRetry(err: any) {
    const isMiNA = err?.config?.url?.includes('mina.mi.com');
    const isMIoT = err?.config?.url?.includes('io.mi.com');
    if ((!isMiNA && !isMIoT) || err.response?.status !== 401) {
      return;
    }
    const key = this.refreshKey(err);
    if (this.refreshing.has(key)) {
      return;
    }
    this.refreshing.add(key);
    try {
      if (Debugger.debug) {
        console.log('❌ 登录凭证已过期，正在尝试刷新 Token');
      }
      const newServiceAccount = await this.refreshToken(err);
      if (!newServiceAccount) {
        // 登录冷却由 refreshMiAccount 统一控制：这里再 sleep(3s) 重试两次
        // 只会被冷却直接拒绝，白白多等 6 秒还打出一行误导性的「密码无效」。
        // 本轮直接失败，后续请求/轮询节奏会自然再试。
        console.error('❌ 刷新登录凭证失败，请检查账号密码是否仍然有效。');
        return undefined;
      }
      return await this.retry(err, newServiceAccount);
    } finally {
      this.refreshing.delete(key);
    }
  }

  /**
   * 刷新登录凭证并同步到本地
   */
  async refreshToken(err: any) {
    const isMiNA = err?.config?.url?.includes('mina.mi.com');
    const account: any = await refreshMiAccount(isMiNA ? 'mina' : 'miot', err.config.account);
    if (account && err.config.account) {
      // 只同步认证字段：did / device 属于具体音箱，不能被账号缓存覆盖，
      // 否则多音箱共用账号时会串到另一台设备上
      copyMiAuthFields(err.config.account, account);
      err.config.setAccount?.(err.config.account);
    }
    return account;
  }

  /**
   * 重新请求
   */
  async retry(err: any, account: any) {
    // 更新 cookies
    const cookies = err.config.cookies ?? {};
    refreshRequestCookies(cookies, account);
    // 重新请求
    return _http(HTTPClient.buildConfig(err.config)!);
  }
}

/**
 * 用重新登录拿到的账号更新 401 重试请求里的 Cookie
 *
 * 只覆盖请求本身带了的字段，避免把不相关的 Cookie 塞进去。`device` 是可选
 * 字段：重新登录只保证拿到账号级凭证，MICO / MIoT 某一路可能不带设备信息。
 * 旧实现直接读 `account.device[key]`，在这种情况会抛 TypeError，导致原本
 * 可以靠新 token 恢复的请求被误判成「刷新失败」。
 */
export function refreshRequestCookies(
  cookies: Record<string, string | number | boolean | undefined>,
  account: any,
) {
  if (cookies.serviceToken && account?.serviceToken) {
    cookies.serviceToken = account.serviceToken;
  }
  const deviceSNProfile = account?.device?.deviceSNProfile;
  if (cookies.deviceSNProfile && deviceSNProfile) {
    cookies.deviceSNProfile = deviceSNProfile;
  }
  return cookies;
}

const tokenRefresher = new TokenRefresher();
