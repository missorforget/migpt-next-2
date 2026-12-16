import { jsonEncode } from '@mi-gpt/utils/parse';
import { decodeMIoT, encodeMIoT, encodeQuery } from '../utils/codec.js';
import { Debugger } from '../utils/debug.js';
import {
  Http,
  refreshMiAccount,
  registerMiAuthAccount,
  waitMiAccountRefresh,
} from '../utils/http.js';
import { logMiRequestError } from '../utils/log.js';
import { copyMiAuthFields, findMiDevice, isMiAuthError, updateMiAccount } from './common.js';
import type { MIoTDevice, MiAccount } from './typing.js';

type MIoTAccount = MiAccount & { device: MIoTDevice };

/** 等「同账号另一台音箱正在重登」的最长时间（与 MiNA 保持一致） */
const kMiotReloginWaitMs = 8000;

export class MIoT {
  account: MIoTAccount;

  constructor(account: MIoTAccount) {
    this.account = account;
    registerMiAuthAccount('miot', this.account);
  }

  static async getDevice(account: MIoTAccount): Promise<MIoTAccount> {
    if (account.sid !== 'xiaomiio') {
      return account;
    }
    const devices = await MIoT.__callMIoT(account, 'POST', '/home/device_list', {
      getVirtualModel: false,
      getHuamiDevices: 0,
    });
    if (Debugger.debug) {
      console.log('🐛 MIoT 设备列表: ', jsonEncode(devices, { prettier: true }));
    }
    const device = findMiDevice<MIoTDevice>(
      devices?.list as MIoTDevice[] | undefined,
      account.did,
      ['did', 'name', 'mac'],
    );
    if (device) {
      account.device = device;
    } else if (account.did) {
      // 同 MiNA.getDevice：清掉 .mi.json 里缓存的旧设备，避免共用账号时串设备
      (account as any).device = undefined;
    }
    return account;
  }

  private static async __callMIoT(
    account: MIoTAccount,
    method: 'GET' | 'POST',
    path: string,
    _data?: any,
    _retried = false,
  ): Promise<any> {
    const url = `https://api.io.mi.com/app${path}`;
    const config = {
      account,
      setAccount: updateMiAccount(account),
      rawResponse: true,
      validateStatus: () => true,
      headers: {
        'User-Agent': 'MICO/AndroidApp/@SHIP.TO.2A2FE0D7@/2.4.40',
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
        'miot-accept-encoding': 'GZIP',
        'miot-encrypt-algorithm': 'ENCRYPT-RC4',
      },
      cookies: {
        countryCode: 'CN',
        locale: 'zh_CN',
        timezone: 'GMT+08:00',
        timezone_id: 'Asia/Shanghai',
        userId: account.userId,
        cUserId: account.pass?.cUserId,
        PassportDeviceId: account.deviceId,
        serviceToken: account.serviceToken,
        yetAnotherServiceToken: account.serviceToken,
      },
    };
    let res: any;
    if (!account.pass?.ssecurity) {
      // 账号信息不完整（刷新失败 / 缓存损坏）时直接失败，避免签名阶段抛异常
      logMiRequestError('MIoT', path, { code: 'NO_SSECURITY', message: '缺少 ssecurity' });
      return undefined;
    }
    const data = encodeMIoT(method, path, _data, account.pass.ssecurity);
    if (method === 'GET') {
      res = await Http.get(url, data, config);
    } else {
      res = await Http.post(url, encodeQuery(data as any), config);
    }
    // 凭证过期：MIoT 设置了 validateStatus: () => true，HTTP 401 也会走成功分支，
    // 所以必须在响应里判断 401，并重新登录后用新 ssecurity 重新签名请求（不能重放旧 body）
    if (!_retried && isMiAuthError(res)) {
      let refreshed = await refreshMiAccount('miot', account);
      if (!refreshed) {
        // 冷却中会直接返回 undefined（不再发起登录）；并发重登时等它结束
        refreshed = await waitMiAccountRefresh('miot', account, kMiotReloginWaitMs);
      }
      if (refreshed) {
        copyMiAuthFields(account, refreshed);
        return MIoT.__callMIoT(account, method, path, _data, true);
      }
    }
    if (typeof res?.data !== 'string' || Number(res?.status) >= 400) {
      logMiRequestError('MIoT', path, res);
      return undefined;
    }
    try {
      res = await decodeMIoT(
        account.pass.ssecurity,
        data._nonce,
        res.data,
        res.headers['miot-content-encoding'] === 'GZIP',
      );
    } catch (error) {
      // 响应体异常（网关报错页 / 凭证失效返回的非加密内容）不应让轮询崩掉
      logMiRequestError('MIoT', path, { code: 'DECODE_FAILED', message: String(error) });
      return undefined;
    }
    // 少数情况下接口会返回 HTTP 200 + 解密后 code 401
    if (!_retried && isMiAuthError(res)) {
      let refreshed = await refreshMiAccount('miot', account);
      if (!refreshed) {
        // 冷却中会直接返回 undefined（不再发起登录）；并发重登时等它结束
        refreshed = await waitMiAccountRefresh('miot', account, kMiotReloginWaitMs);
      }
      if (refreshed) {
        copyMiAuthFields(account, refreshed);
        return MIoT.__callMIoT(account, method, path, _data, true);
      }
    }
    if (isMiAuthError(res)) {
      logMiRequestError('MIoT', path, res);
      return undefined;
    }
    return res?.result;
  }

