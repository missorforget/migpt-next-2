import * as fs from 'node:fs';
import * as path from 'node:path';

import { sleep } from '@mi-gpt/utils';
import { getStoreDir } from './store.js';

/**
 * 账号级请求节奏控制（频率闸门 + 可选的自适应额度）
 *
 * ## 先读这段：当前默认是「固定节奏」
 *
 * 默认**不做任何学习**：额度直接取 `MIGPT_MAX_RATE`（默认 60 次/分钟），
 * 按台数平分换算出每台的轮询间隔；遇到 999 只跳过本轮，连续失败 6 次才整体停 30 秒。
 * 理由见 `kAdaptive` 的注释和 README 的 changelog —— 对照上游与同类项目后确认，
 * AIMD 是过度设计（现场 999 只占 1~3%，额度从 90 降到 21 失败率反而升高）。
 *
 * ## 下面这段是自适应模式（`MIGPT_ADAPTIVE=1`）的设计说明
 *
 * 只在打开自适应时才生效，保留它是为了解释那些常量和参数的来历，
 * 读默认逻辑（`kAdaptive` 分支）时可以跳过。
 *
 * ---
 *
 * 现场现象：3 台音箱共用一个小米账号，`getConversations` 大量返回 999，
 * 但偶尔又能成功拉到消息（日志里会突然冒出一条 `🔥 现在几点了`）。
 * 说明接口本身可用，只是**请求速率超过账号当前允许的额度**。
 *
 * 这种抖动没法用「固定的 heartbeat」解决：
 * - 写死 1.8 秒：超额度，一直 999；
 * - 写死 10 秒：账号明明能承受 5 秒，白白变慢。
 *
 * 所以按 TCP 拥塞控制的思路做：**记住上限、乘性降低、加性提高**。
 * 但 2026-12-02 17:04 的现场日志暴露了两个致命细节，这一版专门修它们：
 *
 * 1）**风控窗口内的 999 不是「额度太高」的证据。**
 *    17:04 起额度 90 撞墙后降到 77、73、70…，可每 45 秒又冒一个 999，
 *    旧逻辑每次都把「上限估计」按失败值再压 5%：
 *    86 → 82 → 78 → 67 → 57 → 54 → 51 → 48 → 41，额度跟着 90 → 37。
 *    这明显是**风控窗口还没过**（窗口内降到多慢都会被拒），不是 70 次/分钟太快。
 *    现在只有在「额度本来就贴着上限估计」时才动上限；额度已经退回安全区内的 999，
 *    只当窗口处理：暂停请求 + 冷静期，上限估计原样留着，窗口一过还爬得回去。
 *
 * 2）**名义额度和实际发送速率是两回事。**
 *    `📊 3 台每台约 2.1 秒轮询` 是按额度 90 算的，可静默期 `idleHeartbeat=4s`
 *    才是真实节奏 —— 账号实际只看到 45 次/分钟。于是「把额度从 90 降到 70」
 *    对真实请求量毫无影响（pacing 仍然小于心跳，等于没限速），
 *    现场就是「额度已经掉到 37 还是 999」。现在降额按**实测速率**算，
 *    降完 pacing 一定大于心跳，限速才真的落到实处。
 *
 * 另外提供 `getBudgetPacingMs()`：把额度换算成「每台音箱该隔多久轮询一次」，
 * 让轮询循环直接按这个节奏跑，而不是每轮都去取号、失败、空转。
 */

/**
 * 初始额度（次/分钟）
 *
 * 现场实测：3 台共用一个账号，从 8 一路升到 22 次/分钟、连续 8 分钟零 999，
 * 再往上没验证过；而 30 次/分钟时确实被拒过。所以起步值取实测稳住的 22，
 * 而不是 30 —— 少一次「刚启动就挨一下 999、额度掉回 15」的锯齿。
 */
const kInitialRate = 22;

/** 额度下限：再低就没法用了，此时应该靠账号冷却而不是继续压 */
const kMinRate = 6;

/**
 * 默认额度上限（次/分钟）
 *
 * 现场实测：同一账号在 15:32~15:36 从 38 一路升到 60 次/分钟、连续三分钟零 999，
 * 说明 60 不是账号的真实上限。3 台按心跳 1.8 秒轮询正好需要 100 次/分钟，
 * 所以 config.js 里把 `maxRate` 设成 100 就能跑满心跳；再高也不会更快（心跳是下限）。
 *
 * 之前这个值只能靠环境变量 `MIGPT_MAX_RATE` 调，2026-12-03 起改为 config.js 的
 * `maxRate` 优先，环境变量仍可覆盖（兼容 Docker 老部署）。
 */
const kDefaultMaxRate = 60;

/** 环境变量里配置的额度（兼容旧部署，config.js 没写时才会用到） */
function envMaxRate() {
  const configured = Number(process.env.MIGPT_MAX_RATE);
  // 允许 1~600：之前写成「≥ kMinRate(6) 才生效，否则当 60」，
  // 于是想调慢的人设成 3 反而拿到 60（比不设还快），完全违背直觉。
  if (!Number.isFinite(configured) || configured <= 0) {
    return kDefaultMaxRate;
  }
  return Math.min(600, Math.max(1, Math.round(configured)));
}

/** config.js 注入的额度（优先于环境变量） */
let runtimeMaxRate: number | undefined;

/** 当前生效的额度上限（次/分钟） */
function maxRate() {
  // config.js 优先，环境变量只兜底：用户把参数都写在 config.js 里，
  // 如果还留着旧容器里的 `-e MIGPT_MAX_RATE`，那「改了配置文件不生效」比
  // 「老部署被改动」更难排查，所以这里以显式配置为准。
  return runtimeMaxRate ?? envMaxRate();
}

/**
 * 自适应模式（默认**关闭**）
 *
 * 2026-12-02 回头对比了上游和同类项目，结论是这套 AIMD 不该做默认行为：
 *
 * - 原版 migpt-next：固定 1 秒轮询、单台，`getConversations` 失败直接 `return undefined`，
 *   游标不前移，所以 999 只是「这条消息晚 1 秒取到」，没有任何限流逻辑；
 * - xiaogpt：同样固定 1 秒，只有网络异常重试 3 次，业务错误一律当没消息；
 * - 多设备方案 xiaoai-console：N 台 = N 次轮询，README 明确说「两三台没问题」。
 *
 * 而现场日志里 999 只占 1~3%（每 5 分钟 2~3 次 / 一两百次请求），额度从 90 降到 21
 * 失败率反而升高 —— 这不是「每分钟配额饱和」，是偶发失败。把偶发失败当拥塞信号
 * 去乘性降速，结果就是「越降越慢、越慢越回不去」，比原版差得多。
 *
 * 所以默认改成固定节奏：额度写死（config.js 的 `maxRate`，模板里填 100——正好是 3 台
 * 心跳 1.8 秒的需求，再大也不会更快；字段没写时兜底 60）、
 * 失败只跳过、连续失败才短停一下。AIMD 只在确认「账号确实被速率卡住」时才值得开：
 * config.js 里设 `adaptive: true`。
 */
