import { ChatBot, type IMessage } from '@mi-gpt/chat';
import type { IReply, ISpeaker } from '@mi-gpt/engine/base';
import { type EngineConfig, MiGPTEngine } from '@mi-gpt/engine/index';
import {
  configureBudget,
  flushBudgetState,
  getBudgetCeiling,
  getBudgetCooldownMs,
  getBudgetMaxRate,
  getBudgetMeasuredRate,
  getBudgetPacingMs,
  getBudgetRate,
  getBudgetStats,
  getBudgetTokens,
  isAdaptiveMode,
  setMiProxy,
  setStoreDir,
} from '@mi-gpt/miot';
import { deepMerge, sleep } from '@mi-gpt/utils';
import { installLogTimestamp } from '@mi-gpt/utils/log-time';
import type { Prettify } from '@mi-gpt/utils/typing';
import { MiMessage } from './message.js';
import type { MiSpeakerCapability } from './model.js';
import { kDefaultSpeakerCapability } from './model.js';
import { type MiAccountConfig, MiService, type MiSpeakerDeviceConfig } from './service.js';
import { MiSpeaker } from './speaker.js';
import { playChunkedTts } from './tts-play.js';
import { createTtsWaiter } from './tts-status.js';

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
 * - model / ttsCommand / wakeUpCommand / playingCommand 一般无需填写，会自动按型号适配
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
     * 账号级请求额度（次/分钟）
     *
     * 本项目自己加的闸，用来避免 3 台共用账号时踩 999（上游 migpt-next / xiaogpt 没有）。
     * 3 台按心跳 1.8 秒轮询正好需要 100，所以：
     * - 100（默认）：每台 1.8 秒，正好跑满心跳，再高也不会更快；
     * - 60：每台约 3 秒一轮，账号压力小；
     * - 30 以下：账号被风控过、先求稳时用。
     *
     * 环境变量 `MIGPT_MAX_RATE` 只在**这里没写**时兜底；写了就以这里为准。
     */
    maxRate?: number;
    /**
     * 是否启用自适应额度（AIMD）
     *
     * 默认 false：遇到 999 只跳过本轮、不降速，和上游行为一致。
     * 只有确认「账号确实被速率卡住」（单台也满屏 999）才建议开。
     * 环境变量 `MIGPT_ADAPTIVE=1` 只在**这里没写**时兜底。
     */
    adaptive?: boolean;
    /**
     * 运行数据目录（`.mi.json` 登录缓存、限流冷却、额度落盘）
     *
     * 留空 = 启动目录。Docker 里建议写数据卷路径（如 `/app/data`），
     * 否则容器重建后 `.mi.json` 丢失，等于每次重启都当新设备登录，很容易被风控。
     * 环境变量 `MIGPT_STORE_DIR` 只在**这里没写**时兜底（老部署仍可用）。
     */
    storeDir?: string;
    /**
     * 小米接口是否走代理
     *
     * 默认 false（直连）。设 true 走系统代理（HTTP_PROXY 等），或填
     * `'http://127.0.0.1:7890'` 指定地址。
     *
     * ⚠️ 小米请求走海外/机房代理容易被判定异地登录，直接回 999，没特殊需要别开。
     * 环境变量 `MIGPT_MI_PROXY` 只在**这里没写**时兜底。
     */
    miProxy?: string | boolean;
    /**
     * 是否给日志加时间戳（默认 true）
     *
     * 常驻服务排障时没有时间戳会很难对上「什么时候说了什么」。
     */
    logTime?: boolean;
    /**
     * 日志时间戳的时区（默认 Asia/Shanghai）
     *
     * 容器默认是 UTC，不指定会出现「日志比本地慢 8 小时」的错觉。
     */
    logTz?: string;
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

/**
 * 解析失败告警的节流间隔
 *
 * 小米返回格式异常时重新登录解决不了问题，不该触发重连；但也不能静默——
 * 每台音箱每 60 秒提示一次，足够从日志看出是格式问题而不是凭证 / 网络问题。
 */
const kParseNoticeIntervalMs = 60_000;

const lastParseNoticeAt = new Map<string, number>();

/** 默认轮询间隔（毫秒） */
const kDefaultHeartbeat = 1000;

/** 每多一台在线音箱，默认轮询间隔增加多少（多台共用一个账号时分摊请求压力） */
const kHeartbeatPerExtraSpeaker = 400;

/** 自动放缓后的轮询间隔上限 */
const kMaxHeartbeat = 2000;

/**
 * 进「快档」需要的最少令牌数
 *
 * 1 个不够：跑完这一轮就空了，下一轮必然取不到号（白跑），该台还要再等一整段
 * 额度间隔。留 2 个才能保证快档之后仍有额度可用，实测能把 P90 从 8 秒压回 3 秒内。
 */
const kFastLaneMinTokens = 2;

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

/**
 * 未配置 idleHeartbeat 时的默认静默上限
 *
 * 现在是 0（不再额外放缓）。以前 3 台默认开 4000ms，结果额度算出来每台 3.15 秒、
 * 实际被静默上限压到 4 秒一轮（账号 45 次/分钟）——比额度允许的还慢 27%，纯亏。
 * 账号节奏本来就由令牌桶（maxRate）兜住，再叠一层静默上限只是白白变慢，
 * 所以默认关闭；只有「反复 999 又不想调小 maxRate」时才值得手动设 4000~6000。
 */
