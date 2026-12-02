export function updateMiAccount(account: any) {
  return (newAccount: any) => {
    for (const key in newAccount) {
      account[key] = newAccount[key];
    }
  };
}

/**
 * 认证相关字段：重新登录后只需要同步这些
 *
 * 注意不要同步 `did` / `device`：多音箱共用一个账号时，重新登录拿到的是
 * 账号下「缓存里那台音箱」的设备信息，同步过去会把当前音箱指向别的设备。
 */
export const kMiAuthKeys = [
  'pass',
  'serviceToken',
  'userId',
  'cUserId',
  'deviceId',
  'passToken',
] as const;

export function copyMiAuthFields(target: any, source: any) {
  if (!target || !source) {
    return;
  }
  for (const key of kMiAuthKeys) {
    if (source[key] !== undefined) {
      target[key] = source[key];
    }
  }
}

/**
 * 是否是「登录凭证失效」类错误
 *
 * 小米接口不一定返回 HTTP 401，MICO 常见的是 HTTP 200 + `{ code: 401 }`，
 * MIoT 则是 HTTP 401 但被 `validateStatus: () => true` 当成成功响应，
 * 所以这里同时判断状态码和业务 code。
 */
export function isMiAuthError(res: any): boolean {
  if (!res || typeof res !== 'object') {
    return false;
  }
  if (Number(res.status) === 401) {
    return true;
  }
  const code = Number(res.code ?? res.data?.code);
  return code === 401 || code === 10081;
}

/**
 * 是否是「被限流 / 设备不支持该接口」类错误
 *
 * MICO 的对话记录接口（`/device_profile/v2/conversation`）返回 `code: 999` 常见两种原因：
 * 1. 同一账号请求过于频繁（多音箱高频轮询时最容易触发）；
 * 2. 该设备本身不支持对话记录接口（部分触屏 / 老型号 / 家庭屏）。
 *
 * 这两种情况**重新登录完全没用**，重连反而会加重风控，正确做法是降频 + 退避 + 把 did 打出来。
 */
export function isMiThrottleError(res: any): boolean {
  if (!res || typeof res !== 'object') {
    return false;
  }
  const code = Number(res.code ?? res.data?.code ?? res.status);
  return code === 999 || code === 429;
}

/** 取小米接口返回的错误码（兼容 HTTP 错误与业务 code 两种形态） */
export function getMiErrorCode(res: any): number | string {
  if (!res || typeof res !== 'object') {
    return '未知';
  }
  return Number(res.code ?? res.data?.code ?? res.status) || '未知';
}

/** 取小米接口返回的错误描述 */
export function getMiErrorMessage(res: any): string {
  if (!res || typeof res !== 'object') {
    return '未知错误';
  }
  return (
    res.message ??
    res.data?.message ??
    res.statusText ??
    (res.isError ? '网络请求失败' : '未知错误')
  );
}

/**
 * 是否是「网络层」错误（请求根本没拿到小米的响应）
 *
 * 现场日志：`getConversations：ECONNRESET socket hang up`，紧接着 20 秒后才出现一次 999。
 * 这类错误来自 keep-alive 复用到了一条已被服务端关掉的连接，**重发一次通常就能过**；
 * 它既不是凭证失效，也不是账号被限流——按 999 处理会白白降额、甚至触发重新登录。
 */
const kNetworkErrorCodes = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_NETWORK',
  'ERR_SOCKET_CLOSED',
]);

export function isMiNetworkError(res: any): boolean {
  if (!res || typeof res !== 'object') {
    return true; // 连响应对象都没有，按网络问题处理，交给上层重试
  }
  if (!res.isError) {
    return false;
  }
  if (kNetworkErrorCodes.has(String(res.code ?? ''))) {
    return true;
  }
  const message = String(res.message ?? '');
  return /socket hang up|network error|timeout|aborted|ECONNRESET/i.test(message);
}

/**
 * 把设备标识归一化后再比较
 *
 * `did` 允许填名称 / 备注名 / miotDID / mac，用户手写时大小写、空格、
 * mac 的 `:` `-` 分隔符都可能和设备列表里的写法不一致
 * （配置写 `aa-bb-cc-dd-ee-ff`，小米返回 `AA:BB:CC:DD:EE:FF`）。
 */
export function normalizeMiDeviceKey(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[:\-\s]/g, '');
}

/**
 * 在设备列表里按标识查找设备
 *
 * 先做精确匹配（避免误判），再退化为归一化匹配（大小写 / 空格 / mac 分隔符）。
 * 不这样处理时，mac 写成小写或带 `-` 就会「明明配对了却找不到设备」。
 */
export function findMiDevice<T>(
  devices: T[] | undefined,
  did: string | undefined,
  fields: string[],
): T | undefined {
  const key = did?.trim();
  if (!key) {
    return undefined;
  }
  const list = devices ?? [];
  const exact = list.find((device) => fields.some((field) => (device as any)?.[field] === key));
  if (exact) {
    return exact;
  }
  const normalized = normalizeMiDeviceKey(key);
  return list.find((device) =>
    fields.some((field) => normalizeMiDeviceKey((device as any)?.[field]) === normalized),
  );
}
