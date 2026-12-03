#!/usr/bin/env node
/**
 * config.js 体检脚本（纯本地检查，不联网、不登录）
 *
 * 用法（项目根目录）：
 *   node tools/check-config.mjs
 *   pnpm check
 *
 * 检查的都是「代码跑起来才会暴露」的配置坑：
 * 占位符没替换、userId 写成手机号、did 重复、心跳过快、
 * callAIKeywords 写空、代理配置把小米请求带出国、.mi.json 不持久化……
 *
 * 它不会打印密码 / passToken / apiKey，只报告「是否填写、格式是否合理」。
 */
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const problems = [];
const warnings = [];
const okays = [];

const fail = (msg, hint) => problems.push({ msg, hint });
const warn = (msg, hint) => warnings.push({ msg, hint });
const okay = (msg) => okays.push(msg);

const PLACEHOLDER = /xxxx|xxx$|^你的|^填写|apikeyxxxx|ep-2026.*xxx/i;

function isPlaceholder(value) {
  return typeof value === 'string' && PLACEHOLDER.test(value);
}

/**
 * 把配置值打印成人看得懂的样子
 *
 * `JSON.stringify(NaN)` 是 `"null"`，直接塞进提示里会变成
 * 「heartbeat 不是有效数字：null」——用户看到的明明是 NaN，反而更迷糊。
 */