const kDefaultIdleHeartbeat = 0;

/**
 * 把 config.js 里的运行参数注入底层模块
 *
 * 以前这些参数只能靠环境变量（`MIGPT_MAX_RATE` / `MIGPT_ADAPTIVE` /
 * `MIGPT_STORE_DIR` / `MIGPT_MI_PROXY` / `MIGPT_LOG_TIME` / `MIGPT_LOG_TZ`），
 * Docker 里要写一长串 `-e`，改一个值就要重建容器。现在统一写在 config.js。
 *
 * 优先级：**config.js 里写了就以 config.js 为准，没写才用环境变量兜底**。
 * 反过来（环境变量优先）会让「改了配置文件却没生效」变成最难查的一类问题：
 * 容器里残留一个老的 `-e MIGPT_MAX_RATE=60`，你在 config.js 里改成 100 也没用。
 *
 * 顺序有讲究：数据目录要最先设（额度落盘路径依赖它），
 * 自适应开关要在额度之前设（额度初始化时要判断模式）。
 */
export function applyRuntimeConfig(config: MiGPTConfig) {
  // 说清楚「哪几项还在吃环境变量」，否则用户以为配置文件写错了
  const envPairs: Array<[string, keyof MiGPTConfig]> = [
    ['MIGPT_MAX_RATE', 'maxRate'],
    ['MIGPT_ADAPTIVE', 'adaptive'],
    ['MIGPT_STORE_DIR', 'storeDir'],
    ['MIGPT_MI_PROXY', 'miProxy'],
    ['MIGPT_LOG_TIME', 'logTime'],
    ['MIGPT_LOG_TZ', 'logTz'],
  ];
  /**
   * 这些字段写成空串等于「没写」
   *
   * `setStoreDir('')` 和 `installLogTimestamp({ timeZone: '' })` 都会忽略空值、
   * 继续读环境变量。如果这里只按 `!== undefined` 判断，就会出现
   * 「日志说环境变量已被 config.js 覆盖，实际用的还是环境变量」——
   * 正是那种让人怀疑配置没生效的假消息。
   */
  const emptyMeansUnset = new Set<keyof MiGPTConfig>(['storeDir', 'logTz']);
  const isWritten = ([, field]: [string, keyof MiGPTConfig]) => {
    const value = config[field];
    if (value === undefined) {
      return false;
    }
    return !(emptyMeansUnset.has(field) && typeof value === 'string' && !value.trim());
  };
  const usingEnv = envPairs
    .filter((pair) => process.env[pair[0]]?.trim() && !isWritten(pair))
    .map(([name]) => name);
  const overridden = envPairs
    .filter((pair) => process.env[pair[0]]?.trim() && isWritten(pair))
    .map(([name]) => name);
  if (usingEnv.length) {
    console.log(
      `ℹ️ 这些项没写在 config.js 里，正在用环境变量：${usingEnv.join(' / ')}（写进配置后即可忽略它们）`,
    );
  }
  if (overridden.length) {
    console.log(`ℹ️ 环境变量 ${overridden.join(' / ')} 已被 config.js 覆盖（以配置文件为准）`);
  }
  setStoreDir(config.storeDir);
  setMiProxy(config.miProxy);
  configureBudget({ adaptive: config.adaptive, maxRate: config.maxRate });
}

/**
 * 把 `callAIKeywords` 收拾成数组
 *
 * 这是最容易写错的一项：写成字符串 `'请'` 而不是 `['请']` 时，引擎和 `config.js`
 * 都会调 `.some(...)`，于是**每一条消息**都在 `🔥` 之后抛
 * `keyword.some is not a function`，日志里只剩一行 ❌，完全看不出是配置写错了。
 * 这里在启动时一次性修正，并说清楚改成了什么。
 *
 * @returns 修正后的数组；没配置时返回 undefined（沿用引擎默认值）
 */
export function normalizeCallAIKeywords(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (Array.isArray(raw)) {
    return raw.filter((keyword): keyword is string => typeof keyword === 'string');
  }
  if (typeof raw === 'string') {
    // 注意空串：`callAIKeywords: ''` 按「全部触发」处理（等价于 `['']`）。
    // 如果改成 `[]`，语义会反过来变成「一条都不答」——正好是用户想要的相反面。
    return [raw];
  }
  return undefined;
}

/**
 * 把「快档 / 慢档」两个间隔格式化成一句话
 *
 * 每台音箱的实际节奏是两档交替：桶里还有令牌时按心跳（快档），
 * 令牌用尽后退回额度间隔（慢档）。只报慢档会让人以为一直那么慢，
 * 只报快档又是骗人，所以报区间才是真实情况。
 */
