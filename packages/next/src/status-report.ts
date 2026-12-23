/**
 * 周期状态日志的节流策略与文案
 *
 * 以前每 5 分钟必打一条完整的 `📊`：稳态长跑（1190 分钟）下来一天几百行，
 * 全是「零 999、收到消息 N 条」，翻日志时真正的异常反而被淹掉。
 *
 * 现在分两档：
 * - **异常**（账号冷却中 / 近 5 分钟有 999）：每次检测到都打完整状态行，便于对照现场；
 * - **平稳**：每小时才打一条精简行（`📊 运行 20 小时 · 2 台 · 零异常 · 收到消息 N 条`），
 *   既把日志量压到一天 24 行，又保留「进程还活着」的凭证（完全没有日志时分不清稳了还是挂了）。
 */

/** 状态检测间隔（5 分钟） */
export const kStatusTickMs = 5 * 60_000;

/** 稳态下精简状态行的最小间隔（1 小时） */
export const kStatusQuietIntervalMs = 60 * 60_000;

/** 近 5 分钟 999 达到这个次数才算异常（偶发 1~2 次属正常限流，不单独打完整行） */
export const kStatusAbnormalThrottles = 3;

export interface StatusReportInput {
  /** 已运行分钟数 */
  minutes: number;
  /** 小米账号数量 */
  accountCount: number;
  /** 名义额度（次/分钟） */
  rate: number;
  /** 额度上限（次/分钟） */
  ceiling: number;
  /** 实测速率（次/分钟，拿不到时为 0） */
  measured: number;
  /** 每台轮询间隔文案 */
  intervalLabel: string;
  /** 音箱台数 */
  speakers: number;
  /** 账号冷却剩余毫秒数（0 表示未冷却） */
  coolingMs: number;
  /** 近 5 分钟 999 次数 */
  throttles: number;
  /** 是否自适应额度模式 */
  adaptive: boolean;
  /** 累计收到的消息条数 */
  msgCount: number;
  /** 正在回答的音箱数 */
  processingCount: number;
}

export type StatusReportDecision =
  | { kind: 'none' }
  | { kind: 'full'; text: string }
  | { kind: 'brief'; text: string };

/** 把运行时长格式化成「X 分钟 / X 小时 Y 分」，长跑时不再报「运行 1190 分钟」 */
export function formatRuntime(minutes: number): string {
  const total = Math.max(1, Math.round(minutes));
  if (total < 60) {
    return `${total} 分钟`;
  }
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  return mins === 0 ? `${hours} 小时` : `${hours} 小时 ${mins} 分`;
}

/** 是否存在需要立刻汇报的异常（冷却中 / 近 5 分钟 999 达到阈值） */
export function isStatusAbnormal(
  input: Pick<StatusReportInput, 'coolingMs' | 'throttles'>,
): boolean {
  return input.coolingMs > 0 || input.throttles >= kStatusAbnormalThrottles;
}

/** 完整状态行（异常时打印） */
export function formatStatusReport(input: StatusReportInput): string {
  const {
    minutes,
    accountCount,
    rate,
    ceiling,
    measured,
    intervalLabel,
    speakers,
    coolingMs,
    throttles,
    adaptive,
    msgCount,
    processingCount,
  } = input;
  const health =
    rate <= 0
      ? '未限速'
      : coolingMs > 0
        ? `账号冷却中，还有 ${Math.ceil(coolingMs / 1000)} 秒（期间不发请求）`
        : throttles > 0
          ? `近 5 分钟 999 共 ${throttles} 次（${adaptive ? '额度会自动适配' : '只跳过本轮，不降速'}）`
          : '近 5 分钟零 999';
  const accountLabel = accountCount > 1 ? `${accountCount} 个账号共 ` : '';
  const pacingOwner = accountCount > 1 ? '首个账号每台' : '每台';
  return (
    `📊 运行 ${formatRuntime(minutes)}` +
    ` · ${accountCount > 1 ? `${accountCount} 个账号独立额度 · ` : ''}额度 ${rate}/${ceiling} 次/分钟${measured > 0 ? `（实测 ${measured}）` : ''}` +
    ` · ${accountLabel}${Math.max(1, speakers)} 台，${pacingOwner} ${intervalLabel}轮询` +
    // 这里统计的是「拉到的消息条数」，包含被 callAIKeywords 跳过、被保留的小爱原生
    // 回答等没走 AI 的情况，所以叫「收到」而不是「已处理」（后者会让人以为都答过了）
    ` · ${health} · 收到消息 ${msgCount} 条` +
    `${processingCount > 0 ? ` · 正在回答 ${processingCount} 台` : ''}`
  );
}

/** 精简状态行（稳态时每小时一条） */
export function formatBriefStatusReport(
  input: Pick<StatusReportInput, 'minutes' | 'speakers' | 'msgCount'>,
): string {
  return `📊 运行 ${formatRuntime(input.minutes)} · ${Math.max(1, input.speakers)} 台 · 零异常 · 收到消息 ${input.msgCount} 条`;
}

/**
 * 决定这一次检测要不要打印、打印哪一档
 *
 * @param state.lastQuietAt 上一次打印（完整或精简）的时间戳
 * @param state.now 当前时间戳
 */
export function pickStatusReport(
  input: StatusReportInput,
  state: { lastQuietAt: number; now: number },
): StatusReportDecision {
  if (isStatusAbnormal(input)) {
    return { kind: 'full', text: formatStatusReport(input) };
  }
  if (state.now - state.lastQuietAt < kStatusQuietIntervalMs) {
    return { kind: 'none' };
  }
  return { kind: 'brief', text: formatBriefStatusReport(input) };
}
