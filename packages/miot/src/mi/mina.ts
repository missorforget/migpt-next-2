import { clamp } from '@mi-gpt/utils';
import { jsonDecode, jsonEncode } from '@mi-gpt/utils/parse';
import { encodeQuery } from '../utils/codec.js';
import { Debugger } from '../utils/debug.js';
import { uuid } from '../utils/hash.js';
import { Http, refreshMiAccount } from '../utils/http.js';
import { runWithGate } from '../utils/gate.js';
import { logMiRequestError } from '../utils/log.js';
import {
  copyMiAuthFields,
  getMiErrorCode,
  getMiErrorMessage,
  isMiAuthError,
  updateMiAccount,
} from './common.js';
import type { MiAccount, MiConversations, MiNADevice } from './typing.js';

type MiNAAccount = MiAccount & { device: MiNADevice };

/**
 * 最近一次请求失败的信息
 *
 * 上层（消息轮询）靠它区分「凭证失效」和「被限流 / 设备不支持」：
 * 前者要重新登录，后者必须降频，重连反而会加重风控。
 */
export interface MiRequestError {
  code: number | string;
  message: string;
  at: number;
}

export class MiNA {
  account: MiNAAccount;

  /** 最近一次请求失败的信息（请求成功后自动清空） */
  lastError?: MiRequestError;

  constructor(account: MiNAAccount) {
    this.account = account as any;
  }

  /** 最近一次请求失败的信息 */
  getLastError() {
    return this.lastError;
  }

  static async getDevice(account: MiNAAccount): Promise<MiNAAccount> {
    if (account.sid !== 'micoapi') {
      return account;
    }
    const devices = await MiNA.__callMiNA(account, 'GET', '/admin/v2/device_list');
    if (Debugger.debug) {
      console.log('🐛 MiNA 设备列表: ', jsonEncode(devices, { prettier: true }));
    }
    const device = (devices ?? []).find((e: any) =>
      [e.deviceID, e.miotDID, e.name, e.alias, e.mac].includes(account.did),
    );
    if (device) {
      account.device = { ...device, deviceId: device.deviceID };
    } else if (account.did) {
      // 关键：多个音箱共用一个账号时，.mi.json 里缓存着上一个音箱的 device。
      // 若本次 did 没匹配到却留着旧 device，会静默控制到错误的音箱，
      // 而且 account.ts 的「找不到设备」检查也会被绕过。
      (account as any).device = undefined;
    }
    return account;
  }

  private static async __callMiNA(
    account: MiNAAccount,
    method: 'GET' | 'POST',
    path: string,
    _data?: any,
    _retried = false,
  ): Promise<any> {
    const data = {
      ..._data,
      requestId: uuid(),
      timestamp: Math.floor(Date.now() / 1000),
    };
    const url = `https://api2.mina.mi.com${path}`;
    const config = {
      account,
      setAccount: updateMiAccount(account),
      headers: { 'User-Agent': 'MICO/AndroidApp/@SHIP.TO.2A2FE0D7@/2.4.40' },
      cookies: {
        userId: account.userId,
        serviceToken: account.serviceToken,
        sn: account.device?.serialNumber,
        hardware: account.device?.hardware,
        deviceId: account.device?.deviceId,
        deviceSNProfile: account.device?.deviceSNProfile,
      },
    };
    let res: any;
    if (method === 'GET') {
      res = await Http.get(url, data, config);
    } else {
      res = await Http.post(url, encodeQuery(data), config);
    }
    // 登录凭证过期（HTTP 401 或 HTTP 200 + code 401）：重新登录后用新 token 重试一次
    if (!_retried && isMiAuthError(res)) {
      const refreshed = await refreshMiAccount('mina', account);
      if (refreshed) {
        copyMiAuthFields(account, refreshed);
        return MiNA.__callMiNA(account, method, path, _data, true);
      }
    }
    if (!res || res.code !== 0) {
      logMiRequestError('MiNA', path, res);
      return undefined;
    }
    return res.data;
  }

  private async _callMiNA(method: 'GET' | 'POST', path: string, data?: any): Promise<any> {
    return MiNA.__callMiNA(this.account, method, path, data);
  }

  /**
   * 调用小爱音箱上的 ubus 服务
   *
   * 比如：
   *
   * ```ts
   * await MiNA.callUbus("mediaplayer", "player_get_play_status");
   * await MiNA.callUbus("mediaplayer", "player_set_volume", { volume: 100 });
   * ```
   */
  callUbus(scope: string, command: string, _message?: any) {
    const message = jsonEncode(_message ?? {});
    return this._callMiNA('POST', '/remote/ubus', {
      deviceId: this.account.device?.deviceId,
      path: scope,
      method: command,
      message,
    });
  }

  /**
   * 获取设备列表
   */
  getDevices() {
    return this._callMiNA('GET', '/admin/v2/device_list');
  }

