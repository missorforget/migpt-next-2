import {
  MIoT,
  MiNA,
  type MiServiceConfig as _MiServiceConfig,
  getMIoT,
  getMiNA,
  logMiProxyPolicy,
} from '@mi-gpt/miot';
import { jsonEncode } from '@mi-gpt/utils/parse';
import {
  type MiSpeakerCapability,
  kDefaultSpeakerCapability,
  resolveSpeakerCapability,
  resolveSpeakerModel,
} from './model.js';
import { assert } from './utils.js';

export type MiServiceConfig = _MiServiceConfig;

/**
 * 一次账号登录的结果，供同一账号下的多台音箱复用
 *
 * 为什么要复用：`getMiNA()` / `getMIoT()` 每调用一次就是一次**完整登录**
 * （serviceLogin → serviceToken → device_list）。3 台音箱 = 6 次登录，
 * 全部集中在启动后几秒内，同账号多设备密集登录很容易被小米判定异常，
 * 表现为「服务起得来，但对话记录接口一直 999」。
 */
interface AccountSession {
  miNA?: any;
  miOT?: any;
}

/** 账号身份标识：同一 userId / passToken 视为同一账号 */
function accountKey(item: MiSpeakerDeviceConfig): string {
  const userId = toTrimmedString(item.userId);
  if (userId) {
    return `uid:${userId}`;
  }
  const passToken = toTrimmedString(item.passToken);
  if (passToken) {
    return `pass:${passToken.slice(-12)}`;
  }
  return 'default';
}

/**
 * 重连用的账号登录会话缓存（按账号键，60 秒内有效）
 *
 * 多台同账号音箱先后重连时复用同一次登录结果（只做设备绑定），
 * 避免每台都各做两次完整登录（MiNA + MIoT）。TTL 很短：缓存的 token
 * 真失效时 `_connect` 绑定失败，调用方会丢弃缓存重新完整登录一次。
 */
const kReconnectSessionTtlMs = 60_000;
const reconnectSessions = new Map<string, { session: AccountSession; at: number }>();

/** init 代数：每次 init 递增，旧一代登录醒来后凭它作废自己的结果 */
let miInitSeq = 0;

function getReconnectSession(key: string): AccountSession {
  const now = Date.now();
  const cached = reconnectSessions.get(key);
  if (cached && now - cached.at <= kReconnectSessionTtlMs) {
    return cached.session;
  }
  const session: AccountSession = {};
  reconnectSessions.set(key, { session, at: now });
  return session;
}

/**
 * 把账号字段归一化成字符串
 *
 * config.js 手写 `userId: 1234567`（数字）很常见，直接 `.trim()` 会让服务在
 * 启动阶段抛 `item.userId.trim is not a function`，报错里还看不出是哪个字段。
 */
function toTrimmedString(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text = String(value).trim();
  return text || undefined;
}

/**
 * 用已登录的账号绑定一台设备（不再重新登录）
 *
 * 只复制认证信息、把 did / device 换成当前音箱，
 * 避免多音箱共用账号时互相覆盖设备信息。
 */
async function bindMiNA(base: any, did: string): Promise<MiNA | undefined> {
  const account = { ...base, did, device: undefined };
  await MiNA.getDevice(account);
  if (!account.device) {
    return undefined;
  }
  return new MiNA(account);
}

async function bindMIoT(base: any, did: string): Promise<MIoT | undefined> {
  const account = { ...base, did, device: undefined };
  await MIoT.getDevice(account);
  if (!account.device) {
    return undefined;
  }
  return new MIoT(account);
}

/**
 * 小米账号凭据（可放在顶层供所有音箱共用）
 */
export interface MiAccountConfig {
  /** 小米 ID（一串数字，不是手机号或邮箱） */
  userId?: string;
  /** 小米账号密码 */
  password?: string;
  /** 小米账号 passToken（与 userId + password 二选一） */
  passToken?: string;
}

/**
 * 一组账号凭据是否完整可用
 */