const kAdaptiveEnv = ['1', 'true', 'on', 'yes'].includes(
  (process.env.MIGPT_ADAPTIVE ?? '').trim().toLowerCase(),
);

/** config.js 注入的自适应开关（优先于环境变量） */
let runtimeAdaptive: boolean | undefined;

/** 当前是不是自适应模式 */
function adaptiveMode() {
  // 同上：config.js 写了就听 config.js 的，没写才看环境变量
  return runtimeAdaptive ?? kAdaptiveEnv;
}

/**
 * 应用 config.js 里的运行参数
 *
 * 必须在 `MiService.init()`（第一次真正发请求）之前调用：额度决定了令牌桶的容量，
 * 晚一步注入就会先用默认值建出预算状态，后面改不回来。
 */
export function configureBudget(options: { maxRate?: number | string; adaptive?: boolean }) {
  // config.js 优先、环境变量兜底：只有「字段没写」（undefined）时才轮到环境变量。
  // 之前是反过来的（环境变量优先），于是用户在 config.js 里把 maxRate 改成 100、
  // 容器里却还留着老的 `-e MIGPT_MAX_RATE=60`，日志照旧跑 60——改了不生效最难查。
  // 先定模式再定额度：额度初始化要判断「是不是自适应」，顺序反了会用错模式
  if (typeof options.adaptive === 'boolean') {
    runtimeAdaptive = options.adaptive;
  }
  // config.js 里把 maxRate 写成字符串（"100"）很常见；体检脚本接受，
  // 运行时却只认 number，结果「体检通过但额度还是 60」。这里统一 Number()。
  const configuredRate =
    typeof options.maxRate === 'string' ? Number(options.maxRate) : options.maxRate;
  if (typeof configuredRate === 'number' && Number.isFinite(configuredRate) && configuredRate > 0) {
    // 超过 600 夹到 600；0/负数当作「没写」，不然后者会被夹成 1 次/分钟（几乎不轮询）
    const rate = Math.min(600, Math.max(1, Math.round(configuredRate)));
    if (rate !== runtimeMaxRate) {
      runtimeMaxRate = rate;
      // 已经建出来的预算状态要跟着改（正常启动时是空的，这里兜住中途改动）
      for (const [key, budget] of budgets) {
        // 探针预算是独立的固定额度，不能跟着轮询额度一起改：否则一次
        // configureBudget() 就会把 35 次/分钟悄悄抬到 maxRate（100）。
        if (key.startsWith(kProbeBudgetPrefix)) {
          continue;
        }
        if (!adaptiveMode()) {
          budget.rate = rate;
          budget.ceiling = rate;
        }
      }
    }
  }
}

/** 固定节奏模式下，连续失败多少次才整体停一下（1~3% 的偶发失败攒不到这么多次） */
const kSimpleStopAfter = 6;

/** 固定节奏模式下的停手时长：够躲过一个瞬时的 999 集群，又不会让音箱「装死」 */
const kSimpleStopMs = 30_000;

/** 是否运行在自适应（AIMD）模式 */
export function isAdaptiveMode() {
  return adaptiveMode();
}

/**
 * 撞墙时相对「实测速率」的降低系数
 *
 * 现场：额度 22 → 90 的爬坡过程中，实测 45 次/分钟跑了 13 分钟才被拒。
 * 降到 45 × 0.8 = 36，pacing 立刻变成 5.25 秒/台（大于 4 秒心跳），
 * 限速才真正生效——旧的 0.85 配名义值根本压不住。
 */
const kCutAtWallFactor = 0.8;

/**
 * 在风控窗口内被拒（额度已低于上限估计）时的降低系数
 *
 * 这种 999 不说明上限在哪，只说明「现在这个频率此刻不被接受」，
 * 所以只小幅收一档，上限估计一个字都不改，窗口一过就能爬回去。
 */
const kCutInWindowFactor = 0.85;

/** 撞墙后把「上限估计」压到失败值的 95%（45 失败 → 上限估成 43） */
const kCeilingFactor = 0.95;

/**
 * 判定「这次失败是对上限的新证据」的带宽
 *
 * 只有额度贴着上限估计（≥97%）时被拒，才说明「那堵墙就在这儿」；
 * 额度已经比上限低一截还被拒，那是在风控窗口里，跟墙的位置无关。
 */
const kCeilingEvidenceBand = 0.97;

/** 稳定后按比例加性提高：每次 +15%，最少 +2 次/分钟 */
const kIncreaseRatio = 0.15;
const kMinIncreaseStep = 2;

/** 两次「提高额度」之间的最小间隔，也用来判定「这段时间没被拒」 */
const kIncreaseIntervalMs = 45_000;

/**
 * 被拒后的冷静期：这段时间内**一律不上调**
 *
 * 旧逻辑只要求「离上次降额 45 秒」，于是降完 45 秒又开始 +15%，
 * 两分钟内必然爬回刚撞过的那堵墙——现场 16:40、16:46、17:05 都是这么
 * 「86 被拒 → 45 秒后回到 86 → 又被拒」的。风控窗口以分钟计，冷静期也得按分钟。
 */
const kHoldAfterThrottleMs = 3 * 60_000;

/** 冷静期上限：连着挨 999 时不再无限拉长，最多等这么久 */
const kMaxHoldAfterThrottleMs = 10 * 60_000;

/**
 * 已经贴着上限估计时，多久试探一次「再多给一点」
 *
 * 上限估计是**软**的：现场的「墙」会随小米风控窗口移动——同一账号在 38 次/分钟
 * 连撞四次，风控窗口过去后 60 次/分钟反而稳稳跑了三分钟。所以撞墙后不能永久
 * 封顶，必须持续低风险地往上探。
 */
const kProbeIntervalMs = 3 * 60_000;

/**
 * 试探失败后间隔翻倍（3 → 6 → 12 → 24 → 30 分钟封顶）
 *
 * 现场 16:44、16:50、16:56 每 3 分钟探一次 90，三次全被拒：
 * 同一个位置反复试探，除了多挨 999 没有任何收益。试一次不行就该拉长间隔，
 * 等账号状态变了再试（试探成功后间隔减半，慢慢恢复灵敏度）。
 */
const kMaxProbeIntervalMs = 30 * 60_000;

