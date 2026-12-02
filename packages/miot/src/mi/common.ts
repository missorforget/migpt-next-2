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