function showValue(value) {
  if (typeof value === 'number' && Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** 与 service.ts 一致的账号提取逻辑 */
function sharedAccount(config) {
  const nested = config.account ?? {};
  if (nested.passToken || (nested.userId && nested.password)) return nested;
  if (config.passToken || (config.userId && config.password)) {
    return { userId: config.userId, password: config.password, passToken: config.passToken };
  }
  return {};
}

function speakers(config) {
  const raw = config.speakers ?? config.speaker;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter(Boolean);
}

/** 与 service.ts 一致：did 归一化后去重 */
function didKey(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[:\-\s]/g, '');
}

async function main() {
  console.log('=== config.js 体检 ===\n');

  const configPath = resolve(root, 'config.js');
  if (!existsSync(configPath)) {
    console.error(`❌ 找不到配置文件：${configPath}`);
    process.exit(1);
  }

  let config;
  try {
    process.removeAllListeners('warning');
    const mod = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`);
    config = mod.default ?? mod;
  } catch (error) {
    console.error('❌ config.js 语法错误，无法加载：');
    console.error(error);
    process.exit(1);
  }
  console.log(`配置文件：${configPath}\n`);

  // 单项检查抛异常时不能把整份报告丢掉：以前 `storeDir: true` 会让脚本在
  // 「登录缓存」那一段直接 `dir.trim is not a function`，用户只看到一行
  // 「体检脚本执行失败」，前面已经查出来的问题（占位符没改等）全部消失。
  try {
    // ---------- 账号 ----------
    const account = sharedAccount(config);
    const speakersList = speakers(config);

    if (!account.passToken && !(account.userId && account.password)) {
      fail(
        '没有可用的小米账号（account.userId + password，或 account.passToken）',
        '多音箱共用账号时，在顶层 account 里写一次即可',
      );
    } else {
      okay('小米账号已配置');
    }

    if (account.userId) {
      const uid = String(account.userId).trim();
      if (isPlaceholder(uid)) {
        fail('account.userId 还是占位符（xiaomizhanghaoidxxxx）', '替换成你自己的小米 ID');
      } else if (!/^\d{5,15}$/.test(uid)) {
        fail(
          `account.userId 不是纯数字：${uid.slice(0, 3)}***`,
          '小米 ID 是「个人信息」里的数字串，不是手机号 / 邮箱',
        );
      } else {
        okay('userId 格式正常（纯数字）');
      }
    }

    if (account.password && isPlaceholder(account.password)) {
      fail('account.password 还是占位符', '替换成真实密码，或改用 passToken');
    }
    if (account.passToken && isPlaceholder(account.passToken)) {
      fail('account.passToken 还是占位符', '替换成真实 passToken');
    }

    // ---------- 音箱 ----------
    if (speakersList.length === 0) {
      fail('没有任何音箱配置（speaker / speakers 都为空）', '至少写一台 { did }');
    } else {
      okay(`共 ${speakersList.length} 台音箱`);
    }

    const seen = new Map();
    for (const [index, item] of speakersList.entries()) {
      const label = item.did ? String(item.did) : `第 ${index + 1} 台`;
      if (!item.did) {
        fail(`${label} 缺少 did`, '填米家设备名 / miotDID / mac 任选其一');
        continue;
      }
      if (isPlaceholder(item.did)) {
        fail(`${label} 的 did 还是示例值（小爱音箱Play 之类）`, '改成你米家里的真实设备名');
      }

      const key = didKey(item.did);
      if (seen.has(key)) {
        fail(
          `${label} 与「${seen.get(key)}」的 did 相同`,
          '两台音箱必须能唯一区分，建议填各自 miotDID',
        );
      } else {
        seen.set(key, label);
      }

      // 半套账号
      const hasUid = !!item.userId;
      const hasPwd = !!item.password;
      if (hasUid !== hasPwd && !item.passToken) {
        fail(
          `${label} 的账号只填了一半（${hasUid ? '有 userId 没 password' : '有 password 没 userId'}）`,
          '要么成对填写，要么留空继承顶层 account',
        );
      }

      if (item.heartbeat !== undefined && !Number.isFinite(Number(item.heartbeat))) {
        // NaN 能通过 typeof === 'number'，而运行时 sleep(NaN) 会被当成 0ms，
        // 变成不带间隔地猛打接口——几分钟就能把账号打成 999
        fail(
          `${label} 的 heartbeat 不是有效数字：${showValue(item.heartbeat)}`,
          '写毫秒数（例如 1500），建议干脆不填，让程序按台数自动放缓',
        );
      } else if (typeof item.heartbeat === 'number') {
        if (item.heartbeat < 500) {
          fail(
            `${label} 的 heartbeat=${item.heartbeat} 过小（最低 500）`,
            '建议不填，让程序按台数自动放缓',
          );
        } else if (item.heartbeat < 800 && speakersList.length > 1) {
          warn(
            `${label} 的 heartbeat=${item.heartbeat} 偏小（${speakersList.length} 台共用一个账号）`,
            '多台时账号总请求量是叠加的，建议不填（默认 3 台 1800ms）或 ≥1500',
          );
        }
      }
    }

    // ---------- 型号 ----------
    // 源码目录用 packages/next/dist（不依赖软链）；Docker 镜像里没有 packages 目录，
    // 退回按包名 `@mi-gpt/next/model` 解析。取不到就跳过这项检查，不影响其它结论。
    let modelTable;
    const localModel = resolve(root, 'packages/next/dist/model.js');
    try {
      modelTable = existsSync(localModel)
        ? await import(`${pathToFileURL(localModel).href}?t=${Date.now()}`)
        : await import('@mi-gpt/next/model');
    } catch {
      modelTable = undefined;
    }
    for (const item of speakersList) {
      if (!item.model) continue;
      const parsed = modelTable?.parseSpeakerModel?.(item.model) ?? item.model.toUpperCase();
      const known = !!modelTable?.kSpeakerCapabilities?.[parsed];
      if (known) {
        okay(`型号 ${item.model} 已识别为 ${parsed}`);
      } else {
        warn(
          `型号 ${item.model} 不在内置对照表里（按 TTS [5,3] / 唤醒 [5,4] 兜底）`,
          '若播报有异常，手动补 ttsCommand / wakeUpCommand',
        );
      }
    }

    // ---------- 回复行为 ----------
    const keywords = config.callAIKeywords;
    if (typeof keywords === 'string') {
      // 写成 '请' 而不是 ['请'] 时，`.some` 会在**每条消息**上抛异常，
      // 日志里只有 🔥 和 ❌，完全看不出是这一项写错了（运行时会自动修正，但别依赖它）
      fail(
        `callAIKeywords 写成了字符串 ${showValue(keywords)}`,
        "要写成数组：全部触发用 [''], 只答特定开头用 ['请', '你']",
      );
    } else if (Array.isArray(keywords)) {
      if (keywords.length === 0) {
        fail(
          'callAIKeywords 是空数组 []',
          "空数组 = 任何消息都不触发 AI（不是「不限制」）；想让所有问题都回答，写 ['']",
        );
      } else if (keywords.some((keyword) => typeof keyword !== 'string')) {
        fail(
          'callAIKeywords 里有非字符串的项',
          "只放字符串，例如 ['请', '你']；数字/对象会让匹配直接失败",
        );
      } else if (keywords.includes('')) {
        okay('callAIKeywords 含空串（所有消息都会触发 AI）');
      } else {
        // 现场踩过：配了 ['请','你'] 之后喊「现在几点啦」直接被 💤 跳过，
        // 人以为是服务卡了。这里把「只答这些开头」的条件明说出来。
        warn(
          `callAIKeywords 只回答以这些词开头的消息：${keywords.map((k) => `「${k}」`).join(' / ')}`,
          "中文口语很难刚好以某个词开头（「现在几点啦」就不匹配）；想全部触发改成 ['']",
        );
      }
    }
    if (typeof config.onMessage !== 'function') {
      warn('没有配置 onMessage', '默认回复链路仍可用；自定义播报需要自己实现');
    }
    if (config.llmConcurrency !== undefined && !Number.isFinite(Number(config.llmConcurrency))) {
      // 以前只判断 `< 1`，写成 'auto' 时 Number(...) 是 NaN，`NaN < 1` 为 false，
      // 于是静默通过——运行时所有 AI 请求会排进一个永不释放的队列，每台音箱都哑掉
      fail(
        `llmConcurrency 不是有效数字：${showValue(config.llmConcurrency)}`,
        '填整数，一般用 2；同时进行的 AI 请求太多会被上游限流',
      );
    } else if (config.llmConcurrency !== undefined && Number(config.llmConcurrency) < 1) {
      fail('llmConcurrency < 1', '至少设为 1');
    }
    if (
      config.storeDir !== undefined &&
      config.storeDir !== '' &&
      typeof config.storeDir !== 'string'
    ) {
      // 运行时会忽略非字符串（否则 dir.trim 直接抛、服务起不来），但目录就没生效
      fail(
        `storeDir 不是字符串：${showValue(config.storeDir)}`,
        '填服务器上的绝对路径，例如 /app/data；不落盘可以不写',
      );
    }

    // ---------- 大模型 ----------
    const openai = config.openai ?? {};
    if (isPlaceholder(openai.apiKey) || !openai.apiKey) {
      fail('openai.apiKey 没填或还是占位符', '填你的模型服务密钥');
    }
    if (isPlaceholder(openai.model) || !openai.model) {
      fail('openai.model 没填或还是占位符', '火山引擎填 ep- 开头的接入点 ID');
    }
    if (typeof openai.baseURL === 'string' && openai.baseURL.endsWith('/')) {
      warn('openai.baseURL 以 / 结尾', '不要以 / 结尾，也不要带 /chat/completions');
    }

    // ---------- 轮询 / 额度 ----------
    // 和运行时一致：config.js 写了就以它为准，没写才看环境变量
    const maxRate = Number(config.maxRate ?? process.env.MIGPT_MAX_RATE ?? 60);
    const count = Math.max(1, speakersList.length);
    // 每台真实间隔的*下限*就是心跳（默认 1000 + (台数-1)×400，上限 2000）
    const heartbeatOf = (item) => {
      const value = Number(item?.heartbeat);
      // 非有限值必须退回默认：NaN 会让下面的 ceiling 变成 NaN，
      // 于是「额度 vs 天花板」的比较全部静默失效，体检看着通过其实没算
      if (Number.isFinite(value) && value >= 500) return value;
      return Math.min(2000, 1000 + (count - 1) * 400);
    };
    // 心跳决定的账号级天花板：调再大也超不过它，超了只是把额度闸门打开
    const ceiling = Math.round(
      speakersList.reduce((sum, item) => sum + 60_000 / heartbeatOf(item), 0),
    );
    if (!Number.isFinite(maxRate) || maxRate <= 0) {
      fail('maxRate 不是有效数字', '填 1~600 的整数，例如 300');
    } else if (maxRate > ceiling) {
      warn(
        `maxRate = ${maxRate} 次/分钟，高于 ${count} 台心跳能跑出的 ${ceiling} 次/分钟`,
        `额度闸门等于开到最大，实际仍是 ≈${ceiling} 次/分钟（心跳是下限）；这是允许的，只是别指望更快，也别指望它帮你压住 999`,
      );
    } else {
      const sec = ((60 / maxRate) * count).toFixed(1);
      okay(
        `账号额度 ${maxRate} 次/分钟（${count} 台约每台 ${sec} 秒一轮，` +
          `心跳下限 ${((60 / ceiling) * count).toFixed(1)} 秒/台）`,
      );
    }

    // ---------- 网络 / 代理 ----------
    const proxyKeys = [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ];
    const envProxyKey = proxyKeys.find((key) => process.env[key]);
    // 和运行时一致：config.js 优先，环境变量兜底
    const rawProxy = config.miProxy ?? process.env.MIGPT_MI_PROXY?.trim();
    const miProxy = rawProxy === true ? '1' : rawProxy === false ? '0' : String(rawProxy ?? '');

    if (envProxyKey && !miProxy) {
      okay(`检测到 ${envProxyKey}：小米接口默认直连（只影响 AI 请求），可避免异地登录风控`);
    }
    if (miProxy && miProxy !== '0' && miProxy !== 'false') {
      warn(
        `小米接口正在走代理（miProxy=${miProxy}）`,
        '若代理出口 IP 与账号常在地不一致，小米可能判定异地登录并返回 999',
      );
    }
    if (openai.enableProxy && !envProxyKey) {
      warn(
        'openai.enableProxy = true，但环境里没有任何代理变量',
        '国内直连 OpenAI 会失败；用国内模型（火山/DeepSeek）时建议关掉',
      );
    }

    // ---------- 登录缓存 ----------
    // 只认字符串：`storeDir: true` 会让 `.trim()` 抛异常，把整份报告带崩
    const configuredStoreDir = typeof config.storeDir === 'string' ? config.storeDir.trim() : '';
    const storeDir = (configuredStoreDir || process.env.MIGPT_STORE_DIR?.trim() || '').trim();
    const storePath = storeDir ? join(storeDir, '.mi.json') : resolve(root, '.mi.json');
    if (existsSync(storePath)) {
      try {
        const store = JSON.parse(await readFile(storePath, 'utf8'));
        const cachedUid = store.mina?.userId ?? store.miot?.userId;
        if (cachedUid && account.userId && String(cachedUid) !== String(account.userId)) {
          warn(
            `.mi.json 里缓存的是另一个账号（${cachedUid}）`,
            '多账号切换后建议删掉该文件再启动，否则可能用到旧凭证',
          );
        } else {
          okay(`检测到登录缓存 ${storePath}（deviceId 可复用，重启不算新设备登录）`);
        }
      } catch {
        warn('.mi.json 存在但无法解析', '删掉它重新启动即可');
      }
    } else {
      warn(
        `没有登录缓存：${storePath}`,
        '每次启动都会重新登录并生成新的 deviceId，多台音箱反复重启容易被判异常；' +
          '容器里请挂数据卷并在 config.js 里写 storeDir（见 README）',
      );
    }

    // ---------- 运行实例 ----------
    try {
      const entries = await readdir(root);
      const extraConfigs = entries.filter(
        (name) => /^config.*\.js$/.test(name) && name !== 'config.js',
      );
      if (extraConfigs.length > 0) {
        warn(`目录下还有其它配置：${extraConfigs.join(', ')}`, '确认容器挂载的是你要跑的那份');
      }
    } catch {
      /* ignore */
    }
  } catch (error) {
    // 走到这里说明某一项检查本身有缺陷（或配置类型诡异到没法解析）。
    // 仍然把已收集的结果打印出来，并明确告诉用户「是哪一项没查完」。
    problems.push({
      msg: `有一项检查中途出错，后面的结果可能不完整：${error instanceof Error ? error.message : error}`,
      hint: '先看上面的 ❌ / ⚠️；如果只剩这一条，请把 config.js 里非字符串/非数字的字段改回正常类型',
    });
  }

  // ---------- 输出 ----------
  console.log('\n--- 检查结果 ---');
  for (const item of okays) {
    console.log(`✅ ${item}`);
  }
  for (const item of warnings) {
    console.log(`⚠️ ${item.msg}`);
    if (item.hint) console.log(`   ↳ ${item.hint}`);
  }
  for (const item of problems) {
    console.log(`❌ ${item.msg}`);
    if (item.hint) console.log(`   ↳ ${item.hint}`);
  }

  console.log(
    `\n合计：${okays.length} 项正常，${warnings.length} 项建议，${problems.length} 项必须修复`,
  );
  if (problems.length > 0) {
    console.log('请先修复 ❌ 项，再启动服务。');
    process.exit(1);
  }
  console.log('配置检查通过，可以启动服务。');
}

main().catch((error) => {
  console.error('❌ 体检脚本执行失败：', error);
  process.exit(1);
});
