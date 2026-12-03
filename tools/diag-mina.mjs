#!/usr/bin/env node
/**
 * 小爱音箱「收不到消息 / 一直 999」排障脚本
 *
 * 用法（在项目根目录执行）：
 *   node tools/diag-mina.mjs
 *   node tools/diag-mina.mjs --rounds 3     # 每台连续请求 3 次，看是不是偶发
 *
 * 它会做四件事，输出可以直接拿去判断问题出在哪一层：
 *   1. 用 config.js 里的账号重新登录（不复用 .mi.json 的旧 token）；
 *   2. 打印账号下的音箱列表（name / deviceID / hardware），确认 did 到底有没有匹配上；
 *   3. 对每台音箱真实请求一次「对话记录接口」，打印原始 code / message / 记录条数；
 *   4. 给出结论：接口正常 / 账号级限流 / 某台设备不支持。
 *
 * 不会打印 serviceToken、密码等敏感信息。
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = Number(process.argv[index + 1]);
  return Number.isFinite(value) ? value : fallback;
}

const rounds = Math.max(1, arg('rounds', 2));

async function loadConfig() {
  const file = pathToFileURL(resolve(root, 'config.js')).href;
  // config.js 是 ESM 但项目根 package.json 没写 type: module，
  // Node 会打一条 MODULE_TYPELESS_PACKAGE_JSON 警告，排障输出里没必要出现
  process.removeAllListeners('warning');
  const mod = await import(`${file}?t=${Date.now()}`);
  return mod.default ?? mod;
}

/**
 * 加载 @mi-gpt/miot
 *
 * - 源码目录：直接用 packages/miot/dist（不依赖 node_modules 的软链）
 * - Docker 镜像（Dockerfile.local）：镜像里没有 packages 目录，退回按包名解析
 */
async function loadMiot() {
  const local = resolve(root, 'packages/miot/dist/index.js');
  if (existsSync(local)) {
    return import(pathToFileURL(local).href);
  }
  return import('@mi-gpt/miot');
}

function normalizeSpeakers(config) {
  const raw = config.speakers ?? config.speaker;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((e) => e?.did);
}

function maskToken(token) {
  if (!token) return '(无)';
  return `长度 ${String(token).length}，结尾 …${String(token).slice(-4)}`;
}

