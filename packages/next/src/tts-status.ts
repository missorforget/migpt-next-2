import { sleep } from '@mi-gpt/utils';

import type { MiDeviceServices } from './service.js';

export interface TtsStatusProbe {
  source: 'mina' | 'miot';
  /** true = 正在播放；false = 已停止；undefined = 查询失败 / 设备不支持 */
  isPlaying: () => Promise<boolean | undefined>;
}

type TtsStatusDevice = Pick<MiDeviceServices, 'MiNA' | 'MiOT' | 'capability' | 'config'>;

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

  const playingCommand = capability?.playingCommand;
  if (playingCommand && MiOT) {
    const [siid, piid, playingValue] = playingCommand;
    return {
      source: 'miot',
      isPlaying: async () => {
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
  /** 开始查询播放状态前的等待时间（毫秒，默认 3000） */
  checkAfterMs?: number;
  /** 播放状态查询间隔（毫秒，默认 1000，最低 500） */
  checkIntervalMs?: number;
  /** 最长等待时间（毫秒，默认 fallbackMs + 12000） */
  maxWaitMs?: number;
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

/**
 * 等一块 TTS 真正播放结束
 *
 * 不能一下发完就按字数估：两台同型号音箱的实际语速、启动延迟和云端
 * 下发延迟都可能不同，一台估长了会停顿，一台估短了会重叠。这里在
 * 估算结束时间附近回读设备状态：
 *
 * 1. 先等 `checkAfterMs`，给 TTS 留出启动时间；
 * 2. 看到 `playing` 后，持续查询到状态变为停止；
 * 3. 查询不到 / 设备不支持时，退回按估算时长等待；
 * 4. 防止接口异常把音箱永久占住，最多等到 `maxWaitMs`。
 */
export async function waitForTtsPlayback(
  probe: TtsStatusProbe | undefined,
  fallbackMs: number,
  options: WaitForTtsPlaybackOptions = {},
): Promise<TtsPlaybackWaitResult> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const fallback = Math.max(0, fallbackMs);
  const startedAt = now();

  if (!probe) {
    if (fallback > 0) {
      await wait(fallback);
    }
    return { waitedMs: fallback, sawPlaying: false, source: 'estimate', timedOut: false };
  }

  const checkAfterMs = clamp(options.checkAfterMs ?? 3000, 0, fallback);
  const checkIntervalMs = clamp(options.checkIntervalMs ?? 1000, 500, 5000);
  const maxWaitMs = Math.max(fallback, options.maxWaitMs ?? fallback + 12000);
  await wait(checkAfterMs);

  let sawPlaying = false;
  let unknownCount = 0;
  while (true) {
    const elapsed = now() - startedAt;
    if (elapsed >= maxWaitMs) {
      return { waitedMs: elapsed, sawPlaying, source: probe.source, timedOut: true };
    }

    const playing = await probe.isPlaying();
    if (playing === true) {
      sawPlaying = true;
      unknownCount = 0;
    } else if (playing === false) {
      unknownCount = 0;
      // 只有「看到过 playing，再变成停止」才说明真的播放完了。
      // 一开始就是 idle 可能只是 TTS 还没启动，继续等到估算时间。
      if (sawPlaying) {
        return {
          waitedMs: now() - startedAt,
          sawPlaying,
          source: probe.source,
          timedOut: false,
        };
      }
      if (now() - startedAt >= fallback) {
        return {
          waitedMs: now() - startedAt,
          sawPlaying,
          source: probe.source,
          timedOut: false,
        };
      }
    } else {
      unknownCount++;
      // 连续查不到状态：设备多半不支持。没看到 playing 就等完估算时间；
      // 已经看到 playing 则再留 3 秒余量，避免状态接口抖动时截断尾音。
      if (unknownCount >= 3) {
        const target = sawPlaying ? fallback + 3000 : fallback;
        const remaining = target - (now() - startedAt);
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

    const remaining = maxWaitMs - (now() - startedAt);
    if (remaining <= 0) {
      return {
        waitedMs: now() - startedAt,
        sawPlaying,
        source: probe.source,
        timedOut: true,
      };
    }
    await wait(Math.min(checkIntervalMs, remaining));
  }
}

export type TtsChunkWaiter = (
  chunk: string,
  fallbackMs: number,
  index: number,
  playMs: number,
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

  return async (chunk, fallbackMs, index, playMs) => {
    const result = await waitForTtsPlayback(probe, fallbackMs, {
      checkAfterMs,
      checkIntervalMs,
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
