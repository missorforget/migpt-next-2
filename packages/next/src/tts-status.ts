import { acquireProbeSlot } from '@mi-gpt/miot';
import { sleep } from '@mi-gpt/utils';

import type { MiDeviceServices } from './service.js';

/**
 * 一次状态查询的结果
 *
 * - `true` / `false`：明确的播放中 / 已停止
 * - `undefined`：查不到（接口报错、设备不支持这个接口）
 * - `{ denied: true }`：**探针预算用光，这一次根本没发请求**
 *
 * 最后一种必须和「查不到」分开：查不到是设备能力问题，等多久都没用，可以
 * 多留一点余量；预算用光只是这一轮没号，一两秒后自己就恢复了，不能因此
 * 判定成「设备不支持」再白等 3 秒——那样一句话里越往后停得越久。
 */
export type TtsProbeAnswer = boolean | undefined | { playing?: boolean; denied?: boolean };

export interface TtsStatusProbe {
  source: 'mina' | 'miot';
  isPlaying: () => Promise<TtsProbeAnswer>;
}

/** 归一化后的查询结果 */
export interface ProbeReading {
  playing: boolean | undefined;
  denied: boolean;
}

/**
 * 把探针返回值归一化成 `{ playing, denied }`
 *
 * 直接读 `isPlaying()` 的调用方（比如打断小爱后等静默）必须走这里，
 * 否则 `{ denied: true }` 既不是 `false` 也不是 `undefined`，会被当成
 * 「还在播」一直轮询到超时。
 */
export function readProbeAnswer(answer: TtsProbeAnswer): ProbeReading {
  // 老调用方 / 测试桩可能直接返回 boolean，这里一并兼容。
  // 非布尔值（null、数字、字符串）一律当「查不到」，别让它漏进 playing 判断。
  if (answer !== null && typeof answer === 'object') {
    return {
      playing: typeof answer.playing === 'boolean' ? answer.playing : undefined,
      denied: answer.denied === true,
    };
  }
  return { playing: answer === true ? true : answer === false ? false : undefined, denied: false };
}

type TtsStatusDevice = Pick<MiDeviceServices, 'MiNA' | 'MiOT' | 'capability' | 'config'>;

/**
 * 估算时长低于这个值的分块不查播放状态，直接按估算等待
 *
 * 一块只有三四秒时，查两三次状态的收益抵不上多花的请求。账号额度比
 * 「等待精确到半秒」值钱——2026-12-05 那波 999 就是查询太密顶出来的。
 */
export const kProbeMinFallbackMs = 6_000;

/** 默认状态查询间隔：贴着结束时间查，0.8 秒足够准，一块最多 4 次 */
export const kProbeDefaultIntervalMs = 800;

/**
 * 提前多久开始查播放状态
 *
 * 开头那几秒一定还在播，查了也是白花预算；从「预计念完前 3 秒」才开始看，
 * 既能把「发现结束」的误差压到 0.8 秒以内，次数也稳定在 4 次上下。
 * 固定从 3 秒后开始查是错的：一块 10 秒的语音要到 10 秒才可能停，
 * 前 7 秒的查询全是浪费，结尾反而拖到下一个间隔才发现（听感就是断断续续）。
 */
const kCheckLeadMs = 3_000;

/**
 * 下发后先轻量确认一次「到底开没开口」
 *
 * 只从预计结束前 3 秒开始查，语速明显快于估算的设备可能在第一次查询
 * 之前就念完了。这时探针只看到 idle、`sawPlaying` 一直是 false，代码会
 * 继续等到完整估算时间——听感就是每块之间多停两三秒。
 *
 * 1.5 秒足够覆盖 800ms 的启动延迟；万一云端下发更慢，3 秒时再补一次。
 * 确认到 playing 之后仍然睡到预计结束前，不会从头开始高频轮询。
 */
const kProbeConfirmMs = 1_500;
const kProbeConfirmRetryMs = 3_000;

/**
 * 状态查询按账号隔离预算
 *
 * MiNA / MIoT 实例上都带着账号信息，同一个账号的多台音箱共享一份探针
 * 预算；不同账号各算各的。拿不到账号（单元测试 / 异常配置）时退回全局桶。
 */
function probeBudgetKeyOf(device: TtsStatusDevice): string | undefined {
  // 单元测试 / 老调用方可能只传了最小化的 MiNA / MIoT 桩对象，account
  // 不一定存在，这里必须按可选字段读取。
  const userId = (device.MiNA as any)?.account?.userId ?? (device.MiOT as any)?.account?.userId;
  const key = userId === undefined || userId === null ? '' : String(userId).trim();
  return key ? `uid:${key}` : undefined;
}

