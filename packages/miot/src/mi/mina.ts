import { rmSync } from 'node:fs';
import { clamp, sleep } from '@mi-gpt/utils';
import { jsonDecode, jsonEncode } from '@mi-gpt/utils/parse';
import {
  acquireBudgetSlot,
  extendBudgetCooldown,
  getBudgetCooldownMs,
  getBudgetRate,
  isAdaptiveMode,
  reportBudgetSuccess,
  reportBudgetThrottle,
} from '../utils/budget.js';
import { encodeQuery } from '../utils/codec.js';
import { Debugger } from '../utils/debug.js';
import { runWithGate } from '../utils/gate.js';
import { uuid } from '../utils/hash.js';
import {
  Http,
  refreshMiAccount,
  registerMiAuthAccount,
  waitMiAccountRefresh,
} from '../utils/http.js';
import { readJSON, writeJSON } from '../utils/io.js';
import { logMiNetworkError, logMiRequestError } from '../utils/log.js';
import { storeFile } from '../utils/store.js';
import {
  copyMiAuthFields,
  findMiDevice,
  getMiErrorCode,
  getMiErrorMessage,
  isMiAuthError,
  isMiNetworkError,
  isMiThrottleError,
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
  /**
   * 错误类别
   *
   * - `budget`：本机自适应限速，主动跳过了本次请求（不是失败，也不算被小米限流）
   * - `network`：连接层故障（ECONNRESET / 超时），已自动重试过一次，仍未拿到响应
   * - `parse`：拿到了响应但内容无法解析（不是凭证/网络问题，重新登录解决不了）
   * - 其他/未填：真正请求到了小米并被拒绝
   */
  kind?: 'budget' | 'network' | 'parse';
}

/** 连续多少次 999 之后开始怀疑「不是限流而是凭证问题」，并尝试重新登录 */
const kThrottleReloginAfter = 3;

/**
 * 「连续 999」必须持续这么久，才认为账号真的被卡住
 *
 * 3 台音箱共用一个账号时，一次小米窗口内的 3 次失败（来自 3 台不同音箱、
 * 前后 3~4 秒）就会被数成「连续 3 次」，于是触发一次毫无意义的重登 + 30 秒
 * 冷却。现场一夜里重登 6 次、冷却 5 次，而这段时间**一条消息都没有**——
 * 用户什么都没说，系统却在反复自伤。
 *
 * 真故障的特征是「持续」而不是「凑够次数」。加一道时间跨度后：
 * - 3 台共号：3~4 秒凑够的不再升级，只有真的连续失败满 8 秒才动；
 * - 单台部署：阈值从 3 次（5.4 秒）推迟到 5 次（9 秒），代价可以接受。
 */
const kThrottleStreakWindowMs = 8_000;

/** 两次「因 999 而重新登录」之间的最小间隔：重登本身也是请求，不能太频繁 */
const kThrottleReloginCooldownMs = 10 * 60 * 1000;

/** 等「另一台音箱正在重登」的最长时间（重登本身通常 1~3 秒） */
const kThrottleReloginWaitMs = 8000;

/** 账号级冷却时长（逐级加长）：期间完全不发请求，等风控窗口自然过期 */
const kThrottleCooldownMs = [30_000, 120_000, 300_000, 900_000, 1_800_000, 3_600_000];

/**
 * 固定节奏模式下，账号级熔断只停这么久
 *
 * 现场日志里 999 只占 1~3%，却因为「连续 3 次」触发了 30 秒 → 2 分钟 → … → 1 小时
 * 的阶梯，结果音箱安静了大半小时。固定节奏下失败只是「这轮没拿到」，短停一下
 * 让过瞬时集群就够；真正的长停留给 `MIGPT_ADAPTIVE=1`。
 */
const kSimpleAccountCooldownMs = 30_000;