export function hasAccountCredentials(account?: MiAccountConfig): boolean {
  return !!account?.passToken || (!!account?.userId && !!account?.password);
}

/**
 * 取出凭据字段（避免把 did / model 等其他配置一起继承过去）
 */
function pickAccount(account?: MiAccountConfig): MiAccountConfig {
  const result: MiAccountConfig = {};
  const userId = toTrimmedString(account?.userId);
  const password = toTrimmedString(account?.password);
  const passToken = toTrimmedString(account?.passToken);
  if (userId) {
    result.userId = userId;
  }
  if (password) {
    result.password = password;
  }
  if (passToken) {
    result.passToken = passToken;
  }
  return result;
}

/**
 * 提取共享账号：顶层 account 优先，其次顶层的 userId/password/passToken，
 * 最后才是数组里第一个填了账号的音箱（兼容旧写法）
 */
export function getSharedAccount(
  config: MiAccountConfig & { account?: MiAccountConfig },
): MiAccountConfig {
  const nested = pickAccount(config?.account);
  if (hasAccountCredentials(nested)) {
    return nested;
  }
  const flat = pickAccount(config);
  if (hasAccountCredentials(flat)) {
    return flat;
  }
  return {};
}

/**
 * 账号凭据继承
 *
 * 多个音箱共用一个小米账号时，只需分别填写各自的 did，账号写一次即可：
 * 1. 顶层 `account: { userId, password }`（推荐）
 * 2. 顶层 `userId` / `password` / `passToken`
 * 3. 数组里第一个音箱里写账号（旧写法）
 *
 * 某个音箱自带完整账号时优先用它，因此仍支持多音箱分属不同账号。
 * 只写了半套（如只有 userId 没有 password）视为配置错误，直接沿用共享账号，
 * 避免把 A 账号的 userId 和 B 账号的 password 拼在一起。
 */
export function inheritSpeakerCredentials(
  configs: MiSpeakerDeviceConfig[],
  sharedAccount: MiAccountConfig,
): MiSpeakerDeviceConfig[] {
  const firstLocal = pickAccount(configs.find((c) => hasAccountCredentials(c)));
  const fallback = hasAccountCredentials(sharedAccount) ? pickAccount(sharedAccount) : firstLocal;
  if (!hasAccountCredentials(fallback)) {
    return configs;
  }
  return configs.map((item) => {
    if (hasAccountCredentials(item)) {
      return item;
    }
    if (item.userId || item.password || item.passToken) {
      console.warn(
        `⚠️ 音箱（${item.did}）的账号信息不完整（userId 和 password 需成对填写，或只用 passToken），已改用共享账号`,
      );
    }
    return { ...item, ...fallback };
  });
}

/**
 * 单个音箱的配置（不同型号的音箱只需分别填写对应的 did）
 */
export interface MiSpeakerDeviceConfig extends MiServiceConfig {
  /**
   * 音箱型号（可选）
   *
   * 一般情况下会自动从设备信息里识别（如 `xiaomi.wifispeaker.lx06` → `LX06`），
   * 只有识别不到、或者想强制指定时再手动填写，比如 `LX01`
   */
  model?: string;
  /**
   * 自定义 TTS 文本播报指令 [siid, aiid]（可选）
   *
   * 一般无需填写，内置了各型号的默认值；特殊固件可以在这里覆盖
   */
  ttsCommand?: [number, number];
  /**
   * 自定义唤醒指令 [siid, aiid]（可选）
   */
  wakeUpCommand?: [number, number];
  /**
   * 自定义播放状态查询指令 [siid, piid, playingValue]（可选）
   *
   * 默认先用 MiNA 的 `player_get_play_status`；部分型号查询不到时，
   * 可按 https://home.miot-spec.com 改成 MIoT 属性，比如 `[3, 1, 1]`。
   */
  playingCommand?: [number, number, number];
  /**
   * 是否用播放状态回读来控制分块节奏（默认 true）
   *
   * 关掉后回到固定语速估算，适合状态接口不稳定、或想减少请求量的场景。
   */
  ttsStatusCheck?: boolean;
  /**
   * 播放状态检测间隔（毫秒，默认 800，最低 500）
   */
  checkInterval?: number;
  /**
   * 下发 TTS 后多久开始检测播放状态（秒）
   *
   * 不填时按估算时长提前 3 秒开始，并额外在 1.5 秒处做一次「开没开口」的
   * 早期确认（语速快的音箱靠它避免空等到估算时间）。填了就固定在下发后
   * 这么多秒开始、此后每 `checkInterval` 查一次，早期确认不再生效。
   */
  checkTTSStatusAfter?: number;
}

