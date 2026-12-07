# 交接说明（写给下一位智能体）

> 这份文档不是给人看的宣传材料，是**给接手代码的智能体**看的操作手册：
> 现在是什么状态、为什么这么改、哪些地方改了会出事、怎么验证。
> 每个结论后面都跟着现场证据（日志统计 / 用例名），不要凭直觉推翻它。
>
> 最后更新：2026-12-07 · 提交 `ce56081` · 构建标记 `multi-speaker/2026-12-06.2226`

---

## 1. 你接手的是什么

`MiGPT-Next` 的二次开发分支，目标是把「小爱音箱 + 外接大模型」做成**多台音箱长期无人值守**的常驻服务。

与原版最大的差异，全都围绕同一件事：**在一个会被小米限流（code 999）的接口上，让 N 台音箱稳定跑几个月**。

- 2~3 台音箱共用一个小米账号，各自独立轮询对话记录
- 小爱能答的让它自己答（不打断），答不上来的才转外接 LLM
- 固定节奏（非自适应）优先：宁可偶发 999 只跳过一轮，也不要为了降速把响应拖慢

当前状态：**功能稳定，999 已被证明与请求速率无关**，剩下的问题都是边角（见第 7 节）。

---

## 2. 环境与命令（含 Windows 陷阱）

```bash
npx turbo run build --force          # 必须 --force：tsup 有缓存，改完代码不重建等于没改
node --test --test-concurrency=1 tests/*.test.mjs
npx biome check packages tools tests config.js docker
npx tsc --allowJs --checkJs --noEmit --target es2022 --module esnext --moduleResolution bundler config.js
```

三条硬性纪律：

1. **测试必须加 `--test-concurrency=1`**。多个测试文件会争抢 `MiMessage` 单例、预算单例、`console.warn`，并发跑会随机红。
2. **Windows 上不要用 `turbo run build --filter=xxx`**。带 filter 会走到 `wmic.exe`，被安全策略拦掉直接 exit 1（全量 `--force` 反而正常）。全量重建 8 个包约 16 秒，不差这点。
3. **改完先 `build` 再 `test`**。测试跑的是 `packages/*/dist`，不是 `src`。曾经因为忘了重建，出现过「测试全挂但代码是对的」和「代码是错的测试全绿」两种情况。

---

## 3. 代码地图

| 文件 | 职责 | 改动前必读 |
|---|---|---|
| `packages/next/src/message.ts` | 对话记录轮询、游标推进、等原生回答 | 游标只前进不后退；每台音箱一个 source |
| `packages/next/src/index.ts` | 引擎主循环、心跳/退避、状态日志、构建标记 | `kBuildTag` 必须跟着每次改动更新 |
| `packages/next/src/speaker.ts` | 播报、打断、等静音 | 见 `_waitUntilSilent` |
| `packages/next/src/tts-status.ts` | 播放状态探针（判断 TTS 播完没有） | 探针走独立预算桶 |
| `packages/next/src/tts-play.ts` / `tts-text.ts` | 分块播报、文本切句 | 长文本按句切，避免超时 |
| `packages/miot/src/utils/budget.ts` | 令牌桶、自适应 AIMD、冷却 | 桶容量 `capacityOf()` 有历史包袱 |
| `packages/miot/src/mi/mina.ts` | MiNA 请求层、999 处理、重登、账号级熔断 | 熔断条件是最容易改坏的地方 |
| `config.js` | 用户配置 + `onMessage` 业务分流 | 用户会直接改这里，改字段要向后兼容 |

关键常量（改之前先读注释，每一条都有现场事故背书）：

```ts
// message.ts
kPendingGiveUpTimes = 4      // 等原生回答最多白等几轮（约 12 秒）
kPendingMaxProbes  = 3       // 每轮最多探测几次
kStartupProbeLimit = 10      // 启动判定「积压了几条」时拉几条
kStartupMaxReplay  = 2       // 启动最多补答几条，超过判定时钟偏差

// mina.ts
kThrottleReloginAfter      = 3        // 连续 999 几次开始怀疑凭证
kThrottleStreakWindowMs    = 8_000    // 且必须持续这么久（关键）
kThrottleReloginCooldownMs = 600_000  // 两次重登最小间隔
kThrottleCooldownMs        = [30s, 2m, 5m, 15m, 30m, 60m]  // 仅 adaptive 模式逐级加长
kSimpleAccountCooldownMs   = 30_000   // 固定节奏模式下只停 30 秒

// budget.ts
capacityOf(rate) = max(1, min(12, round(rate/6), floor(rate)))  // 桶容量≈6~7 秒额度
kProbeBudgetPrefix = '#tts-probe'   // 探针独立桶
kProbeMaxRate      = 35             // 探针额度，与主额度互不影响

// index.ts
kDefaultHeartbeat = 1000            // 单台默认心跳
kHeartbeatPerExtraSpeaker = 400     // 每多一台，心跳 +400ms
kProcessTimeoutMs = 240_000         // 单条消息处理兜底超时
kStatusIntervalMs = 300_000         // 📊 状态日志间隔
```

