/**
 * 脱敏工具
 *
 * debug 日志和请求失败日志以前会把整个配置 / headers 打出来，里面可能包含
 * 小米密码、passToken、serviceToken、OpenAI apiKey、Cookie 等。日志经常被贴到
 * issue / 群里排障，必须先脱敏。
 */

const kSensitiveKeys = new Set([
  'password',
  'pass',
  'passtoken',
  'servicetoken',
  'ssecurity',
  'authorization',
  'cookie',
  'setcookie',
  'apikey',
  'secret',
  'token',
]);

function isSensitiveKey(key: string) {
  const normalized = key.toLowerCase().replace(/[-_\s]/g, '');
  return (
    kSensitiveKeys.has(normalized) ||
    normalized.endsWith('token') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('password')
  );
}

/**
 * 脱敏字符串里的 `key=value` / `key: value` 形式
 *
 * 主要针对 `application/x-www-form-urlencoded` 的请求体和错误消息。
 */
export function redactSensitiveText(text: string | undefined): string | undefined {
  if (!text) {
    return text;
  }
  return text.replace(
    /\b(password|passToken|serviceToken|ssecurity|apiKey|api_key|authorization|cookie|set-cookie|token)(\s*[:=]\s*)([^&\s,;]+)/gi,
    (_match, key: string, separator: string) => `${key}${separator}***`,
  );
}

/**
 * 递归脱敏对象（返回新对象，不修改入参）
 */
export function redactSensitive<T>(value: T, depth = 0): T {
  if (depth > 8) {
    return '[深度过深]' as any;
  }
  if (typeof value === 'string') {
    return redactSensitiveText(value) as any;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, depth + 1)) as any;
  }
  const result: any = {};
  for (const [key, item] of Object.entries(value as any)) {
    if (isSensitiveKey(key)) {
      result[key] = '***';
    } else {
      result[key] = redactSensitive(item, depth + 1);
    }
  }
  return result;
}