/**
 * 单个音箱的 Mi Services（MiNA + MIoT）
 */
export interface MiDeviceServices {
  /**
   * 音箱标识（配置里的 did，可以是米家名称 / miotDID / mac / 设备ID）
   */
  did: string;
  /**
   * 米家中的设备名称
   */
  name?: string;
  /**
   * 米家里的备注名 / 别名（MiNA 专有）
   */
  alias?: string;
  /**
   * MIoT 设备 ID（一串数字）
   */
  miotDID?: string;
  /**
   * MiNA 设备 ID
   */
  deviceID?: string;
  /**
   * mac 地址
   */
  mac?: string;
  /**
   * 音箱型号（如 LX01、LX06、X08A）
   */
  model?: string;
  /**
   * 该型号对应的 MIoT 指令（TTS / 唤醒）
   */
  capability: MiSpeakerCapability;
  /**
   * 初始化时使用的配置（重连时复用，含账号与 did）
   */
  config?: MiSpeakerDeviceConfig;
  MiNA?: MiNA;
  MiOT?: MIoT;
}

/**
 * 归一化设备标识用于比对（忽略大小写、首尾空格、mac 的分隔符）
 *
 * 之所以做这个处理：`did` 允许填名称 / miotDID / mac，
 * 但 mac 常有 `AA:BB:CC`、`aa-bb-cc`、`aabbcc` 等不同写法
 */
function toDeviceKey(value?: string): string | undefined {
  const key = value
    ?.trim()
    .toLowerCase()
    .replace(/[:\-\s]/g, '');
  return key || undefined;
}

/**
 * MiService.init 的配置：账号可放在顶层供所有音箱共用
 */
export interface MiServiceInitConfig extends MiAccountConfig {
  debug?: boolean;
  /** 共享的小米账号（推荐多音箱场景使用） */
  account?: MiAccountConfig;
  speaker?: MiSpeakerDeviceConfig | MiSpeakerDeviceConfig[];
  speakers?: MiSpeakerDeviceConfig[];
}

class _MiService {
  /**
   * 所有已初始化的音箱服务（支持多个音箱、兼容多个型号）
   */
  devices: MiDeviceServices[] = [];

  /**
   * 连接版本号：init / reconnect 成功后会自增
   *
   * 消息轮询用它判断是否需要重新绑定 MiNA 实例（否则重连后会继续用旧实例）
   */
  version = 0;

  /**
   * 兼容旧版单音箱用法：MiService.MiNA
   *
   * 多音箱时返回第一个成功初始化的音箱，操作指定音箱请使用 getDevice(did)
   */
  get MiNA(): MiNA | undefined {
    return this.devices.find((d) => d.MiNA)?.MiNA;
  }

  set MiNA(value: MiNA | undefined) {
    if (this.devices.length === 0) {
      this.devices.push({ did: 'default', capability: kDefaultSpeakerCapability });
    }
    this.devices[0]!.MiNA = value;
  }

  /**
   * 兼容旧版单音箱用法：MiService.MiOT
   *
   * 多音箱时返回第一个成功初始化的音箱，操作指定音箱请使用 getDevice(did)
   */
  get MiOT(): MIoT | undefined {
    return this.devices.find((d) => d.MiOT)?.MiOT;
  }

  set MiOT(value: MIoT | undefined) {
    if (this.devices.length === 0) {
      this.devices.push({ did: 'default', capability: kDefaultSpeakerCapability });
    }
    this.devices[0]!.MiOT = value;
  }

