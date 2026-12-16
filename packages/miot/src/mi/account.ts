import { redactSensitive } from '@mi-gpt/utils/redact';
import { encodeQuery, parseAuthPass } from '../utils/codec.js';
import { md5, sha1 } from '../utils/hash.js';
import { Http } from '../utils/http.js';
import { MiNA } from './mina.js';
import { MIoT } from './miot.js';
import type { MiAccount, MiPass } from './typing.js';

const kLoginAPI = 'https://account.xiaomi.com/pass';

export async function getAccount(_account: MiAccount): Promise<MiAccount | undefined> {
  let account = _account;
  let res = await Http.get(
    `${kLoginAPI}/serviceLogin`,
    { sid: account.sid, _json: true, _locale: 'zh_CN' },
    { cookies: _getLoginCookies(account) },
  );
  if (res.isError) {
    console.error('❌ 登录失败', redactSensitive(res));
    return undefined;
  }
  let pass = parseAuthPass(res);
  if (pass.code !== 0) {
    // 只配了 passToken 时没有密码可算 hash，这里必须给出明确提示，
    // 否则会在 md5(undefined) 处抛出难懂的类型错误
    if (!account.password) {
      console.error('❌ passToken 已失效，且没有配置 password，无法自动重新登录');
      console.log('💡 请重新获取 passToken，或在 config.js 里补充 userId + password');
      return undefined;
    }
    // 登录态失效，重新登录
    const data = {
      _json: 'true',
      qs: pass.qs,
      sid: account.sid,
      _sign: pass._sign,
      callback: pass.callback,
      user: account.userId,
      hash: md5(account.password).toUpperCase(),
    };
    res = await Http.post(`${kLoginAPI}/serviceLoginAuth2`, encodeQuery(data), {
      cookies: _getLoginCookies(account),
    });
    if (res.isError) {
      console.error('❌ OAuth2 登录失败', redactSensitive(res));
      return undefined;
    }
    pass = parseAuthPass(res);
  }
  if (pass.notificationUrl?.includes('identity/authStart')) {
    console.error('❌ 本次登录需要验证码，请使用 passToken 重新登录');
    console.log('💡 获取 passToken 教程：https://github.com/idootop/migpt-next/issues/4');
    return undefined;
  }
  // 87001 = 需要验证码（小米风控常见），此时密码往往是对的，
  // 但账号密码登录走不通，只能改用 passToken
  if (Number(pass.code) === 87001 || pass.captchaUrl) {
    console.error(
      `❌ 本次登录被要求输入验证码（${pass.description ?? '小米风控'}），账号密码登录走不通`,
    );
    console.log('💡 请改用 passToken 登录：https://github.com/idootop/migpt-next/issues/4');
    console.log('   或在常用网络/设备上登录一次小米官网，过掉安全验证后再试');
    return undefined;
  }
  if (!pass.location || !pass.nonce || !pass.passToken) {
    console.error(`❌ 登录失败：${pass.description ?? '请检查账号密码是否正确'}`);
    return undefined;
  }
  // 刷新登录态
  const serviceToken = await _getServiceToken(pass);
  if (!serviceToken) {
    return undefined;
  }
  // 只配置 passToken 时配置里往往没有 userId：登录响应里的 pass.userId 要回填进账号，
  // 否则 account.userId 一直是空的，上层按账号分桶的限速 / 冷却 / 日志全部退化成 default
  const resolvedUserId = String(account.userId ?? pass.userId ?? '').trim();
  account = {
    ...account,
    ...(resolvedUserId ? { userId: resolvedUserId } : {}),
    pass,
    serviceToken,
  };
  account = await MiNA.getDevice(account as any);
  account = await MIoT.getDevice(account as any);
  if (account.did && !account.device) {
    console.error(`❌ 找不到设备：${account.did}`);
    console.log(
      '🐛 请检查你的 did 与米家中的设备名称是否一致。注意错别字、空格和大小写，比如：音响 👉 音箱',
    );
    console.log(
      '💡 建议打开 debug 选项，查看目标设备的真实 name、miotDID 或 mac 地址，更新 did 参数',
    );
    return undefined;
  }
  return account;
}

function _getLoginCookies(account: MiAccount) {
  return {
    userId: account.userId,
    deviceId: account.deviceId,
    passToken: account.pass?.passToken,
  };
}

async function _getServiceToken(pass: MiPass): Promise<string | undefined> {
  const { location, nonce, ssecurity } = pass ?? {};
  const res = await Http.get(
    location!,
    {
      _userIdNeedEncrypt: true,
      clientSign: sha1(`nonce=${nonce}&${ssecurity}`),
    },
    { rawResponse: true },
  );

  const cookies = res.headers?.['set-cookie'] ?? [];
  for (const cookie of cookies) {
    if (cookie.includes('serviceToken')) {
      return cookie.split(';')[0].replace('serviceToken=', '');
    }
  }
  console.error('❌ 获取 Mi Service Token 失败', redactSensitive(res));
  return undefined;
}