/** 试探步长：上限估计的 10%（最少 +2） */
const kProbeStepRatio = 0.1;
const kMinProbeStep = 2;

/**
 * 试探被认作「成功」需要稳住多久
 *
 * 探上去 2 分钟没被拒，就把上限估计抬到新位置（安全区重新划定）；
 * 没稳住就被拒，则退回到试探前的额度——试探失败的代价只有一次 999，
 * 而不是把好不容易学到的安全线也一起丢掉。
 */
const kProbeConfirmMs = 2 * 60_000;

/**
 * 「那堵墙」的记忆时长
 *
 * 撞墙 15 分钟后仍一直稳定，就认为墙已失效，重新放开上限估计去试探；
 * 真的又撞上，就按新位置重新记一次，代价只有一次 999。
 */
const kWallMemoryMs = 15 * 60_000;

/** 同一波请求的合并窗口：2 秒内 3 台连着被拒，只算一次 */
const kThrottleCoalesceMs = 2_000;

/**
 * 两次「降额」之间的最小间隔
 *
 * 等同于「一次风控窗口只降一次」。现场是 14 秒内两次 999（26 → 13 → 7），
 * 第二次并不是 13 还太快，而是风控窗口没过；不加这个限制会连环跌到地板。
 */
const kMinDecreaseIntervalMs = 30_000;

/**
 * 账号级短冷却的触发条件：这么长时间内被拒这么多次
 *
 * 17:04:25、17:05:21、17:05:34 连着三个 999，之后十分钟里每一次请求都被拒——
 * 那就是整个账号进了风控窗口。此时「降一点再试」等于不停地把窗口重新拉开，
 * 唯一有效的动作是**完全停手**。3 次 / 5 分钟是个保守的触发线：
 * 16:39 那种「几分钟才冒一个 999」的边际抖动不会误触发。
 */
const kCooldownWindowMs = 5 * 60_000;
const kCooldownTriggerCount = 3;

/**
 * 低额度仍然被拒 → 与「频率」无关，直接停手
 *
 * 现场 17:44~17:50：额度被压到 27、25、24、22 后，仍然每 1~2 分钟被拒一次。
 * 而「5 分钟 3 次」这条线在低频时反而摸不到：额度降到 11 次/分钟时每台 17 秒
 * 才发一次，999 的间隔被拉长到 3~4 分钟，10 分钟里只攒得下 2 次 —— 于是永远
 * 不触发冷却，只能一路滑到 6 次/分钟的地板，然后每 3 分钟挨一次 999 停在那里
 * （这是用脚本按 3 分钟一次的节奏跑 60 分钟复现出来的）。
 *
 * 所以补一条：额度已经压到 14 次/分钟（3 台约 13 秒一轮）还被拒，10 分钟内出现
 * 2 次，就说明瓶颈不是频率，而是账号还在惩罚期里。此时唯一有用的动作是停手。
 */
const kPenaltyRate = 14;
const kPenaltyWindowMs = 10 * 60_000;
const kPenaltyTriggerCount = 2;

/**
 * 冷却时长阶梯：1 分钟 → 5 → 15 → 30 → 60 分钟
 *
 * 17:04 那份日志里，账号从 90 次/分钟一路被拒到 21，整整 46 分钟没缓过来——
 * 因为每分钟都还有二十来个请求在「续命」那个窗口。10 分钟的上限明显不够，
 * 而一旦进入这种状态，只有整段静默才能让它过期；30 分钟还压不住时就得停一小时。
 */
const kCooldownStepsMs = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];

/**
 * 长冷却（≥5 分钟）之后，恢复时先压到这个额度
 *
 * 现场 17:44~17:49：冷却/降额结束后 45 秒就爬回上限，结果 25、24、22 每次
 * 撑一两分钟又被拒。**拿刚才被打回来的频率去接着试，只是在重新点火**。
 * 所以长时间风控过后先按 14 次/分钟（3 台 ≈ 13 秒一轮）跑一段，
 * 确认真的不再被拒，再按正常节奏慢慢往上爬。
 */
const kLongCooldownMs = 5 * 60_000;
const kRecoveryRate = 14;

/** 这么久没再被拒，就把冷却等级和试探间隔复位（账号状态变了） */
const kCooldownForgetMs = 60 * 60_000;

/**
 * 实测发送速率的统计窗口
 *
 * 额度是「允许多快」，实测速率是「真正多快」。静默期心跳把后者压到 45 次/分钟，
 * 而名义额度可能是 60 —— 降额必须按实测值算，否则降完还是不生效。
 */
const kMeasureWindowMs = 60_000;

/** 样本太少时（刚启动 / 刚冷却结束）不拿实测值当证据 */
const kMinSamplesForRate = 8;

/**
 * 单次取号最多等多久
 *
 * 默认 0：拿不到名额就**立刻**返回 false，让上层按自己的心跳再来一次。
 * 不在这里阻塞，是因为 3 台音箱各自有轮询循环，一旦都挂在这个队列上，
 * 「限流是否解除」反而感知不到；由心跳节奏天然限速更稳。
 */
const kDefaultWaitMs = 0;

/** 同一账号「预算用尽」的提示最多多久打一次 */
const kBudgetNoticeIntervalMs = 60_000;

/**
 * 学到的额度落盘路径
 *
 * 只在配置了数据目录（config.js 的 `storeDir` 或 `MIGPT_STORE_DIR`）时启用：Docker 里那是持久卷，重启后不该从
 * 22 次/分钟重新爬一遍——每次重爬都要拿真实请求去试，等于每次重启都多打账号一轮。
 * 冷却截止时间也要存：否则 `docker restart` 一次，重启后立刻三台一起打满，
 * 账号永远走不出风控。
 */
const budgetFile = () => {
  const dir = getStoreDir();
  return dir ? path.join(dir, '.migpt-budget.json') : '';
};

interface BudgetRecord {
  rate: number;
  ceiling: number;
  /** 冷却截止时间（时间戳），重启后继续生效 */
  cooldownUntil?: number;
  updatedAt?: number;
}

/** 落盘内容的缓存（懒加载），只在 budgetFile() 非空时使用 */
let persisted: Record<string, BudgetRecord> | undefined;

