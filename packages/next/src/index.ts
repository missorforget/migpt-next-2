import { ChatBot, type IMessage } from '@mi-gpt/chat';
import type { IReply, ISpeaker } from '@mi-gpt/engine/base';
import { type EngineConfig, MiGPTEngine } from '@mi-gpt/engine/index';
import {
  flushBudgetState,
  getBudgetCeiling,
  getBudgetMaxRate,
  getBudgetPacingMs,
  getBudgetRate,
  getBudgetStats,
  isAdaptiveMode,
} from '@mi-gpt/miot';
import { deepMerge, sleep } from '@mi-gpt/utils';
import { installLogTimestamp } from '@mi-gpt/utils/log-time';
import type { Prettify } from '@mi-gpt/utils/typing';
import { MiMessage } from './message.js';
import type { MiSpeakerCapability } from './model.js';
import { kDefaultSpeakerCapability } from './model.js';
import { type MiAccountConfig, MiService, type MiSpeakerDeviceConfig } from './service.js';
import { MiSpeaker } from './speaker.js';
import { estimateTtsDurationMs, fitTtsChunksToBudget, splitTtsSentences } from './tts-text.js';

export { extractNativeAnswer } from './native-answer.js';
export {
  estimateTtsDurationMs,
  fitTtsChunksToBudget,
  normalizeTtsText,
  splitTtsSentences,
} from './tts-text.js';
export type { NativeAnswer } from './native-answer.js';
export {
  kDefaultSpeakerCapability,
  kSpeakerCapabilities,
  kSpeakerModelAlias,
  getSpeakerCapability,
  parseSpeakerModel,
  resolveSpeakerCapability,
  resolveSpeakerModel,
} from './model.js';
export type { MiSpeakerCapability } from './model.js';
export { MiSpeaker } from './speaker.js';
export type {
  MiDeviceServices,
  MiSpeakerDeviceConfig,
  MiAccountConfig,
  MiServiceInitConfig,
} from './service.js';
export {
  hasAccountCredentials,
  getSharedAccount,
  inheritSpeakerCredentials,
  normalizeSpeakerConfigs,
} from './service.js';

/**
 * 单个音箱的配置（不同型号的音箱只需分别填写对应的 did）
 *
 * - model / ttsCommand / wakeUpCommand 一般无需填写，会自动按型号适配
 */
export type MiSpeakerConfig = MiSpeakerDeviceConfig & {
  /**
   * 消息轮询间隔（毫秒）
   *
   * 默认 1000（最低 500）。多台音箱共用一个账号时不要调得太小：
   * 每台 500ms 相当于每秒 6 次请求，容易触发小米接口限流（code 999）。
   */
  heartbeat?: number;
};

export type MiGPTConfig = Prettify<
  EngineConfig<MiJiaEngine> & {
    debug?: boolean;
    /**
     * 同时进行的 AI 请求上限（多音箱并发提问时避免把上游打到限流）
     *
     * 默认 2。设为 1 即退化为「一次只回答一台音箱」。
     */
    llmConcurrency?: number;
    /**
     * 静默期轮询间隔上限（毫秒）
     *
     * 一段时间没有新消息后，轮询间隔会逐级放大，最终停在这个值上；
     * 一旦拉到消息立刻回到正常的 heartbeat。
     *
     * 默认 0（关闭）。被 999 限流、或三台以上共用一个小米账号时建议设 4000~6000，
     * 能把账号的总请求量降到原来的 1/2~1/3，代价是「说完话到有反应」最多多等这么久。
     */
    idleHeartbeat?: number;
    /**
     * 共享的小米账号（推荐多个音箱用同一个账号时写在这里，只需写一次）
     *
     * 音箱配置里仍可单独填写 userId/password/passToken 来使用不同账号
     */
    account?: MiAccountConfig;
    /** 共享账号的简写（与 account 二选一） */
    userId?: string;
    password?: string;
    passToken?: string;
    /**
     * 音箱配置
     *
     * 支持两种写法：
     * - 单个音箱：speaker: { did, userId, password, ... }（兼容旧版）
     * - 多个音箱：speaker: [{ did: '音箱A' }, { did: '音箱B' }]
     *
     * 多个音箱支持混搭不同型号；共用一个小米账号时，账号写在顶层 account
     * 或第一个音箱里即可，其余音箱只需填写各自的 did
     */
    speaker?: MiSpeakerConfig | MiSpeakerConfig[];
    /**
     * 多个音箱配置（与 speaker 二选一，也可同时使用，推荐多音箱场景使用）
     */
    speakers?: MiSpeakerConfig[];
  }