  /**
   * 归一化设备标识索引（did/name/alias/miotDID/deviceID/mac → 设备）
   *
   * 轮询循环每轮都会多次 `getDevice` / `accountKeyOf`，旧实现每次都把每台
   * 设备的 6 个字段重新 trim/lowerCase/去分隔符并分配数组；设备列表在
   * init / reconnect 之后基本不变，预建索引后这里就是一次 Map 查找。
   */
  #deviceIndex = new Map<string, MiDeviceServices>();
  #deviceIndexSource?: MiDeviceServices[];
  #deviceIndexSize = -1;
  #deviceIndexVersion = -1;

  #rebuildDeviceIndex() {
    const map = new Map<string, MiDeviceServices>();
    for (const device of this.devices) {
      for (const raw of [
        device.did,
        device.name,
        device.alias,
        device.miotDID,
        device.deviceID,
        device.mac,
      ]) {
        const normalized = toDeviceKey(raw);
        // 先到先得：与旧 find() 的语义一致，同名时排在后面的设备不覆盖前面
        if (normalized && !map.has(normalized)) {
          map.set(normalized, device);
        }
      }
    }
    this.#deviceIndex = map;
    this.#deviceIndexSource = this.devices;
    this.#deviceIndexSize = this.devices.length;
    this.#deviceIndexVersion = this.version;
  }

  #deviceIndexOf() {
    if (
      this.#deviceIndexSource !== this.devices ||
      this.#deviceIndexSize !== this.devices.length ||
      // init() 会原地清空再 push 同数量设备：数组引用和长度都没变，
      // 只有 version 能区分「同一批对象」还是「重新登录后的新实例」
      this.#deviceIndexVersion !== this.version
    ) {
      this.#rebuildDeviceIndex();
    }
    return this.#deviceIndex;
  }

  /**
   * 按 did 获取指定音箱的服务（did 为空时返回第一个音箱）
   *
   * did 支持米家名称、备注名、miotDID、MiNA deviceID、mac 地址，
   * 所以 `engine.say(text, '客厅音箱')` 和 `engine.say(text, '123456789')`
   * 指向同一台设备时都能命中
   */
  getDevice(did?: string): MiDeviceServices | undefined {
    const key = toDeviceKey(did);
    if (!key) {
      return this.devices[0];
    }
    return this.#deviceIndexOf().get(key);
  }

  /**
   * 某台音箱所属的小米账号 ID
   *
   * 多账号部署时，额度、冷却、日志都必须按账号隔离；以前这里固定读
   * `MiService.MiNA`（第一台音箱的账号），导致 B 账号的音箱被按 A 账号的
   * 额度限速，日志也报错账号。
   */
  accountKeyOf(did?: string): string | undefined {
    const userId = (this.getDevice(did)?.MiNA as any)?.account?.userId;
    if (userId === undefined || userId === null) {
      return undefined;
    }
    const key = String(userId).trim();
    return key || undefined;
  }

  /**
   * 同一账号下有几台音箱（额度要在这些音箱之间平分）
   *
   * 拿不到账号时退回设备总数：至少不会把单台额度算成多台共用。
   */
  accountSpeakerCountOf(did?: string): number {
    const key = this.accountKeyOf(did);
    if (!key) {
      return Math.max(1, this.devices.length);
    }
    const count = this.devices.reduce((total, device) => {
      const userId = (device.MiNA as any)?.account?.userId;
      return String(userId ?? '').trim() === key ? total + 1 : total;
    }, 0);
    return Math.max(1, count);
  }

  /**
   * 初始化一个或多个音箱（支持同时接入多个不同型号的音箱）
   *
   * @param config.speaker 单个音箱配置，或音箱配置数组
   * @param config.speakers 音箱配置数组（与 speaker 二选一，也可同时使用）
   * @param config.account 共享的小米账号（多音箱只需写一次，其余音箱只填 did）
   */
  async init(config: MiServiceInitConfig) {
    const { debug = false } = config;
    // 并发 init（旧一代启动还没结束、新一代已经启动）时只有最后一次 init 生效：
    // 旧 init 醒来后不能继续往同一个 devices 数组里压入旧一代设备，也不能
    // 因为旧配置的登录失败把新一代的启动搞崩。
    const seq = ++miInitSeq;
    // 重新初始化意味着重新登录：清掉重连会话缓存，避免沿用旧 token
    reconnectSessions.clear();
    // 重复 init（比如上层重启服务）时先原地清空：否则设备会一台台往后追加，
    // 3 台变成 6 台，请求量直接翻倍，还都指向同一批音箱。
    // 用 length = 0 而不是换新数组，避免已经跑起来的轮询循环持有旧数组。
    this.devices.length = 0;
    // 启动时说明一次小米接口的代理策略（默认直连，避免异地登录风控）
    logMiProxyPolicy();
    const configs = inheritSpeakerCredentials(
      normalizeSpeakerConfigs(config),
      getSharedAccount(config),
    );

    assert(configs.length > 0, '❌ Speaker 缺少配置参数');

    // 同一账号只登录一次：多台音箱共用账号时，登录结果按账号缓存后复用，
    // 避免启动瞬间对着小米登录接口连打 6 次（很容易触发风控 → 999）
    const sessions = new Map<string, AccountSession>();

    for (const item of configs) {
      assert(!!item.did, '❌ Speaker 缺少 did 参数');
      if (!hasAccountCredentials(item)) {
        // 也可能是复用 .mi.json 里缓存的登录态，不直接报错，交给 getMiService 判断
        console.warn(
          `⚠️ 音箱（${item.did}）未配置小米账号，将尝试使用 .mi.json 里的登录缓存。多个音箱共用账号时，请在顶层 account 或第一个音箱里写一次 userId + password（或 passToken）即可`,
        );
      }

      const sessionKey = accountKey(item);
      let session = sessions.get(sessionKey);
      if (!session) {
        session = {};
        sessions.set(sessionKey, session);
      }

      const connected = await this._connect(item, debug, session);
      if (seq !== miInitSeq) {
        // 已被新一代 init 顶替：旧登录结果作废，什么都不要再写
        return;
      }

      assert(
        !!connected,
        `❌ 初始化音箱（${item.did}）Mi Services 失败：① 确认小米账号（userId/password 或 passToken）正确；② 确认 did 与米家设备名称 / 备注名 / miotDID / mac 完全一致（注意「音响」与「音箱」、空格、大小写），可打开 debug 查看设备列表`,
      );

      // 多音箱常见故障：两个配置项写成了同一台设备（比如名称写重复了）
      const duplicated = this._findDuplicated(connected!);
      if (duplicated) {
        console.warn(
          `⚠️ 音箱（${item.did}）与已连接的音箱（${duplicated.did}）是同一台设备，已跳过。多音箱请为每个音箱填写不同的 did，建议直接用 miotDID 或 mac 区分`,
        );
        continue;
      }

      this.devices.push({ did: item.did, ...connected! });
      this.version++;

      if (debug) {
        const device: any = connected!.MiOT!.account?.device;
        console.debug(
          `🐛 音箱（${item.did}）设备信息：`,
          jsonEncode(
            {
              name: device?.name,
              desc: device?.desc,
              model: device?.model,
              rom: device?.extra?.fw_version,
              ttsCommand: connected!.capability.ttsCommand,
              wakeUpCommand: connected!.capability.wakeUpCommand,
              playingCommand: connected!.capability.playingCommand,
            },
            { prettier: true },
          ),
        );
      }
    }

    if (seq !== miInitSeq) {
      return;
    }
    assert(this.devices.length > 0, '❌ 初始化 Mi Services 失败');
  }

  /**
   * 重新登录并重建设备连接（不退出进程）
   *
   * @param did 只重连指定音箱；不传时重连所有音箱
   *
   * 多音箱并发轮询下按台重连：一台凭证失效不会拖累其他正常音箱。
   * 重连期间如果已经 stop() / 重新 init()，旧设备对象会被移出 `this.devices`；
   * 这时丢弃迟到的重连结果，避免旧凭证覆盖新一代会话。
   */
  async reconnect(did?: string, signal?: AbortSignal): Promise<boolean> {
    if (this.devices.length === 0) {
      return false;
    }
    let targets = this.devices;
    if (did) {
      const device = this.getDevice(did);
      if (!device) {
        console.warn(`⚠️ 未找到音箱（${did}），无法重连`);
        return false;
      }
      targets = [device];
    }
    let ok = true;
    let changed = false;
    for (const device of targets) {
      if (signal?.aborted) {
        ok = false;
        break;
      }
      const config = device.config;
      if (!config) {
        ok = false;
        continue;
      }
      try {
        // 同账号复用最近一次重连的登录结果（60 秒内），避免多台同时重连时
        // 每台各做两次完整登录、把账号打进风控
        const key = accountKey(config);
        let session = getReconnectSession(key);
        const reused = !!(session.miNA || session.miOT);
        let connected = await this._connect(config, !!config.debug, session);
        if (!connected && reused && !signal?.aborted) {
          // 复用的登录态可能已过期：丢弃缓存后完整登录一次
          reconnectSessions.delete(key);
          session = getReconnectSession(key);
          connected = await this._connect(config, !!config.debug, session);
        }
        if (signal?.aborted || !this.devices.includes(device)) {
          // 停服 / 登录期间设备已被新一代 init() 替换：结果作废，不能覆盖新会话
          ok = false;
          continue;
        }
        if (!connected) {
          ok = false;
          continue;
        }
        Object.assign(device, connected);
        changed = true;
      } catch (error) {
        ok = false;
        console.warn(`⚠️ 重连音箱（${device.did}）时出错：`, error);
      }
    }
    // 只要有一台真的换成了新实例，就要递增版本号；不能因为另一台失败而
    // 让成功那台继续被消息轮询绑定到旧 MiNA（重连后仍调旧 token / 旧设备）。
    if (changed) {
      this.version++;
      // 重连会原地 Object.assign 更新 name / mac / miotDID 等标识，索引要重建
      this.#deviceIndexSize = -1;
    }
    return ok;
  }

  /**
   * 建立单台音箱的连接（init / reconnect 共用）
   */
  private async _connect(
    item: MiSpeakerDeviceConfig,
    debug: boolean,
    session?: AccountSession,
  ): Promise<Omit<MiDeviceServices, 'did'> | undefined> {
    const speaker = { ...item, debug, timeout: Math.max(1000, item.timeout ?? 5000) };
    const did = item.did!.trim();

    // 优先复用同账号已完成的登录，只做设备绑定（少一次完整登录）
    let MiNA: MiNA | undefined;
    if (session?.miNA) {
      MiNA = await bindMiNA(session.miNA, did);
      if (!MiNA) {
        console.warn(`⚠️ 复用已登录账号时没找到设备（${did}），请确认 did 与米家设备名一致`);
      }
    } else {
      MiNA = await getMiNA(speaker);
      if (MiNA && session) {
        session.miNA = (MiNA as any).account;
      }
    }

    let MiOT: MIoT | undefined;
    if (session?.miOT) {
      MiOT = await bindMIoT(session.miOT, did);
    } else {
      MiOT = await getMIoT(speaker);
      if (MiOT && session) {
        session.miOT = (MiOT as any).account;
      }
    }

    // MiNA 支持「备注名 / 别名」，MIoT 只认 did / name / mac：
    // 用备注名配置时 MIoT 会找不到设备，这里用 MiNA 解析出的 miotDID 再试一次
    if (!MiOT) {
      const resolved: any = (MiNA?.account as any)?.device;
      const fallbackDid: string | undefined = resolved?.miotDID ?? resolved?.did;
      if (fallbackDid && fallbackDid !== speaker.did) {
        console.log(`🔁 按「${speaker.did}」未匹配到 MIoT 设备，改用设备 ID（${fallbackDid}）重试`);
        MiOT = session?.miOT
          ? await bindMIoT(session.miOT, fallbackDid)
          : await getMIoT({ ...speaker, did: fallbackDid });
      }
    }

    if (!MiNA || !MiOT) {
      return undefined;
    }

    // 自动识别型号：MIoT 的 model（xiaomi.wifispeaker.lx06）/ MiNA 的 hardware（LX06）
    // 优先取能命中指令表的那个，避免 model 是兜底值时丢掉 hardware
    const model = resolveSpeakerModel(
      speaker.model,
      (MiOT.account as any)?.device?.model,
      (MiNA.account as any)?.device?.hardware,
    );
    const capability = resolveSpeakerCapability({
      model,
      ttsCommand: speaker.ttsCommand,
      wakeUpCommand: speaker.wakeUpCommand,
      playingCommand: speaker.playingCommand,
    });

    // 记录设备的各种标识：did 允许填名称 / 备注名 / miotDID / deviceID / mac，
    // 有了这些字段，后续用任意一种标识都能路由到这同一台音箱
    const miotDevice: any = (MiOT.account as any)?.device;
    const minaDevice: any = (MiNA.account as any)?.device;

    return {
      name: miotDevice?.name ?? minaDevice?.name,
      alias: minaDevice?.alias,
      miotDID: miotDevice?.did ?? minaDevice?.miotDID,
      deviceID: minaDevice?.deviceID,
      mac: miotDevice?.mac ?? minaDevice?.mac,
      model: capability.model,
      capability,
      MiNA,
      MiOT,
      config: speaker,
    };
  }

  private _findDuplicated(device: Omit<MiDeviceServices, 'did'>) {
    const macKey = toDeviceKey(device.mac);
    return this.devices.find(
      (d) =>
        (!!device.miotDID && d.miotDID === device.miotDID) ||
        (!!macKey && toDeviceKey(d.mac) === macKey),
    );
  }
}

