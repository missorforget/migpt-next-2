/**
 * 给所有日志加时间戳
 *
 * 常驻服务排障时最缺的就是「这条日志是什么时候的」：`docker logs` 不加 `-t`
 * 就只有内容，配合 `🔥 现在几点了` 这种业务日志根本对不上时间。
 *
 * 这里直接包一层 `console`，所以引擎、业务配置、小米请求的日志全都会带上，
 * 不需要每个调用点自己写。
 *
 * 配置（config.js 优先，环境变量保留兼容）：
 * - `logTime: false` / `MIGPT_LOG_TIME=off`：关闭时间戳（默认开启）
 * - `logTz: 'Asia/Shanghai'` / `MIGPT_LOG_TZ`：指定时区，都没有时读 `TZ`，
 *   最后按北京时间（容器默认是 UTC，不指定会出现「日志时间比本地慢 8 小时」的错觉）
 */

/** 这个包不依赖 node 类型（构建时不带 @types/node），所以环境变量从全局对象上取 */
const env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {};

/** 值转文本：字符串原样，Error 带调用栈，对象尽量展开成 JSON */
function stringify(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  if (value === null || typeof value !== 'object') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 拼接参数
 *
 * 只做 `%s/%d/%i/%f/%j/%o/%c/%%` 这几个常见占位符的替换，
 * 避免为了 `util.format` 引入 node 依赖（utils 包刻意保持与运行时无关）。
 */
function formatArgs(args: unknown[]): string {
  const [first, ...rest] = args;
  if (typeof first !== 'string') {
    return args.map(stringify).join(' ');
  }
  let index = 0;
  const text = first.replace(/%[sdifjoOc%]/g, (token) => {
    if (token === '%%') {
      return '%';
    }
    if (index >= rest.length) {
      return token;
    }
    const arg = rest[index++];
    switch (token) {
      case '%d':
      case '%i':
        return String(Math.trunc(Number(arg)));
      case '%f':
        return String(Number(arg));
      case '%c':
        return '';
      default:
        return stringify(arg);
    }
  });
  return [text, ...rest.slice(index).map(stringify)].join(' ');
}

/** 默认时区：容器里通常没有配置 TZ，按国内使用场景兜底 */
const kDefaultTimeZone = 'Asia/Shanghai';

/** 会被打上时间戳的方法 */
const kLevels = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;

/** 首参里带格式化占位符时，不能简单在前面插一个字符串 */
const kFormatSpecifier = /%[sdifoOcC%]/;

let installed = false;

/** config.js 注入的时区（installLogTimestamp 时写入，logTimestamp 复用） */
let activeTimeZone = '';

function two(value: number) {
  return String(value).padStart(2, '0');
}

/** 本地时间（没指定时区时使用） */
function localStamp() {
  const now = new Date();
  return `${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}:${two(
    now.getMinutes(),
  )}:${two(now.getSeconds())}`;
}

/** 指定时区的时间戳（用 Intl，不依赖容器里的 tzdata） */
function zonedStamp(timeZone: string) {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    // 时区名写错时不至于让服务起不来，退回本地时间
    console.warn(`⚠️ 无法识别的时区 ${timeZone}，日志时间戳改用容器本地时间`);
    return undefined;
  }
  return () => {
    const parts = formatter.formatToParts(new Date());
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
    // 个别环境会把 0 点格式化成 24
    const hour = get('hour') === '24' ? '00' : get('hour');
    return `${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`;
  };
}

/**
 * 安装时间戳前缀（可重复调用，只会生效一次）
 *
 * @param options 来自 config.js 的 `logTime` / `logTz`；不传则读环境变量
 */
export function installLogTimestamp(options?: { enabled?: boolean; timeZone?: string }) {
  if (installed) {
    return;
  }
  installed = true;

  const mode = (env.MIGPT_LOG_TIME ?? '').trim().toLowerCase();
  const envOff = ['0', 'off', 'false', 'no'].includes(mode);
  // config.js 优先（写了 logTime 就按它），没写才看环境变量
  const enabled = options?.enabled === undefined ? !envOff : options.enabled !== false;
  if (!enabled) {
    return;
  }

  const timeZone =
    options?.timeZone?.trim() ||
    (env.MIGPT_LOG_TZ ?? '').trim() ||
    (env.TZ ?? '').trim() ||
    kDefaultTimeZone;
  activeTimeZone = timeZone;
  const stamp = zonedStamp(timeZone) ?? localStamp;
  const prefix = () => `[${stamp()}]`;

  for (const level of kLevels) {
    const original = console[level];
    if (typeof original !== 'function') {
      continue;
    }
    const bound = original.bind(console);
    console[level] = ((...args: unknown[]) => {
      const head = prefix();
      const first = args[0];
      // 首参是普通文本时保留其余参数的原有渲染（对象可展开、Error 带调用栈），
      // 否则整体格式化，避免把 %s 之类的占位符打乱。
      if (typeof first === 'string' && !kFormatSpecifier.test(first)) {
        bound(head, ...args);
        return;
      }
      bound(head, formatArgs(args));
    }) as typeof console.log;
  }
}

/** 当前时间戳格式（排障/测试用；未安装时也会返回一个值） */
export function logTimestamp() {
  const timeZone = activeTimeZone || (env.MIGPT_LOG_TZ ?? env.TZ ?? '').trim() || kDefaultTimeZone;
  return zonedStamp(timeZone)?.() ?? localStamp();
}
