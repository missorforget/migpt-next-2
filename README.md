# MiGPT-Next 增强版

让小爱音箱接上大模型（豆包、DeepSeek、ChatGPT 等都可以），让它更聪明。

> 基于 [MiGPT-Next](https://github.com/idootop/migpt-next) 二次开发。官方版已停止维护，本版新增了防抢话、联网搜索、保留小爱原生回答、网络代理、非流式问答等亮点。

## 它能做什么？

- ✅ 小爱能回答的问题，让小爱自己答（不打断）
- ✅ 小爱答不上来的，自动交给大模型（比如豆包）回答
- ✅ 问「今天天气」「最新新闻」这类实时问题，会自动联网搜索
- ✅ 可以自定义：比如听到「开灯」就去开你家的灯

## 快速开始（Docker）

Docker 可以把整个运行环境打包成「镜像」，你只需要装好 Docker，不用自己配置 Node.js 等环境，Windows / macOS / NAS 都能用同一套命令，最省心。

**第 1 步：安装 Docker**
- Windows / macOS：去官网下载安装 [Docker Desktop](https://www.docker.com/products/docker-desktop/)；
- NAS（飞牛、群晖等）：在系统自带的「Docker」或「Container Manager」应用中心里启用即可；
- 装好后在命令行输入 `docker -v`，能输出版本号就说明安装成功。

**第 2 步：下载本仓库代码**

```shell
git clone http://github.com/whBettering/migpt-next-2

cd migpt-next-2
```

> 不会用命令行？也可以直接在 GitHub 页面右上角 **Download ZIP** 下载后解压。

**第 3 步：修改配置 `config.js`**

在根目录打开 `config.js`，按注释把下面三处改成你自己的：

```js
export default {
  speaker: {
    userId: "你的小米ID（一串数字）",
    password: "你的小米密码",
    did: "小爱音箱在米家里显示的名字",
  },
  openai: {
    baseURL: "模型地址，例如 https://ark.cn-beijing.volces.com/api/v3",
    apiKey: "你的 API Key",
    model: "模型名，例如豆包 ep-2026xxxxx",
  },
};
```

**第 4 步：构建镜像并运行**

在仓库根目录依次执行下面三条命令（首次使用需先执行第一、二条）：

```shell
pnpm install && pnpm build   # 首次使用：安装依赖、生成产物
docker build -f Dockerfile.local -t migpt-next:local .   # 打包成镜像
docker run -it --rm -v $(pwd)/config.js:/app/config.js migpt-next:local   # 运行
```

这几条命令在做什么（不理解可跳过）：
- `docker build ... -t migpt-next:local .`：把当前目录打包成一个名为 `migpt-next:local` 的镜像；
- `docker run ... -v $(pwd)/config.js:/app/config.js`：把外面的 `config.js` 映射进容器。这样以后改配置**不用重新打包**，改完重启即可。

> ⚠️ 如果构建时报 `403 Forbidden` / `免费节点当前繁忙` / `failed to resolve source metadata`，这不是代码问题，而是你的 Docker 镜像加速器（如 `docker.xuanyuan.me`）被限流了，拉不到基础镜像 `idootop/migpt-next:latest`。解决办法见下面「加速器拉取失败」小节，三种方式任选其一。

**第 5 步：日常操作**
- 停止运行：在终端按 `Ctrl + C`；
- 改完配置后重跑：直接再执行第 4 步的 `docker run` 命令即可；
- 想 24 小时后台常驻：把 `docker run` 改成 `docker run -d --restart=always -v $(pwd)/config.js:/app/config.js migpt-next:local`（去掉 `-it --rm`，加 `-d --restart=always`），这样服务会在后台一直运行，设备重启后也会自动拉起。

### 加速器拉取失败（403 Forbidden / 免费节点当前繁忙）

报错长这样：

```
ERROR [internal] load metadata for docker.io/idootop/migpt-next:latest
failed to copy: httpReadSeeker: failed open: unexpected status ... 403 Forbidden
denied: 免费节点当前繁忙。
```

意思是：Docker 想拉基础镜像，但你配置的镜像加速器（`docker.xuanyuan.me`）当前免费节点排队/限流，直接拒绝了请求。**代码和 Dockerfile 都没问题**，按下面任意一种方式即可绕过。

**方式 1：换一个加速器地址构建（最简单，不用改文件）**

```shell
docker build -f Dockerfile.local \
  --build-arg BASE_IMAGE=dockerproxy.net/idootop/migpt-next:latest \
  -t migpt-next:local .
```

`Dockerfile.local` 里的 `BASE_IMAGE` 是可替换的，镜像名前面加上可用加速器前缀即可。常用加速器：`dockerproxy.net`、`docker.m.daocloud.io`、`docker.1ms.run`（免费节点时好时坏，一个不通就换下一个）。

**方式 2：先手动拉取，再打回官方 tag（推荐，一次拉好永久复用）**

```shell
docker pull dockerproxy.net/idootop/migpt-next:latest
docker tag dockerproxy.net/idootop/migpt-next:latest idootop/migpt-next:latest
docker build -f Dockerfile.local -t migpt-next:local .   # 本地已有该 tag，不再联网解析
```

**方式 3：完全不用上游镜像，直接从源码构建**

仓库里另有 `Dockerfile.standalone`，从 `node:22-slim` 开始装依赖、编译、打包，镜像里的代码就是当前这份源码（多音箱 / 多型号 / 长稳定全部包含）：

```shell
docker build -f Dockerfile.standalone -t migpt-next:local .
docker run -it --rm -v "$(pwd)/config.js:/app/config.js" migpt-next:local
```

国内网络拉 `node` 镜像慢的话，可以一起换源：

```shell
docker build -f Dockerfile.standalone \
  --build-arg NODE_IMAGE=dockerproxy.net/library/node:22-slim \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -t migpt-next:local .
```

> Windows PowerShell 里 `$(pwd)` 要写成 `${PWD}`：`docker run -it --rm -v "${PWD}/config.js:/app/config.js" migpt-next:local`。

## 多音箱 & 多型号

`account` + `speaker` 数组，一次接入多个音箱（不同型号可以混搭）。多个音箱共用一个小米账号时，**账号只写一次，每台音箱只需填各自的 `did`**：

```js
export default {
  account: {
    userId: "小米ID",
    password: "密码",
    // 或者只用 passToken
  },
  speaker: [
    { did: "客厅的小爱音箱" },
    { did: "卧室的小爱音箱" },
  ],
};
```

- `userId` / `password` / `passToken` 在音箱配置里是**可选项**：顶层 `account` 里的账号会自动继承给所有音箱；
- 也兼容旧写法：账号写在数组里**第一个音箱**上，其余音箱同样会继承；
- 某台音箱属于另一个账号时，在它自己的配置里单独写账号即可覆盖（支持多账号混用）；
- 单音箱继续用对象写法 `speaker: { did, userId, password }`，完全兼容旧配置；
- 每个音箱的对话消息会被单独轮询，**谁被唤醒就在谁身上回答**，不会串音。

### 并发模型：每台音箱独立轮询

多音箱时，**每台音箱各有一个独立的异步轮询循环**（同一进程内，不额外开线程/进程）：

- A 音箱正在逐句播放一条长回复（几十秒）时，B 音箱依然会被正常轮询并及时回复，不会出现「一台在说话，另一台怎么喊都没反应」；
- 同一台音箱内部仍然是串行的（不会自己抢自己的播报）；
- 失败计数、自动重连、退避重试都**按音箱独立**进行：一台凭证失效不会拖累其他音箱；
- 每台音箱可以单独设置轮询间隔 `heartbeat`（毫秒，最低 500，默认 1000）；
- 被小米限流（`code 999`）时**只对这台音箱降频退避**（2s→5s→10s→30s→60s），不会去重连（重连治不了限流，反而加重风控），其他音箱照常轮询。

多台同时提问时，真正调 AI 的并发数由 `llmConcurrency` 控制（默认 2），超出的按先到先得排队，不丢消息：

```js
export default {
  llmConcurrency: 2, // 设成 1 就是一次只回答一台音箱
  speaker: [
    { did: "客厅音箱", heartbeat: 1000 },
    { did: "卧室音箱", heartbeat: 1500 },
  ],
};
```

> 为什么不用多进程？这个场景是纯网络 I/O，单进程的异步并发已经足够；多进程会各自登录同一账号，容易互相踢 token，还要额外处理日志、限流和状态共享。只有当音箱数量很多（10 台以上），或需要单台崩溃隔离时才值得拆进程。

⚠️ 只写了半套账号（比如只有 `userId` 没有 `password`）会被判定为配置错误，直接沿用共享账号，不会把不同账号的字段拼在一起。
### `did` 可以填什么

`did` 会被拿去和设备的这些字段逐一比对，命中任意一个即可：

| 可填的值 | 举例 | 说明 |
| --- | --- | --- |
| 设备名称 | `客厅音箱` | 与米家里显示的名称完全一致（错别字、空格、大小写都算不同） |
| 备注名 / 别名 | `客厅的` | 仅 MiNA 侧支持 |
| miotDID | `123456789` | 纯数字，改设备名也不受影响，**多音箱首选** |
| mac 地址 | `AA:BB:CC:DD:EE:FF` | 大小写、`:` `-` 分隔符不敏感 |
| 设备 ID | `xxxxx` | MiNA 的 deviceID |

同时，`engine.say(text, did)` / `engine.wakeUp(did)` / `engine.getMiOT(did)` 的 `did` 参数也支持上面任意一种写法，所以配置里填了 `miotDID`，业务代码里传设备名同样能路由到正确的音箱。

⚠️ **多音箱时每项的 `did` 必须能唯一区分**。两台音箱在米家里同名（比如都叫「小爱音箱」）时，请分别改用 miotDID 或 mac，否则会被识别成同一台设备并跳过（启动日志会给出警告）。

不同型号的 MIoT 指令不一致，引擎会自动按型号适配，无需手动配置：

| 型号 | TTS 指令 | 唤醒指令 |
| --- | --- | --- |
| LX01（小爱音箱） | `[5, 1]` | `[5, 3]` |
| S12A（小爱音箱 第二代） | `[5, 1]` | `[5, 3]` |
| LX06（小爱音箱 Pro） | `[5, 3]` | `[5, 4]` |
| L09A（小爱音箱 Art） | `[5, 3]` | `[5, 4]` |
| X08A（小爱音箱 Play） | `[5, 3]` | `[5, 5]` |
| X08E（小爱音箱 Play） | `[5, 3]` | `[5, 4]` |
| L05B / L05C / L06A / L07A | `[5, 3]` | `[5, 4]` |
| X10A（智能家庭屏 10）/ 智能家庭屏系列 | `[5, 3]` | `[5, 4]` |

型号从设备信息里自动识别（`xiaomi.wifispeaker.lx06` → `LX06`，`xiaomi.wifispeaker.s12` → `S12A`）。如果识别不到或者固件特殊，也可以在配置里强制指定或覆盖：

```js
speaker: [
  {
    did: "客厅的小爱音箱",
    model: "LX01",            // 可选：手动指定型号
    ttsCommand: [5, 1],        // 可选：自定义 TTS 指令 [siid, aiid]
    wakeUpCommand: [5, 3],     // 可选：自定义唤醒指令 [siid, aiid]
  },
],
```

业务代码里想让音箱播报，用引擎封装好的方法即可（自动选对型号指令）：

```js
await engine.say("你好呀", msg.metadata?.did); // 播报文字
await engine.wakeUp(msg.metadata?.did);        // 唤醒音箱
```

> 💡 想让它联网回答实时问题？在 `config.js` 里把 `openai.webSearch.enabled` 设为 `true` 即可。

## 其他部署方式

**本项目以 Docker 部署为主**，Windows / macOS / Linux / NAS 通用。如果你不想用 Docker，也有以下方式：

- **飞牛 NAS（fnOS）**：飞牛自带「Docker」应用。把代码放进 NAS（比如 `/vol1/docker/migpt-next`），改好 `config.js`，然后在飞牛的 Docker 应用里「构建镜像 + 创建容器」即可（就是上面的命令，有图形界面）；也可以 SSH 到 NAS 终端直接执行命令。NAS 常开，正好适合让音箱服务 24 小时在线。
- **其他 NAS（群晖 / 威联通）**：思路一样，都是基于 Docker，用系统自带的 Docker / Container Manager 操作即可。
- **直接跑 Node.js**：本项目本质是 Node.js 应用。在有 Node 16+ 的机器上安装依赖并构建，再写一个入口脚本调用 `MiGPT.start(config)` 启动。适合熟悉 Node 的用户，新手不推荐。

## ✨ 本版增强亮点

相比migpt-next 原版，本仓库做了以下源码级增强：

### 1. 防抢话 + TTS 体验优化
官方版小爱常因等待 AI 回复超时而抢答「不知道」。本版从三处入手：
- **先占位再思考**：引擎调用 LLM 前，先让音箱播放「正在思考中」并等待 500ms，占住 TTS 通道；
- **真正打断**：`abortXiaoAI()` 由空实现改为调用 `MiNA.stop()`，实际停止小爱当前播放；
- **按台串行 + 跨台并发**：每台音箱内部串行、不同音箱之间并发，既避免并发回复错乱，也不会因为一台在播报导致其他音箱失联；轮询间隔默认 1s（可每台单独调），被限流时按台自动降频。

### 2. 联网搜索（火山方舟 Responses API）
支持回答「今天天气」「最新新闻」等实时问题：
- **`hybrid` 策略**：本地正则先判断问题时效性（显式指令 / 时效词 / 当前年份 / 易变信息等），命中才触发搜索；`auto` 则每次交给模型判断；
- **失败自动降级**：搜索异常时回退普通模型补全，并在回答前拼接 `fallbackNotice` 提示；
- **TTS 清洗**：播放前移除 Markdown 链接、URL 与引用角标，避免音箱念出网址。

### 3. 保留小爱原生回答（兜底话术混合判断）
`extractNativeAnswer` 从对话记录中提取小爱已生成的回答（区分 TTS / LLM 两类），经 `metadata.xiaoAIAnswer` 透传给 `onMessage`——该字段**不会发送给大模型**。

内置**混合判断策略**：`config.js` 中用一套「兜底话术」正则（如「不知道」「没听懂」「我还在学习」「无法回答」等）先判断小爱这次的回答是否有效——
- 小爱**答得上来**：直接保留原生回答，不打断、不浪费模型调用；
- 小爱**答不上来**（命中兜底话术）：才切换大模型接管回答。

这样既省 Token，也避免「小爱明明能答、却硬被大模型抢答」的尴尬。

### 4. 网络代理支持
MiOT 请求自动读取 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（含小写）环境变量，Docker 部署且宿主机需代理访问小米服务时开箱即用；同时 401 凭证失效会自动刷新并重试。

### 5. 非流式问答
`askAI(msg, { stream: false })` 走一次性补全而非流式输出——也是联网搜索生效的前提，配合 `onMessage` 可实现更稳定的单次问答。

### 6. 长期运行稳定性（自动续期 + 自动重连）
长时间挂着跑，最容易出的事就是「几天后突然不理人，日志还什么都没有」。原因是小米的 `serviceToken` 会过期：
- **原来 MIoT 侧的 401 永远检测不到**：请求带了 `validateStatus: () => true`，HTTP 401 被当成正常响应，axios 拦截器的 token 刷新逻辑根本不触发；
- **MiNA 侧返回 `HTTP 200 + { code: 401 }`** 时，也只认 HTTP 状态码的拦截器同样不触发；
- **失败被当成「没有新消息」**：拉取对话失败返回 `undefined`，轮询代码用 `?? []` 兜住，且错误只在 `debug` 模式下打印。

现在：
- 401 / `code: 401` / `10081` 都会触发**重新登录 + 用新凭证重试一次**（MIoT 会重新签名，不会重放旧 `_sign`）；
- 连续 3 次拉取失败 → **自动重连**（按音箱独立统计失败次数，一台异常不会被另一台正常掩盖），失败后按 1 / 5 / 15 / 30 分钟退避；
- 请求失败改为**节流 warn**（每类错误每分钟最多一条），不再依赖 `debug`；
- `.mi.json` 改为**原子写入**（临时文件 + rename），避免凭证文件写坏后「下次启动读不出账号」；
- 刷新凭证时只同步认证字段，不会把 `device` 覆盖成账号下另一台音箱。

## 修改记录（Changelog）

按时间**倒序**记录本仓库相对 migpt-next 原版的源码级改动。

### 2026-12-02 · 修复 999 限流导致「连上了但收不到消息」

- **区分限流与凭证失效**（`packages/miot/src/mi/common.ts`）：新增 `isMiThrottleError` / `getMiErrorCode` / `getMiErrorMessage`，`code 999` 与 HTTP 429 归为「限流或设备不支持」，不再和 401 混在一起当成需要重新登录。
- **MiNA 记录最近一次错误**（`packages/miot/src/mi/mina.ts`）：`getConversations` 失败时记下 `{ code, message, at }` 并在成功后清空，供上层判断；日志追加 `did / hardware / deviceId`（缺 `deviceId` 往往意味着 did 没匹配到设备）。
- **按台降频退避**（`packages/next/src/message.ts`、`index.ts`）：新增 `busyCountFor` / `lastErrorFor`，被限流时该台轮询间隔变为 2s → 5s → 10s → 30s → 60s，恢复后自动回到正常心跳并打印「限流已解除」；限流期间**跳过自动重连**，避免重登录把风控越踩越死。
- **降低默认压力**：默认心跳 500ms → 1000ms；多台启动按 300ms 错峰，正常轮询再叠加 ±10% 抖动，不再同一毫秒齐发。
- **同一账号的请求串行化**（`packages/miot/src/utils/gate.ts`）：新增按账号的请求闸门，`getConversations` 串行执行且两次请求至少间隔 250ms，彻底消除「三台并发打同一接口」的瞬时尖峰——这是 999 最主要的来源。
- **砍掉高频轮询**（`packages/next/src/message.ts`）：等待小爱原生回答的轮询间隔 100ms → 400ms（原来一秒能打 10 次），且等待期间一旦被限流立即放弃等待，不继续烧请求。
- **日志不再刷屏**（`packages/next/src/index.ts`）：瞬时单次 999（一两秒就恢复）完全不打印；只有**持续 10 秒以上**的限流才提示一次，且同一台每分钟最多一条，恢复时再补一条「已解除」。
- **错误码人话解释**（`utils/log.ts`）：999 / 401 / 10081 / 429 / 70016 直接打印含义，不用再猜。
- 新增 `tests/throttle.test.mjs`（4 例）、`tests/gate.test.mjs`（4 例），`node --test` 共 55 例全部通过。

### 2026-12-02 · Docker 构建不再被单一加速器卡死

- **`Dockerfile.local` 支持换源**：新增 `ARG BASE_IMAGE`（默认仍为 `idootop/migpt-next:latest`），加速器报 403 时用 `--build-arg BASE_IMAGE=docker.m.daocloud.io/idootop/migpt-next:latest` 直接换源构建。
- **补齐被覆盖的包**：原来只覆盖 `miot` / `openai` / `engine` / `next` 四个包，`utils`（`.mi.json` 原子写入）、`chat`、`stream`、`config` 里的改动静默丢掉了，现在全部覆盖，镜像产物与源码一致。
- **新增 `Dockerfile.standalone` + `docker/start.mjs`**：从 `node:22-slim` 多阶段源码构建，只保留生产依赖，完全不依赖上游镜像；支持 `NODE_IMAGE` / `NPM_REGISTRY` 换源，启动时校验 `config.js` 并兜底未捕获异常。
- **新增 `.dockerignore`**：排除 `node_modules` / `.turbo` / `tests` / `config.js` / `.mi.json`，构建上下文从 175MB+ 降到几 MB，也不会把小米账号密码打进镜像。

### 2026-12-02 · 多音箱改为真正并发

- **每台音箱一个独立轮询循环**（`packages/next/src/index.ts`）：原实现是一个循环依次 `await` 所有音箱，A 在逐句播放长回复（可能几十秒）期间 B 完全不被轮询，B 那边的小爱会超时抢答「不知道」。现改为每台各自的异步循环，互不阻塞。
- **处理锁从全局改为按 `did`**：不同音箱可并发处理，同一台音箱内部仍串行，不会自己抢自己的播报。
- **新增 `llmConcurrency`（默认 2）**：多台同时提问时限制真正调 AI 的并发数，超出的按先到先得排队、不丢消息；设为 1 即退化为「一次只回答一台」。
- **按台独立重连**：`MiService.reconnect(did)`，失败计数与退避也按台统计，一台凭证失效不再拖累其他音箱。
- **修复跨音箱互相打断**（`packages/engine/src/index.ts`）：`lastMsg` 原为全局字段，`OpenAI.cancel()` 与 `_hasNewMsg()` 都依赖它，A 一提问会把 B 正在生成的回答和正在进行的播报一起取消。现按 `did` 分别记录，只有同一台音箱的新消息才打断自己。
- **重连不再丢消息**（`packages/next/src/message.ts`）：数据源重建时按 `did` 沿用轮询游标，只替换底层 MiNA 实例，重连期间到达的消息不会被跳过。
- **每台可单独设置 `heartbeat`**（毫秒，最低 500），请求频率可按台调节。
- 新增 `tests/concurrency.test.mjs`（7 例），覆盖按台拉取、并行不串行、失败隔离、AI 限流、慢回复不阻塞、重连保留游标。

### 2026-12-01 · 长期运行稳定性（凭证续期 + 自动重连）

- **修复 401 永远检测不到**（`packages/miot/src/mi/miot.ts`、`mina.ts`、`utils/http.ts`）：MIoT 请求带 `validateStatus: () => true`，HTTP 401 被当成成功响应，token 刷新逻辑从不触发；MiNA 的 `HTTP 200 + { code: 401 }` 同样被忽略。现在两种形态都会触发重新登录并用新凭证重试一次（MIoT 重新签名，不重放旧 `_sign`）。
- **刷新只同步认证字段**：只更新 `pass` / `serviceToken` 等，不覆盖 `did` / `device`，避免多音箱刷新后串台；并发 401 共用同一次登录。
- **失败可见化**（`packages/miot/src/utils/log.ts`）：请求失败改为节流 warn（每类错误每分钟最多一条），不再只在 `debug` 下打印。
- **自动重连**：连续 3 次拉取失败触发重连，失败按 1 / 5 / 15 / 30 分钟退避，不退出进程。
- **`.mi.json` 原子写入**（`packages/miot/src/utils/io.ts`）：临时文件 + rename，避免凭证文件写坏后「下次启动读不出账号」。
- 新增 `tests/reconnect.test.mjs`。

### 2026-11-26 · 多个音箱共用一个小米账号

- **账号只写一次**（`packages/next/src/service.ts`）：新增顶层 `account`，其余音箱只填 `did` 即可；也兼容写在数组第一个音箱上。某台音箱自带完整账号时优先使用，支持多账号混用。
- **半套凭据不混拼**：只写 `userId` 没写 `password` 时不会拼成别人的账号，而是警告后整体沿用共享账号。
- **修复共用账号下的隐蔽串设备**：`MiNA.getDevice` / `MIoT.getDevice` 在 `did` 未匹配时会保留 `.mi.json` 缓存的旧 `device`，导致填错 `did` 时静默控制到上一台音箱；现在未匹配即清空。
- 移除默认配置里的 `speaker` 占位对象，避免只用 `speakers` 数组时每次启动都误报「缺少 did」。
- 新增 `tests/shared-account.test.mjs`。

### 2026-11-02 · 多音箱 & 多型号

- **多 Speaker 支持**：`speaker` 支持数组（或 `speakers`），`MiService` 改为多设备管理（`devices` 按 `did` 索引）；`SpeakerManager` 支持广播与 `of(did)` 精准路由；消息轮询按音箱独立跟踪游标，并给每条消息打上 `metadata.did`。
- **回复路由**（`packages/engine`）：新增 `getSpeaker(msg)` 钩子，`onMessage` / `_response` 全部经它播放；`IReply` 新增 `did` 可指定目标音箱。
- **按型号适配指令**（`packages/next/src/model.ts`）：内置型号能力表（LX01 / S12A / LX06 / L09A / X08A / X08E / X10A / L05B 等），从设备 `model` / `hardware` 自动识别，可用 `ttsCommand` / `wakeUpCommand` 覆盖。修正 LX01、S12A 用默认 `[5, 3]` 导致「亮灯不出声」的问题（它们是 `[5, 1]`）。
- **型号识别健壮性**：新增 `S12 → S12A` 别名归一化；`resolveSpeakerModel()` 在多个候选字段中优先选能命中指令表的型号，避免 `model` 是兜底值时丢掉真实硬件型号。
- **新增 `engine.say(text, did)` / `engine.wakeUp(did)`**：业务代码不再硬编码 `doAction(5, 3, ...)`；默认回复链路在 MiNA 播放失败时也会回退到型号对应的 MIoT 指令。
- **`did` 多标识兼容**：支持设备名称 / 备注名 / miotDID / mac / deviceID；备注名在 MIoT 侧匹配不到时，自动用 MiNA 解析出的 miotDID 重试；同一物理设备被重复配置时警告并跳过。
- 新增 `tests/multi-speaker.test.mjs`、`tests/speaker-model.test.mjs`。

> 当前状态：`pnpm build` 8 个包全部成功，`node --test tests/*.test.mjs` 47 个用例全部通过。

## 本地构建

```shell
pnpm install
pnpm build
```

## 常见问题

**问：一直提示登录失败？**
答：小米账号触发了安全验证，改用 `passToken` 登录。
**问：小爱还是抢话？**
答：本版已大幅缓解（会先播「正在思考中」占位、再真正打断小爱）。
**问：控制台有 AI 回答，但音箱播的还是小爱自己的话？**
答：一般是 TTS 兼容问题，不同机型播放指令可能不同。按 `config.js` 里 `onMessage` 的注释调整播放方式即可。
**问：`docker build` 报 `403 Forbidden` / `免费节点当前繁忙` / `failed to resolve source metadata`？**
答：镜像加速器被限流了，跟代码无关。用 `--build-arg BASE_IMAGE=<可用加速器>/idootop/migpt-next:latest` 换源构建，或先 `docker pull` + `docker tag` 打回官方 tag；也可以直接用 `Dockerfile.standalone` 从源码构建。详见上文「加速器拉取失败」。
**问：日志出现 `⚠️ MiNA 请求失败（getConversations）：999`？**
答：`999` 是小米对话记录接口的「拒绝服务」码，多音箱场景基本是两个原因：①**轮询太频繁被限流**（3 台 × 500ms ≈ 每秒 6 次请求，加上等待小爱回答时的短间隔轮询会更高）；②该设备本身不支持对话记录接口（部分触屏 / 家庭屏 / 老型号）。新版已做处理：**同一账号的对话请求串行化且至少间隔 250ms**、等待原生回答的轮询从 100ms 放宽到 400ms、默认心跳 1s、多台启动错峰 + ±10% 抖动；遇到 999 只对这台音箱降频退避（2s→5s→10s→30s→60s），**不会再去重连**（重连治不了限流，反而加重风控）。日志里会带上 `did / hardware`，一眼能看出是哪台。若偶发 999 但几秒就恢复（限流→解除→再限流地抖动），属正常抖动，日志已按台每分钟只提醒一次；若同一台持续 999，把它在 `config.js` 里的 `heartbeat` 调到 1500~2000，仍不行就说明这台设备不支持该接口，只能不接它。
**问：运行几天后突然不理人了，日志也没有报错？**
答：这是老版本的凭证过期问题（MIoT 的 401 被 `validateStatus` 当成成功响应，永远不触发重新登录；拉取失败又被当成「没有新消息」静默吞掉）。现已修复：检测到 401 会重新登录并用新凭证重试，连续 3 次拉取失败会自动重连并按 1/5/15/30 分钟退避。若日志出现「❌ 重连失败」或「⚠️ MiNA 请求失败」，说明账号密码 / passToken 已失效，需要更新配置后重启。

## 免责声明

本项目仅供学习研究，与小米官方无关，请勿用于商业用途。继续使用即代表同意 [用户协议](agreement.md)。

## License

MIT License © 2024-PRESENT [Del Wang](https://del.wang)