function loadPersisted(): Record<string, BudgetRecord> {
  if (persisted) {
    return persisted;
  }
  let loaded: Record<string, BudgetRecord> = {};
  if (budgetFile()) {
    try {
      const data = JSON.parse(fs.readFileSync(budgetFile(), 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        loaded = data;
      }
    } catch {
      // 没有文件 / 内容坏了：按全新账号处理
    }
  }
  persisted = loaded;
  return loaded;
}

interface BudgetState {
  /** 当前额度（次/分钟，名义值） */
  rate: number;
  /**
   * 上限估计（次/分钟）
   *
   * 撞过墙之后就知道「再往上会被拒」，爬回来时到这儿就停，不再重复撞同一堵墙。
   * 注意：**只有在贴着上限时被拒才会改动它**，风控窗口内的 999 不算证据。
   */
  ceiling: number;
  /** 桶里剩余的请求数 */
  tokens: number;
  /** 上次补充令牌的时间 */
  lastRefillAt: number;
  /** 上次被拒（降额）的时间 */
  lastDecreaseAt: number;
  /** 上次被拒的时间（不管有没有真的降额，用于合并同一波拒绝） */
  lastThrottleAt: number;
  /** 上次提高额度的时间 */
  lastIncreaseAt: number;
  /** 上次打印「预算用尽」的时间 */
  lastNoticeAt: number;
  /** 最近的被拒时间点（用于统计「近 5 分钟 999 次数」与触发冷却） */
  throttleTimes: number[];
  /** 最近的取号时间点（用于算实测发送速率） */
  sentTimes: number[];
  /** 冷静期截止：这段时间内不许上调额度 */
  holdUntil: number;
  /** 当前试探间隔（试探失败翻倍，成功减半） */
  probeIntervalMs: number;
  /** 正在试探时，「试探前」的额度；0 表示当前不在试探 */
  probeFrom: number;
  /** 账号级短冷却截止（期间所有音箱都不发请求） */
  cooldownUntil: number;
  /** 冷却等级（决定下一次停多久） */
  cooldownLevel: number;
  /** 连续被拒次数（固定节奏模式用它判断「是不是真出事了」） */
  consecutiveThrottles: number;
}

const budgets = new Map<string, BudgetState>();

let saveTimer: NodeJS.Timeout | undefined;

/**
 * 立即把学到的额度写盘
 *
 * 正常运行时由 `scheduleSave` 延迟 5 秒合并写；这个同步版本给「进程即将退出」
 * 和单元测试用，保证刚调整过的额度不会丢。
 *
 * @returns 是否真的写了文件（未启用持久化时返回 false）
 */
export function flushBudgetState() {
  // 固定节奏模式没有「学到的额度」，不该往盘里写：否则下次开自适应会读到一份
  // 根本不是学出来的状态
  if (!budgetFile() || !adaptiveMode()) {
    return false;
  }
  // 还没有任何预算状态被创建（例如启动后立刻收到 SIGTERM）时，
  // 绝不能拿 `{}` 覆盖上一次真正学到的额度。
  if (!persisted) {
    return false;
  }
  try {
    fs.mkdirSync(path.dirname(budgetFile()), { recursive: true });
    const tmp = `${budgetFile()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), 'utf8');
    fs.renameSync(tmp, budgetFile());
    return true;
  } catch {
    // 磁盘只读 / 无权限：退化为纯内存自适应，不影响轮询
    return false;
  }
}

function scheduleSave(key: string, budget: BudgetState) {
  if (!budgetFile() || !adaptiveMode()) {
    return;
  }
  loadPersisted()[key] = {
    rate: budget.rate,
    ceiling: budget.ceiling,
    cooldownUntil: budget.cooldownUntil,
    updatedAt: Date.now(),
  };
  if (saveTimer) {
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    flushBudgetState();
  }, 5_000);
  // 别为了写一个状态文件把进程留住
  saveTimer.unref?.();
}

/**
 * 桶容量：约等于 6~7 秒的额度（100 次/分钟 → 12 个）
 *
 * 2026-12-03 晚从 8 提到 12：现场日志里每 5 分钟会有一两次 `⏳ 已排满`，
 * 发生在「某台音箱回答完恢复轮询、要把攒下的几轮补回来」的时刻——8 个令牌
 * 不够一次补拉，于是被拒一轮、又等 1.8 秒心跳。提到 12 后这类补拉能一次走完，
 * 稳态平均速率不变（令牌桶依旧按 maxRate 补充），只是允许更长的瞬时突发。
 */
function capacityOf(rate: number) {
  // 突发容量不能超过一分钟的额度：`MIGPT_MAX_RATE=1` 时若容量仍是 2，
  // 启动瞬间就能连发两次，等于把「调慢」调成了「突发」。
  return Math.max(1, Math.min(12, Math.round(rate / 6), Math.floor(rate)));
}

function getBudget(key: string): BudgetState {
  let budget = budgets.get(key);
  if (!budget) {
    const now = Date.now();
    // 固定节奏模式不读上次学到的额度：那是旧版 AIMD 留下的值（可能只有 21），
    // 读进来只会让「改回固定节奏」变成「还是那么慢」。
    const saved = adaptiveMode() ? loadPersisted()[key] : undefined;
    // 重启后沿用上次学到的额度，不再从 22 重新爬（重爬本身就是一次探测风暴）
    const rate = adaptiveMode()
      ? typeof saved?.rate === 'number' && saved.rate >= kMinRate
        ? Math.min(maxRate(), Math.round(saved.rate))
        : kInitialRate
      : maxRate();
    const ceiling = adaptiveMode()
      ? typeof saved?.ceiling === 'number' && saved.ceiling >= rate
        ? Math.min(Math.max(maxRate(), rate), Math.round(saved.ceiling))
        : maxRate()
      : maxRate();
    // 重启不该让冷却提前失效：冷却期一过就三台一起打满，账号永远走不出风控
    const savedCooldown = adaptiveMode() ? Number(saved?.cooldownUntil) || 0 : 0;
    const cooldownUntil = savedCooldown > now ? savedCooldown : 0;
    budget = {
      rate,
      ceiling,
      tokens: capacityOf(rate),
      lastRefillAt: now,
      lastDecreaseAt: 0,
      lastThrottleAt: 0,
      lastIncreaseAt: now,
      lastNoticeAt: 0,
      throttleTimes: [],
      sentTimes: [],
      holdUntil: 0,
      probeIntervalMs: kProbeIntervalMs,
      probeFrom: 0,
      cooldownUntil,
      cooldownLevel: 0,
      consecutiveThrottles: 0,
    };
    budgets.set(key, budget);
  }
  return budget;
}

function refill(budget: BudgetState, now: number) {
  const elapsed = Math.max(0, now - budget.lastRefillAt);
  budget.lastRefillAt = now;
  budget.tokens = Math.min(
    capacityOf(budget.rate),
    budget.tokens + (elapsed * budget.rate) / 60_000,
  );
}

/**
 * 实测发送速率（次/分钟）
 *
 * 用「最近一分钟真正发出去的请求数」算，而不是名义额度：
 * 静默期心跳会把实际频率压在 45 次/分钟，名义额度 60 只是「允许」，不是「发生」。
 * 降额按名义值算的话，降到 70 依旧比心跳快，等于什么都没限——现场
 * 「额度已经掉到 37 还在 999」有一半原因在这里。
 *
 * 顺带把过期的时间点裁掉，`sentTimes` 不需要额外的清理逻辑。
 *
 * @returns 0 表示样本不足，调用方应退回名义额度
 */
function measuredRate(budget: BudgetState, now: number) {
  const start = now - kMeasureWindowMs;
  const times = budget.sentTimes.filter((at) => at >= start);
  budget.sentTimes = times;
  if (times.length < kMinSamplesForRate) {
    return 0;
  }
  // 刚冷却完 / 刚启动时窗口不满一分钟，按实际跨度折算，避免把速率算低
  const span = Math.max(10_000, now - times[0]!);
  return Math.round((times.length * 60_000) / span);
}

/**
 * 取一个请求名额
 *
 * @param maxWaitMs 最多等待多久（默认 0 = 拿不到就立刻返回）
 * @param at 仅供测试注入时间，生产代码不要传
 */
export async function acquireBudgetSlot(
  key: string,
  maxWaitMs = kDefaultWaitMs,
  at?: number,
): Promise<boolean> {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    // 不限速（排障/测试用）
    return true;
  }
  // 注入时间（测试）时不做真实等待：`at` 固定不变，等下去永远攒不出新令牌，
  // 循环会一直 sleep 到进程被杀。生产代码不传 `at`，这里只是把这条路堵死。
  const deadline = (at ?? Date.now()) + (at === undefined ? Math.max(0, maxWaitMs) : 0);
  while (true) {
    const now = at ?? Date.now();
    // 账号冷却中：连令牌都别发。正常情况下 pacing 已经把循环按住，
    // 走到这儿说明有人绕过 pacing 直接调，那就安静地拒绝，别刷 ⏳。
    if (budget.cooldownUntil > now) {
      return false;
    }
    refill(budget, now);
    if (budget.tokens >= 1) {
      budget.tokens -= 1;
      budget.sentTimes.push(now);
      if (budget.sentTimes.length > 500) {
        budget.sentTimes.splice(0, budget.sentTimes.length - 500);
      }
      return true;
    }
    if (now >= deadline) {
      if (now - budget.lastNoticeAt >= kBudgetNoticeIntervalMs) {
        budget.lastNoticeAt = now;
        console.warn(
          `⏳ 账号（${key}）当前额度（${budget.rate} 次/分钟）已排满，本轮跳过；额度会自行回升，不用重启`,
        );
      }
      return false;
    }
    // 等到「攒够一个令牌」或者本次等待的剩余时间，取小值
    const waitForToken = Math.ceil(((1 - budget.tokens) * 60_000) / budget.rate);
    await sleep(Math.max(50, Math.min(waitForToken, deadline - now, 1000)));
  }
}

/**
 * 播放状态查询的独立预算
 *
 * 分块播报要回读「这一块念完了没有」，走的是 `ubus player_get_play_status`
 * 和 MIoT `prop/get`，两者都**不经过 `acquireBudgetSlot`**。于是它们在小米
 * 那边算请求、在我们日志里却完全不算：`📊` 显示额度 96/100 一切正常，
 * 账号实际收到的却是「轮询 96 + 每秒一次的播放状态查询」。
 *
 * 长句播报时这个差额能翻倍（现场 2026-12-05 15:17，999 从 0.02% 涨到 2.8%，
 * 而且只记在轮询头上，看起来像「没发多少却一直被拒」）。
 *
 * 这里给它一个**独立的小预算**，不和轮询抢那 100 次：每个账号 35 次/分钟
 * （突发 6 次，之后约每 1.7 秒补一次）。
 *
 * 为什么不是更小的 20：一块长句的查询次数并不固定——正常 2~4 次，但语速
 * 比估算慢的音箱会一直查到真正停止，单个 13 秒的块就要 10 次。20 次/分钟
 * 意味着「一分钟内两块长句就见底」，后面的块全部退回纯估算，而这正是最
 * 需要精确定位的时候。35 次仍然只占轮询额度的三分之一。
 *
 * 拿不到号就让调用方退回「按估算等待」——少查几次只是等待没那么准，
 * 比把账号打进风控划算得多。
 */
const kProbeBudgetPrefix = '#tts-probe';
const kProbeMaxRate = 35;

/**
 * 探针预算按账号隔离
 *
 * 多个小米账号各自有额度，一个账号的长回答不该把另一个账号的状态查询
 * 预算吃光。没有账号信息时退回全局桶（测试 / 单账号场景）。
 */
function probeBudgetKey(key?: string) {
  const account = key?.trim();
  return account ? `${kProbeBudgetPrefix}:${account}` : kProbeBudgetPrefix;
}

function getProbeBudget(now: number, key?: string): BudgetState {
  const id = probeBudgetKey(key);
  const budget = budgets.get(id);
  if (budget) {
    return budget;
  }
  const created: BudgetState = {
    rate: kProbeMaxRate,
    ceiling: kProbeMaxRate,
    tokens: capacityOf(kProbeMaxRate),
    lastRefillAt: now,
    lastDecreaseAt: 0,
    lastThrottleAt: 0,
    lastIncreaseAt: now,
    lastNoticeAt: now,
    throttleTimes: [],
    sentTimes: [],
    holdUntil: 0,
    probeIntervalMs: kProbeIntervalMs,
    probeFrom: 0,
    cooldownUntil: 0,
    cooldownLevel: 0,
    consecutiveThrottles: 0,
  };
  budgets.set(id, created);
  return created;
}

/**
 * 取一个「播放状态查询」名额
 *
 * 和轮询预算完全隔离：状态查询多花了几个号不会让轮询变慢，反过来也一样。
 * **拿不到立刻返回 false，不排队**——播放正等着结束，这里不能阻塞。
 *
 * @param key 账号标识（同一账号共享一份预算）；不传则使用全局桶
 * @param at 仅供测试注入时间，生产代码不要传
 */
export function acquireProbeSlot(key?: string, at?: number): boolean {
  const now = at ?? Date.now();
  const budget = getProbeBudget(now, key);
  refill(budget, now);
  if (budget.tokens < 1) {
    return false;
  }
  budget.tokens -= 1;
  // 和主预算一样记录取号时间：getProbeStats() 才能看到实测查询速率，
  // 否则排障时只能看到一个不断被 refill 的 tokens，判断不了到底发了多少。
  budget.sentTimes.push(now);
  if (budget.sentTimes.length > 500) {
    budget.sentTimes.splice(0, budget.sentTimes.length - 500);
  }
  return true;
}

/** 播放状态查询的预算快照（排障用） */
export function getProbeStats(key?: string, at = Date.now()) {
  const budget = getProbeBudget(at, key);
  refill(budget, at);
  return {
    rate: budget.rate,
    tokens: budget.tokens,
    measured: measuredRate(budget, at),
  };
}

/**
 * 现在还有没有名额（只看不取）
 *
 * 轮询循环用它决定「这一轮要不要按额度节奏慢下来」：桶里还有令牌就按心跳跑，
 * 桶空了再退回额度节奏。这样**空闲期攒下的令牌可以换成一串快轮询**——
 * 用户刚说过话、接着追问时，感知延迟是心跳（1.8 秒）而不是额度间隔（3+ 秒），
 * 长期平均请求量仍然被令牌桶摁在 `MIGPT_MAX_RATE` 以内。
 *
 * 注意：这里只做 refill，不扣令牌（`acquireBudgetSlot` 才扣）。
 */
export function hasBudgetSlot(key: string, at = Date.now()) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return true;
  }
  if (budget.cooldownUntil > at) {
    return false;
  }
  refill(budget, at);
  return budget.tokens >= 1;
}

/** 请求成功：连续稳定一段时间后提高额度，贴着上限估计走 */
export function reportBudgetSuccess(key: string, now = Date.now()) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return;
  }
  // 固定节奏模式：成功了就把「连续失败」清零，不动额度。
  // 一次成功说明账号此刻是通的，没有任何理由因为之前的偶发 999 去降速。
  if (!adaptiveMode()) {
    budget.consecutiveThrottles = 0;
    return;
  }
  const quietMs = now - budget.lastThrottleAt;

  // 长时间没被拒：说明账号那段风控已经过去，把冷却等级与试探间隔复位，
  // 顺便解除过期的上限估计（墙会移动，不能永久压着额度）。
  if (budget.lastThrottleAt > 0 && quietMs >= kCooldownForgetMs) {
    budget.cooldownLevel = 0;
    budget.probeIntervalMs = kProbeIntervalMs;
  }
  if (budget.lastDecreaseAt > 0 && quietMs >= kWallMemoryMs) {
    budget.lastDecreaseAt = 0;
    if (budget.ceiling < maxRate()) {
      budget.ceiling = maxRate();
      console.log(
        '🩺 距离上次被限流已超过 15 分钟且一直稳定，解除旧的上限估计，重新摸这个账号的真实额度',
      );
    }
  }

  // 试探成功：在新高度上稳住 2 分钟，就把上限估计抬到这儿（安全区重新划定）。
  // 旧逻辑在「提出试探」的瞬间就抬高上限，等于自己给自己发了一张通行证 ——
  // 试探失败后上限停在 86（比安全的 82 还高），下次必然再撞一次。
  if (budget.probeFrom > 0 && budget.rate > budget.probeFrom) {
    if (now - budget.lastIncreaseAt >= kProbeConfirmMs) {
      budget.ceiling = Math.max(budget.ceiling, budget.rate);
      budget.probeFrom = 0;
      budget.probeIntervalMs = Math.max(kProbeIntervalMs, Math.round(budget.probeIntervalMs / 2));
    }
    return;
  }

  // 冷静期 / 冷却期内不上调：刚挨过 999 就加码，只会把风控窗口重新拉开
  if (now < budget.holdUntil || now < budget.cooldownUntil) {
    return;
  }
  const atCeiling = budget.rate >= budget.ceiling;
  const interval = atCeiling ? budget.probeIntervalMs : kIncreaseIntervalMs;
  if (now - budget.lastIncreaseAt < interval) {
    return;
  }
  if (budget.rate >= maxRate()) {
    return;
  }
  const before = budget.rate;
  if (atCeiling) {
    const step = Math.max(kMinProbeStep, Math.round(budget.rate * kProbeStepRatio));
    budget.probeFrom = budget.rate;
    budget.rate = Math.min(maxRate(), budget.rate + step);
    budget.lastIncreaseAt = now;
    scheduleSave(key, budget);
    console.log(
      `🩺 试探性提到 ${budget.rate} 次/分钟（在 ${budget.probeFrom} 这个安全档稳住了 ${Math.round(
        budget.probeIntervalMs / 60_000,
      )} 分钟，往上探一格；被拒就退回 ${budget.probeFrom}，试探间隔翻倍）`,
    );
    return;
  }
  // 按比例回升：额度高时步子大（30→35→40…），额度低时步子小（8→10→12…）；
  // 但不能越过上限估计——那堵墙刚撞过，爬回去只为了再撞一次没有意义。
  const step = Math.max(kMinIncreaseStep, Math.round(budget.rate * kIncreaseRatio));
  budget.rate = Math.min(maxRate(), budget.rate + step, budget.ceiling);
  budget.lastIncreaseAt = now;
  scheduleSave(key, budget);
  console.log(
    `🩺 账号请求预算上调到 ${budget.rate} 次/分钟（最近 ${Math.round(
      kIncreaseIntervalMs / 1000,
    )} 秒没被限流，+${budget.rate - before}${budget.rate >= budget.ceiling ? '，已到估计上限' : ''}）`,
  );
}

/**
 * 被 999 / 429 拒绝：按情况降额，并立刻刹车
 *
 * 三件事按顺序判断，顺序本身就是这版的核心：
 *
 * 1. **这次 999 是不是「新证据」？** 只有额度贴着上限估计（≥97%）时被拒，
 *    才说明墙就在这儿；额度已经退回安全区还被拒，那是风控窗口，跟墙无关。
 *    旧逻辑不区分，于是 17:04 那次窗口把上限估计从 86 一路砸到 41，
 *    额度跟着掉到 37，十分钟都没爬回来。
 * 2. **要不要整体停手？** 5 分钟内第 3 次被拒 = 账号进了风控窗口，
 *    此时任何请求都在续命那个窗口，直接停 1~10 分钟比降频有效得多。
 * 3. **降多少？** 按**实测速率**降，不是按名义额度——否则 pacing 仍然小于心跳，
 *    限速等于没限。
 *
 * @param now 仅供测试注入时间，生产代码不要传
 */
export function reportBudgetThrottle(key: string, now = Date.now()) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return;
  }
  // 固定节奏模式：999 只当「这一轮没拿到」，不降额、不学上限、不长时间停手。
  // 原版就是这么做的（失败后 1 秒再试，游标不动所以消息不会丢），实测日志里
  // 999 只占 1~3%，连续 6 次都失败才说明真出事了（账号被风控 / 网络断了）。
  if (!adaptiveMode()) {
    budget.lastThrottleAt = now;
    budget.throttleTimes.push(now);
    if (budget.throttleTimes.length > 200) {
      budget.throttleTimes.splice(0, budget.throttleTimes.length - 200);
    }
    budget.consecutiveThrottles += 1;
    if (budget.consecutiveThrottles >= kSimpleStopAfter && now >= budget.cooldownUntil) {
      budget.cooldownUntil = now + kSimpleStopMs;
      budget.consecutiveThrottles = 0;
      console.warn(
        `🧊 账号（${key}）连续 ${kSimpleStopAfter} 次 999：整体停 ${Math.round(
          kSimpleStopMs / 1000,
        )} 秒再试（固定节奏模式只做短停，不降速；额度仍是 ${budget.rate} 次/分钟）`,
      );
    }
    return;
  }
  const sinceLastThrottle = now - budget.lastThrottleAt;
  const sinceLastDecrease = now - budget.lastDecreaseAt;
  // 先量实测速率：它是这次降额的基准，也是「降完到底有没有限住」的唯一真话
  const measured = measuredRate(budget, now);
  budget.lastThrottleAt = now;
  budget.tokens = 0;
  budget.throttleTimes.push(now);
  if (budget.throttleTimes.length > 200) {
    budget.throttleTimes.splice(0, budget.throttleTimes.length - 200);
  }
  const recent = budget.throttleTimes.filter((at) => now - at <= kCooldownWindowMs).length;
  // 低频也的确认真的被拒：额度已经很低了还被拒，跟「发太快」无关
  const recentSlow = budget.throttleTimes.filter((at) => now - at <= kPenaltyWindowMs).length;
  const penalty = budget.rate <= kPenaltyRate && recentSlow >= kPenaltyTriggerCount;

  // ① 账号级短冷却：短时间内反复被拒 = 整个账号在风控窗口里。
  //    不停手的话，每次「降一点再试」都会把窗口重新拉开（现场 17:04~17:14）。
  let recoveryApplied = false;
  if ((recent >= kCooldownTriggerCount || penalty) && now >= budget.cooldownUntil) {
    const step = kCooldownStepsMs[Math.min(budget.cooldownLevel, kCooldownStepsMs.length - 1)]!;
    budget.cooldownUntil = now + step;
    budget.cooldownLevel = Math.min(budget.cooldownLevel + 1, kCooldownStepsMs.length - 1);
    const next =
      kCooldownStepsMs[Math.min(budget.cooldownLevel, kCooldownStepsMs.length - 1)]! / 60_000;
    const reason = penalty
      ? `额度已压到 ${budget.rate} 次/分钟仍被拒（${Math.round(
          kPenaltyWindowMs / 60_000,
        )} 分钟内第 ${recentSlow} 次），不是频率问题`
      : `${Math.round(kCooldownWindowMs / 60_000)} 分钟内第 ${recent} 次 999`;
    console.warn(
      `🧊 账号（${key}）${reason}：` +
        `整体暂停轮询 ${Math.round(step / 60_000)} 分钟（第 ${budget.cooldownLevel} 档，下次 ${next} 分钟）。继续发请求只会把风控窗口越拉越长，停手才是解。`,
    );
    // 停 5 分钟以上，说明这不是瞬时抖动。恢复时绝不能直接爬回刚才被打回来的频率
    // （现场 25、24、22 每次只撑一两分钟），先压到保守额度、再多冷静一段。
    if (step >= kLongCooldownMs) {
      recoveryApplied = true;
      budget.rate = Math.min(budget.rate, kRecoveryRate);
      budget.holdUntil = Math.max(budget.holdUntil, budget.cooldownUntil + kHoldAfterThrottleMs);
      console.warn(
        `🩺 长时间风控：冷却结束后先按 ${budget.rate} 次/分钟跑，` +
          `${Math.round(kHoldAfterThrottleMs / 60_000)} 分钟内不往上爬——直接爬回刚才被打回来的频率只会再挨一次。`,
      );
    }
    scheduleSave(key, budget);
  }
  // 已经整体停手并压到恢复额度，这一波不用再算降幅
  if (recoveryApplied) {
    return;
  }

  // ② 同一波拒绝（2 秒内 3 台连着）只算一次；一次窗口内也只降一档
  if (sinceLastThrottle < kThrottleCoalesceMs || sinceLastDecrease < kMinDecreaseIntervalMs) {
    return;
  }
  budget.lastDecreaseAt = now;

  // 实测速率优先：静默期心跳会把实际频率压得比名义额度低很多，
  // 拿名义值算降幅会降不到实处
  const failed = Math.max(kMinRate, Math.min(budget.rate, measured || budget.rate));
  // 还没学到过墙（上限估计仍是硬上限）时，任何一次拒绝都是新证据；
  // 学到墙之后，只有贴着墙被拒才算证据，低于墙的拒绝是风控窗口，不是墙的位置。
  const knownWall = budget.ceiling < maxRate();
  const atWall = !knownWall || failed >= budget.ceiling * kCeilingEvidenceBand;
  const before = budget.rate;

  if (atWall) {
    // 真的在试探上限：把墙挪到这次失败之下；如果刚才是在做「试探」，
    // 就退回试探前那个已验证安全的档位，别把安全线也一起丢掉
    const restored =
      budget.probeFrom > 0 && failed > budget.probeFrom
        ? budget.probeFrom
        : Math.round(failed * kCeilingFactor);
    budget.ceiling = Math.max(kMinRate, Math.min(restored, budget.ceiling));
    budget.probeFrom = 0;
    // 同一个位置刚撞过，下次别这么急着再试
    budget.probeIntervalMs = Math.min(kMaxProbeIntervalMs, budget.probeIntervalMs * 2);
  }

  const factor = atWall ? kCutAtWallFactor : kCutInWindowFactor;
  budget.rate = Math.max(kMinRate, Math.min(budget.rate, Math.round(failed * factor)));

  // ③ 冷静期：这段时间内一律不上调。连着挨 999 就等久一点
  const hold = Math.min(
    kMaxHoldAfterThrottleMs,
    kHoldAfterThrottleMs * (recent >= kCooldownTriggerCount ? 2 : 1),
  );
  budget.holdUntil = Math.max(budget.holdUntil, now + hold);
  scheduleSave(key, budget);

  const coolLeft = Math.max(0, budget.cooldownUntil - now);
  const tail = coolLeft > 0 ? `，冷却剩余 ${Math.round(coolLeft / 1000)} 秒` : '';
  if (budget.rate < before) {
    console.warn(
      atWall
        ? `🩺 账号请求预算下调到 ${budget.rate} 次/分钟（实测 ${failed} 次/分钟撞墙，` +
            `上限估计改为 ${budget.ceiling}；${Math.round(hold / 60_000)} 分钟内不再上调${tail}）`
        : `🩺 账号请求预算收窄到 ${budget.rate} 次/分钟（风控窗口内被拒，` +
            `上限估计保持 ${budget.ceiling} 不变；${Math.round(hold / 60_000)} 分钟内不再上调${tail}）`,
    );
  }
}

/**
 * 轮询节奏的安全余量
 *
 * 如果严格按「60/rate × 台数」秒轮询，令牌桶会被压在 0 附近：只要某台因为
 * ±10% 抖动早到一点，就会取号失败、白等一整轮（延迟直接翻倍）。
 * 留 5% 余量让桶里始终有点存量，用 5% 的速度换「不随机跳轮」很划算。
 */
const kPacingSafetyFactor = 1.05;

/**
 * 每台音箱应有的最小轮询间隔（毫秒）
 *
 * 额度是**账号级**的，N 台音箱平分：每台间隔 = 60/rate × N 秒（再乘安全余量）。
 * 让轮询循环直接按这个间隔跑，就不会出现「心跳 1.8 秒、额度 8 次/分钟」
 * 这种每轮都取号失败、空转刷日志的情况。
 *
 * 账号冷却期间直接返回「还要等多久」，三个循环一起安静下来；
 * 冷却结束时会几乎同时醒来，所以补一点随机抖动把它们错开。
 *
 * @returns 0 表示不限速（调用方退回只用 heartbeat）
 */
export function getBudgetPacingMs(key: string, speakers = 1) {
  const budget = getBudget(key);
  const now = Date.now();
  const count = Math.max(1, Math.floor(speakers) || 1);
  const cooling = budget.cooldownUntil - now;
  if (cooling > 0) {
    return cooling + Math.floor(Math.random() * (count * 1500));
  }
  if (budget.rate <= 0) {
    return 0;
  }
  return Math.ceil((60_000 / budget.rate) * count * kPacingSafetyFactor);
}

/** 当前额度（次/分钟），用于日志与测试 */
export function getBudgetRate(key: string) {
  return getBudget(key).rate;
}

/** 额度硬上限（次/分钟），启动日志用来交代「最多能爬到多少」 */
export function getBudgetMaxRate() {
  return maxRate();
}

/** 上限估计（次/分钟），用于日志与测试 */
export function getBudgetCeiling(key: string) {
  return getBudget(key).ceiling;
}

/** 账号冷却剩余时长（毫秒，0 表示没在冷却） */
export function getBudgetCooldownMs(key: string, now = Date.now()) {
  return Math.max(0, getBudget(key).cooldownUntil - now);
}

/**
 * 把 MiNA 层的账号级冷却同步进预算
 *
 * MiNA 自己还有一套「连续 3 次 999 → 停 30 秒 ~ 60 分钟」的熔断（它要负责重新
 * 登录、单台探活，逻辑更重，不适合全塞进这里）。两套冷却各自维护时会出现
 * **mina 在冷却、预算完全不知道** 的空档：轮询循环按 8 秒醒一次，每次都被
 * mina 静默拒绝，而 `📊` 仍显示「额度 60 次/分钟、近 5 分钟零 999」——
 * 又变成「日志看着正常，但音箱没反应」。
 *
 * 取两者的最大值，谁判定的停手更久就听谁的；写入落盘，重启后继续生效。
 */
export function extendBudgetCooldown(key: string, until: number) {
  if (!Number.isFinite(until) || until <= 0) {
    return;
  }
  const budget = getBudget(key);
  if (until > budget.cooldownUntil) {
    budget.cooldownUntil = until;
    scheduleSave(key, budget);
  }
}

/**
 * 当前令牌数（只读，不会扣）
 *
 * 轮询循环用它判断「能不能进快档」：令牌只剩 0~1 个时按心跳跑，
 * 下一轮必然取不到号（白跑一次），反而把响应拖到两倍间隔。
 * 至少要留 2 个再快跑，才不会「快一下、卡两轮」。
 *
 * @returns Infinity 表示不限速
 */
export function getBudgetTokens(key: string, now = Date.now()) {
  const budget = getBudget(key);
  if (budget.rate <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  if (budget.cooldownUntil > now) {
    return 0;
  }
  refill(budget, now);
  return budget.tokens;
}

/**
 * 实测发送速率（次/分钟，对外只读版）
 *
 * 名义额度只说明「允许多少」，不说明「真的发了多少」。日志里同时报这两个数，
 * 才能一眼看出瓶颈到底是额度太低、还是心跳/静默上限把请求压住了。
 *
 * @returns 0 表示最近一分钟样本不足
 */
export function getBudgetMeasuredRate(key: string, now = Date.now()) {
  return measuredRate(getBudget(key), now);
}

/**
 * 预算状态快照（给周期状态日志用）
 *
 * 长时间稳定运行时**一条日志都不打**，这正是「日志里 15:36 之后什么都没有」的原因：
 * 用户分不清「稳了」还是「挂了」。所以每 5 分钟主动汇报一次额度与近 5 分钟的 999 次数。
 */
export function getBudgetStats(key: string, now = Date.now()) {
  const budget = getBudget(key);
  const windowStart = now - 5 * 60_000;
  budget.throttleTimes = budget.throttleTimes.filter((at) => at > now - 30 * 60_000);
  const throttles = budget.throttleTimes.filter((at) => at >= windowStart).length;
  return {
    rate: budget.rate,
    ceiling: budget.ceiling,
    throttles,
    lastThrottleAt: budget.throttleTimes.at(-1) ?? 0,
    cooldownMs: Math.max(0, budget.cooldownUntil - now),
  };
}

/**
 * 直接指定额度
 *
 * - `rate <= 0`：**不限速**（排障时想临时放开、或单元测试需要真实发请求）
 * - 正常值：1~600 次/分钟
 */
export function setBudgetRate(key: string, rate: number) {
  const budget = getBudget(key);
  budget.rate = Math.min(600, Math.trunc(rate));
  budget.ceiling = Math.max(maxRate(), budget.rate);
  budget.tokens = budget.rate <= 0 ? 0 : capacityOf(budget.rate);
  budget.lastRefillAt = Date.now();
  budget.lastDecreaseAt = 0;
  budget.lastThrottleAt = 0;
  budget.lastIncreaseAt = Date.now();
  budget.throttleTimes = [];
  budget.sentTimes = [];
  budget.holdUntil = 0;
  budget.probeFrom = 0;
  budget.probeIntervalMs = kProbeIntervalMs;
  budget.cooldownUntil = 0;
  budget.cooldownLevel = 0;
}

/** 重置预算状态（测试用） */
export function resetBudgets() {
  budgets.clear();
  persisted = undefined;
}