>;

const kDefaultMiGPTConfig: MiGPTConfig = {
  debug: false,
  // 不在这里放 speaker 占位对象：否则只用 speakers 数组配置时，
  // 这个没有 did 的占位项会被当成一台音箱并打印「缺少 did」警告。
  // 轮询间隔的默认值在 start() 里处理。
};

/** 连续失败多少次后触发自动重连 */
const kReconnectFailureThreshold = 3;

/**
 * 网络层错误的重连阈值（比业务失败宽松得多）
 *
 * `ECONNRESET` / 超时这类问题重发一次基本就好，而且**重新登录解决不了断网**：
 * 3 次就重登会在一次短暂抖动里白跑一趟登录流程，还可能惊动小米风控。
 */
const kReconnectNetworkThreshold = 10;

/** 重连失败后的退避时间：1 分钟 → 5 分钟 → 15 分钟 → 30 分钟 */
const kReconnectBackoffMs = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

/** 默认轮询间隔（毫秒） */
const kDefaultHeartbeat = 1000;

/** 每多一台在线音箱，默认轮询间隔增加多少（多台共用一个账号时分摊请求压力） */
const kHeartbeatPerExtraSpeaker = 400;

/** 自动放缓后的轮询间隔上限 */
const kMaxHeartbeat = 2000;

/**
 * 静默期放缓：连续多少次空轮询后开始放大间隔、每次放大多少倍
 *
 * 小爱场景里「有人说话」是稀疏事件，绝大部分轮询都是白跑。
 * 静默越久越没必要保持高频，这里把空闲期的请求量压下来，
 * 既省账号额度，也降低被判定成刷接口（999）的概率。
 */
const kIdleRampAfter = 4;
const kIdleRampFactor = 1.8;
const kIdleRampMaxSteps = 6;

/** 3 台及以上共用账号时，未配置 idleHeartbeat 的默认静默上限 */
const kDefaultIdleHeartbeat = 4000;

/**
 * 被小米限流（code 999 / 429）后的轮询间隔：2s → 5s → 10s → 30s → 60s
 *
 * 多音箱共用一个账号时，每台 500ms 轮询约等于每秒 6 次请求，很容易触发
 * MICO 的对话记录接口限流。限流后重新登录没用，只能降频等它自己恢复。
 */
const kThrottleBackoffMs = [2_000, 5_000, 10_000, 30_000, 60_000];

/** 多台音箱启动时错开的时间（毫秒），避免同一时刻一起打接口 */
const kStartupStaggerMs = 300;

/**
 * 长文本逐句播报时，等待上一句念完的总预算（毫秒）
 *
 * 不等待的话下一句会顶掉上一句，用户只听到最后一句；
 * 但也不能无上限地等，否则一段几千字的回答会把音箱占住十几分钟。
 */
const kMaxTtsWaitMs = 60_000;

/** 限流相关日志的节流间隔（同一台音箱最多 10 分钟提醒一次，避免刷屏） */
const kThrottleLogIntervalMs = 10 * 60 * 1000;

/** 限流持续超过这个时长才提示（瞬时 999 一秒就恢复，不值得刷日志） */
const kThrottleNoticeAfterMs = 60 * 1000;

const lastThrottleLogAt = new Map<string, number>();

/** 默认的 AI 并发上限 */
const kDefaultAIConcurrency = 2;

