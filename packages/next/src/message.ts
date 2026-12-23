import { randomUUID } from 'node:crypto';
import type { IMessage } from '@mi-gpt/chat';
import { type MiRequestError, isMiThrottleError } from '@mi-gpt/miot';
import { firstOf, lastOf, sleep } from '@mi-gpt/utils';
import { extractNativeAnswer } from './native-answer.js';
import { MiService } from './service.js';

interface ConversationRecord {
  /**
   * 应答列表。类型上写成可选是刻意的：小米返回的记录里确实会出现
   * `answers` 缺失 / 为 null 的情况（未应答、被截断），而一条这样的记录
   * 只要让 `e.answers[0]` 抛异常，整页记录都会解析失败、游标再也推不动。
   */
  answers?: Array<{
    type: string;
    tts?: { text?: string };
    llm?: { text?: string };
  }> | null;
  query: string;
  requestId?: string;
  time: number;
}

type GetConversationsFn = (options?: {
  limit?: number;
  timestamp?: number;
}) => Promise<{ records: ConversationRecord[] } | undefined> | undefined;

/**
 * 消息数据源：每个音箱对应一个独立的轮询游标
 */
interface MiMessageSource {
  /**
   * 音箱 did（多音箱时用于标记消息来源，方便回复路由到对应的音箱）
   */
  did?: string;
  getConversations: GetConversationsFn;
  /**
   * 读取该数据源最近一次请求失败的信息（用于区分限流与凭证失效）
   */
  getLastError?: () => MiRequestError | undefined;
  lastQueryMsg?: IMessage;
  tempQueryMsgs: IMessage[];
  /**
   * 该数据源开始轮询的时间（毫秒时间戳）
   *
   * 第一次成功拉到记录时，用它区分「启动前的历史消息」和「启动后才到达的新消息」。
   * 如果启动阶段一直 999，第一次成功可能发生在几十秒后；这时不能像上游那样
   * 无条件把最新一条当历史游标吞掉，否则用户刚说的话会被静默丢弃。
   */
  startedAt?: number;
  /**
   * 该数据源连续失败次数（按音箱独立统计，避免一台异常被其他正常音箱掩盖）
   */
  failures?: number;
  /**
   * 正在等待原生回答的那条消息，以及已经白等了几轮
   *
   * 用来兜住「某条消息永远等不到原生回答」的死局，见 `kPendingGiveUpTimes`。
   *
   * 必须同时记 `timestamp`：小米的对话记录里 `requestId` 不一定存在，缺省时
   * 我们会用 `randomUUID()` 兜底，**同一条消息每次轮询拿到的 id 都不一样**。
   * 只按 id 比对会导致「永远认不出这是同一条消息」，tries 一直是 1，
   * 于是无限等下去、游标不前移——表现就是这台音箱突然变哑巴，重启才好。
   */
  pendingWait?: { id: string; timestamp: number; tries: number };
  /**
   * 连续被限流（code 999 / 429）的次数
   *
   * 限流时重新登录毫无意义，只能降频退避，所以单独计数。
   */
  busyCount?: number;
  /** 最近一次请求错误 */
  lastError?: MiRequestError;
}

interface MiMessageManagerOptions {
  /**
   * 单数据源（兼容旧版单音箱用法）
   */
  getConversations?: GetConversationsFn;
  /**
   * 多数据源：每个音箱一个（多音箱场景推荐使用）
   */
  sources?: Array<{
    did?: string;
    getConversations?: GetConversationsFn;
    getLastError?: () => MiRequestError | undefined;
  }>;
  sleep?: (milliseconds: number) => Promise<void>;
  pendingPollInterval?: number;
  pendingPollTimeout?: number;
}

/**
 * 等待小爱原生回答的结果
 *
 * 必须把「等满一轮仍没回答」和「这一轮根本没发请求」分开：
 * - `timeout` 才应该累计 `pendingWait.tries`，用于最终放行；
 * - `retry`（999 / 本机预算跳过）只是本轮没拿到，不能消耗放弃次数，
 *   否则连续几轮限流就会把一条还没等到回答的消息提前放行——放行后既没有
 *   原生回答、也等不到（本可能迟到的）失败话术，外接 LLM 就没机会接管。
 */
type NativeAnswerWaitResult =
  | { status: 'answered'; msgs: IMessage[] }
  | { status: 'timeout' }
  | { status: 'retry' };