/**
 * 冷却结束后的「单台探活」锁的有效期
 *
 * 冷却一到，3 台音箱的循环会几乎同时醒来。若 3 个请求一起打出去，
 * 小米大概率再次判定为刷接口，于是又 999、又冷却——每次恢复都自伤一次，
 * 所以只允许一台先探；这台万一卡在退避里没醒，超过这个时间就换下一台。
 */
const kProbeLeaseMs = 15_000;

/**
 * 额度排满时最多等多久再放弃本轮
 *
 * 100 次/分钟 ≈ 每 0.6 秒补充一个令牌。以前是「拿不到立刻跳过、睡一个心跳
 * （1.8 秒）再来」，等于把 0.6 秒能解决的事拖成两秒；现在等最多 1 秒，
 * 绝大多数情况能直接等到令牌，连续追问时的体感延迟明显变小。
 * 等待只发生在这一台音箱的循环里，不占名额、不影响其他音箱。
 */
const kBudgetWaitMs = 1000;

/**
 * 网络层错误（ECONNRESET / socket hang up）的重试间隔
 *
 * 第一次失败通常是因为复用到了一条已经死掉的 keep-alive 连接，
 * 补一点间隔再发，就会走新的连接，成功率高且不会形成重试风暴。
 */
const kNetworkRetryDelayMs = 400;

/**
 * 限流状态落盘文件
 *
 * 只放内存的话，`docker restart` 一次冷却就清零，重启后立刻又三台一起打满，
 * 账号永远走不出风控。落盘后重启会继续等冷却结束。
 */
const throttleFile = () => storeFile('.migpt-throttle.json', process.cwd());

/**
 * 账号级熔断状态
 *
 * 按 userId 共享：多台音箱共用一个小米账号时，被风控的一定是整个账号，
 * 逐台退避只会让请求一直踩在风控线上，必须整账号一起冷下来。
 */
interface AccountThrottleState {
  /** 连续 999 / 429 次数（任意一台请求成功就清零） */
  streak: number;
  /**
   * 这一轮连续失败的起点（0 表示还没有起点）
   *
   * 只靠 `streak` 计数会被「多台音箱各失败一次」凑数凑上去，必须同时看跨度。
   */
  streakSince: number;
  /** 冷却截止时间（时间戳，0 表示没有冷却） */
  cooldownUntil: number;
  /** 冷却等级（决定下一次冷却多长） */
  cooldownLevel: number;
  /** 上一次「因 999 而重新登录」的时间 */
  lastReloginAt: number;
  /** 冷却刚结束：必须先由一台音箱探活成功，其余音箱才允许恢复 */
  pendingProbe: boolean;
  /** 当前持有探活资格的音箱 */
  probeDid?: string;
  /** 探活资格的开始时间（用于超时换人） */
  probeAt: number;
  /** 是否已从磁盘恢复过状态 */
  loaded: boolean;
  /**
   * 正在进行的重新登录（同账号并发 999 时共享）
   *
   * 不落盘；只用于「另一台音箱正在重登时等它结束，别在重登期间写冷却」。
   */
  reloginTask?: Promise<MiAccount | undefined>;
}

const throttleStates = new Map<string, AccountThrottleState>();

/** 每个账号的磁盘加载 Promise：并发调用等同一个读盘结果，读完才会继续 */
const throttleLoads = new Map<string, Promise<void>>();

/**
 * 限流状态文件的进程内快照
 *
 * 以前 `saveThrottleState` 每次都要「读整个文件 → 改一个 key → 写回」：
 * 并发保存时两次读改写会交错，旧快照可能覆盖新快照；每次状态变化也平白
 * 多一次磁盘读。现在整个进程只读一次，之后只改内存里的最新快照，由
 * `writeJSON` 的按路径串行队列依次原子落盘。
 */
let throttleFileCache: Record<string, any> | undefined;
let throttleFileLoading: Promise<Record<string, any>> | undefined;
let throttleFileEpoch = 0;