/**
 * 构建标记
 *
 * 排查「我明明改了，日志却没变」时唯一的可靠依据：这行字符串是跟着
 * `packages/next/dist` 一起进镜像的，日志里显示什么版本，容器里跑的就是什么版本。
 * 改代码时记得同步更新这个标记。
 */
const kBuildTag = 'multi-speaker/2026-12-03.0915';

/**
 * 周期状态日志的间隔
 *
 * 稳态运行时不会有任何「状态变化」日志，5 分钟一条既不会刷屏，
 * 又能让人一眼区分「稳了」和「进程挂了」。
 */
const kStatusIntervalMs = 5 * 60_000;

class MiJiaEngine extends MiGPTEngine {
  config: MiGPTConfig = kDefaultMiGPTConfig;

  speaker = MiSpeaker;

  /**
   * 兼容旧版：第一个音箱的 MiNA（多音箱请使用 getMiNA(did)）
   */
  get MiNA() {
    return MiService.MiNA!;
  }

  /**
   * 兼容旧版：第一个音箱的 MIoT（多音箱请使用 getMiOT(did)）
   */
  get MiOT() {
    return MiService.MiOT!;
  }

  /**
   * 获取指定音箱的 MiNA 服务（did 为空时返回第一个音箱）
   */
  getMiNA(did?: string) {
    return MiService.getDevice(did)?.MiNA;
  }

  /**
   * 获取指定音箱的 MIoT 服务（did 为空时返回第一个音箱）
   */
  getMiOT(did?: string) {
    return MiService.getDevice(did)?.MiOT;
  }

  /**
   * 获取指定音箱的型号能力（TTS / 唤醒指令，已按型号自动适配）
   */
  getSpeakerCapability(did?: string): MiSpeakerCapability {
    return MiService.getDevice(did)?.capability ?? kDefaultSpeakerCapability;
  }

  /**
   * 让指定音箱播报一段文字
   *
   * 会自动按型号选择正确的 TTS 指令（如 LX01 是 [5, 1]，其余多为 [5, 3]），
   * 替代业务代码里硬编码的 `MiOT.doAction(5, 3, text)`。
   *
   * 长文本会先清洗 Markdown 再切成句子逐句播：一次性发整段，音箱只会念开头；
   * 逐句播时又要按字数等一等，否则下一句会顶掉上一句，用户只听到最后一句。
   */
  async say(text: string, did?: string) {
    const device = MiService.getDevice(did);
    if (!device?.MiOT) {
      console.warn(`⚠️ 未找到音箱（${did ?? '默认'}）的 MIoT 服务，已跳过播报：${text}`);
      return false;
    }
    const total = splitTtsSentences(text);
    if (!total.length) {
      console.warn('⚠️ 清洗后的播报内容为空，已跳过');
      return false;
    }
    // 先把「念不完的部分」裁掉：预算用尽后继续发，会让后面的句子互相顶掉，
    // 用户只听到最后一句（中间的都被覆盖了），比少念更糟
    const plan = fitTtsChunksToBudget(total, kMaxTtsWaitMs);
    const chunks = plan.chunks;
    if (plan.truncated) {
      console.warn(
        `⚠️ 回答太长（共 ${total.length} 句），只播报前 ${chunks.length - 1} 句，` +
          `省略 ${plan.omitted} 句（单次播报上限 ${Math.round(kMaxTtsWaitMs / 1000)} 秒）`,
      );
    }
    const [siid, aiid] = this.getSpeakerCapability(did).ttsCommand;
    // 逐句等待的总预算：再长的回答也不能把音箱占住十几分钟
    let waitBudgetMs = kMaxTtsWaitMs;
    for (const [i, chunk] of chunks.entries()) {
      const ok = await device.MiOT.doAction(siid, aiid, chunk);
      if (!ok) {
        console.warn(
          `⚠️ 音箱（${device.did}）播放文本失败（指令 [${siid}, ${aiid}]，型号 ${device.model ?? '未识别'}），可在配置里用 ttsCommand 覆盖，如 LX01/S12A 类型号试 [5, 1]，其余试 [5, 3]`,
        );
        return false;
      }
      const isLast = i === chunks.length - 1;
      if (!isLast && waitBudgetMs > 0) {
        // 等这句念完再发下一句；最后一句不等，让调用方尽早返回
        const waitMs = Math.min(waitBudgetMs, estimateTtsDurationMs(chunk));
        waitBudgetMs -= waitMs;
        await sleep(waitMs);
      }
    }
    return true;
  }