  private async _callMIoT(method: 'GET' | 'POST', path: string, data?: any) {
    return MIoT.__callMIoT(this.account, method, path, data);
  }

  /**
   * - datasource=1  优先从服务器缓存读取，没有读取到下发rpc；不能保证取到的一定是最新值
   * - datasource=2  直接下发rpc，每次都是设备返回的最新值
   * - datasource=3  直接读缓存；没有缓存的 code 是 -70xxxx；可能取不到值
   */
  private _callMIoTSpec(command: string, params: any, datasource = 2) {
    return this._callMIoT('POST', `/miotspec/${command}`, {
      params,
      datasource,
    });
  }

  /**
   * 获取 MIoT 设备列表
   */
  async getDevices(getVirtualModel = false, getHuamiDevices = 0) {
    const res = await this._callMIoT('POST', '/home/device_list', {
      getVirtualModel: getVirtualModel,
      getHuamiDevices: getHuamiDevices,
    });
    return res?.list;
  }

  /**
   * 获取 MIoT 设备属性值
   */
  async getProperty(scope: number, property: number) {
    const res = await this._callMIoTSpec('prop/get', [
      {
        did: this.account.device.did,
        siid: scope,
        piid: property,
      },
    ]);
    return (res ?? [])?.[0]?.value;
  }

  /**
   * 设置 MIoT 设备属性值
   */
  async setProperty(scope: number, property: number, value: any) {
    const res = await this._callMIoTSpec('prop/set', [
      {
        did: this.account.device.did,
        siid: scope,
        piid: property,
        value: value,
      },
    ]);
    return (res ?? [])?.[0]?.code === 0;
  }

  /**
   * 调用 MIoT 设备能力指令（你可以在 https://home.miot-spec.com/ 查询具体指令）
   *
   * 比如：
   *
   * ```ts
   * await MIoT.doAction(3, 1);
   * await MIoT.doAction(5, 1, "Hello world, 你好！");
   * ```
   */
  async doAction(scope: number, action: number, args: any = []) {
    const res = await this._callMIoTSpec('action', {
      did: this.account.device.did,
      siid: scope,
      aiid: action,
      in: Array.isArray(args) ? args : [args],
    });
    return res?.code === 0;
  }

  /**
   * 调用 MIoT 设备 RPC 指令
   */
  rpc(method: string, params: any, id = 1) {
    return this._callMIoT('POST', `/home/rpc/${this.account.device.did}`, {
      id,
      method,
      params,
    });
  }
}