function loadThrottleFile(): Promise<Record<string, any>> {
  if (throttleFileCache) {
    return Promise.resolve(throttleFileCache);
  }
  if (!throttleFileLoading) {
    const epoch = throttleFileEpoch;
    throttleFileLoading = (async () => {
      let loaded: Record<string, any> = {};
      try {
        const all: any = await readJSON(throttleFile());
        if (all && typeof all === 'object' && !Array.isArray(all)) {
          loaded = all as Record<string, any>;
        }
      } catch {
        // 读不到 / 格式坏了就从空表开始
      }
      if (epoch === throttleFileEpoch) {
        throttleFileCache = loaded;
        throttleFileLoading = undefined;
      }
      return loaded;
    })();
  }
  return throttleFileLoading;
}

/** 从磁盘恢复该账号的限流状态（每个账号只读一次盘；并发调用等同一个 Promise） */
function loadThrottleState(key: string, state: AccountThrottleState): Promise<void> {
  if (state.loaded) {
    return Promise.resolve();
  }
  const existing = throttleLoads.get(key);
  if (existing) {
    return existing;
  }
  const task = (async () => {
    try {
      const all = await loadThrottleFile();
      const saved = all?.[key];
      if (!saved) {
        return;
      }
      const until = Number(saved.cooldownUntil) || 0;
      const level = Number(saved.cooldownLevel) || 0;
      const now = Date.now();
      state.cooldownLevel = level;
      state.streak = Number(saved.streak) || 0;
      state.streakSince = Number(saved.streakSince) || 0;
      if (until > now) {
        // 固定节奏模式下不要把上次可能长达一小时的学习结果原样沿用，
        // 最多等一个短停周期，避免「重启一次又安静半小时」
        const capped = isAdaptiveMode() ? until : Math.min(until, now + kSimpleAccountCooldownMs);
        state.cooldownUntil = capped;
        // 冷却期本身已经把旧的连续失败计数「截断」了。保留它会让冷却到期后的
        // 第一次探活失败立刻再次满足 escalate，等于刚恢复就又被关 30 秒。
        // 冷却等级仍保留（真没恢复时下一次仍会逐步加长），只重置连续计数。
        state.streak = 0;
        state.streakSince = 0;
        // 同步给预算层：否则轮询循环不知道在冷却，会按额度节奏白醒一轮又一轮
        extendBudgetCooldown(key, capped);
        console.warn(
          `⚠️ 账号（${key}）上次运行留下的限流冷却还没结束，继续暂停 ${Math.ceil(
            (capped - now) / 1000,
          )} 秒（重启不会让冷却提前失效）`,
        );
      } else if (until > 0) {
        // 冷却期已经过去了，但账号是否真的解封还不确定：先单台探活
        state.pendingProbe = true;
        state.streak = 0;
        state.streakSince = 0;
      }
    } catch {
      // 读不到/格式坏了就当没有，不影响正常轮询
    } finally {
      // 必须等真正读完才标记 loaded：以前先置 loaded=true 再 await 读盘，
      // 同账号其余音箱会跳过等待、带着空冷却冲出去发请求
      state.loaded = true;
    }
  })();
  throttleLoads.set(key, task);
  task.then(() => {
    if (throttleLoads.get(key) === task) {
      throttleLoads.delete(key);
    }
  });
  return task;
}

/** 把该账号的限流状态落盘（失败不影响运行） */
async function saveThrottleState(key: string, state: AccountThrottleState) {
  try {
    const all = await loadThrottleFile();
    all[key] = {
      cooldownUntil: state.cooldownUntil,
      cooldownLevel: state.cooldownLevel,
      streak: state.streak,
      streakSince: state.streakSince,
      updatedAt: Date.now(),
    };
    await writeJSON(throttleFile(), all);
  } catch {
    // 磁盘只读 / 无权限时忽略：退化为纯内存熔断
  }
}

export class MiNA {
  account: MiNAAccount;

  /** 最近一次请求失败的信息（请求成功后自动清空） */
  lastError?: MiRequestError;