  /**
   * 唤醒指定音箱（按型号自动适配唤醒指令）
   */
  async wakeUp(did?: string) {
    const device = MiService.getDevice(did);
    if (!device?.MiOT) {
      console.warn(`⚠️ 未找到音箱（${did ?? '默认'}）的 MIoT 服务，已跳过唤醒`);
      return false;
    }
    const [siid, aiid] = this.getSpeakerCapability(did).wakeUpCommand;
    return device.MiOT.doAction(siid, aiid);
  }

  /**
   * 获取消息对应的 Speaker
   *
   * 多音箱场景下，根据消息来源（msg.metadata.did，由消息轮询自动标记）
   * 路由到对应的音箱；找不到来源音箱时不做任何播放（避免误播到其他音箱）
   */
  getSpeaker(msg?: IMessage): ISpeaker {
    const did = msg?.metadata?.did as string | undefined;
    return MiSpeaker.of(did);
  }

  /**
   * 正在处理消息的音箱集合
   *
   * 多音箱并发：不同音箱可同时处理，同一台音箱同一时间只处理一条
   */
  #processing = new Set<string>();

  async #processMessage(msg: IMessage, did?: string) {
    const key = did ?? this.getSpeakerKey(msg);
    if (this.#processing.has(key)) {
      // 循环本身是串行的，这里只做防御（比如重连后残留的并发调用）
      console.warn(`⚠️ 音箱（${key || '默认'}）上一条消息尚未处理完，已跳过：${msg.text}`);
      return;
    }
    this.#processing.add(key);
    try {
      await this.onMessage(msg);
    } finally {
      this.#processing.delete(key);
    }
  }

  /**
   * 当前正在处理消息的音箱数量（可用于监控多音箱并发情况）
   */
  get processingCount() {
    return this.#processing.size;
  }

  /** 正在进行的 AI 请求数 */
  #aiRunning = 0;
  /** 等待 AI 名额的请求队列（先到先得） */
  #aiQueue: Array<() => void> = [];

  /**
   * 当前生效的 AI 并发上限
   */
  get aiConcurrency() {
    return Math.max(1, Math.floor(this.config.llmConcurrency ?? kDefaultAIConcurrency));
  }

  /** 当前正在进行的 AI 请求数 */
  get runningAICount() {
    return this.#aiRunning;
  }

  /**
   * 限制 AI 请求的并发数
   *
   * 多个音箱同时提问时，避免一拥而上把上游 API 打到限流；
   * 排队不丢弃，按先到先得依次放行。
   */
  async #withAILimit<T>(task: () => Promise<T>): Promise<T> {
    if (this.#aiRunning < this.aiConcurrency) {
      this.#aiRunning++;
    } else {
      // 排队：名额由释放方直接转交，这里不再自增
      await new Promise<void>((resolve) => this.#aiQueue.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.#aiQueue.shift();
      if (next) {
        // 名额转交给排队的请求，计数保持不变
        next();
      } else {
        this.#aiRunning--;
      }
    }
  }

  async start(config: MiGPTConfig) {
    // 先装时间戳，保证从启动横幅开始每一行日志都能对上时间
    installLogTimestamp();
    this.#installCrashGuards();
    await super.start(deepMerge(kDefaultMiGPTConfig, config));

    await MiService.init(this.config as any);

    const devices = MiService.devices;
    // 把「名义额度」换算成「实际节奏」再报出来：3 台共用账号时，真正的间隔是
    // max(额度间隔, 心跳, 静默上限)，日志里只写 60 次/分钟会让人以为真在跑 60，
    // 实际往往被静默期 4 秒压到 45 次/分钟（这正是现场踩 999 的那条线）。
    const speakerCount = Math.max(1, devices.length);
    const steadyIntervalMs = Math.max(
      this.#budgetPacingMs(),
      this.#idleHeartbeatOf(),
      this.#heartbeatOf(undefined),
    );
    const effectiveRate =
      steadyIntervalMs > 0 ? Math.round((60_000 / steadyIntervalMs) * speakerCount) : 0;
    const rateNote = isAdaptiveMode()
      ? `账号请求预算自适应：22 次/分钟起、上限 ${getBudgetMaxRate()}（MIGPT_MAX_RATE 可调）、重启沿用上次学到的值；` +
        `当前 ${speakerCount} 台实际约每台 ${(steadyIntervalMs / 1000).toFixed(1)} 秒一轮（≈${effectiveRate} 次/分钟）`
      : `固定节奏 ${getBudgetMaxRate()} 次/分钟（MIGPT_MAX_RATE 可调，遇到 999 只跳过本轮、不降速），` +
        `实际每台约 ${(steadyIntervalMs / 1000).toFixed(1)} 秒一轮（≈${effectiveRate} 次/分钟）`;
    console.log(
      `✅ 服务已启动...（已连接 ${devices.length} 个音箱，每台独立轮询，AI 并发上限 ${this.aiConcurrency}，${rateNote}，构建 ${kBuildTag}）`,
    );
    this.#startedAt = Date.now();
    this.#msgCount = 0;
    this.#startStatusReport();

    if (devices.length === 0) {
      // 兜底：理论上 init 已保证至少一台
      await this.#runPollingLoop(undefined);
      return;
    }

    // 每台音箱一个独立的异步循环：
    // A 音箱逐句播放回复（可能几十秒）时，B 音箱依然会被正常轮询并回复，
    // 不会出现「一台在说话，另一台怎么喊都没反应」。
    await Promise.all(devices.map((device, index) => this.#runPollingLoop(device.did, index)));
  }

  /**
   * 单台音箱的轮询循环
   *
   * 每台音箱独立跟踪失败次数与重连退避：一台凭证失效不影响其他正常音箱。
   */
  async #runPollingLoop(did?: string, index = 0) {
    const heartbeat = this.#heartbeatOf(did);
    const idleCap = this.#idleHeartbeatOf();
    const label = did ? `音箱（${did}）` : '音箱';
    let backoffIndex = 0;
    let nextReconnectAt = 0;
    let throttled = false;
    let throttledAt = 0;
    /** 连续多少次没拉到新消息（用于静默期放缓） */
    let idleCount = 0;
    /** 「额度才是瓶颈」这条提示只说一次 */
    let pacingNoticed = false;

    // 多台同时启动时错开首次请求，避免 3 台在同一毫秒一起打接口被判定为刷接口
    if (index > 0) {
      await sleep(index * kStartupStaggerMs);
    }

    while (this.status === 'running') {
      let gotMessage = false;
      try {
        const msg = await MiMessage.fetchNextMessageFor(did);
        if (msg) {
          gotMessage = true;
          this.#msgCount++;
          await this.#processMessage(msg, did);
        }
      } catch (error) {
        // 单次消息处理异常不应该让整个服务退出
        console.error(`❌ ${label}处理消息时出错（已忽略，继续运行）：`, error);
      }

      // 拉到消息立刻回到快档；一直没消息就逐级放缓到 idleHeartbeat
      idleCount = gotMessage ? 0 : Math.min(idleCount + 1, kIdleRampAfter + kIdleRampMaxSteps);
      const idleFactor =
        idleCap > 0 && idleCount > kIdleRampAfter
          ? kIdleRampFactor ** Math.min(idleCount - kIdleRampAfter, kIdleRampMaxSteps)
          : 1;
      const effectiveHeartbeat =
        idleCap > 0 ? Math.min(heartbeat * idleFactor, Math.max(idleCap, heartbeat)) : heartbeat;

      // 账号额度换算成「每台该隔多久轮询一次」：额度不够时它会比 heartbeat 更慢。
      // 直接把节奏对齐额度，就不用每轮都去取号失败空转（以前日志里的 ⏳ 都是这么来的）。
      const pacing = this.#budgetPacingMs();
      const pacedHeartbeat = Math.max(effectiveHeartbeat, pacing);
      if (index === 0 && !pacingNoticed && pacing > heartbeat * 1.5) {
        pacingNoticed = true;
        const userId = (MiService.MiNA as any)?.account?.userId ?? '未知';
        console.log(
          isAdaptiveMode()
            ? `ℹ️ 账号（${userId}）当前额度 ${getBudgetRate(String(userId))} 次/分钟，是真正的瓶颈：` +
                `${Math.max(1, MiService.devices.length)} 台分摊后每台约 ${Math.round(
                  pacing / 1000,
                )} 秒轮询一次（比 heartbeat 慢是正常的，额度会自动回升）`
            : `ℹ️ 按 ${getBudgetRate(String(userId))} 次/分钟固定节奏轮询：` +
                `${Math.max(1, MiService.devices.length)} 台分摊后每台约 ${Math.round(
                  pacing / 1000,
                )} 秒一次（要更快就调大 MIGPT_MAX_RATE）`,
        );
      }

      const busy = MiMessage.busyCountFor(did);
      const throttledNow = busy > 0;
      const logKey = did ?? '__default__';

      if (throttledNow) {
        if (!throttled) {
          throttledAt = Date.now();
        }
        // 只有「持续被限流」才值得提示：瞬时单次 999 一秒就恢复，刷日志只会误导
        const lasted = Date.now() - throttledAt;
        const lastLogAt = lastThrottleLogAt.get(logKey) ?? 0;
        if (lasted >= kThrottleNoticeAfterMs && Date.now() - lastLogAt >= kThrottleLogIntervalMs) {
          lastThrottleLogAt.set(logKey, Date.now());
          const error = MiMessage.lastErrorFor(did);
          console.warn(
            `⚠️ ${label}持续拿不到消息（${error?.code ?? 999}，已持续 ${Math.round(
              lasted / 1000,
            )} 秒）：${error?.message ?? ''}`,
          );
          console.warn(
            isAdaptiveMode()
              ? '   这通常是账号级限流：先看上面的「账号请求预算」有没有在往下调。' +
                  '额度掉到个位数，说明这个账号只带得动 1~2 台——把音箱减到 1 台，' +
                  '或者停服 1~2 小时等风控窗口过去，比调 heartbeat 更有效。'
              : '   默认模式遇到 999 只跳过本轮、不降速；如果一直拿不到消息，通常是账号级风控而不是频率太快。' +
                  '先确认单台是否也这样（只留一台跑十分钟），再考虑停服 1~2 小时等窗口过去。',
          );
        }
      } else if (throttled) {
        if (Date.now() - throttledAt >= kThrottleNoticeAfterMs) {
          console.log(`✅ ${label}限流已解除，恢复正常轮询`);
        }
        backoffIndex = 0;
        nextReconnectAt = 0;
      }
      throttled = throttledNow;

      // 健康检查：连续拉取失败说明连接/凭证可能已失效，自动重新登录并重连
      // 限流期间不重连：重新登录解决不了限流，反而会加重小米风控；
      // 纯网络错误也不急于重登（重登解决不了断网），阈值放宽到 10 次。
      const failures = MiMessage.failureCountFor(did);
      const networkFailure = MiMessage.lastErrorFor(did)?.kind === 'network';
      const reconnectThreshold = networkFailure
        ? kReconnectNetworkThreshold
        : kReconnectFailureThreshold;
      if (!throttledNow && failures >= reconnectThreshold && Date.now() >= nextReconnectAt) {
        console.warn(
          networkFailure
            ? `🔌 ${label}连续 ${failures} 次网络失败（本机网络或小米接口不通），尝试重建连接…`
            : `⚠️ ${label}连续 ${failures} 次拉取消息失败，尝试重新登录并重连…`,
        );
        const ok = await MiService.reconnect(did);
        MiMessage.reset(did);
        if (ok) {
          console.log(`✅ ${label}重连成功，已恢复消息轮询`);
          backoffIndex = 0;
          nextReconnectAt = 0;
        } else {
          const delay =
            kReconnectBackoffMs[Math.min(backoffIndex, kReconnectBackoffMs.length - 1)]!;
          backoffIndex++;
          nextReconnectAt = Date.now() + delay;
          console.error(
            `❌ ${label}重连失败，${Math.round(delay / 60000)} 分钟后重试。若持续失败，请检查小米账号密码 / passToken 是否仍然有效`,
          );
        }
      }

      // 正常轮询留 ±10% 抖动：避免多台音箱的请求周期「共振」在同一时刻撞车
      const normalDelay = pacedHeartbeat * (0.9 + Math.random() * 0.2);
      // busy 为 0 时下标会算出 -1（取到 undefined），这里显式夹到 0 起步
      const throttledDelay = throttledNow
        ? kThrottleBackoffMs[Math.min(Math.max(0, busy - 1), kThrottleBackoffMs.length - 1)]!
        : 0;
      await sleep(
        throttledNow
          ? // 限流退避也要服从账号额度：额度只有 8 次/分钟时，2 秒后重试纯属白打
            Math.max(throttledDelay, pacedHeartbeat)
          : normalDelay,
      );
    }
  }

  /**
   * 读取某台音箱的轮询间隔（可在各自配置里单独设置 heartbeat）
   *
   * 没有显式配置时，按「在线音箱数量」自动放缓：
   * 3 台各 1 秒 = 每秒 3 次请求，同一个小米账号很容易被判定成刷接口（999），
   * 所以每多一台就多 400ms（上限 2000ms），把账号级请求频率摁在 1 次/秒附近。
   */
  #heartbeatOf(did?: string) {
    const configured = (MiService.getDevice(did)?.config as any)?.heartbeat;
    if (typeof configured === 'number') {
      return Math.max(500, configured);
    }
    const count = Math.max(1, MiService.devices.length);
    return Math.min(kMaxHeartbeat, kDefaultHeartbeat + (count - 1) * kHeartbeatPerExtraSpeaker);
  }

  /**
   * 静默期轮询间隔上限（毫秒，0 表示不启用静默放缓）
   *
   * 未配置时：3 台及以上共用账号默认开 4 秒（这时账号的请求量本来就紧，
   * 静默期降频是最划算的一刀）；1~2 台默认关闭，保住响应速度。
   */
  #idleHeartbeatOf() {
    const configured = (this.config as any)?.idleHeartbeat;
    if (typeof configured === 'number' && Number.isFinite(configured)) {
      return configured <= 0 ? 0 : Math.max(1000, configured);
    }
    return MiService.devices.length >= 3 ? kDefaultIdleHeartbeat : 0;
  }

  /**
   * 账号额度决定的轮询间隔（毫秒，0 表示不受额度限制）
   *
   * 额度是账号级的，N 台音箱平分：每台间隔 = 60/rate × N 秒。
   * 拿不到账号信息时返回 0，退回只用 heartbeat。
   */
  #budgetPacingMs() {
    const userId = (MiService.MiNA as any)?.account?.userId;
    if (!userId) {
      return 0;
    }
    return getBudgetPacingMs(String(userId), Math.max(1, MiService.devices.length));
  }

  /** 累计处理的消息条数（状态日志用） */
  #msgCount = 0;
  /** 服务启动时间（状态日志用） */
  #startedAt = Date.now();
  /** 周期状态日志的定时器 */
  #statusTimer?: ReturnType<typeof setInterval>;
  /** 崩溃钩子只装一次 */
  #guardsInstalled = false;

  /**
   * 装崩溃钩子
   *
   * 之前「日志突然断掉」没法判断是崩了还是稳了：进程被 kill / 未捕获异常时
   * Node 默认静默退出，日志里什么都不留。这里把三种情况都留下一行：
   * 未捕获异常（带栈）、未处理的 Promise 拒绝、收到 SIGTERM/SIGINT。
   */
  #installCrashGuards() {
    if (this.#guardsInstalled) {
      return;
    }
    this.#guardsInstalled = true;
    process.on('uncaughtException', (error) => {
      console.error('💥 未捕获异常，进程将退出（这行就是「日志突然中断」的原因）：', error);
      // 交给容器重启策略拉起；先落盘再退，避免学到的额度丢失
      try {
        flushBudgetState();
      } catch {
        // 忽略：退出路径上不再做任何可能失败的事
      }
      process.exit(1);
    });
    process.on('unhandledRejection', (reason) => {
      console.error('❌ 未处理的 Promise 拒绝（已记录，服务继续运行）：', reason);
    });
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        console.log(`🛑 收到 ${signal}，正在退出（这是正常停止，不是崩溃）`);
        try {
          flushBudgetState();
        } catch {
          // 同上
        }
        process.exit(0);
      });
    }
  }

  /**
   * 周期汇报运行状态
   *
   * 稳态下（额度不再变化、没有 999）代码本身一条日志都不打，用户看到的就是
   * 「15:36 之后什么都没有」，分不清是稳了还是挂了。所以每 5 分钟主动报一次，
   * 让「没有日志」变成可解释的状态。
   */
  #startStatusReport() {
    const every = kStatusIntervalMs;
    const timer = setInterval(() => {
      if (this.status !== 'running') {
        return;
      }
      const userId = (MiService.MiNA as any)?.account?.userId;
      const key = userId ? String(userId) : '';
      const speakers = Math.max(1, MiService.devices.length);
      const stats = key ? getBudgetStats(key) : undefined;
      const rate = key ? getBudgetRate(key) : 0;
      const ceiling = key ? getBudgetCeiling(key) : 0;
      const pacing = this.#budgetPacingMs();
      const minutes = Math.max(1, Math.round((Date.now() - this.#startedAt) / 60_000));
      const cooling = stats?.cooldownMs ?? 0;
      const health =
        rate <= 0
          ? '未限速'
          : cooling > 0
            ? `账号冷却中，还有 ${Math.ceil(cooling / 1000)} 秒（期间不发请求）`
            : stats && stats.throttles > 0
              ? `近 5 分钟 999 共 ${stats.throttles} 次（${
                  isAdaptiveMode() ? '额度会自动适配' : '只跳过本轮，不降速'
                }）`
              : '近 5 分钟零 999';
      console.log(
        `📊 运行 ${minutes} 分钟 · 额度 ${rate}/${ceiling} 次/分钟` +
          ` · ${speakers} 台${pacing > 0 ? `每台约 ${(pacing / 1000).toFixed(1)} 秒轮询` : '按 heartbeat 轮询'}` +
          ` · ${health} · 已处理消息 ${this.#msgCount} 条` +
          `${this.processingCount > 0 ? ` · 正在回答 ${this.processingCount} 台` : ''}`,
      );
    }, every);
    // 状态日志不应该成为进程退不出的原因
    timer.unref?.();
    this.#statusTimer = timer;
  }

  /** 当前预算状态快照（便于外部监控/测试读取） */
  get budgetSnapshot() {
    const userId = (MiService.MiNA as any)?.account?.userId;
    if (!userId) {
      return undefined;
    }
    return { ...getBudgetStats(String(userId)), pacingMs: this.#budgetPacingMs() };
  }

  async askAI(msg: IMessage): Promise<IReply> {
    return this.#withAILimit(async () => {
      const text = await ChatBot.chat(msg);
      return { text };
    });
  }
}

export const MiGPT = new MiJiaEngine();