function formatIntervalLabel(fastMs: number, slowMs: number) {
  const fast = Math.max(500, Math.round(fastMs));
  const slow = Math.max(fast, Math.round(slowMs));
  return fast >= slow
    ? `约 ${(slow / 1000).toFixed(1)} 秒`
    : `${(fast / 1000).toFixed(1)}~${(slow / 1000).toFixed(1)} 秒`;
}

/**
 * 生成「到底是什么在拖慢响应」这一行说明（启动时打一次，不需要提示时返回 undefined）
 *
 * 抽成纯函数是为了能测：这里真出过一次漏报——阈值写 1.5，而 5 台时
 * steady（额度换算的 3.0 秒）正好等于心跳（2.0 秒）的 1.5 倍，「严格大于」不成立，
 * 于是明明被额度压了一倍、还有一成多轮次取号失败空转，启动却一句提示都没有，
 * 用户只看到「每台 3 秒」，以为本来就该这么慢。
 */
export function describePacingNotice(input: {
  /** 心跳（快档）间隔，毫秒 */
  heartbeat: number;
  /** 额度换算出的每台间隔，毫秒；0 表示没限额 */
  pacing: number;
  /** 静默期上限，毫秒；0 表示关闭 */
  idleCap: number;
  /** 静默期生效后的心跳，毫秒 */
  effectiveHeartbeat: number;
  /** 在线台数 */
  count: number;
  /** 当前名义额度（次/分钟），0 表示未限速 */
  rate: number;
  /** 是否自适应模式 */
  adaptive?: boolean;
}) {
  const { heartbeat, pacing, idleCap, effectiveHeartbeat, count, rate } = input;
  const steady = Math.max(pacing, effectiveHeartbeat, idleCap, heartbeat);
  // 慢 20% 以上才值得说一句；90 次/分钟（2.0s vs 1.8s）这种「主动留余量」不该刷提示
  if (steady <= heartbeat * 1.2) {
    return undefined;
  }
  const idleDominates = idleCap > pacing;
  const driver = idleDominates
    ? rate > 0
      ? `静默期上限 idleHeartbeat=${idleCap}ms（额度 ${rate} 次/分钟还有富余）`
      : `静默期上限 idleHeartbeat=${idleCap}ms`
    : `账号额度 ${rate} 次/分钟（config.js 的 maxRate）`;
  // 直接算出「想让每台都跑快档，账号需要多少额度」：省得用户一个个试
  const rateForFast = Math.round((60_000 / heartbeat) * count);
  const advice = idleDominates
    ? '想更快请把 idleHeartbeat 设成 0，调大 maxRate 没用'
    : rateForFast > rate
      ? `${count} 台要每台 ${(heartbeat / 1000).toFixed(1)} 秒需要 ${rateForFast} 次/分钟，` +
        `现在额度不够、会有轮次取号失败空转；想提速就把 maxRate 调到 ${rateForFast}，` +
        `不想加额度就把 heartbeat 设成 ${(pacing / 1000).toFixed(1)} 秒让节奏稳定`
      : `想每台都跑 ${(heartbeat / 1000).toFixed(1)} 秒就把 maxRate 设成 ${rateForFast}`;
  return (
    `ℹ️ 每台 ${formatIntervalLabel(heartbeat, steady)}一轮（${count} 台）：` +
    `主要延迟来自${driver}；${advice}` +
    `${input.adaptive ? '（自适应模式下额度会自动回升）' : ''}`
  );
}

/**
 * 单条消息的处理兜底超时（4 分钟）
 *
 * AI 请求自己有 2 分钟超时，但播报（TTS）等环节卡住同样会永久占住这台音箱的锁：
 * 之后每条消息都被「上一条尚未处理完」跳过，那台音箱等于哑了，日志还只有一行 ⚠️。
 * 超时后会触发这条消息的取消信号：中止在途 LLM 请求、跳过后续 TTS 分块与报错话术，
 * 不让旧任务在后台继续跑。
 *
 * 为什么是 4 分钟而不是 3 分钟：正常的慢路径是
 * `AI 120 秒（openai.timeout）` + `逐句播报等待 60 秒（kMaxTtsWaitMs）`
 * + 等待小爱原生回答（最多 2 轮，约 6 秒）+ 几次 MIoT 指令的往返。
 * 3 分钟正好等于前两项之和，长回答在「AI 卡到快超时 + 播报也慢」时会**刚好**
 * 被兜底超时打断——最后几句没念完，还多一条 ❌，看起来像服务出错。
 */
