/**
 * 小米接口失败日志（节流）
 *
 * 原实现只在 debug 模式打印，导致长期运行时「token 过期 / 设备离线」这类
 * 持续性故障完全没有日志，看起来就像「突然连不上但也不报错」。
 */
const kThrottleMs = 60 * 1000;

/**
 * 限流类错误（999 / 429）的日志间隔
 *
 * 这类错误是「持续性」的：账号被风控后每次请求都 999，一分钟一条依然会刷屏，
 * 所以单独放宽到 5 分钟一条；它只是排查证据，不代表新问题。
 */
const kThrottleErrorLogMs = 5 * 60 * 1000;

const lastLogAt = new Map<string, number>();

/** 常见错误码的人话解释（跟在错误码后面一起打印） */
const kCodeHints: Record<number, string> = {
  401: '登录凭证失效，需要重新登录',
  10081: '登录凭证失效，需要重新登录',
  429: '请求过于频繁，被限流',
  999: '小米接口限流，或该设备不支持对话记录接口',
  70016: 'passToken 已失效，请重新获取',
};

export function logMiRequestError(tag: string, path: string, res: any, context?: string) {
  const rawCode = Number(res?.code ?? res?.status);
  const window = rawCode === 999 || rawCode === 429 ? kThrottleErrorLogMs : kThrottleMs;
  const key = `${tag}:${path}:${context ?? ''}`;
  const now = Date.now();
  const last = lastLogAt.get(key) ?? 0;
  if (now - last < window) {
    return;
  }
  lastLogAt.set(key, now);

  const code = res?.code ?? res?.status ?? '未知';
  const message = res?.message ?? res?.statusText ?? (res?.isError ? '网络请求失败' : '未知错误');
  const hint = kCodeHints[code as number];
  const suffix = [context, hint].filter(Boolean).join(' · ');

  console.warn(`⚠️ ${tag} 请求失败（${path}）：${code} ${message}${suffix ? `（${suffix}）` : ''}`);
}

/** 重置节流状态（测试用） */
export function resetMiRequestErrorLog() {
  lastLogAt.clear();
}

/**
 * 网络层错误日志（单独一个前缀）
 *
 * `ECONNRESET socket hang up` 和小米的 999 是两件完全不同的事：前者是连接被服务端
 * 关掉（keep-alive 复用了死连接），重发一次就好，跟「账号被限流」无关。
 * 如果混在 `⚠️ 请求失败` 里，会让人以为额度又要往下掉，所以这里单独用 🔌 打一行。
 */
export function logMiNetworkError(tag: string, path: string, res: any, context?: string) {
  const key = `net:${tag}:${path}:${context ?? ''}`;
  const now = Date.now();
  const last = lastLogAt.get(key) ?? 0;
  if (now - last < kThrottleMs) {
    return;
  }
  lastLogAt.set(key, now);
  const code = res?.code ?? '网络错误';
  const message = res?.message ?? '';
  const suffix = context
    ? `（${context}·已自动重试一次，不会降额）`
    : '（已自动重试一次，不会降额）';
  console.warn(`🔌 ${tag} 网络中断（${path}）：${code} ${message}${suffix}`);
}