  constructor(account: MiNAAccount) {
    this.account = account as any;
    registerMiAuthAccount('mina', this.account);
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
    const device = findMiDevice<MiNADevice>(devices as MiNADevice[] | undefined, account.did, [
      'deviceID',
      'miotDID',
      'name',
      'alias',
      'mac',
    ]);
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

  /**
   * 获取账号下的音箱列表（排障用）
   *
   * 用来确认 `did` 到底有没有匹配到设备、以及设备真实支持的 hardware，
   * 比在代码里猜「这台是不是不支持对话记录接口」可靠得多。
   */
  async listDevices(): Promise<MiNADevice[]> {
    const devices = await this._callMiNA('GET', '/admin/v2/device_list');
    return devices ?? [];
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
      let refreshed = await refreshMiAccount('mina', account);
      if (!refreshed) {
        // 同账号另一台音箱正在重登：等它结束再重试，别把并发重入当成刷新失败
        refreshed = await waitMiAccountRefresh('mina', account, kThrottleReloginWaitMs);
      }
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
    /**
     * 跳过预算取号（重登后的重试专用）
     *
     * 重试用的是「上一次已经取过的名额」：一次逻辑请求只该消耗一个令牌。
     * 不跳过的话，重登成功后若刚好桶空，会拿到 `budget` 跳过——白跑一趟登录，
     * 消息还得再等一轮。
     */
    _skipBudget = false,
  ): Promise<MiConversations | undefined> {
    const key = this.account.userId ?? 'default';
    const state = await this._throttleState();
    const selfKey = this.account.did ?? 'default';
    const now = Date.now();

    // 账号级冷却：同一账号被连续拒绝后，先把整个账号的请求停掉一段时间。
    // 逐台各自重试只会持续踩线，小米的风控窗口反而越拉越长。
    if (state.cooldownUntil > now) {
      this.lastError = {
        code: 999,
        message: `账号限流冷却中，${Math.ceil((state.cooldownUntil - now) / 1000)} 秒后重试`,
        at: now,
      };
      return undefined;
    }
    // 冷却刚到期：进入「单台探活」阶段，只有一台先发请求，
    // 避免 3 台同时探活又把账号打回冷却（这是过去「一直恢复不了」的直接原因）
    if (state.cooldownUntil > 0) {
      state.cooldownUntil = 0;
      state.pendingProbe = true;
      state.probeDid = undefined;
      await saveThrottleState(key, state);
    }
    if (state.pendingProbe) {
      if (!state.probeDid || now - state.probeAt > kProbeLeaseMs) {
        state.probeDid = selfKey;
        state.probeAt = now;
      } else if (state.probeDid !== selfKey) {
        this.lastError = {
          code: 999,
          message: '账号恢复中，先由一台音箱探活（其余音箱暂停请求）',
          at: now,
        };
        return undefined;
      }
    }

    // 账号级自适应预算：3 台音箱分这口额度，宁可慢一点，也别把账号又顶进风控。
    // 排满时等最多 1 秒（详见 kBudgetWaitMs），等不到才跳过本轮。
    if (!_skipBudget && !(await acquireBudgetSlot(key, kBudgetWaitMs))) {
      // 冷却和「额度排满」是两件事，混在一句里会让人以为额度不够，其实是被风控了
      const cooling = getBudgetCooldownMs(key);
      this.lastError = {
        kind: 'budget',
        code: 999,
        message:
          cooling > 0
            ? `账号风控冷却中，还有 ${Math.ceil(cooling / 1000)} 秒（期间不发请求）`
            : `账号请求预算已用尽（${getBudgetRate(key)} 次/分钟），本轮跳过`,
        at: Date.now(),
      };
      return undefined;
    }

    let res = await this.requestConversations(options);

    // 连接层抖动（keep-alive 复用了一条已被服务端关掉的连接）重发一次基本都能过。
    // 不重试的话，一次 ECONNRESET 会被记成「拉取失败」，攒几次就可能触发重新登录，
    // 而重新登录本身又会惊动小米风控——用小代价换掉整条诡异链路。
    if (isMiNetworkError(res)) {
      await sleep(kNetworkRetryDelayMs);
      res = await this.requestConversations(options);
    }

    if (!_retried && isMiAuthError(res)) {
      let refreshed = await this._reloadAccount();
      if (!refreshed) {
        // 冷却中会立刻返回 undefined（不会重复登录）；并发重登则在这里等前一次
        // 结束，多台共用账号时只有真正刷新成功的那次会继续重试
        refreshed = await waitMiAccountRefresh('mina', this.account, kThrottleReloginWaitMs);
      }
      if (refreshed) {
        copyMiAuthFields(this.account, refreshed);
        return this.getConversations(options, true, true);
      }
    }
    if (!res || res.code !== 0) {
      // 网络层错误：不降额、不重登、不计入「被限流」，只留一行 🔌 提示
      if (isMiNetworkError(res)) {
        this.lastError = {
          kind: 'network',
          code: (res as any)?.code ?? '网络',
          message: getMiErrorMessage(res),
          at: Date.now(),
        };
        logMiNetworkError(
          'MiNA',
          'getConversations',
          res,
          [this.account.did ? `did=${this.account.did}` : undefined].filter(Boolean).join('，'),
        );
        return undefined;
      }
      // 这里是「运行几天后收不到消息」的关键可观测点：原实现只在 debug 下打印
      const code = getMiErrorCode(res);
      // 真被小米拒了：把账号预算砍半，避免「成功一次就满速」的抖动
      if (isMiThrottleError(res)) {
        reportBudgetThrottle(key);
      }
      this.lastError = { code, message: getMiErrorMessage(res), at: Date.now() };
      // 带上 did / hardware / deviceId，多音箱时能一眼看出是哪台出的问题；
      // deviceId 缺失通常意味着 did 没匹配上账号下的设备（这种也会返回 999）。
      const context = [
        this.account.did ? `did=${this.account.did}` : undefined,
        this.account.device?.hardware
          ? `hardware=${this.account.device.hardware}`
          : '缺少 hardware',
        this.account.device?.deviceId ? undefined : '缺少 deviceId',
      ]
        .filter(Boolean)
        .join('，');
      logMiRequestError('MiNA', 'getConversations', res, context);

      // 999 / 429：先怀疑「凭证失效伪装成 999」，再怀疑「账号被限流」
      const recovered = await this._handleSoftFailure(code, state, key);
      if (recovered) {
        return this.getConversations(options, true, true);
      }
      return undefined;
    }
    // 成功请求：清空账号级熔断状态
    if (state.pendingProbe) {
      console.log('✅ 账号限流已解除（探活成功），其余音箱恢复轮询');
    }
    const wasThrottled = state.cooldownLevel > 0 || state.pendingProbe || state.streak > 0;
    state.streak = 0;
    state.streakSince = 0;
    state.cooldownLevel = 0;
    state.pendingProbe = false;
    state.probeDid = undefined;
    state.probeAt = 0;
    this.lastError = undefined;
    if (wasThrottled) {
      await saveThrottleState(key, state);
    }
    reportBudgetSuccess(key);
    const data = jsonDecode(res.data);
    if (!data) {
      // 请求成功但 data 为空 / 不是合法 JSON：必须留下错误信息，否则上层只看到
      // 「失败次数增长但 lastError 为空」，会被当成凭证问题触发无意义的重连。
      this.lastError = {
        kind: 'parse',
        code: 'parse',
        message: '对话记录响应无法解析（data 为空或不是合法 JSON）',
        at: Date.now(),
      };
      return undefined;
    }
    return data;
  }

  /**
   * 直接请求对话记录接口，返回小米原始响应（不做任何兜底）
   *
   * 排障脚本需要看到原始 `code` / `message` 才能判断 999 的真实含义；
   * 正常轮询走 `getConversations`，不要直接调用这个方法。
   */
  async requestConversations(options?: { limit?: number; timestamp?: number }) {
    const { limit = 10, timestamp } = options ?? {};
    // 同一账号的对话记录请求串行 + 最小间隔：多台音箱并发轮询时，
    // 同一瞬间打多个请求会被小米判定为刷接口（code 999）。
    return runWithGate(`mina:conversation:${this.account.userId ?? 'default'}`, () =>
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
  }

  /**
   * 重新登录并返回最新账号
   *
   * 抽成方法是为了测试能替换掉（真实重登会打 account.xiaomi.com）。
   */
  async _reloadAccount() {
    return refreshMiAccount('mina', this.account);
  }

  /**
   * 处理 999 / 429 这类「软失败」
   *
   * 过去的实现把它一口咬定为「限流」，于是只会降频，永远不会重新登录；
   * 但如果 999 其实是 serviceToken 失效的伪装，就会永久卡死。
   * 这里改成两步：
   * 1. 连续 3 次 999 → 先重新登录一次，若 token 变了说明是凭证问题，重试即可恢复；
   * 2. 重登后仍然 999 → 判定为账号级限流，整个账号冷却（30s→2min→5min→15min→30min 逐级加长），期间不发请求。
   *
   * @returns 是否已刷新凭证、值得立刻重试一次
   */
  private async _handleSoftFailure(
    code: number | string,
    state: AccountThrottleState,
    key: string,
  ): Promise<boolean> {
    if (Number(code) !== 999 && Number(code) !== 429) {
      return false;
    }
    const now = Date.now();
    if (state.streakSince === 0) {
      state.streakSince = now;
    }
    state.streak += 1;

    // 「凑够 3 次」不等于「持续失败」：3 台共号时 3 次失败可能只隔 3 秒，
    // 那是同一个小米窗口里的正常抖动，重登和冷却只会把它变成真故障。
    const sustained = now - state.streakSince >= MiNA.throttleStreakWindowMs;
    const escalate = state.streak >= kThrottleReloginAfter && sustained;

    if (escalate) {
      // 同账号另一台音箱正在重登：等它结束再决定，别在重登期间提前写冷却——
      // 否则第一台重登成功回来重试时，会先被刚写入的冷却拦住，白登一趟还停 30 秒
      const inFlight = state.reloginTask;
      if (inFlight) {
        const refreshed = await inFlight;
        if (refreshed?.serviceToken) {
          copyMiAuthFields(this.account, refreshed);
          state.streak = 0;
          state.streakSince = 0;
          return true;
        }
      } else if (now - state.lastReloginAt >= kThrottleReloginCooldownMs) {
        state.lastReloginAt = now;
        console.warn(
          `⚠️ MiNA 连续 ${state.streak} 次 999，先确认是不是凭证失效（999 也可能是 token 过期的伪装）…`,
        );
        const task = (async () => {
          let refreshed = await this._reloadAccount();
          if (!refreshed) {
            // 多台音箱同时 999 时，只有第一台能真的重登，其余几台拿到的是重入保护
            // 的 undefined。这里等前一次重登结束再判断，别把「别人正在登」当成
            // 「token 没变 → 一定是限流」。
            refreshed = await waitMiAccountRefresh('mina', this.account, kThrottleReloginWaitMs);
          }
          return refreshed;
        })();
        state.reloginTask = task;
        let refreshed: MiAccount | undefined;
        try {
          refreshed = await task;
        } finally {
          if (state.reloginTask === task) {
            state.reloginTask = undefined;
          }
        }
        if (refreshed?.serviceToken) {
          const tokenChanged = refreshed.serviceToken !== this.account.serviceToken;
          copyMiAuthFields(this.account, refreshed);
          state.streak = 0;
          state.streakSince = 0;
          // 不拿「token 字符串有没有变」当判据：同一次会话重登拿到同一个
          // serviceToken 是正常现象（xiaogpt 也是重登后无条件重试一次）。
          // 是否真的是限流，交给这次重试的结果说话。
          console.log(
            `✅ 已重新登录 MiNA（serviceToken ${tokenChanged ? '已更新' : '未变化，同一会话'}），重试对话记录接口…`,
          );
          return true;
        }
        console.warn(
          '⚠️ 重新登录失败（账号/密码/passToken 可能已失效），本轮判定为账号级限流并进入冷却。',
        );
      }
    }

    // 冷却同样要求「持续失败」：短促的一簇 999 只跳过本轮，别让整个账号停 30 秒。
    if (escalate) {
      const cooldownNow = Date.now();
      // 另一台已经先写入冷却（比如它刚重登失败）：不重复写，更不能把等级再加一档
      if (state.cooldownUntil > cooldownNow) {
        return false;
      }
      const adaptive = isAdaptiveMode();
      const delay = adaptive
        ? kThrottleCooldownMs[Math.min(state.cooldownLevel, kThrottleCooldownMs.length - 1)]!
        : kSimpleAccountCooldownMs;
      state.cooldownUntil = cooldownNow + delay;
      if (adaptive) {
        state.cooldownLevel = Math.min(state.cooldownLevel + 1, kThrottleCooldownMs.length - 1);
      }
      // 进入冷却后旧 streak 已经失去意义：冷却是一段完全静默期，不能拿
      // 冷却前的 3 次失败继续作为「恢复后仍持续失败」的证据。
      state.streak = 0;
      state.streakSince = 0;
      // 预算层也要停：它决定轮询节奏与 📊 状态，不同步就会出现「额度正常、零 999，
      // 但一次请求都没发」的假健康
      extendBudgetCooldown(key, state.cooldownUntil);
      // 冷却结束后重新走「单台探活」，不要三台一起冲
      state.pendingProbe = false;
      state.probeDid = undefined;
      await saveThrottleState(key, state);
      console.warn(`⚠️ 账号（${key}）的对话记录接口持续被拒（999）。`);
      console.warn(
        `   已暂停该账号下所有音箱的轮询 ${Math.round(
          delay / 1000,
        )} 秒（期间不发任何请求），冷却结束后只由一台音箱先探活；若 3 台同时 999，基本都是账号级问题，调大单台 heartbeat 没用。`,
      );
      if (adaptive && state.cooldownLevel >= kThrottleCooldownMs.length - 1) {
        console.warn(
          '   连续多轮冷却都没恢复：建议先停掉服务 1~2 小时（期间别用任何第三方工具拉对话记录），或用 `pnpm diag` 确认接口返回；账号风控窗口通常以小时计。',
        );
      }
    }
    return false;
  }

  /** 账号级熔断状态（按 userId 共享，多台音箱同账号时一起生效） */
  private async _throttleState(): Promise<AccountThrottleState> {
    const key = this.account.userId ?? 'default';
    let state = throttleStates.get(key);
    if (!state) {
      state = {
        streak: 0,
        streakSince: 0,
        cooldownUntil: 0,
        cooldownLevel: 0,
        lastReloginAt: 0,
        pendingProbe: false,
        probeAt: 0,
        loaded: false,
      };
      throttleStates.set(key, state);
    }
    await loadThrottleState(key, state);
    return state;
  }

  /**
   * 「连续 999」升级为熔断所需的时间跨度（毫秒）
   *
   * 生产值 8 秒；测试里可以设成 0 直接验证「升级之后」的行为，
   * 不必真的 sleep 八秒。
   */
  static throttleStreakWindowMs = kThrottleStreakWindowMs;

  /** 重置账号级熔断状态（测试用；同时清掉落盘的冷却，保证每次测试互不影响） */
  static resetThrottleState() {
    throttleStates.clear();
    throttleLoads.clear();
    throttleFileCache = undefined;
    throttleFileLoading = undefined;
    throttleFileEpoch += 1;
    try {
      rmSync(throttleFile(), { force: true });
    } catch {
      // 文件不存在 / 无权限都无所谓
    }
  }
}