async function main() {
  console.log('=== MiGPT-Next 对话记录接口排障 ===\n');

  const config = await loadConfig();
  const speakers = normalizeSpeakers(config);
  const account = {
    userId: config.account?.userId ?? config.userId,
    password: config.account?.password ?? config.password,
    passToken: config.account?.passToken ?? config.passToken,
  };

  console.log(`配置文件：${resolve(root, 'config.js')}`);
  console.log(`账号 userId：${account.userId ?? '(未配置)'}`);
  console.log(`音箱数量：${speakers.length}`);
  console.log(
    `登录方式：${account.passToken ? 'passToken' : account.password ? '密码' : '(未配置)'}`,
  );

  // 本地缓存的凭证：只打印是否命中当前账号，不打印 token
  try {
    const store = JSON.parse(await readFile(resolve(root, '.mi.json'), 'utf8'));
    console.log(
      `本地缓存 .mi.json：mina.userId=${store.mina?.userId ?? '(无)'}，serviceToken ${maskToken(
        store.mina?.serviceToken,
      )}`,
    );
  } catch {
    console.log('本地缓存 .mi.json：(不存在，本次会全量登录)');
  }

  if (speakers.length === 0) {
    console.error('\n❌ config.js 里没有找到任何 speaker（需要至少一个 { did }）');
    process.exit(1);
  }

  const { getMiNA } = await loadMiot();

  /** @type {{did: string, ok: boolean, code: any, message: string}[]} */
  const results = [];
  let printedDevices = false;

  for (const speaker of speakers) {
    const did = speaker.did;
    console.log(`\n--- 音箱 ${did} ---`);

    const svc = await getMiNA({
      did,
      userId: speaker.userId ?? account.userId,
      password: speaker.password ?? account.password,
      passToken: speaker.passToken ?? account.passToken,
      timeout: 10_000,
      relogin: true,
    });

    if (!svc) {
      console.log('❌ 登录 / 匹配设备失败：账号密码或 passToken 有问题，或 did 匹配不到设备');
      results.push({ did, ok: false, code: 'login', message: '登录失败' });
      continue;
    }

    const device = svc.account?.device;
    console.log(
      `   匹配到设备：${device?.name ?? '(未匹配)'} | hardware=${device?.hardware ?? '?'} | deviceId=${
        device?.deviceId ?? '(无)'
      }`,
    );

    if (!printedDevices) {
      printedDevices = true;
      try {
        const devices = await svc.listDevices();
        console.log(`   账号下的音箱（${devices.length} 台）：`);
        for (const d of devices) {
          console.log(
            `     · ${d.name ?? '?'} | deviceID=${d.deviceID ?? '?'} | hardware=${
              d.hardware ?? '?'
            } | miotDID=${d.miotDID ?? '?'}`,
          );
        }
      } catch (error) {
        console.log(`   （获取设备列表失败：${error?.message ?? error}）`);
      }
    }

    for (let i = 1; i <= rounds; i++) {
      const res = await svc.requestConversations({ limit: 1 });
      const code = res?.code ?? res?.status ?? '网络失败';
      const message = res?.message ?? res?.statusText ?? '';
      let count = '-';
      try {
        count = String(JSON.parse(res?.data ?? '{}')?.records?.length ?? '-');
      } catch {
        /* ignore */
      }
      const flag = code === 0 ? '✅' : '❌';
      console.log(
        `   ${flag} 第 ${i} 次：code=${code} message=${message || '(空)'} 记录条数=${count}`,
      );
      results.push({ did, ok: code === 0, code, message });
      if (i < rounds) await sleep(1500);
    }
  }

  console.log('\n=== 结论 ===');
  const okCount = results.filter((r) => r.ok).length;
  const bad = results.filter((r) => !r.ok);
  const badDids = [...new Set(bad.map((r) => r.did))];

  if (results.length === 0) {
    console.log('❌ 没有任何请求成功执行，请先修好上面的登录问题。');
    return;
  }
  if (okCount === results.length) {
    console.log('✅ 接口全部正常。如果服务里仍然收不到消息，问题在轮询节奏或 did 路由，不在账号。');
    return;
  }
  if (bad.every((r) => r.code === 'login')) {
    console.log('❌ 登录 / 设备匹配失败，还没走到接口这一步：');
    console.log('   · 检查 config.js 里的 userId + password（或 passToken）是否正确；');
    console.log('   · 检查 did 是否与小米账号下的音箱名称 / deviceID 完全一致；');
    console.log('   · 需要验证码时请改用 passToken 登录。');
    return;
  }
  if (okCount > 0) {
    console.log('⚠️ 同一账号/设备「有时成功、有时 999」→ 间歇性限流（速率问题，不是封号）：');
    console.log('   · 接口本身可用，只是请求密度超过了账号当前额度；');
    console.log(
      '   · 新版会按 AIMD 自动降速适配（日志里看 `🩺 账号请求预算下调到 N 次/分钟`），不用手改 heartbeat；',
    );
    console.log('   · 想更快稳定：减少同时轮询的音箱数量，或把 idleHeartbeat 设成 4000~6000。');
    return;
  }
  if (badDids.length === speakers.length) {
    console.log('❌ 所有音箱都失败 → 账号级问题，不是某台设备不支持：');
    console.log(
      '   · 全部 code=999：账号被小米风控（近期请求过于频繁），或 micoapi 的 serviceToken 已失效；',
    );
    console.log('   · 换网络（关代理 / 手机热点）再跑一次本脚本，能排除 IP 被限；');
    console.log('   · 若换网络仍然全 999，等 30~60 分钟再试，期间不要跑服务。');
  } else {
    console.log('❌ 只有部分音箱失败 → 个别设备不支持对话记录接口：');
    for (const did of badDids) {
      const reasons = [...new Set(bad.filter((r) => r.did === did).map((r) => r.code))];
      console.log(`   · ${did} → code=${reasons.join('/')}`);
    }
    console.log('   把这些设备从 config.js 里去掉即可，其余设备不受影响。');
  }
}

main().catch((error) => {
  console.error('❌ 排障脚本执行失败：', error);
  process.exit(1);
});
