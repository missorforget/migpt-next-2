import { sleep } from '@mi-gpt/utils';

/**
 * 按账号串行化 + 最小间隔的请求闸门
 *
 * 多台音箱共用一个小米账号时，各自的轮询循环是并发的：
 * 3 台 × 1 秒心跳，加上「等待小爱原生回答」时的短间隔轮询，很容易在同一瞬间
 * 打出多个 `getConversations` 请求，被小米判定成刷接口（返回 code 999）。
 *
 * 这里做两件事：
 * 1. 同一个账号的对话记录请求**串行**执行，不再并发；
 * 2. 两次请求之间至少间隔 `kMinGapMs`，把瞬时压力摊平。
 */
const kMinGapMs = 250;

interface GateState {
  /** 上一次请求结束的时间 */
  lastAt: number;
  /** 队列尾（保证串行） */
  tail: Promise<unknown>;
}

const gates = new Map<string, GateState>();

function getGate(key: string): GateState {
  let gate = gates.get(key);
  if (!gate) {
    gate = { lastAt: 0, tail: Promise.resolve() };
    gates.set(key, gate);
  }
  return gate;
}

/**
 * 在指定账号的闸门里执行任务（自动排队 + 限速）
 */
export function runWithGate<T>(key: string, task: () => Promise<T>): Promise<T> {
  const gate = getGate(key);
  const run = gate.tail.then(async () => {
    const wait = gate.lastAt + kMinGapMs - Date.now();
    if (wait > 0) {
      await sleep(wait);
    }
    try {
      return await task();
    } finally {
      gate.lastAt = Date.now();
    }
  });
  // 队列尾部吞掉异常，避免一次失败把后续请求全卡死
  gate.tail = run.catch(() => undefined);
  return run as Promise<T>;
}

/** 重置闸门状态（测试用） */
export function resetGates() {
  gates.clear();
}