/**
 * 创建播放状态探针
 *
 * 优先用配置了 `playingCommand` 的 MIoT 属性（部分型号 MiNA 状态不准），
 * 否则用 MiNA 的 `player_get_play_status`。两者都不可用时返回 undefined，
 * 调用方退回固定语速估算。
 */
export function createTtsStatusProbe(device: TtsStatusDevice): TtsStatusProbe | undefined {
  const { MiNA, MiOT, capability, config } = device;
  if (config?.ttsStatusCheck === false) {
    return undefined;
  }
  const budgetKey = probeBudgetKeyOf(device);

  const playingCommand = capability?.playingCommand;
  if (playingCommand && MiOT) {
    const [siid, piid, playingValue] = playingCommand;
    return {
      source: 'miot',
      isPlaying: async () => {
        // 状态查询是小米那边的真实请求，但不在轮询额度里；没号就如实告诉
        // 调用方「是预算挡的」，让它按估算等待，绝不为了等准一点去顶账号风控
        if (!acquireProbeSlot(budgetKey)) {
          return { denied: true };
        }
        try {
          const value = await MiOT.getProperty(siid, piid);
          if (value === undefined || value === null) {
            return undefined;
          }
          return value === playingValue;
        } catch {
          return undefined;
        }
      },
    };
  }

  if (MiNA) {
    return {
      source: 'mina',
      isPlaying: async () => {
        if (!acquireProbeSlot(budgetKey)) {
          return { denied: true };
        }
        try {
          const status = await MiNA.getStatus();
          if (!status) {
            return undefined;
          }
          return status.status === 'playing';
        } catch {
          return undefined;
        }
      },
    };
  }

  return undefined;
}

export interface WaitForTtsPlaybackOptions {
  /** 开始查询播放状态前的等待时间（毫秒，默认按估算时长提前 3 秒） */
  checkAfterMs?: number;
  /** 播放状态查询间隔（毫秒，默认 800，最低 500） */
  checkIntervalMs?: number;
  /** 最长等待时间（毫秒，默认 fallbackMs + 12000） */
  maxWaitMs?: number;
  /**
   * 墙钟硬上限（毫秒）
   *
   * 整段回答剩余的播报预算，可以比 `fallbackMs` 还小：预算快用完时不能再
   * 按估算或探针上限等满，必须提前放行，否则多块叠加会越过进程超时。
   */
  hardMaxWaitMs?: number;
  /** 取消信号：触发后立刻停止等待，不再发起状态查询 */
  signal?: AbortSignal;
  /** 测试可注入的 sleep */
  wait?: (milliseconds: number) => Promise<void>;
  /** 测试可注入的时钟 */
  now?: () => number;
}

export interface TtsPlaybackWaitResult {
  waitedMs: number;
  sawPlaying: boolean;
  source: TtsStatusProbe['source'] | 'estimate';
  timedOut: boolean;
}

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/** 构造可被取消信号打断的等待函数（运行时用真正的 setTimeout，中止时清掉定时器） */
function createWait(options: WaitForTtsPlaybackOptions): (ms: number) => Promise<void> {
  const signal = options.signal;
  const customWait = options.wait;
  if (!signal) {
    return customWait ?? sleep;
  }
  return (ms) => {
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
      if (customWait) {
        customWait(ms).then(done, done);
      }
    });
  };
}

/**
 * 等一块 TTS 真正播放结束
 *
 * 不能一下发完就按字数估：两台同型号音箱的实际语速、启动延迟和云端
 * 下发延迟都可能不同，一台估长了会停顿，一台估短了会重叠。这里在
 * 估算结束时间附近回读设备状态：
 *
 * 1. 默认先在 1.5 秒时确认设备是否已经开口，避免语速快的设备在
 *    「预计结束前 3 秒」之前就念完、却因为没看到过 playing 而空等到估算时间；
 * 2. 看到 `playing` 后，在预计结束前持续查询到状态变为停止；
 * 3. 查询不到 / 设备不支持时，退回按估算时长等待；
 * 4. 探针预算用光时同样按估算等待，但**不加额外余量**——预算过一两秒
 *    就会补回来，为它白等三秒是纯亏；
 * 5. 防止接口异常把音箱永久占住，最多等到 `maxWaitMs`。
 */
