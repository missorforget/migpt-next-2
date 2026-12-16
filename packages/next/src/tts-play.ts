import { sleep } from '@mi-gpt/utils';

import { estimateTtsDurationMs, fitTtsChunksToBudget, splitTtsSentences } from './tts-text.js';

/**
 * 长文本逐句播报的总等待预算（毫秒）
 *
 * 不等待的话下一句会顶掉上一句，用户只听到最后一句；
 * 但也不能无上限地等，否则一段几千字的回答会把音箱占住十几分钟。
 */
export const kMaxTtsWaitMs = 60_000;

export interface PlayChunkedTtsOptions {
  /** 播放单个分块，返回 false 表示失败并停止后续播报 */
  playChunk: (chunk: string, index: number) => Promise<boolean>;
  /** 日志里用来标识是哪台音箱 */
  label?: string;
  /** 等待预算，默认 60 秒 */
  maxWaitMs?: number;
  /** 测试可注入的 sleep */
  wait?: (milliseconds: number) => Promise<void>;
  /** 取消信号：触发后停止等待并跳过后续分块（超时 / 停服） */
  signal?: AbortSignal;
  /**
   * 等待这一块真正播放完毕，返回实际等待的毫秒数
   *
   * 不传时按固定语速估算等待。传入状态回读后，慢的设备会多等、
   * 快的设备会少等，避免两台同型号音箱一台停顿、一台重叠。
   *
   * 第 5 个参数 `remainingMs` 是整段播报的剩余墙钟预算：状态回读本身
   * 可能比估算多等十几秒，调用方必须用它兜住总时长，否则多块叠加会越过
   * `kProcessTimeoutMs`。第 6 个参数 `signal` 用于在中止时立刻结束等待。
   */
  waitForChunk?: (
    chunk: string,
    fallbackMs: number,
    index: number,
    playMs: number,
    remainingMs?: number,
    signal?: AbortSignal,
  ) => Promise<number | undefined>;
}

/**
 * 可被中止的等待
 *
 * 运行时用真正的 setTimeout 并在中止时 clearTimeout，避免等待醒来后还留一个
 * 定时器拖住进程退出；测试注入 wait 时同时保留它的时钟推进。
 */
function waitAbortable(
  ms: number,
  signal: AbortSignal | undefined,
  customWait?: (milliseconds: number) => Promise<void>,
): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  if (!signal) {
    return (customWait ?? sleep)(ms);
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
}

/**
 * 把一段文字清洗、分块，并逐块播放
 *
 * 引擎默认回复与 `MiGPT.say()` 都走这里：一次性把整段交给音箱只会念开头，
 * 不等上一块念完就发下一块则会顶掉结尾或叠在一起。分块上限、启动延迟和
 * 等待预算统一维护，避免两条链路节奏不一致。
 */
export async function playChunkedTts(
  text: string,
  options: PlayChunkedTtsOptions,
): Promise<boolean> {
  const total = splitTtsSentences(text);
  if (!total.length) {
    if (text) {
      console.warn(`⚠️ ${options.label ?? '回答'}清洗后的播报内容为空，已跳过`);
    }
    return false;
  }

  const maxWaitMs = Math.max(0, options.maxWaitMs ?? kMaxTtsWaitMs);
  const plan = fitTtsChunksToBudget(total, maxWaitMs);
  if (plan.truncated) {
    console.warn(
      `⚠️ ${options.label ?? '回答'}太长（共 ${total.length} 句），只播报前 ${
        plan.chunks.length - 1
      } 句，省略 ${plan.omitted} 句（单次播报上限 ${Math.round(maxWaitMs / 1000)} 秒）`,
    );
  }

  const signal = options.signal;
  if (signal?.aborted) {
    return false;
  }
  const customWait = options.wait;
  const startedAt = Date.now();
  // 墙钟硬上限：`waitBudgetMs` 只按计划值扣，状态回读若每块都拖到 fallback+12s，
  // 多块叠加会远远越过 maxWaitMs。这里再记一个绝对截止时间，剩余不够就不再等。
  const deadlineAt = startedAt + maxWaitMs;
  let waitBudgetMs = maxWaitMs;
  for (const [index, chunk] of plan.chunks.entries()) {
    if (signal?.aborted) {
      return false;
    }
    const playStartedAt = Date.now();
    const ok = await options.playChunk(chunk, index);
    const playMs = Date.now() - playStartedAt;
    if (!ok || signal?.aborted) {
      return false;
    }
    const isLast = index === plan.chunks.length - 1;
    const remainingMs = deadlineAt - Date.now();
    if (!isLast && waitBudgetMs > 0 && remainingMs > 0 && !signal?.aborted) {
      // 等这句念完再发下一句；最后一句不等，让调用方尽早返回
      const waitMs = Math.min(waitBudgetMs, estimateTtsDurationMs(chunk), remainingMs);
      if (options.waitForChunk) {
        const actualMs = await options.waitForChunk(
          chunk,
          waitMs,
          index,
          playMs,
          remainingMs,
          signal,
        );
        const usedMs =
          typeof actualMs === 'number' && Number.isFinite(actualMs)
            ? Math.max(0, actualMs)
            : waitMs;
        // 只用「计划等待」扣预算：状态回读发现设备语速慢、比估算多等了 5 秒，
        // 不能因此把后面分块的预算吃光——那会让剩余分块重新变成无等待连发。
        waitBudgetMs = Math.max(0, waitBudgetMs - Math.min(waitMs, usedMs));
      } else {
        waitBudgetMs -= waitMs;
        await waitAbortable(waitMs, signal, customWait);
      }
    }
  }
  return true;
}