---

## 4. 必须遵守的七条不变式

这一节是**最容易改坏**的部分。每条都配了反例，动手前先看反例。

### 4.1 999 不是「我们打太快」——不要用降 `maxRate` 治它

2026-12-06 19:56–22:06（2 台、每台 1.4 秒、27 个窗口）的实测：

| 指标 | 数值 |
|---|---|
| 999 总数 | 616 次 / 27 窗口 ≈ 4.6 次/分钟 |
| 占请求比例 | **6.6%** |
| 实测速率均值 / 峰值 | 68.9 / 83 次/分钟（**从未接近 100**） |
| 实测 ≤65 的 10 个窗口 | 999 均值 **31.0** |
| 实测 ≥75 的 9 个窗口 | 999 均值 **12.9** |

- 请求量从 3 台约 100 次/分钟降到 2 台约 86 次/分钟，999 比例**没降反升**（5% → 6.6%）。
- 速率与 999 是**负相关**：不是速率高导致 999，而是 999 让那一轮提前中止，把「实测」拉低了。
- 突发性极强：21:41 窗口实测 79、999 只有 6 次；20:36 窗口实测 63、999 却有 43 次。同一个节奏差 7 倍。
- **账号级而非设备级**：`20:04:50 / 20:04:52`、`20:50:24 / 20:50:29`、`21:35:57 / 21:35:58` —— 两台相隔 1~5 秒一起 999。

> 反例：曾建议把 `maxRate` 从 100 降到 70，被数据推翻并撤回。**降速只会白丢延迟。**
> 真要用降速手段，唯一的旋钮是**轮询间隔**（心跳），不是额度。

### 4.2 熔断必须「次数 + 时间跨度」双条件

`mina.ts` 的 `_handleSoftFailure`：

```ts
const sustained = now - state.streakSince >= MiNA.throttleStreakWindowMs; // 8s
const escalate  = state.streak >= kThrottleReloginAfter && sustained;
```

反例：只看次数时，3 台共号下「3 台各失败一次」3~4 秒就凑够 3 次 → 重登 + 冷却。现场一夜重登 6 次、冷却 5 次，而**那一整夜一条消息都没有**——系统在没人说话时反复自伤。

加上 8 秒窗口后，同一账号 7 小时只有 1 次重登、0 次冷却。

### 4.3 「等原生回答」必须能放弃，且「没发请求」不算放弃

`message.ts` 的 `NativeAnswerWaitResult` 把三种情况分开：

- `answered`：拿到了回答
- `timeout`：等满一轮但没有 → **才**累计 `pendingWait.tries`
- `retry`：999 / 本机预算跳过 / 账号冷却，这一轮**根本没发出请求** → 不累计

反例：把 999 也算作「白等一轮」，连续几轮限流就会把一条还没等到回答的消息提前交给外接 LLM，答非所问。

反例 2：没有 `kPendingGiveUpTimes` 上限时，一条永远等不到回答的消息会把游标**永久钉住**，之后说什么都拉不到 → 表现为「这台音箱突然哑了，重启就好」。

### 4.4 已知不会有回答的消息，必须在「等待」之前判定

`停止 / 暂停 / 下一首` 这类设备控制词由小爱在音箱本地执行，多数型号**不把回答写进对话记录**。所以它们必然等满 4 轮才放行。

现在的实现是在 `_fetchNext2Messages` 里、进入 `_waitForNativeAnswer` **之前**短路：

```ts
if (this._isDeviceControl(newest)) {
  source.pendingWait = undefined;   // 直接当「没有原生回答」放行
} else {
  const waited = await this._waitForNativeAnswer(source, newest);
  ...
}
```

判定函数由 `config.js` 导出、`MiGPT.start()` 注入（`MiMessage.setDeviceControlMatcher`），关键词表是用户可改的 `deviceControlKeywords`。判定函数抛异常时一律当作「不是控制词」，绝不能让它打挂轮询。

反例：只在 `config.js` 的 `onMessage` 里判断 —— 那时已经等完了。代价是每次「停止」白打约 12 次请求、把那台音箱卡住 5~6 秒，日志还会先打「交给外接 LLM」再打「交给小爱本地执行」，自相矛盾。