/**
 * 归一化音箱配置：兼容 单个对象 / 对象数组 / speakers 数组 三种写法，并按 did 去重
 */
export function normalizeSpeakerConfigs(config: {
  speaker?: MiSpeakerDeviceConfig | MiSpeakerDeviceConfig[];
  speakers?: MiSpeakerDeviceConfig[];
}): MiSpeakerDeviceConfig[] {
  const { speaker, speakers } = config ?? {};

  let list: MiSpeakerDeviceConfig[] = [];
  if (Array.isArray(speaker)) {
    list = [...speaker];
  } else if (speaker) {
    list = [speaker];
  }
  if (Array.isArray(speakers)) {
    list = [...list, ...speakers];
  }

  const seen = new Set<string>();
  const list2 = list.filter((e) => {
    // 配置去重只看 did 本身（trim + 忽略大小写），不合并空格，避免把
    // 「小爱 音箱」和「小爱音箱」这种不同名称误判为同一台
    const key = String(e?.did ?? '')
      .trim()
      .toLowerCase();
    if (!key) {
      console.warn('⚠️ 有音箱配置缺少 did，已跳过该项');
      return false;
    }
    if (seen.has(key)) {
      console.warn(`⚠️ 音箱配置（${e.did}）重复，已跳过。多音箱请为每个音箱填写不同的 did`);
      return false;
    }
    seen.add(key);
    return true;
  });

  // did 必须是字符串。小爱的 did 是一串数字（示例 111222333，已脱敏），手写配置时很容易
  // 忘了加引号——数字类型能通过上面所有检查，直到 `item.did.trim()` 才抛
  // 「item.did.trim is not a function」，报错里完全看不出是它，服务直接起不来。
  for (const item of list2) {
    if (typeof item.did !== 'string') {
      console.warn(
        `⚠️ 音箱 did 应该用引号包起来（现在是 ${typeof item.did}：${item.did}），已按字符串处理`,
      );
      item.did = String(item.did);
    }
    item.did = item.did.trim();
  }
  return list2;
}

export const MiService = new _MiService();