/**
 * 没有 did 的数据源（单音箱兼容模式）使用的默认 key
 */
const kDefaultSourceKey = '__default__';

/**
 * 可被取消信号叫醒的等待
 *
 * 没有传入信号时完全走注入的 sleep（测试用假时钟）；传入信号时用真正的
 * setTimeout 并在中止时清掉定时器，停服/换代时不会留下悬挂的等待。
 */
function sleepAbortable(
  ms: number,
  signal: AbortSignal | undefined,
  customSleep: (milliseconds: number) => Promise<void>,
): Promise<void> {
  if (!signal) {
    return customSleep(ms);
  }
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * 同一条消息最多白等几轮「原生回答」
 *
 * 等待的唯一目的是接住小爱**自己说出来的**失败话术（`isXiaoAIAnswerFailure`
 * 命中时由 `config.js` 的 `onMessage` 切给外接 LLM）。设备本地指令（停止、
 * 定时、开关灯…）根本不写回答，所以必然等不到。
 *
 * 这里给等待加上限，防的是游标**永远停在 pending 那条上**——之后不管说什么
 * 都拉不到新消息，表现为「音箱突然彻底没反应，重启又好了」。等不到就当作
 * 没有原生回答放行：`onMessage` 会把它视为小爱已本地处理、不接话（不会再像
 * 以前那样错误地转给外接 LLM），所以放弃是安全的，上限可以收紧。
 *
 * 一轮等待约 3 秒（递增间隔探测：第 0.4 / 1.6 / 2.8 秒各看一眼，共 3 次请求），
 * 小爱正常情况下 1~2 秒内就会把回答写进记录，2 轮（≈6 秒）已足够覆盖慢半拍。
 * 以前是 4 轮（≈12 秒、12 次请求）——那时放弃会转 LLM，必须尽量等；
 * 现在放弃只是不接话，没必要为一条本地指令把音箱卡住 12 秒。
 */
const kPendingGiveUpTimes = 2;

/**
 * 每轮最多探测几次原生回答
 *
 * 再多也快不过小爱把回答写进记录的速度，只是白吃账号额度：一次「等回答」
 * 最少要花 3 个请求，用户连续追问时这部分很容易变成额度黑洞。
 */
const kPendingMaxProbes = 3;

/**
 * 判断「启动期间积压了几条」时一次拉几条
 *
 * 只在启动第一次拉取就看见新消息时用一次（见 `_startupBacklog`），
 * 10 条足够把「1~2 条正常补答」和「一整段被误判的历史」区分开。
 */
const kStartupProbeLimit = 10;

/**
 * 启动阶段最多补答几条「启动后到达」的消息
 *
 * 这里防的是**时钟偏差**，不是积压：小米记录时间来自服务器，本机时钟慢 N 秒时，
 * 启动前 N 秒内的历史消息会被算成「启动后才到达」，于是被整段重播——现场见过
 * 一次重播 6 条旧问题，音箱把几分钟前的对话又答了一遍。
 *
 * 正常的启动补答只该有 1~2 条（刚说完就重启 / 启动阶段撞上 999）；
 * 超过这个数就判定为时钟偏差，退回「只建立游标、不补答」的老行为。
 */
const kStartupMaxReplay = 2;

export class MiMessageManager {
  private _sources?: MiMessageSource[];
  private _resolvedDefaultSources?: MiMessageSource[];
  private _resolvedDevicesCount = -1;
  private _resolvedDevicesTotalCount = -1;
  private _resolvedDevicesVersion = -1;
  private _lastSuccessAt?: number;
  private readonly _startedAt = Date.now();
  private readonly _sleep: NonNullable<MiMessageManagerOptions['sleep']>;
  private readonly _pendingPollInterval: number;
  private readonly _pendingPollTimeout: number;

  constructor(options: MiMessageManagerOptions = {}) {
    const getConversations =
      options.getConversations ?? ((request) => MiService.MiNA?.getConversations(request));
    // 只写了 sources: [{ did }] 时，每台音箱必须绑定自己的 MiNA。
    // 以前统一回退到 MiService.MiNA（第一台），多音箱配置会全部读第一台的对话记录。
    const getConversationsFor = (did?: string) =>
      did
        ? (request: { limit?: number; timestamp?: number } | undefined) =>
            MiService.getDevice(did)?.MiNA?.getConversations(request)
        : getConversations;
    const sources = options.sources?.map((e) => ({
      did: e.did,
      getConversations: e.getConversations ?? getConversationsFor(e.did),
      getLastError: e.getLastError,
      tempQueryMsgs: [],
      startedAt: this._startedAt,
    }));
    if (sources && sources.length > 0) {
      // 多数据源：每个音箱一个
      this._sources = sources;
    } else if (options.getConversations) {
      // 单数据源（兼容旧版单音箱用法）
      this._sources = [{ getConversations, tempQueryMsgs: [], startedAt: this._startedAt }];
    }
    // 都没有指定时，由 _resolveSources() 从 MiService 动态读取所有已初始化的音箱（多音箱）
    this._sleep = options.sleep ?? sleep;
    // 等待小爱原生回答时的轮询间隔：默认 400ms（原来是 100ms）
    // 100ms 意味着每秒 10 次请求，音箱一说话就把账号顶到限流，必须放宽；
    // 显式配置时仍尊重调用方（最低 100ms）
    this._pendingPollInterval = Math.max(100, options.pendingPollInterval ?? 400);
    this._pendingPollTimeout = Math.max(
      this._pendingPollInterval,
      options.pendingPollTimeout ?? 3000,
    );
  }

  /**
   * 数据源的唯一标识（音箱 did；无 did 时用默认 key）
   */
  private _keyOf(source: MiMessageSource) {
    return source.did ?? kDefaultSourceKey;
  }

  /**
   * 当前所有数据源的标识（每台音箱一个）
   */
  get sourceKeys(): string[] {
    return this._resolveSources().map((source) => this._keyOf(source));
  }

  /**
   * 按音箱标识查找数据源
   */
  private _sourceOf(key?: string): MiMessageSource | undefined {
    const sources = this._resolveSources();
    if (!key) {
      return sources[0];
    }
    return (
      sources.find((source) => this._keyOf(source) === key) ??
      // did 为空的数据源：单音箱兼容模式下允许用任意 key 访问
      sources.find((source) => !source.did)
    );
  }

  /**
   * 解析消息数据源：未显式配置时，自动从 MiService 读取所有已初始化的音箱（支持多音箱）
   *
   * 重建数据源（重连后 version 变化）时会沿用同一台音箱的轮询游标，
   * 只把绑定换成新的 MiNA 实例，避免重连后跳过重连期间到达的消息。
   */
  private _resolveSources(): MiMessageSource[] {
    if (this._sources) {
      return this._sources;
    }
    // 热路径：设备数、连接版本都没变时直接返回缓存，不再每轮 filter 分配新数组
    if (
      this._resolvedDefaultSources &&
      MiService.version === this._resolvedDevicesVersion &&
      MiService.devices.length === this._resolvedDevicesTotalCount
    ) {
      return this._resolvedDefaultSources;
    }
    const devices = MiService.devices.filter((d) => d.MiNA);
    if (
      devices.length > 0 &&
      (!this._resolvedDefaultSources ||
        devices.length !== this._resolvedDevicesCount ||
        MiService.version !== this._resolvedDevicesVersion)
    ) {
      const previous = new Map(
        (this._resolvedDefaultSources ?? []).map((source) => [this._keyOf(source), source]),
      );
      this._resolvedDevicesCount = devices.length;
      this._resolvedDevicesTotalCount = MiService.devices.length;
      this._resolvedDevicesVersion = MiService.version;
      this._resolvedDefaultSources = devices.map((d) => {
        const old = previous.get(d.did);
        return {
          did: d.did,
          getConversations: (options?: { limit?: number; timestamp?: number }) =>
            d.MiNA!.getConversations(options),
          getLastError: () => d.MiNA?.getLastError(),
          lastQueryMsg: old?.lastQueryMsg,
          tempQueryMsgs: old?.tempQueryMsgs ?? [],
          startedAt: old?.startedAt ?? Date.now(),
          failures: old?.failures ?? 0,
          busyCount: old?.busyCount ?? 0,
          pendingWait: old?.pendingWait,
        };
      });
    }
    if (!this._resolvedDefaultSources) {
      // 兼容旧版：MiService 未初始化多设备时的单数据源
      this._resolvedDevicesCount = devices.length;
      this._resolvedDevicesTotalCount = MiService.devices.length;
      this._resolvedDevicesVersion = MiService.version;
      this._resolvedDefaultSources = [
        {
          getConversations: (options?: { limit?: number; timestamp?: number }) =>
            MiService.MiNA?.getConversations(options),
          tempQueryMsgs: [],
          startedAt: this._startedAt,
        },
      ];
    }
    return this._resolvedDefaultSources;
  }

  /**
   * 连续拉取消息失败次数（取所有音箱里的最大值，0 表示连接正常）
   */
  get failureCount() {
    const sources = this._sources ?? this._resolvedDefaultSources ?? [];
    return sources.reduce((max, source) => Math.max(max, source.failures ?? 0), 0);
  }

  /**
   * 指定音箱的连续失败次数（多音箱并发轮询时按台独立判断）
   */
  failureCountFor(key?: string) {
    return this._sourceOf(key)?.failures ?? 0;
  }

  /**
   * 指定音箱连续被限流的次数（0 表示正常）
   *
   * 限流（code 999 / 429）不能靠重新登录解决，上层据此降频退避。
   */
  busyCountFor(key?: string) {
    return this._sourceOf(key)?.busyCount ?? 0;
  }

  /**
   * 指定音箱最近一次请求错误（用于日志与排查）
   */
  lastErrorFor(key?: string) {
    return this._sourceOf(key)?.lastError;
  }

  /**
   * 记录一次轮询异常
   *
   * `_fetchHistoryMsgs` 内部能处理的失败已经自己累计；这里兜住解析 / 绑定等
   * 抛到外层、以前只打一行 ❌ 却不增加失败次数的异常，让健康检查能触发重连。
   */
  noteFailure(key: string | undefined, error: unknown) {
    const source = this._sourceOf(key);
    if (!source) {
      return;
    }
    source.failures = (source.failures ?? 0) + 1;
    source.lastError = {
      code: 'exception',
      message: error instanceof Error ? error.message : String(error),
      at: Date.now(),
    };
  }

  /**
   * 最近一次成功拉到消息的时间（毫秒时间戳）
   */
  get lastSuccessAt() {
    return this._lastSuccessAt;
  }

  /**
   * 重置数据源绑定与失败计数
   *
   * - 不传 key：重置全部（重连所有音箱后使用）
   * - 传 key：只重置该音箱（单台重连时使用，不影响其他音箱的轮询游标）
   *
   * 数据源里缓存了旧的 MiNA 实例和轮询游标，重连后必须重建绑定，
   * 否则会继续调用已经失效的旧实例。
   */
  reset(key?: string) {
    if (key) {
      const source = this._sourceOf(key);
      if (source) {
        source.failures = 0;
        source.busyCount = 0;
        source.lastError = undefined;
        source.pendingWait = undefined;
      }
      // 触发默认数据源重建（换绑到重连后的新 MiNA 实例）；游标会被保留
      this._resolvedDevicesVersion = -1;
      return;
    }
    for (const source of this._sources ?? []) {
      source.lastQueryMsg = undefined;
      source.tempQueryMsgs = [];
      source.failures = 0;
      source.busyCount = 0;
      source.lastError = undefined;
      source.pendingWait = undefined;
    }
    // 默认数据源会重建，这里丢掉旧的绑定与游标即可
    this._resolvedDefaultSources = undefined;
    this._resolvedDevicesCount = -1;
    this._resolvedDevicesTotalCount = -1;
    this._resolvedDevicesVersion = -1;
  }

  /**
   * 轮询所有音箱，返回最早可处理的一条消息（兼容旧版单循环用法）
   */
  async fetchNextMessage(): Promise<IMessage | undefined> {
    for (const key of this.sourceKeys) {
      const msg = await this.fetchNextMessageFor(key);
      if (msg) {
        return msg;
      }
    }
    return undefined;
  }

  /**
   * 只轮询指定音箱，返回该音箱最新的一条消息
   *
   * 多音箱场景下每台音箱由各自的循环调用，互不阻塞：
   * A 音箱还在逐句播放回复时，B 音箱依然会被正常轮询并回复。
   */
  async fetchNextMessageFor(key?: string, signal?: AbortSignal): Promise<IMessage | undefined> {
    if (signal?.aborted) {
      return undefined;
    }
    const source = this._sourceOf(key);
    if (!source) {
      return undefined;
    }
    const msg = source.lastQueryMsg
      ? await this._fetchNextMessage(source, signal)
      : await this._fetchFirstMessage(source);
    if (msg && source.did) {
      msg.metadata = { ...msg.metadata, did: source.did };
    }
    return msg;
  }

  private async _fetchFirstMessage(source: MiMessageSource) {
    const msgs = await this._fetchHistoryMsgs(source, { limit: 1 });
    const newest = firstOf(msgs);
    if (!newest) {
      return undefined;
    }
    const startedAt = source.startedAt ?? this._startedAt;
    if (!this._isMessageAfter(newest.timestamp, startedAt)) {
      // 启动前的历史消息：只建立游标，不回复。
      source.lastQueryMsg = newest;
      return undefined;
    }
    const backlog = await this._startupBacklog(source, startedAt);
    if (backlog > kStartupMaxReplay) {
      // 一次「启动后到达」的消息多到这个程度，基本只能是本机时钟比服务器慢，
      // 把启动前几分钟的历史整段算成了新消息。补答它们等于把旧问题再答一遍，
      // 所以退回老行为：只把游标推到最新，不回复。
      console.warn(
        `⚠️ 音箱（${source.did ?? '默认'}）启动时发现 ${backlog} 条「启动后」的消息（超过 ${kStartupMaxReplay} 条），判定为本机时钟偏差：只建立游标、不补答，避免把历史问题重播一遍`,
      );
      source.lastQueryMsg = newest;
      return undefined;
    }
    // 最新一条是启动后才到达的：把游标放到启动时间之前，再走正常的
    // `_fetchNextMessage` 链路。这样既能补回启动阶段积压的消息，也会
    // 复用「等原生回答 / 分页拉取 / 按时间顺序处理」的既有逻辑。
    source.lastQueryMsg = this._startupCursor(newest.timestamp, startedAt);
    return this._fetchNextMessage(source);
  }

  /**
   * 数一下「启动后才到达」的消息有几条
   *
   * 只在**启动第一次拉取就看见新消息**时发这一次额外请求（每台音箱每次启动
   * 最多一次），平时完全不花额度；换来的是「1 条正常的启动补答」和
   * 「20 条被时钟偏差误判的历史」能区分开。
   *
   * 探测失败（999 / 预算跳过）时按 1 条算：不能因为一次失败就把正常的启动补答
   * 关掉——那才是真正会丢消息的那一侧。
   */
  private async _startupBacklog(source: MiMessageSource, startedAt: number) {
    const msgs = await this._fetchHistoryMsgs(source, { limit: kStartupProbeLimit });
    if (msgs.length === 0) {
      return 1;
    }
    return msgs.filter((msg) => this._isMessageAfter(msg.timestamp, startedAt)).length;
  }

  /**
   * 把小米记录时间统一成毫秒时间戳
   *
   * 小米接口目前返回 13 位毫秒时间戳；这里兼容万一是 10 位秒级时间戳的
   * 老数据，避免拿秒和 `Date.now()` 的毫秒直接比较导致时间边界判断失效。
   */
  private _toMs(timestamp: number) {
    return timestamp > 0 && timestamp < 100_000_000_000 ? timestamp * 1000 : timestamp;
  }

  private _isMessageAfter(timestamp: number, startedAt: number) {
    return this._toMs(timestamp) > this._toMs(startedAt);
  }

  /**
   * 启动时间之前的合成游标
   *
   * `timestamp` 必须保持和消息记录同一单位，否则后面的 `>` 比较会失效。
   */
  private _startupCursor(sampleTimestamp: number, startedAt: number): IMessage {
    const timestamp =
      sampleTimestamp > 0 && sampleTimestamp < 100_000_000_000
        ? Math.floor(startedAt / 1000) - 1
        : startedAt - 1;
    return {
      id: '__migpt_startup__',
      sender: 'user',
      text: '',
      timestamp,
    };
  }

  private async _fetchNextMessage(
    source: MiMessageSource,
    signal?: AbortSignal,
  ): Promise<IMessage | undefined> {
    if (signal?.aborted) {
      return undefined;
    }
    if (source.tempQueryMsgs.length > 0) {
      // 当前有暂存的新消息（从新到旧），依次处理之
      return this._fetchNextTempMessage(source);
    }
    // 拉取最新的 2 条 msg（用于和上一条消息比对是否连续）
    const nextMsg = await this._fetchNext2Messages(source, signal);
    if (nextMsg !== 'continue') {
      return nextMsg;
    }
    // 继续向上拉取其他新消息
    return this._fetchNextRemainingMessages(source, undefined, signal);
  }

  /**
   * 拉取最新的 2 条消息，用于和上一条消息比对是否连续
   */
  private async _fetchNext2Messages(source: MiMessageSource, signal?: AbortSignal) {
    let msgs = await this._fetchHistoryMsgs(source, { limit: 2 });
    if (signal?.aborted) {
      return;
    }
    const newest = firstOf(msgs);
    if (
      newest &&
      newest.timestamp > source.lastQueryMsg!.timestamp &&
      !this._hasNativeAnswer(newest)
    ) {
      const waited = await this._waitForNativeAnswer(source, newest, signal);
      if (waited.status === 'answered') {
        msgs = waited.msgs;
      } else if (waited.status === 'retry') {
        // 999 / 预算跳过：本轮根本没拿到有效结果，不能算「白等了一轮」。
        // 保留游标和 pendingWait，等下一轮额度恢复后继续等原生回答。
        return;
      } else if (this._shouldGiveUpWaiting(source, newest)) {
        // 等不到了：把这条消息放行（没有 xiaoAIAnswer）。
        // onMessage 会把「没有原生回答」视为小爱已本地处理、不接话；
        // 继续等下去只会让游标永远停在这里，后面所有消息都进不来。
      } else {
        return;
      }
    }
    if (msgs.length < 1 || firstOf(msgs)!.timestamp <= source.lastQueryMsg!.timestamp) {
      // 没有拉到新消息
      return;
    }
    if (
      firstOf(msgs)!.timestamp > source.lastQueryMsg!.timestamp &&
      (msgs.length === 1 || lastOf(msgs)!.timestamp <= source.lastQueryMsg!.timestamp)
    ) {
      // 刚好收到一条新消息
      source.lastQueryMsg = firstOf(msgs);
      return source.lastQueryMsg;
    }
    // 还有其他新消息，暂存当前的新消息
    for (const msg of msgs) {
      if (msg.timestamp > source.lastQueryMsg!.timestamp) {
        source.tempQueryMsgs.push(msg);
      }
    }
    return 'continue';
  }

  private _hasNativeAnswer(msg: IMessage) {
    return typeof msg.metadata?.xiaoAIAnswer === 'string';
  }

  /**
   * 还要不要继续等这条消息的原生回答
   *
   * @returns true 表示「不等了，直接放行」
   */
  private _shouldGiveUpWaiting(source: MiMessageSource, pending: IMessage) {
    const record = source.pendingWait;
    // id 可能是每次重新生成的 UUID（requestId 缺失时的兜底），所以必须再用
    // timestamp 认一次「是不是同一条消息」，否则 tries 永远累不上去。
    const sameMsg =
      !!record && (record.id === pending.id || record.timestamp === pending.timestamp);
    if (!record || !sameMsg) {
      source.pendingWait = {
        id: pending.id,
        timestamp: pending.timestamp,
        tries: 1,
      };
      return false;
    }
    record.tries += 1;
    if (record.tries < kPendingGiveUpTimes) {
      return false;
    }
    source.pendingWait = undefined;
    // 不在这里打告警：本地指令（停止 / 下一个 / 切歌…）本来就不写原生回答，
    // 「等满 2 轮放行」是它们的正常路径，不是异常。⚠️ 每按一次「下一个」就刷
    // 三行日志（🔥 + ⏳ + ⚠️），真正的问题反而被淹掉；说明统一由 onMessage 的
    // `⏳ 没有原生回答…不接话` 那一行给出。
    return true;
  }

  private async _waitForNativeAnswer(
    source: MiMessageSource,
    pending: IMessage,
    signal?: AbortSignal,
  ): Promise<NativeAnswerWaitResult> {
    const busyBefore = source.busyCount ?? 0;
    // 递增间隔探测：第 0.4 / 1.6 / 2.8 秒各看一眼（默认值），每轮最多 3 次请求。
    // 以前是 400ms 连打 7 次（3 秒窗口）——每一次都是真实请求、都要吃额度，
    // 连续对话时等于把账号额度烧在「等回答」上；而小爱通常 1 秒内就写好回答，
    // 400ms 的密集轮询只能早 0.4 秒发现，代价却是 2~3 倍的请求量。
    // 等不到回答时最多持续 2 轮（每轮 1 次首拉 + 最多 3 次探测），不会无限烧额度。
    let elapsed = 0;
    let interval = this._pendingPollInterval;
    let probes = 0;
    while (elapsed < this._pendingPollTimeout && probes < kPendingMaxProbes) {
      if (signal?.aborted) {
        // 停服 / 换代：立刻停止探测，按「本轮没拿到」交回上层（不推进游标）
        return { status: 'retry' };
      }
      // 最后一睡只睡到超时为止，绝不睡穿：以前按整段间隔睡，默认参数下会变成
      // 0.4/1.6/2.8/4.0 秒——比配置的 3 秒多等 1 秒，还多打一次请求
      const wait = Math.min(interval, this._pendingPollTimeout - elapsed);
      await sleepAbortable(wait, signal, (ms) => this._sleep(ms));
      if (signal?.aborted) {
        return { status: 'retry' };
      }
      elapsed += wait;
      probes += 1;
      // 下一次间隔放宽 3 倍，封顶 1.2 秒；再密也快不过小爱写记录的速度
      interval = Math.min(1_200, Math.max(this._pendingPollInterval, interval * 3));
      const msgs = await this._fetchHistoryMsgs(source, { limit: 2 });
      if (signal?.aborted) {
        return { status: 'retry' };
      }
      // 等待期间如果被限流，立刻放弃等待，别继续烧请求（越等越限流）
      if ((source.busyCount ?? 0) > busyBefore) {
        return { status: 'retry' };
      }
      // 本机额度用尽 / 账号冷却：这一轮根本没发出请求，再等下去只是空转
      // （连着醒好几次、一次请求都发不出去，既拖慢响应也刷日志），直接交回上层按节奏重试
      if (source.getLastError?.()?.kind === 'budget') {
        return { status: 'retry' };
      }
      const current = msgs.find(
        (msg) => msg.id === pending.id || msg.timestamp === pending.timestamp,
      );
      if (current && this._hasNativeAnswer(current)) {
        return { status: 'answered', msgs };
      }
    }
    return { status: 'timeout' };
  }

  /**
   * 继续向上拉取其他新消息
   */
  private async _fetchNextRemainingMessages(
    source: MiMessageSource,
    options?: {
      maxPage?: number;
      pageSize?: number;
    },
    signal?: AbortSignal,
  ) {
    let currentPage = 0;
    const { maxPage = 3, pageSize = 10 } = options ?? {};
    while (true) {
      if (signal?.aborted) {
        return;
      }
      currentPage++;
      if (currentPage > maxPage) {
        // 拉取新消息超长，取消拉取
        return this._fetchNextTempMessage(source);
      }
      const nextTimestamp = lastOf(source.tempQueryMsgs)!.timestamp;
      const failuresBefore = source.failures ?? 0;
      const msgs = await this._fetchHistoryMsgs(source, {
        limit: pageSize,
        timestamp: nextTimestamp,
      });
      // 本页没有任何可用记录（空页 / 请求失败 / 限速跳过）：继续翻页只会一次轮询
      // 连打到 maxPage 页、把一次网络抖动放大成 3 次失败计数，先处理已暂存的消息。
      // 若只是限速跳过，游标停在最旧的一条，下一轮轮询会从这里继续向上翻。
      if (msgs.length === 0 || (source.failures ?? 0) > failuresBefore) {
        return this._fetchNextTempMessage(source);
      }
      for (const msg of msgs) {
        if (msg.timestamp >= nextTimestamp) {
          // 忽略上一页的消息
        } else if (msg.timestamp > source.lastQueryMsg!.timestamp) {
          // 继续添加新消息
          source.tempQueryMsgs.push(msg);
        } else {
          // 拉取到历史消息处
          return this._fetchNextTempMessage(source);
        }
      }
    }
  }

  /**
   * 读取暂存的消息
   */
  private _fetchNextTempMessage(source: MiMessageSource) {
    const nextMsg = source.tempQueryMsgs.pop();
    source.lastQueryMsg = nextMsg;
    return nextMsg;
  }

  private async _fetchHistoryMsgs(
    source: MiMessageSource,
    options?: {
      limit?: number;
      timestamp?: number;
    },
  ): Promise<IMessage[]> {
    const conversation = await source.getConversations(options);
    if (!conversation) {
      const error = source.getLastError?.();
      if (error?.kind === 'budget') {
        // 本机自适应限速主动跳过（没发请求）：既不是失败，也不算被小米限流。
        // 保持正常节奏等下一个名额即可，否则会误触发重连或越退越久。
        return [];
      }
      // 请求失败（网络 / 凭证过期 / 被限流）：按音箱累计失败次数，交给上层做健康检查，
      // 而不是像以前那样当成「没有新消息」静默吞掉
      source.failures = (source.failures ?? 0) + 1;
      if (error) {
        source.lastError = error;
        source.busyCount = isMiThrottleError(error) ? (source.busyCount ?? 0) + 1 : 0;
      }
      return [];
    }
    source.busyCount = 0;
    source.lastError = undefined;
    this._lastSuccessAt = Date.now();
    // 小米接口在极端情况下会把 records 返回成对象 / 含 null 的数组。
    // 以前直接 `conversation.records ?? []` 后调用 filter，`records: {}` 会抛
    // “filter is not a function”、`[null]` 会在取 e.answers 时抛异常，整台音箱
    // 从此停在这一页（上层只打一行 ❌，不累计失败，也不会重连）。
    const rawRecords = (conversation as any).records;
    const candidateRecords = Array.isArray(rawRecords) ? rawRecords : [];
    let malformed = rawRecords != null && !Array.isArray(rawRecords);
    const records = candidateRecords.filter((record) => {
      const valid = !!record && typeof record === 'object' && !Array.isArray(record);
      if (!valid) {
        malformed = true;
      }
      return valid;
    }) as ConversationRecord[];
    let parseFailed = false;
    if (malformed) {
      parseFailed = true;
      source.failures = (source.failures ?? 0) + 1;
      source.lastError = {
        kind: 'parse',
        code: 'parse',
        message: '对话记录格式异常（records 不是有效数组）',
        at: Date.now(),
      };
    }
    // 小米接口通常按新→旧返回，但不能把游标推进建立在「顺序一定正确」上：
    // 一页乱序就可能漏掉中间消息或让分页 `lastOf(...)` 取错基准。
    const ordered = [...records].sort((a, b) => {
      const at = Number(a?.time);
      const bt = Number(b?.time);
      const av = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
      const bv = Number.isFinite(bt) ? bt : Number.NEGATIVE_INFINITY;
      return bv - av;
    });
    const messages: IMessage[] = [];
    let droppedNoTime = 0;
    for (const record of ordered) {
      // 没有时间戳的记录参与不了「比大小」的游标推进：留在列表里只会让
      // `timestamp > lastQueryMsg.timestamp` 恒为 false，游标永远停在原地
      // 兼容数字字符串：上游把 13 位时间戳序列化成字符串时，以前会被整页丢弃，
      // 表现为「接口成功但永远 0 条消息」，还不会累计失败。
      const timestamp = Number(record.time);
      if (!Number.isFinite(timestamp)) {
        droppedNoTime += 1;
        continue;
      }
      try {
        const nativeAnswer = extractNativeAnswer(record);
        messages.push({
          id: record.requestId || randomUUID(),
          sender: 'user',
          // query 非字符串时（缺失 / 数字）统一成空串：下游会拿它做
          // `startsWith` / `trim`，给 undefined 会直接抛，把这条记录变成死结
          text: typeof record.query === 'string' ? record.query : '',
          timestamp,
          metadata: nativeAnswer
            ? {
                xiaoAIAnswer: nativeAnswer.text,
                xiaoAIAnswerType: nativeAnswer.type,
              }
            : undefined,
        });
      } catch {
        // 单条记录解析失败只跳过这一条，不能让整页记录都作废
        malformed = true;
      }
    }
    if (malformed && !source.lastError) {
      parseFailed = true;
      source.failures = (source.failures ?? 0) + 1;
      source.lastError = {
        kind: 'parse',
        code: 'parse',
        message: '对话记录格式异常（已跳过无法解析的记录）',
        at: Date.now(),
      };
    }
    if (messages.length === 0 && droppedNoTime > 0 && !source.lastError) {
      // 整页都没有可用时间戳：必须计入失败，否则就是「接口一直成功、消息一直 0 条」，
      // 日志上看不出任何异常，健康检查也不会触发。
      parseFailed = true;
      source.failures = (source.failures ?? 0) + 1;
      source.lastError = {
        kind: 'parse',
        code: 'parse',
        message: `对话记录缺少有效时间戳（${droppedNoTime} 条）`,
        at: Date.now(),
      };
    }
    // 失败计数只在「响应完整解析成功」时清零：旧实现一拿到 truthy 响应就先清 0，
    // 畸形页再加 1，于是连续畸形时失败数永远是 1，永远到不了重连阈值。
    if (!parseFailed) {
      source.failures = 0;
      source.lastError = undefined;
    }
    return messages;
  }
}

export const MiMessage = new MiMessageManager();
