/**
 * 小米接口失败日志（节流）
 *
 * 原实现只在 debug 模式打印，导致长期运行时「token 过期 / 设备离线」这类
 * 持续性故障完全没有日志，看起来就像「突然连不上但也不报错」。
 */
const kThrottleMs = 60 * 1000;

const lastLogAt = new Map<string, number>();

export function logMiRequestError(tag: string, path: string, res: any) {
  const key = `${tag}:${path}`;
  const now = Date.now();
  const last = lastLogAt.get(key) ?? 0;
  if (now - last < kThrottleMs) {
    return;
  }
  lastLogAt.set(key, now);

  const code = res?.code ?? res?.status ?? '未知';
  const message =
    res?.message ?? res?.statusText ?? (res?.isError ? '网络请求失败' : '未知错误');
  console.warn(`⚠️ ${tag} 请求失败（${path}）：${code} ${message}`);
}

/** 重置节流状态（测试用） */
export function resetMiRequestErrorLog() {
  lastLogAt.clear();
}