const kProcessTimeoutMs = 240_000;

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
 * 可被中止的 sleep
 *
 * 轮询循环的退避可能睡很久（限流 60 秒、重连退避 30 分钟），stop() 时如果
 * 只能等它自然醒，旧循环会在 start() 之后醒来继续跑——和本代循环形成双循环。
 * 中止信号一响就立刻返回，让循环马上走到条件判断并退出。
 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  const duration = Math.max(0, ms);
  if (!signal) {
    return sleep(duration);
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, duration);
    signal.addEventListener('abort', done, { once: true });
  });
}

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
const kBuildTag = 'multi-speaker/2026-12-16.0800';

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
  async say(text: string, did?: string, options?: { signal?: AbortSignal }) {
    const signal = options?.signal;
    if (signal?.aborted) {
      return false;
    }
    const device = MiService.getDevice(did);
    if (!device?.MiOT) {
      console.warn(`⚠️ 未找到音箱（${did ?? '默认'}）的 MIoT 服务，已跳过播报：${text}`);
      return false;
    }
    // 空文本检查交给 playChunkedTts（它内部本来就要分句，不要在这里再解析一遍）
    const MiOT = device.MiOT;
    const [siid, aiid] = this.getSpeakerCapability(did).ttsCommand;
    const label = `音箱（${device.did}）`;
    return playChunkedTts(text, {
      label,
      signal,
      waitForChunk: createTtsWaiter(device, label),
      playChunk: async (chunk) => {
        const ok = await MiOT.doAction(siid, aiid, chunk);
        if (!ok) {
          console.warn(
            `⚠️ 音箱（${device.did}）播放文本失败（指令 [${siid}, ${aiid}]，型号 ${device.model ?? '未识别'}），可在配置里用 ttsCommand 覆盖，如 LX01/S12A 类型号试 [5, 1]，其余试 [5, 3]`,
          );
        }
        return ok;
      },
    });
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

  /**
   * 运行代数：每次 start() / stop() 都自增
   *
   * 轮询循环进入时记住自己的代数，醒来后发现代数变了就退出。以前只检查
   * `status === 'running'`：stop() 后立刻 start() 会把状态重新置为 running，
   * 仍在 sleep 的旧循环醒来后以为服务还在跑，于是同一台音箱被两套循环
   * 同时拉取——请求量翻倍、同一条消息还可能被处理两次。
   */
  #runId = 0;

  /** 当前这代运行的停止信号：stop() 时唤醒仍在中止等待中的循环 */
  #runAbort?: AbortController;

  /** 每条正在处理的消息对应的取消信号（供 onMessage / askAI / say 读取） */
  #messageSignals = new WeakMap<IMessage, AbortSignal>();

  /** 所有在途消息处理的控制器：停服时一并中止，避免旧任务继续调 LLM / 播报 */
  #activeProcesses = new Set<AbortController>();

  /**
   * 取某条消息处理链路的取消信号
   *
   * 超时或 stop() 时触发。`config.js` 的 onMessage、引擎的 askAI / say
   * 都据此尽快收手——以前超时只是「不再等」，旧任务还在后台继续调 LLM、
   * 播报失败话术，甚至在新一次启动后把迟到结果念出来。
   */
  override getProcessSignal(msg?: IMessage): AbortSignal | undefined {
    return msg ? this.#messageSignals.get(msg) : undefined;
  }

  async #processMessage(msg: IMessage, did?: string) {
    const key = did ?? this.getSpeakerKey(msg);
    if (this.#processing.has(key)) {
      // 循环本身是串行的，这里只做防御（比如重连后残留的并发调用）
      console.warn(`⚠️ 音箱（${key || '默认'}）上一条消息尚未处理完，已跳过：${msg.text}`);
      return;
    }
    this.#processing.add(key);
    const controller = new AbortController();
    this.#messageSignals.set(msg, controller.signal);
    this.#activeProcesses.add(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    // 兜底超时：AI 请求自己有 2 分钟超时，但播报等环节卡住同样会永久占锁，
    // 那台音箱从此每条消息都被「上一条尚未处理完」跳过——等于哑了，而且很难看出来。
    // 现在超时会通过取消信号真正中止链路（LLM 请求、后续分块播报），
    // 而不是只释放锁让旧任务继续跑。
    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => {
          const reason = controller.signal.reason;
          reject(
            reason instanceof Error
              ? reason
              : new Error(`${kProcessTimeoutMs / 1000} 秒还没处理完`),
          );
        };
        if (controller.signal.aborted) {
          onAbort();
        } else {
          controller.signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      const task = this.onMessage(msg);
      // 超时/停服已经让 race 结束时，任务后续的拒绝不能变成未处理拒绝
      task.catch(() => {});
      timer = setTimeout(() => {
        controller.abort(new Error(`${kProcessTimeoutMs / 1000} 秒还没处理完`));
      }, kProcessTimeoutMs);
      await Promise.race([task, aborted]);
    } catch (error) {
      const message = error instanceof Error ? error.message : error;
      if (controller.signal.aborted) {
        console.warn(`⚠️ 音箱（${key || '默认'}）这条消息已取消（${message}），已释放锁继续轮询`);
      } else {
        console.error(
          `❌ 音箱（${key || '默认'}）这条消息没处理完，已释放锁继续轮询：${msg.text}`,
          message,
        );
      }
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (onAbort) {
        controller.signal.removeEventListener('abort', onAbort);
      }
      this.#activeProcesses.delete(controller);
      this.#messageSignals.delete(msg);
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
    const raw = this.config.llmConcurrency;
    if (raw === undefined || raw === null) {
      return kDefaultAIConcurrency;
    }
    const configured = Number(raw);
    // NaN 会让 `#aiRunning < NaN` 永远为 false：所有 AI 请求都去排队，
    // 而队列只在「有请求跑完」时才释放——结果是**每台音箱都永远在等**，
    // 日志里只有 🔥 没有回复，看起来像模型不响应。这里退回默认值。
    if (!Number.isFinite(configured)) {
      return kDefaultAIConcurrency;
    }
    return Math.max(1, Math.floor(configured));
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
  async #withAILimit<T>(task: () => Promise<T>, runId = this.#runId): Promise<T> {
    const stale = () => runId !== this.#runId;
    if (this.#aiRunning < this.aiConcurrency) {
      this.#aiRunning++;
    } else {
      // 排队：名额由释放方直接转交，这里不再自增
      await new Promise<void>((resolve) => this.#aiQueue.push(resolve));
      if (stale()) {
        // 排队期间服务停过：名额已经作废，别再继续请求 AI / 往新会话播报
        throw new Error('服务已停止，取消排队的 AI 请求');
      }
    }
    try {
      return await task();
    } finally {
      // 上一代的在途任务结束时不能去动下一代的计数/队列
      if (!stale()) {
        const next = this.#aiQueue.shift();
        if (next) {
          // 名额转交给排队的请求，计数保持不变
          next();
        } else {
          this.#aiRunning--;
        }
      }
    }
  }

  async start(config: MiGPTConfig) {
    // 重复 start 会起两套轮询循环：同一台音箱被两个循环同时拉取，
    // 请求量翻倍、消息也可能处理两次。这里直接拒绝，避免用户误调用。
    if (this.status === 'running') {
      console.warn('⚠️ 服务已在运行，忽略重复的 start() 调用');
      return;
    }
    // 立即占住这一代的代数与中止信号：后面 MiService.init 等 await 可能要几秒，
    // 期间 stop()（甚至再一次 start()）可能已经发生；醒来后凭代数与状态
    // 中止本次启动，绝不在 stop() 之后继续装定时器 / 起轮询循环。
    const runId = ++this.#runId;
    const runAbort = new AbortController();
    this.#runAbort = runAbort;
    const stale = () => runId !== this.#runId || this.status !== 'running';
    try {
      // 先装时间戳，保证从启动横幅开始每一行日志都能对上时间
      installLogTimestamp({ enabled: config?.logTime, timeZone: config?.logTz });
      this.#installCrashGuards();
      await super.start(deepMerge(kDefaultMiGPTConfig, config));
      if (stale()) {
        return;
      }

      // 把 config.js 里的运行参数注入底层（必须在 MiService.init 发第一个请求之前）。
      // 传**用户原始配置**而不是 deepMerge 后的对象：只有原始对象才能区分
      // 「用户没写这一项（undefined）」和「写了默认值」，优先级判断全靠这个。
      applyRuntimeConfig(config ?? this.config);

      // callAIKeywords 写成字符串是最常见的笔误，先收拾成数组再启动：
      // 否则每条消息都会在 🔥 之后抛 `some is not a function`，日志里只有 ❌。
      const rawKeywords = (this.config as any).callAIKeywords;
      const normalizedKeywords = normalizeCallAIKeywords(rawKeywords);
      if (normalizedKeywords !== undefined) {
        if (JSON.stringify(normalizedKeywords) !== JSON.stringify(rawKeywords)) {
          console.warn(
            `⚠️ callAIKeywords 应该是字符串数组，已自动修正为 ${JSON.stringify(normalizedKeywords)}` +
              `（原来是 ${JSON.stringify(rawKeywords)}）`,
          );
        }
        (this.config as any).callAIKeywords = normalizedKeywords;
      }

      await MiService.init(this.config as any);
      if (stale()) {
        // 初始化期间被 stop() / 新一代启动顶替：不再安装定时器或启动轮询
        return;
      }

      const devices = MiService.devices;
      // 把「名义额度」换算成「实际节奏」再报出来：3 台共用账号时，真正的间隔是
      // max(额度间隔, 心跳, 静默上限)，日志里只写 60 次/分钟会让人以为真在跑 60，
      // 实际往往被静默期 4 秒压到 45 次/分钟（这正是现场踩 999 的那条线）。
      const accountGroups = this.#accountGroups();
      const primaryAccount = accountGroups[0];
      const speakerCount = primaryAccount?.count ?? 1;
      const steadyIntervalMs = this.#effectiveIntervalMs(primaryAccount?.did);
      // 快档 = 心跳（桶里有余量时），慢档 = 额度间隔（令牌用尽后）。
      // 只报一个数字都会误导：报慢档显得一直很慢，报快档又做不到。
      const intervalLabel = formatIntervalLabel(
        this.#heartbeatOf(primaryAccount?.did),
        steadyIntervalMs,
      );
      const effectiveRate =
        steadyIntervalMs > 0 ? Math.round((60_000 / steadyIntervalMs) * speakerCount) : 0;
      const accountNote =
        accountGroups.length > 1
          ? `共 ${accountGroups.length} 个小米账号（额度按账号独立计算，下面按第一个账号说明）；`
          : '';
      const rateNote = isAdaptiveMode()
        ? `${accountNote}账号请求预算自适应：22 次/分钟起、上限 ${getBudgetMaxRate()}（config.js 的 maxRate）、重启沿用上次学到的值；` +
          `当前 ${speakerCount} 台每台 ${intervalLabel}一轮（账号平均 ≈${effectiveRate} 次/分钟）`
        : `${accountNote}固定节奏 ${getBudgetMaxRate()} 次/分钟（config.js 的 maxRate，遇到 999 只跳过本轮、不降速），` +
          `每台 ${intervalLabel}一轮（账号平均 ≈${effectiveRate} 次/分钟）`;
      console.log(
        `✅ 服务已启动...（已连接 ${devices.length} 个音箱，每台独立轮询，AI 并发上限 ${this.aiConcurrency}，${rateNote}，构建 ${kBuildTag}）`,
      );
      this.#startedAt = Date.now();
      this.#msgCount = 0;
      this.#startStatusReport();

      const targets: Array<{ did?: string; index: number }> =
        devices.length === 0
          ? // 兜底：理论上 init 已保证至少一台
            [{ did: undefined, index: 0 }]
          : devices.map((device, index) => ({ did: device.did, index }));

      // 每台音箱一个独立的异步循环：
      // A 音箱逐句播放回复（可能几十秒）时，B 音箱依然会被正常轮询并回复，
      // 不会出现「一台在说话，另一台怎么喊都没反应」。
      await Promise.all(
        targets.map(({ did, index }) => this.#runPollingLoop(did, index, runId, runAbort.signal)),
      );
    } catch (error) {
      // 启动失败（比如小米登录失败导致 MiService.init 抛错）：回滚为 stopped，
      // 否则 status 会卡在 running，后续不先 stop() 就再也无法重试启动
      // 入口处已把 status === 'running' 排除掉，TS 会据此收窄类型；
      // 但 await 期间 status 可能被并发 start() 改回 running，这里要按运行时判断
      if (runId === this.#runId && (this.status as string) === 'running') {
        this.status = 'stopped';
      }
      throw error;
    }
  }

  /**
   * 停止服务
   *
   * 除了基类的清理，还要停掉周期状态日志：它虽然 unref 了不会拖住进程，
   * 但同进程内重新 start 时会攒出多个定时器，日志成倍打印。
   */
  async stop() {
    if (this.#statusTimer) {
      clearInterval(this.#statusTimer);
      this.#statusTimer = undefined;
    }
    // 让当前这一代立即失效：正在退避 sleep 的轮询循环会被唤醒并退出，
    // 紧接着 start() 也不会让旧循环「复活」形成双循环
    this.#runId += 1;
    const abort = this.#runAbort;
    this.#runAbort = undefined;
    abort?.abort();
    // 正在处理中的消息一并取消：让在途 LLM 请求中止、后续 TTS 分块不再下发，
    // 不在停服后继续播报或把结果写进下一代会话
    for (const controller of this.#activeProcesses) {
      controller.abort(new Error('服务已停止'));
    }
    this.#activeProcesses.clear();
    // 还没拿到 AI 名额的排队任务全部放行（它们醒来发现代数已变会直接放弃），
    // 避免上一轮的请求排到下一次启动的会话里去
    const queued = this.#aiQueue.splice(0);
    this.#aiRunning = 0;
    for (const resolve of queued) {
      resolve();
    }
    await super.stop();
  }

  /**
   * 单台音箱的轮询循环
   *
   * 每台音箱独立跟踪失败次数与重连退避：一台凭证失效不影响其他正常音箱。
   */
  async #runPollingLoop(did?: string, index = 0, runId = this.#runId, signal?: AbortSignal) {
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
      await sleepAbortable(index * kStartupStaggerMs, signal);
    }

    while (this.status === 'running' && runId === this.#runId) {
      let gotMessage = false;
      try {
        const msg = await MiMessage.fetchNextMessageFor(did, signal);
        // 拉取是 await 的：期间 stop() 可能已经发生、甚至重新 start() 了。
        // 醒来后必须再认一次代数，不能让旧循环把迟到的消息拿去处理/播报。
        if (this.status !== 'running' || runId !== this.#runId) {
          break;
        }
        if (msg) {
          gotMessage = true;
          this.#msgCount++;
          await this.#processMessage(msg, did);
        }
      } catch (error) {
        // 单次消息处理异常不应该让整个服务退出
        MiMessage.noteFailure(did, error);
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
      // 但**桶里还有令牌时不必按额度节奏慢下来**——空闲期攒下的令牌正好用来换
      // 「用户刚说完话、接着追问」这几秒的低延迟；令牌一旦用光就自动退回额度节奏，
      // 长期平均请求量仍被令牌桶摁在 maxRate 以内。
      const pacing = this.#budgetPacingMs(did);
      const hasSlot = pacing > 0 ? this.#hasBudgetSlot(did) : true;
      const pacedHeartbeat = hasSlot ? effectiveHeartbeat : Math.max(effectiveHeartbeat, pacing);
      // 启动后说明一次「到底是什么在拖慢响应」：以前这里只报额度换算出的间隔，
      // 于是日志写着「每台约 3 秒」，实际却因为静默上限 4 秒在跑 4 秒一轮——
      // 让人以为瓶颈是额度，去调 maxRate 也没用。
      if (index === 0 && !pacingNoticed) {
        const notice = describePacingNotice({
          heartbeat,
          pacing,
          idleCap,
          effectiveHeartbeat,
          count: MiService.accountSpeakerCountOf(did),
          rate: pacing > 0 ? getBudgetRate(MiService.accountKeyOf(did) ?? '未知') : 0,
          adaptive: isAdaptiveMode(),
        });
        if (notice) {
          pacingNoticed = true;
          console.log(notice);
        }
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
      // 纯网络错误也不急于重登（重登解决不了断网），阈值放宽到 10 次；
      // 解析失败（响应格式异常）同样不能靠重连解决，永远不触发重连，只做限频告警，
      // 否则格式持续异常时会陷入「每 3 轮重新登录」的无限循环。
      const failures = MiMessage.failureCountFor(did);
      const lastError = MiMessage.lastErrorFor(did);
      const networkFailure = lastError?.kind === 'network';
      const parseFailure = lastError?.kind === 'parse';
      const reconnectThreshold = networkFailure
        ? kReconnectNetworkThreshold
        : kReconnectFailureThreshold;
      if (parseFailure) {
        if (failures >= kReconnectFailureThreshold) {
          const lastNoticeAt = lastParseNoticeAt.get(logKey) ?? 0;
          if (Date.now() - lastNoticeAt >= kParseNoticeIntervalMs) {
            lastParseNoticeAt.set(logKey, Date.now());
            console.warn(
              `⚠️ ${label}连续 ${failures} 次收到无法解析的对话记录（${lastError?.message ?? '格式异常'}）：这不是凭证或网络问题，不会触发重连，继续重试；若持续出现请检查小米接口是否改了返回格式`,
            );
          }
        }
      } else if (!throttledNow && failures >= reconnectThreshold && Date.now() >= nextReconnectAt) {
        console.warn(
          networkFailure
            ? `🔌 ${label}连续 ${failures} 次网络失败（本机网络或小米接口不通），尝试重建连接…`
            : `⚠️ ${label}连续 ${failures} 次拉取消息失败，尝试重新登录并重连…`,
        );
        const ok = await MiService.reconnect(did, signal);
        // 重连期间可能已经 stop() 甚至重新 start()：旧一代循环不能再去重置
        // 新一代的失败计数 / 等待状态（MiService.reconnect 内部也会跳过已替换的旧设备）
        if (runId !== this.#runId) {
          break;
        }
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
      await sleepAbortable(
        throttledNow
          ? // 限流退避也要服从账号额度：额度只有 8 次/分钟时，2 秒后重试纯属白打
            Math.max(throttledDelay, pacedHeartbeat)
          : normalDelay,
        signal,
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
    // 必须用 Number.isFinite：`heartbeat: NaN`（比如 `Number('1.8s')`）能通过
    // typeof === 'number'，而 Math.max(500, NaN) 还是 NaN —— 后面 sleep(NaN)
    // 会被 setTimeout 当成 0ms，变成**不带间隔地猛打接口**，几秒内就能把账号打成 999。
    if (typeof configured === 'number' && Number.isFinite(configured)) {
      return Math.max(500, configured);
    }
    const count = Math.max(1, MiService.devices.length);
    return Math.min(kMaxHeartbeat, kDefaultHeartbeat + (count - 1) * kHeartbeatPerExtraSpeaker);
  }

  /**
   * 静默期轮询间隔上限（毫秒，0 表示不启用静默放缓）
   *
   * 默认关闭（0）：没消息时也按正常心跳轮询，账号节奏完全交给令牌桶决定。
   * 3 台时实测 4 秒的静默上限只会把 3.15 秒压成 4 秒（少 27% 的轮询次数），
   * 额度并没有因此变宽——真正的闸门是 MIGPT_MAX_RATE。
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
  #budgetPacingMs(did?: string) {
    const userId = MiService.accountKeyOf(did);
    if (!userId) {
      return 0;
    }
    return getBudgetPacingMs(userId, MiService.accountSpeakerCountOf(did));
  }

  /**
   * 现在能不能进「快档」（按心跳跑，只看不取）
   *
   * 门槛是 2 个令牌而不是 1 个：只剩 1 个就跑快档，下一轮必然取不到号——
   * 白跑一次，该台还得再等一整段额度间隔。实测（60 次/分钟 / 3 台）这样会把
   * P90 从 3.2 秒拖到 8 秒；留 2 个才保证「快这一下，下一轮也发得出去」。
   */
  #hasBudgetSlot(did?: string) {
    const userId = MiService.accountKeyOf(did);
    if (!userId) {
      return true;
    }
    // 冷却期间即使桶里还剩令牌也发不出去（acquireBudgetSlot 会直接拒绝）。
    // 以前这里只看令牌数，结果冷却时桶里那点余额让循环继续按心跳快跑，
    // 每 1.8 秒空转一次、日志还显示「轮询很快」，白烧 CPU 又看不出问题。
    if (getBudgetCooldownMs(userId) > 0) {
      return false;
    }
    return getBudgetTokens(userId) >= kFastLaneMinTokens;
  }

  /**
   * 稳态下每台音箱真实的轮询间隔（毫秒）
   *
   * = max(额度间隔, 静默上限, 心跳)。日志必须报这个值：只报额度算出来的 3.1 秒、
   * 实际却被静默上限 4 秒压着，会让人以为瓶颈是额度，白调 `MIGPT_MAX_RATE`。
   */
  #effectiveIntervalMs(did?: string) {
    return Math.max(this.#budgetPacingMs(did), this.#idleHeartbeatOf(), this.#heartbeatOf(did));
  }

  /**
   * 按小米账号分组
   *
   * 额度是账号级的，不是「整个进程」级的。多账号部署时必须分组统计，
   * 否则 B 账号的音箱会按 A 账号的设备数与额度计算 pacing。
   */
  #accountGroups() {
    const groups = new Map<string, { key: string; did?: string; count: number }>();
    for (const device of MiService.devices) {
      const key = MiService.accountKeyOf(device.did) ?? '';
      const group = groups.get(key);
      if (group) {
        group.count += 1;
      } else {
        groups.set(key, { key, did: device.did, count: 1 });
      }
    }
    if (groups.size === 0) {
      groups.set('', { key: '', did: undefined, count: 1 });
    }
    return [...groups.values()];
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
    // 重复 start 时先清掉旧定时器，否则同一个进程里会攒出好几个状态日志
    if (this.#statusTimer) {
      clearInterval(this.#statusTimer);
    }
    const timer = setInterval(() => {
      if (this.status !== 'running') {
        return;
      }
      const groups = this.#accountGroups();
      const speakers = Math.max(1, MiService.devices.length);
      const primary = groups[0];
      const key = primary?.key ?? '';
      const stats = key ? getBudgetStats(key) : undefined;
      const rate = key ? getBudgetRate(key) : 0;
      const ceiling = key ? getBudgetCeiling(key) : 0;
      // 名义额度只说明「允许发多少」，实测速率才是「真的发了多少」：
      // 两者差得多，说明瓶颈在心急/静默上限而不是额度，调 MIGPT_MAX_RATE 才有意义
      const measured = key ? getBudgetMeasuredRate(key) : 0;
      const intervalLabel = formatIntervalLabel(
        this.#heartbeatOf(primary?.did),
        this.#effectiveIntervalMs(primary?.did),
      );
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
      const accountLabel = groups.length > 1 ? `${groups.length} 个账号共 ` : '';
      const pacingOwner = groups.length > 1 ? '首个账号每台' : '每台';
      console.log(
        `📊 运行 ${minutes} 分钟 · ${groups.length > 1 ? `${groups.length} 个账号独立额度 · ` : ''}额度 ${rate}/${ceiling} 次/分钟${measured > 0 ? `（实测 ${measured}）` : ''}` +
          ` · ${accountLabel}${speakers} 台，${pacingOwner} ${intervalLabel}轮询` +
          // 这里统计的是「拉到的消息条数」，包含被 callAIKeywords 跳过、被保留的小爱原生
          // 回答等没走 AI 的情况，所以叫「收到」而不是「已处理」（后者会让人以为都答过了）
          ` · ${health} · 收到消息 ${this.#msgCount} 条` +
          `${this.processingCount > 0 ? ` · 正在回答 ${this.processingCount} 台` : ''}`,
      );
    }, every);
    // 状态日志不应该成为进程退不出的原因
    timer.unref?.();
    this.#statusTimer = timer;
  }

  /** 当前预算状态快照（便于外部监控/测试读取） */
  get budgetSnapshot() {
    return this.getBudgetSnapshot();
  }

  /** 指定音箱所属账号的预算快照（不传 did 时取第一台） */
  getBudgetSnapshot(did?: string) {
    const userId = MiService.accountKeyOf(did);
    if (!userId) {
      return undefined;
    }
    return { ...getBudgetStats(userId), pacingMs: this.#budgetPacingMs(did) };
  }

  /**
   * 调用大模型
   *
   * 与基类不同：走**非流式**，这样一次调用就是一次完整请求，
   * `llmConcurrency` 的并发名额和 `#processMessage` 的超时才能真正罩住它
   * （流式是「先拿到 stream 再边读边播」，函数一返回名额就被释放了）。
   *
   * `options.stream: true` 仍然会走基类的流式链路——以前这里把 `options`
   * 整个丢了，传 `stream: true` 会被静默降级成非流式，和基类的约定不一致。
   */
  async askAI(
    msg: IMessage,
    options?: { stream?: boolean; signal?: AbortSignal },
  ): Promise<IReply> {
    const signal = options?.signal ?? this.getProcessSignal(msg);
    if (options?.stream) {
      return super.askAI(msg, signal ? { ...options, signal } : options);
    }
    if (signal?.aborted) {
      return { text: '' };
    }
    return this.#withAILimit(async () => {
      // 排队期间可能刚被超时/停服取消：拿到名额后要再认一次，别白白发请求
      if (signal?.aborted) {
        return { text: '' };
      }
      const text = await ChatBot.chat(msg, signal ? { signal } : undefined);
      return { text };
    });
  }
}

export const MiGPT = new MiJiaEngine();