### 4.5 启动补答必须限条数（时钟偏差）

小米记录时间来自服务器。本机时钟慢 N 秒时，启动前 N 秒的历史会被算成「启动后才到达」，于是被整段重播——现场见过一次重播 6 条旧问题。

`_fetchFirstMessage` 现在的判定：先拉最新 1 条，若它「晚于启动时间」，再发**一次** `limit: 10` 的探测数条数：

- `≤ 2` 条 → 正常补答
- `> 2` 条 → 判定时钟偏差，**只建立游标、不补答**，并打 `⚠️ … 判定为本机时钟偏差`
- 探测失败（999 / 预算跳过）→ 按 1 条算，宁可补答也不丢消息

### 4.6 探针预算必须独立于主预算

`budget.ts` 用 `#tts-probe:<account>` 前缀开独立桶（35 次/分钟），`configureBudget` 遇到这个前缀会跳过，否则 `maxRate=100` 会把 35 悄悄抬成 100。

原因：播放状态探针（判断 TTS 念完没有）会成串发请求，如果和主预算共用桶，一次长播报就能把账号额度吃光，导致正常轮询被饿死。

### 4.7 每台音箱一个游标；API 层省不掉请求

`requestConversations` 只接受 `limit / timestamp / requestId / source / hardware`，**没有 `did`**——服务端靠 cookie 里的 `deviceId` 区分设备。所以 N 台音箱必须 N 次请求，任何「合并请求」的想法都不成立。

游标（`lastQueryMsg`）按 source 独立，`reset(key)` 只清一台的失败计数并保留游标；`reset()` 全清。

---

## 5. 已修复清单（症状 → 根因 → 修法）

| 提交 | 症状 | 根因 | 修法 / 守门用例 |
|---|---|---|---|
| `ae36770` | 快语速音箱空等、探针额度被别台吃光 | 探针与主预算共桶；`undefined` 被当成「还在播」 | 探针独立桶；`readProbeAnswer` 区分 `undefined / denied` |
| `7f902d1` | 探针预算用光与「接口查不到」混为一谈 | 只有 20 次/分钟，长播报不够用 | 提到 35；区分「预算跳过」与「接口查不到」 |
| `96414d8` | 余量等待越过 `maxWaitMs`、`null` 塞进 `playing` | 边界计算未 clamp | 收口边界；`readProbeAnswer(null)` 返回 `undefined` |
| `10ccd8d` | 夜里零消息仍重登 6 次 + 冷却 5 次 | 「连续 3 次」把 3 台凑数算成持续失败 | 加 `kThrottleStreakWindowMs=8s`；`streakSince` 清零同步 |
| `8e70260` | 多音箱时日志分不清是哪台在说话 | 消息级日志缺来源 | 统一 `speakerPrefix`（`音箱（did）`） |
| `f1a9409` | 启动阶段吞消息、冷却刚结束就复发、部分重连不换绑 | 启动游标无条件吞最新一条；冷却状态未同步；`reset(key)` 没触发重建 | 按 `startedAt` 判定；冷却同步预算层；`_resolvedDevicesVersion=-1` |
| `f67aecb` | 说完「停止」后音乐停了还补念一句确认 | 控制词被转给 LLM | `onMessage` 里命中控制词直接 `handled` |
| `7f4f23b` | 正常回答被误判成「小爱答不上来」/ 静默 0 条 | 失败话术正则过宽；时间戳可能是数字字符串 | 收紧正则；`Number(record.time)` 兼容 |
| `ce56081` | 每次「停止」白等 4 轮（约 12 次请求、卡 5~6 秒）；启动重播旧问题 | 控制词判定在等待之后；启动补答无上限 | 拾取时短路 + `_startupBacklog` 限条数（`kStartupMaxReplay=2`） |

---

## 6. 现在怎么判断「跑得好不好」

看 5 分钟一条的 `📊` 状态行：

```
📊 运行 600 分钟 · 额度 100/100 次/分钟（实测 75） · 2 台，每台 约 1.4 秒轮询
   · 近 5 分钟 999 共 9 次（只跳过本轮，不降速） · 收到消息 8 条
```

健康标准（基于 2026-12-06 的实测）：

- **999 占比 5~8% 属正常**，不要为此改代码
- **重登 0~1 次/8 小时**、**冷却 0 次**属正常；出现「连续 N 次 999 → 重登 → 冷却」连续两次，才说明真被风控
- **`收到消息 N 条` 必须和用户实际说话次数对得上**；对不上优先查游标（第 8 节）
- **实测速率持续 < 50 而 999 不多** → 可能是令牌桶被别的东西吃了，查探针桶