export async function waitForTtsPlayback(
  probe: TtsStatusProbe | undefined,
  fallbackMs: number,
  options: WaitForTtsPlaybackOptions = {},
): Promise<TtsPlaybackWaitResult> {
  const now = options.now ?? Date.now;
  const wait = createWait(options);
  const signal = options.signal;
  const fallback = Math.max(0, fallbackMs);
  const startedAt = now();
  const baseMaxWaitMs = Math.max(fallback, options.maxWaitMs ?? fallback + 12000);
  // 墙钟硬上限：可以比 fallback 还小（整段回答的播报预算只剩一点了）
  const maxWaitMs =
    typeof options.hardMaxWaitMs === 'number' && Number.isFinite(options.hardMaxWaitMs)
      ? Math.max(0, Math.min(baseMaxWaitMs, options.hardMaxWaitMs))
      : baseMaxWaitMs;
  const abortedResult = (sawPlaying = false): TtsPlaybackWaitResult => ({
    waitedMs: Math.max(0, now() - startedAt),
    sawPlaying,
    source: probe?.source ?? 'estimate',
    timedOut: true,
  });

  if (signal?.aborted) {
    return abortedResult();
  }

  if (!probe) {
    const waitMs = Math.min(fallback, maxWaitMs);
    if (waitMs > 0) {
      await wait(waitMs);
    }
    if (signal?.aborted) {
      return abortedResult();
    }
    return {
      waitedMs: waitMs,
      sawPlaying: false,
      source: 'estimate',
      timedOut: waitMs < fallback,
    };
  }

  // 短块不查：省下来的请求留给真正需要精确定位的长句。
  // 调用方显式传了 maxWaitMs 说明它预期这块可能播更久，就按它的意愿查。
  if (fallback < kProbeMinFallbackMs && options.maxWaitMs === undefined) {
    const waitMs = Math.min(fallback, maxWaitMs);
    if (waitMs > 0) {
      await wait(waitMs);
    }
    if (signal?.aborted) {
      return abortedResult();
    }
    return {
      waitedMs: waitMs,
      sawPlaying: false,
      source: 'estimate',
      timedOut: waitMs < fallback,
    };
  }

  // 贴着预计结束时间开始查，而不是固定 3 秒后：开头那几秒查了也是白花预算
  const checkAfterMs = clamp(
    options.checkAfterMs ?? Math.max(0, fallback - kCheckLeadMs),
    0,
    Math.min(fallback, maxWaitMs),
  );
  const checkIntervalMs = clamp(options.checkIntervalMs ?? kProbeDefaultIntervalMs, 500, 5000);

  let sawPlaying = false;
  let unknownCount = 0;
  let deniedCount = 0;
  // 用户显式配了 checkTTSStatusAfter 时按配置来；默认模式才做早期确认。
  let confirming = options.checkAfterMs === undefined && checkAfterMs > kProbeConfirmMs;
  let nextWaitMs = confirming ? kProbeConfirmMs : checkAfterMs;

  while (true) {
    if (signal?.aborted) {
      return abortedResult(sawPlaying);
    }
    // 每次睡之前都按墙钟上限截断：即使 nextWaitMs 是「估算结束点」或
    // 早期确认的 1.5 秒，剩余预算不够时也只能睡到上限就放行
    const remainingBeforeWait = maxWaitMs - (now() - startedAt);
    if (remainingBeforeWait <= 0) {
      return {
        waitedMs: now() - startedAt,
        sawPlaying,
        source: probe.source,
        timedOut: true,
      };
    }
    const sleepMs = nextWaitMs > 0 ? Math.min(nextWaitMs, remainingBeforeWait) : 0;
    if (sleepMs > 0) {
      await wait(sleepMs);
    }
    if (signal?.aborted) {
      return abortedResult(sawPlaying);
    }

    const elapsed = now() - startedAt;
    if (elapsed >= maxWaitMs) {
      return { waitedMs: elapsed, sawPlaying, source: probe.source, timedOut: true };
    }

    const reading = readProbeAnswer(await probe.isPlaying());
    const probedAt = now() - startedAt;
    const playing = reading.playing;
    if (playing === true) {
      sawPlaying = true;
      unknownCount = 0;
      deniedCount = 0;
    } else if (playing === false) {
      unknownCount = 0;
      deniedCount = 0;
      // 只有「看到过 playing，再变成停止」才说明真的播放完了。
      // 一开始就是 idle 可能只是 TTS 还没启动，继续等到估算时间。
      if (sawPlaying) {
        return {
          waitedMs: probedAt,
          sawPlaying,
          source: probe.source,
          timedOut: false,
        };
      }
      if (probedAt >= fallback) {
        return {
          waitedMs: probedAt,
          sawPlaying,
          source: probe.source,
          timedOut: false,
        };
      }
    } else {
      // 「预算用光」和「设备查不到」分开计数。前者只是这一轮没号、过一两秒
      // 就有；后者是设备能力问题，等多久都一样。混成一个计数会让预算耗尽
      // 被当成「设备不支持」，白等 3 秒——一句话里越往后停得越久。
      if (reading.denied) {
        deniedCount++;
        unknownCount = 0;
      } else {
        unknownCount++;
        deniedCount = 0;
      }
      if (unknownCount >= 3) {
        // 接口查不到：再等也没用。见过 playing 就多留 3 秒防截断尾音，
        // 没见过就说明本来就没开播，按估算时间放行。
        // 余量不能越过 maxWaitMs，否则调用方设的上限形同虚设。
        const target = Math.min(maxWaitMs, sawPlaying ? fallback + 3000 : fallback);
        const remaining = target - probedAt;
        if (remaining > 0) {
          await wait(remaining);
        }
        return {
          waitedMs: now() - startedAt,
          sawPlaying,
          source: probe.source,
          timedOut: sawPlaying,
        };
      }
      if (deniedCount >= 3) {
        // 预算用光不该享受「接口坏了」那种 3 秒余量：额度每 1.7 秒补一次，
        // 留一个查询间隔就足够覆盖「刚好在估算点之后才停」的情况。
        const target = Math.min(
          maxWaitMs,
          sawPlaying ? fallback + Math.max(800, checkIntervalMs) : fallback,
        );
        const remaining = target - probedAt;
        if (remaining > 0) {
          await wait(remaining);
        }
        return {
          waitedMs: now() - startedAt,
          sawPlaying,
          source: probe.source,
          timedOut: sawPlaying,
        };
      }
    }

    // 早期确认阶段：看到 playing 就睡到预计结束前；没看到就最多再补一次，
    // 之后同样回到预计结束前，避免把探针预算花在开头几秒。
    if (confirming) {
      const retryAt = Math.min(kProbeConfirmRetryMs, checkAfterMs);
      if (!sawPlaying && probedAt < retryAt) {
        nextWaitMs = retryAt - probedAt;
        continue;
      }
      confirming = false;
      const untilNearEnd = checkAfterMs - probedAt;
      nextWaitMs = untilNearEnd > 0 ? untilNearEnd : checkIntervalMs;
      continue;
    }

    const remaining = maxWaitMs - (now() - startedAt);
    if (remaining <= 0) {
      return {
        waitedMs: now() - startedAt,
        sawPlaying,
        source: probe.source,
        timedOut: true,
      };
    }
    nextWaitMs = Math.min(checkIntervalMs, remaining);
  }
}