  /**
   * 获取设备播放状态
   */
  async getStatus(): Promise<
    | {
        volume: number;
        status: 'idle' | 'playing' | 'paused' | 'stopped' | 'unknown';
        media_type?: number;
        loop_type?: number;
      }
    | undefined
  > {
    const data = await this.callUbus('mediaplayer', 'player_get_play_status');
    const res = jsonDecode(data?.info);
    if (!data || data.code !== 0 || !res) {
      return;
    }
    const map = { 0: 'idle', 1: 'playing', 2: 'paused', 3: 'stopped' } as any;
    return {
      ...res,
      status: map[res.status] ?? 'unknown',
      volume: res.volume,
    };
  }

  /**
   * 获取音量
   */
  async getVolume() {
    const data = await this.getStatus();
    return data?.volume;
  }

  /**
   * 设置音量
   */
  async setVolume(_volume: number) {
    const volume = Math.round(clamp(_volume, 6, 100));
    const res = await this.callUbus('mediaplayer', 'player_set_volume', {
      volume,
    });
    return res?.code === 0;
  }

  /**
   * 播放
   */
  async play({ text, url, save = 0 }: { text?: string; url?: string; save?: 0 | 1 } = {}) {
    let res: any;
    if (url) {
      res = await this.callUbus('mediaplayer', 'player_play_url', {
        url,
        type: 1,
      });
    } else if (text) {
      res = await this.callUbus('mibrain', 'text_to_speech', {
        text,
        save,
      });
    } else {
      res = await this.callUbus('mediaplayer', 'player_play_operation', {
        action: 'play',
      });
    }
    return res?.code === 0;
  }

  /**
   * 暂停播放
   */
  async pause() {
    const res = await this.callUbus('mediaplayer', 'player_play_operation', {
      action: 'pause',
    });
    return res?.code === 0;
  }

  /**
   * 播放或暂停
   */
  async playOrPause() {
    const res = await this.callUbus('mediaplayer', 'player_play_operation', {
      action: 'toggle',
    });
    return res?.code === 0;
  }

  /**
   * 停止播放
   */
  async stop() {
    const res = await this.callUbus('mediaplayer', 'player_play_operation', {
      action: 'stop',
    });
    return res?.code === 0;
  }

  /**
   * 获取对话消息列表
   *
   * - 消息列表从新到旧排序
   * - 从游标处由新到旧拉取
   * - 结果包含游标消息本身
   */
  async getConversations(
    options?: {
      limit?: number;
      timestamp?: number;
    },
    _retried = false,
  ): Promise<MiConversations | undefined> {
    const { limit = 10, timestamp } = options ?? {};
    // 同一账号的对话记录请求串行 + 最小间隔：多台音箱并发轮询时，
    // 同一瞬间打多个请求会被小米判定为刷接口（code 999）。
    const res = await runWithGate(
      `mina:conversation:${this.account.userId ?? 'default'}`,
      () =>
        Http.get(
          'https://userprofile.mina.mi.com/device_profile/v2/conversation',
          {
            limit,
            timestamp,
            requestId: uuid(),
            source: 'dialogu',
            hardware: this.account.device?.hardware,
          },
          {
            account: this.account,
            setAccount: updateMiAccount(this.account),
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Linux; Android 10; 000; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.193 Mobile Safari/537.36 /XiaoMi/HybridView/ micoSoundboxApp/i appVersion/A_2.4.40',
              Referer: 'https://userprofile.mina.mi.com/dialogue-note/index.html',
            },
            cookies: {
              userId: this.account.userId,
              serviceToken: this.account.serviceToken,
              deviceId: this.account.device?.deviceId,
            },
          },
        ),
    );
    if (!_retried && isMiAuthError(res)) {
      const refreshed = await refreshMiAccount('mina', this.account);
      if (refreshed) {
        copyMiAuthFields(this.account, refreshed);
        return this.getConversations(options, true);
      }
    }
    if (!res || res.code !== 0) {
      // 这里是「运行几天后收不到消息」的关键可观测点：原实现只在 debug 下打印
      const code = getMiErrorCode(res);
      this.lastError = { code, message: getMiErrorMessage(res), at: Date.now() };
      // 带上 did / hardware / deviceId，多音箱时能一眼看出是哪台出的问题；
      // deviceId 缺失通常意味着 did 没匹配上账号下的设备（这种也会返回 999）。
      const context = [
        this.account.did ? `did=${this.account.did}` : undefined,
        this.account.device?.hardware ? `hardware=${this.account.device.hardware}` : '缺少 hardware',
        this.account.device?.deviceId ? undefined : '缺少 deviceId',
      ]
        .filter(Boolean)
        .join('，');
      logMiRequestError('MiNA', 'getConversations', res, context);
      return undefined;
    }
    this.lastError = undefined;
    return jsonDecode(res.data);
  }
}