---

## 7. 待办与已知缺口

**确定要改但还没做：**

1. `config.js` 的 `isXiaoAIAnswerFailure` 里 `(?:我要|我还|我得|我会|需要)` 的 `需要` 分支会误伤正常回答（「孩子需要再学习一下基础知识」「你需要再学习吗」会被判成小爱认输）。建议去掉 `需要`，只留 `我(?:要|还|得|会)`，并把这条长正则拆成数组便于维护。
2. `📊` 只显示次数不显示百分比，人工判断成本高；可加 `999 占 5.3%`。

**已接受、不打算改：**

3. 因 999 触发的重登偶尔是误报（重登后仍 999，说明 token 没坏）。已有 10 分钟护栏，8 小时最多 1 次，且重登后 `streak` 归零反而避免了误入冷却。收益不足以再改。
4. 时钟偏差只按「条数」判定，没做真正的 NTP 校验。3 条以内的偏差仍会重播，可接受。

**可选优化：**

5. 999 日志目前节流到约 1:14（616 次只打 43 条），可以改成 30 分钟汇总一条，更省日志。
6. 设备控制词表目前是整句精确匹配（去尾标点），「停止播放音乐吧」不算控制词，会转给 LLM。要扩展就改 `deviceControlKeywords`，但**不要**改成包含匹配，否则「暂停是什么意思」会被吞掉。

---

## 8. 排查手册（日志 → 代码位置）

| 日志 | 含义 | 去哪看 |
|---|---|---|
| `⚠️ MiNA 请求失败（getConversations）：999` | 单次请求被限流（已节流打印） | `mina.ts` 请求层 |
| `⚠️ MiNA 连续 N 次 999，先确认是不是凭证失效` | 触发重登判定（次数+8 秒双条件） | `mina.ts` `_handleSoftFailure` |
| `✅ 已重新登录 MiNA` | 重登成功，随后会重试一次 | 同上 |
| `🧊 账号（…）连续 N 次 999` | 账号级冷却，期间完全不发请求 | `budget.ts` 熔断 |
| `⚠️ …等了 4 轮都没等到小爱原生回答` | 游标被一条无回答的消息卡住，已放弃 | `message.ts` `_shouldGiveUpWaiting` |
| `⚠️ …判定为本机时钟偏差` | 启动补答超限，只建游标 | `message.ts` `_fetchFirstMessage` |
| `🎛️ 设备控制词，交给小爱本地执行` | 命中控制词，本地执行、不转 LLM | `config.js` `onMessage` |
| `🔈 保留小爱原生回答` | 小爱答得上来，不打断 | 同上 |
| `🤖 小爱无法回答，切换外接 LLM` | 小爱认输，转 LLM | 同上 |
| `⏳ 没等到小爱原生回答…转外接 LLM` | 没有原生回答（可能是控制词漏配） | 同上 |
| `⏳ 已排满` / 实测远低于额度 | 令牌桶不足或探针桶被吃 | `budget.ts` `capacityOf` |

**游标卡死的典型表现**：`🔥` 之后什么都没有、后续消息全不进。先看有没有 `⚠️ …等了 4 轮`；没有的话查 `pendingWait` 的 `tries` 是否在涨（`id` 可能每轮都变，必须靠 `timestamp` 认同一条）。

---

## 9. 给下一位智能体的操作纪律

1. **改之前先 `git log --oneline` 读提交信息**。这个仓库的提交信息里写了「为什么」，比代码注释更完整。
2. **不要为了消除 999 去改速率/额度**（见 4.1）。这是本项目最容易走错的方向，已经被数据否决过一次。
3. **每个修复必须带一个「回退会变红」的用例**。做法：临时把修复条件改成 `false &&`，重建，跑用例，确认红，再还原。没牙的断言比没有断言更危险。
4. **改 `config.js` 要考虑用户已经写好的配置**。字段缺失必须能跑（`undefined` 走默认），写错类型必须能兜（参考 `normalizeCallAIKeywords`）。
5. **改完 `kBuildTag`**（`index.ts`），格式 `multi-speaker/YYYY-MM-DD.HHMM`。这是排查「我明明改了、日志却没变」的唯一可靠依据。
6. **不要碰 `.workbuddy/`**，那是项目数据，不是缓存。
7. 提交信息格式：`一句话说清改了什么（构建 YYYY-MM-DD.HHMM）`，中文，不带前缀。
8. 交付包用 `pack_zip.py` 重打（排除 `node_modules/.git/.turbo`），打完核对三件事：文件数、`node_modules/.bin` 为 0、dist 里的构建标记是新值。