export type TtsChunkWaiter = (
  chunk: string,
  fallbackMs: number,
  index: number,
  playMs: number,
  remainingMs?: number,
  signal?: AbortSignal,
) => Promise<number>;

/**
 * 为分块播报创建「等这一块播完」的函数
 *
 * 状态探针不可用时返回 undefined，`playChunkedTts` 会自动退回估算等待。
 */
export function createTtsWaiter(
  device: TtsStatusDevice,
  label: string,
): TtsChunkWaiter | undefined {
  const probe = createTtsStatusProbe(device);
  if (!probe) {
    return undefined;
  }
  const config = device.config;
  const checkIntervalMs = config?.checkInterval;
  const checkTTSStatusAfter = config?.checkTTSStatusAfter;
  const checkAfterMs =
    typeof checkTTSStatusAfter === 'number' && Number.isFinite(checkTTSStatusAfter)
      ? Math.max(0, checkTTSStatusAfter * 1000)
      : undefined;
  const debug = !!config?.debug;

  return async (chunk, fallbackMs, index, playMs, remainingMs, signal) => {
    const result = await waitForTtsPlayback(probe, fallbackMs, {
      checkAfterMs,
      checkIntervalMs,
      hardMaxWaitMs: remainingMs,
      signal,
    });
    if (debug) {
      const reason = result.sawPlaying
        ? '检测到播放并等到结束'
        : result.source === 'estimate'
          ? '按估算等待'
          : '未检测到播放，按估算等待';
      console.debug(
        `🐛 ${label} TTS 第 ${index + 1} 块 ${chunk.length} 字：下发 ${playMs}ms，` +
          `等待 ${result.waitedMs}ms（${result.source}，${reason}${
            result.timedOut ? '，已到等待上限' : ''
          }）`,
      );
    }
    return result.waitedMs;
  };
}
