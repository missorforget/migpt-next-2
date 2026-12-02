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

在根目录打开 `config.js`，按注释把下面几处改成你自己的：

```js
export default {
  // 小米账号写一次，多台音箱共用（每台只填自己的 did）
  account: {
    userId: "你的小米ID（一串数字，不是手机号）",
    password: "你的小米密码",
  },
  speaker: [{ did: "小爱音箱在米家里显示的名字" }],
  openai: {
    baseURL: "模型地址，例如 https://ark.cn-beijing.volces.com/api/v3",
    apiKey: "你的 API Key",
    model: "模型名，例如豆包 ep-2026xxxxx",
  },
};
```

改完先体检一遍（不联网、不登录，只查配置本身）：

```shell
pnpm check     # 等价 node tools/check-config.mjs
```

它会指出占位符没替换、userId 写成手机号、did 重复、心跳过小、`callAIKeywords` 写成空数组、代理把小米请求带出国等问题。

**第 4 步：构建镜像并运行**

在仓库根目录依次执行下面三条命令（首次使用需先执行第一、二条）：

```shell
pnpm install && pnpm build   # 首次使用：安装依赖、生成产物
docker build -f Dockerfile.local -t migpt-next:local .   # 打包成镜像

mkdir -p data
docker run -it --rm \
  -v "$(pwd)/config.js:/app/config.js" \
  -v "$(pwd)/data:/app/data" \
  -e MIGPT_STORE_DIR=/app/data \
  migpt-next:local
```

这几条命令在做什么（不理解可跳过）：
- `docker build ... -t migpt-next:local .`：把当前目录打包成一个名为 `migpt-next:local` 的镜像；
- `-v config.js:/app/config.js`：把外面的 `config.js` 映射进容器，改配置**不用重新打包**，改完重启即可；
- `-v data:/app/data -e MIGPT_STORE_DIR=/app/data`：把登录缓存 `.mi.json` 存在外面。**这一步建议别省**：缓存里有 `deviceId`，不持久化的话每次重启都算「一台新设备登录」，多台音箱反复重启容易被小米判定异常，表现就是对话记录接口一直 999。

> ⚠️ 如果构建时报 `403 Forbidden` / `免费节点当前繁忙` / `failed to resolve source metadata`，这不是代码问题，而是你的 Docker 镜像加速器（如 `docker.xuanyuan.me`）被限流了，拉不到基础镜像 `idootop/migpt-next:latest`。解决办法见下面「加速器拉取失败」小节，三种方式任选其一。

**第 5 步：日常操作**
- 停止运行：在终端按 `Ctrl + C`；
- 改完配置后重跑：直接再执行第 4 步的 `docker run` 命令即可；
- 想 24 小时后台常驻：把 `docker run` 改成 `docker run -d --restart=always -v "$(pwd)/config.js:/app/config.js" -v "$(pwd)/data:/app/data" -e MIGPT_STORE_DIR=/app/data migpt-next:local`（去掉 `-it --rm`，加 `-d --restart=always`），这样服务会在后台一直运行，设备重启后也会自动拉起。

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
- 每台音箱可以单独设置轮询间隔 `heartbeat`（毫秒，最低 500）；不填则按在线台数自动放缓：1 台 1000、2 台 1400、3 台 1800、4 台及以上 2000（请求频率看账号总和，不是单台）；
- 被小米拒绝（`code 999`）时先按台降频退避（2s→5s→10s→30s→60s），不会盲目重连；如果连续 3 次 999，会先重新登录确认是不是凭证失效，仍然 999 则**整个账号一起冷却**（30s→60min，期间不发请求），冷却结束后只让一台音箱先探活成功再放开其余；
- **账号级自适应请求预算**：3 台共用账号时从 22 次/分钟起步（实测值，重启沿用上次学到的额度），被 999 打断就降到「上限估计」的 85%（最低 6 次/分钟，30 秒风控窗口内只降一档），45 秒没被拒再按 15% 回升；撞墙位置会被记住，但**估计会过期**（贴着上限每 3 分钟按 10% 试探，稳定 15 分钟就解除旧上限），所以不会永久停在某个偏低的额度上；额度会**直接决定轮询间隔**（`60/rate × 台数 × 1.05` 秒），总请求量始终贴着账号当前能承受的上限走（日志里会看到 `🩺 账号请求预算下调到 …`）；
- 静默期会自动降频：连续 4 次没有新消息后，轮询间隔逐级放大到 `idleHeartbeat`（默认 3 台及以上 4000ms），拉到消息立刻恢复原速，用来压低账号的总请求量。

```js
export default {
  llmConcurrency: 2, // 设成 1 就是一次只回答一台音箱
  idleHeartbeat: 4000, // 静默时最多每 4 秒拉一次（默认 3 台及以上已是 4000，填 0 关闭）
  speaker: [
    { did: "客厅音箱", heartbeat: 1200 }, // 一般不用填，默认已按台数自动放缓
    { did: "卧室音箱" },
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

按时间**倒序**记录本仓库相对 migpt-next 原版的变更。

### 2026-12-02 · 上限估计改为「软」的 + 每 5 分钟状态日志（`multi-speaker/2026-12-02.1615`）

一份 15 分钟的日志把上一版的结论推翻了，两点：

1. **38 次/分钟不是硬上限，只是当时的风险控制窗口在作用。** 日志里 15:24~15:30 连续四次在 38 被拒、降回 27/25，之后又爬回 38；但 15:32:59 再次到 38 时**没有被拒**，随后一路 44 → 51 → 59 → 60 次/分钟，连续三分钟零 999。如果按 .1530 的「硬上限」逻辑，额度会永久停在 36，反而比实测能到的 60 更差。
2. **15:36 之后一条日志都没有。** 这不是挂了，恰恰是稳态：额度不再变化、没有 999、没有空转，代码只在「状态变化」时打日志。但人没法区分「稳了」和「进程死了」。

对应改动（`packages/miot/src/utils/budget.ts`、`packages/next/src/index.ts`）：

- **额度上限 60 → 90**：3 台在 90 次/分钟时每台约 2.1 秒一轮，接近 `heartbeat`；60 已被实测证明不是天花板；
- **上限估计变成软的**：撞墙后仍按 `失败额度 × 0.95` 记录，但贴着上限时**每 3 分钟按 10% 往上试探**（不再是「5 分钟 +1」，那要 2 小时才摸到 60）；
- **旧上限会过期**：撞墙 15 分钟后仍一直稳定，就解除上限估计、回到硬上限 90 继续摸——小米的 999 多是几分钟的风控窗口，窗口过去上限就变了；
- **学到的额度落盘**：`MIGPT_STORE_DIR/.migpt-budget.json` 记住每个账号的 `rate/ceiling`，重启不再从 22 重新爬（重爬本身也是拿真实请求去试探，等于每次重启多打账号一轮）；
- **每 5 分钟一行状态日志**：`📊 运行 26 分钟 · 额度 60/90 次/分钟 · 3 台每台约 3.2 秒轮询 · 近 5 分钟零 999 · 已处理消息 4 条`。以后「没日志」= 真的停了，「有 📊」= 活着；
- **崩溃不再静默**：未捕获异常打 `💥 …（进程将退出）` 并带栈、未处理的 Promise 拒绝打 `❌ …（继续运行）`、收到 `SIGTERM/SIGINT` 打 `🛑 …（正常停止）`；退出前还会把学到的额度落盘；
- **网络层错误不再算成「被限流」**：`ECONNRESET socket hang up` 这类 keep-alive 死连接会**自动重试一次**（间隔 400ms），失败时只打一行 `🔌 …（已自动重试一次，不会降额）`，不降额、不重新登录、不进入限流退避。以前一次网络抖动会被记成「拉取失败」，攒几次就触发重新登录，而重登录本身又会惊动小米风控。

新增 `tests/budget-persist.test.mjs`（落盘 → 新实例读回、坏文件降级）、`tests/network-error.test.mjs`（连接层错误识别、不误判业务错误、网络错误不进入限流退避），`tests/budget.test.mjs` 补「上限会随稳定时间放宽」「撞墙 15 分钟后解除旧上限」「近 5 分钟 999 统计」，测试总数 77 → 85。

### 2026-12-02 · 记住「上限估计」，不再反复撞同一堵墙（`multi-speaker/2026-12-02.1530`）

> 注：本版把「36~37」当成临界点，后来被 `2026-12-02.1555` 的日志修正——那只是风控窗口内的假象，上限估计已改为可过期、可试探的「软上限」。

又是现场日志给出的证据：额度 `22 → 25 → 29 → 33 → 36 → 38` 时被 999，降到 27，然后一路爬回 `38` **再被拒一次**；第二次循环 `36 → 25 → 29 → 33 → 38` 又是同样的剧情。33、36 都稳、38 立刻挂，说明临界点在 36~37。

旧逻辑的毛病是**没有记忆**：降下来之后不知道刚才失败在哪，于是每两分钟爬回 38 撞一次。而每次 999 都会延长小米的风控窗口，越撞越难恢复。这次加了上限估计（`ceiling`）：

- **撞墙时记下失败额度**：`ceiling = 失败额度 × 0.95`（38 撞墙 → 上限估成 36），额度降到 `失败额度 × 0.85`（→ 32）；
- **回升到上限估计就停**：之前是无条件按 15% 爬，现在取 `min(rate + step, ceiling)`，爬回 36 就止步；
- **贴着上限时只做 +1 试探、间隔 5 分钟**：额度真放宽了能慢慢发现，没放宽也不会每两分钟挨一次；
- 撞墙日志把两个数都写出来：`🩺 账号请求预算下调到 32 次/分钟（38 次/分钟被 999 拒绝，上限估计改为 36；…）`。

按现场日志的时间线复现：`22 → 25 → 29 → 33 → 38 → 被拒 → 32 → 36`，之后**稳定在 36 不再被拒**（3 台每台约 5.3 秒一轮），再过 5 分钟试探到 37。旧逻辑则是每两分钟 `36 → 25 → 33 → 38 → 被拒` 循环一次。

`tests/budget.test.mjs` 增至 7 例（多一条「撞墙后记住上限、爬回去不再撞」），测试总数 77。

### 2026-12-02 · 预算调参 + 额度直接决定轮询节奏（`multi-speaker/2026-12-02.1510`）

跑满 11 分钟的现场日志给出了两件此前只能猜的事：**这个账号的真实临界点约 25 次/分钟**（22、24 稳、26 被拒），以及**999 一旦触发，会持续一小段时间**（26 被拒后 14 秒，降到 13 还是被拒）。旧逻辑在这儿有两个毛病：

1. **降额太狠、恢复太慢**：每次砍半，而回升只有 +2/分钟 —— 从 7 爬回 26 要 10 分钟以上。
2. **风控窗口内连环降额**：26 → 13 → 7（14 秒内两次），第二次根本不是「13 还太快」，而是窗口没过；额度被砸到地板，之后长时间低速。
3. **心跳 1.8 秒与额度完全脱节**：3 台按 1.8 秒轮询等于每分钟尝试 100 次，额度只有 8~26 次，于是大量「取号失败 → 跳过」，日志里的 `⏳` 全是空转。

对应改动（`packages/miot/src/utils/budget.ts`）：

- **初始额度 30 → 22**：实测 22/24 稳、26 挂，起步就用实测值，少一次「刚启动就挨 999」的锯齿；
- **降额 0.5 → 0.7**，且**一次风控窗口（30 秒）只降一档**：窗口内的后续 999 只刹车（清空令牌），不再连环降额；
- **回升按比例**：每 45 秒没被拒就 +15%（最少 +2），额度低时也能较快爬回来；
- **新增 `getBudgetPacingMs(key, speakers)`**：把额度换算成「每台该隔多久轮询一次」（`60/rate × 台数 × 1.05` 秒），轮询循环取 `max(heartbeat, pacing)` 作为实际间隔。额度 22 次/分钟 + 3 台 → 每台 8.6 秒一轮，**正好贴着额度**，不再空转；多留 5% 余量是为了不让令牌桶见底（否则 ±10% 抖动会让某台白等一整轮，延迟直接翻倍）；
- 限流退避也要服从额度（`max(退避, pacing)`）：额度只有个位数时「2 秒后重试」纯属白打；
- 「持续拿不到消息」的提示阈值 10 秒 → 60 秒（10 秒就报持续，在每台 8~20 秒一轮的节奏下完全是误报）；
- 第一次出现「额度才是瓶颈」时明说一次：`ℹ️ 账号（xxx）当前额度 22 次/分钟，是真正的瓶颈：3 台分摊后每台约 9 秒轮询一次`。

按现场日志的时间线复现，新逻辑下是：`22 → 25 → 29 → 被拒 → 20`（只降一档），第二次、第三次 999 不再降额，1.5 分钟后回到 26 次/分钟；旧逻辑则会 `26 → 13 → 7`，要 10 分钟以上才回来。

`tests/budget.test.mjs` 共 6 例（七折降额、风控窗口内只降一次、用尽跳过、比例回升、额度换算节奏、跳过不算失败），测试总数 76。

### 2026-12-02 · 日志时间戳 + 构建标记（解决「改了没生效」）

用户反馈「改了但日志没变」。这类问题靠猜没用，所以加了两样东西：

- **每行日志带时间戳**（`packages/utils/src/log-time.ts`，在 `start()` 里装一次）：直接包一层 `console`，引擎的 `🔥 问题`、小米请求的 `⚠️ 999`、`config.js` 里自己的 `console.log` 全都会带上 `[12-02 14:30:05]`，不用改每个调用点。时区默认 `Asia/Shanghai`（容器一般是 UTC，不指定会差 8 小时），可用 `MIGPT_LOG_TZ` / `TZ` 覆盖，`MIGPT_LOG_TIME=off` 关闭。实现上避开了 `node:util`，因为 `@mi-gpt/utils` 刻意不依赖 node 类型。
- **启动日志带构建标记**：`✅ 服务已启动...（...，构建 multi-speaker/2026-12-02.1430）`。这行字符串随 `packages/next/dist` 一起进镜像，**日志里显示哪个标记，容器里跑的就是哪一版**，一眼就能判断镜像到底有没有换成新的。
- 新增 `tests/log-time.test.mjs`（5 例）：默认格式、重复安装不叠加、`%s/%d` 占位符不被破坏、`off` 可关闭、时间字符串可排序。测试总数 69 → 74。

> 判断「镜像是不是新的」还有一条旁证：`⚠️ MiNA 请求失败` 这类 999 日志在旧版里每次请求都打，新版对 `999` 是**同一台音箱 5 分钟最多一条**。如果几分钟内同一台连着刷好几条，那一定不是新版。

### 2026-12-02 · 账号级自适应请求预算（AIMD）：从「全灭」变成「慢但能用」

现场日志里 999 之间夹着一条 `🔥 现在几点了` —— 这条是引擎收到消息时打的，说明**确实有一次请求成功拉到了对话记录**。同一个账号、同一批设备，一半请求被拒一半成功，这不是「封号」，也不是「设备不支持」，而是**速率超过了账号当前允许的额度**。

这种间歇限流用固定 `heartbeat` 治不了：调小就一直被拒，调大又白白牺牲响应速度（账号其实能承受更密）。所以按 TCP 拥塞控制的思路加了 `packages/miot/src/utils/budget.ts`：

- **账号级令牌桶**：所有音箱共用一口额度，从 30 次/分钟起步（3 台约等于每台 6 秒一次）；
- **乘性降低**：每次被 999/429 拒绝，额度砍半（最低 6 次/分钟）并立刻清空令牌，先刹车再恢复；
- **加性提高**：连续一分钟没被拒，额度 +2 次/分钟（最高 60），慢慢摸到账号的真实上限；
- **不阻塞**：拿不到名额就本轮跳过（`MiRequestError.kind === 'budget'`），由心跳节奏自然限速；`packages/next/src/message.ts` 明确把这类跳过**不计入失败、也不计入限流**，否则会误触发重连或越退越久；
- **日志可见**：`🩺 账号请求预算下调到 15 次/分钟（刚被 999…）`、`⏳ 请求预算已用尽…`（每分钟最多一条）。
- 新增 `tests/budget.test.mjs`（4 例）：降额不会跌破下限、预算用尽即跳过、稳定后回升、预算跳过不算失败。测试总数 65 → 69。

### 2026-12-02 · 999 恢复期：单台探活 + 冷却落盘 + 静默降频

现场日志：`✅ 已刷新 MiNA 凭证` 之后三台依旧全部 999。既然 token 确实变了还是被拒，就不是凭证问题，而是账号被风控之后**恢复动作本身在自伤**：冷却一到期，3 台循环几乎同时醒来一起探活，正好又踩中同一个风控判定，于是「冷却 → 解除 → 再冷却」无限循环。这一版针对恢复期做了三处改动：

- **恢复期单台探活**（`packages/miot/src/mi/mina.ts`）：冷却结束后进入 `pendingProbe` 状态，只有一台音箱能发出第一个请求，其余音箱直接返回「账号恢复中，先由一台音箱探活」且**不发网络请求**；探活成功后自动放开全部。持锁者若 15 秒内没醒（比如正卡在自己的退避里），资格转给下一台，避免互相干等。
- **冷却状态落盘**（同上，`MIGPT_STORE_DIR/.migpt-throttle.json`）：以前冷却只在内存，`docker restart` 一次就清零，重启后 3 台立刻打满，账号永远恢复不了。现在重启会继续等冷却结束；冷却最高档从 30 分钟延长到 60 分钟。
- **静默期自动降频**（`packages/next/src/index.ts`，新配置 `idleHeartbeat`）：连续 4 次没拉到新消息后，间隔按 1.8 倍逐级放大，上限 `idleHeartbeat`（默认：3 台及以上 4000ms，1~2 台关闭）；一旦拉到消息立刻回到正常 `heartbeat`。3 台场景下静默时的账号请求量约降到原来的 1/2。
- **结论日志不再含糊**（同上）：重登后 token 没变化时明确写「不是凭证问题，而是账号维度被限流/风控（或该设备不支持对话记录接口）」；最后一档冷却还会提示「停服 1~2 小时」。
- **新增 `tests/throttle-probe.test.mjs`**（2 例）：锁定「冷却期只允许一台探活」和「重启后继续冷却」两个行为。测试总数 63 → 65。

### 2026-12-02 · 全面体检：设备匹配、镜像内排障、规范与文档

- **did 匹配真正做到「大小写 / 空格 / mac 分隔符不敏感」**（`packages/miot/src/mi/{common,mina,miot}.ts`）：文档一直这么写，但绑定阶段用的是严格 `includes` —— 配置写 `aa-bb-cc-dd-ee-ff`、小米返回 `AA:BB:CC:DD:EE:FF` 就会「明明填对了却初始化失败」。现在先精确匹配、再归一化匹配，并新增 `tests/device-key.test.mjs`（5 例）。
- **镜像里的排障脚本可用**：`Dockerfile.local` 镜像里没有 `packages/` 目录，`tools/*.mjs` 原来硬编码 `packages/miot/dist`，`docker exec ... node /app/tools/diag-mina.mjs` 会直接报模块找不到。现在优先用源码目录、取不到则按包名解析；`Dockerfile.standalone` 也补上了 `COPY tools/`。
- **独立镜像的启动入口更稳**（`docker/start.mjs`）：pnpm 工作区根 `node_modules` 不一定软链了 `@mi-gpt/next`，改为优先从 `/app/packages/next/dist/index.js` 加载，取不到再按包名解析。
- **新增 `pnpm test` / `pnpm lint`**；`node --test` 63 例全通过（原 58 例 + 设备匹配 5 例），biome 零告警（顺手修掉 28 处格式/模板字符串/未使用变量问题）。
- **passToken 过期不再报天书**（`packages/miot/src/mi/account.ts`）：只配 passToken、且 token 失效时，原来会在 `md5(undefined)` 处抛出类型错误；现在直接提示「passToken 已失效，请重新获取或补充账号密码」。
- **登录被要求验证码时说人话**（同上）：小米返回 `87001 / captchaUrl` 时，以前打印「请检查账号密码是否正确」并甩出 `&&&START&&&{...}` 原始响应，很容易让人误以为密码错了；现在明确提示「需要验证码，请改用 passToken」，并给出过验证的两种办法。
- **启动不再刷 `MODULE_TYPELESS_PACKAGE_JSON` 警告**：根 `package.json` 补上 `"type": "module"`（`config.js`、`tools/*.mjs` 本来就是 ESM，行为不变），容器日志干净很多。
- README 修正测试数量、本地构建命令与 TTS 兼容性问答。

### 2026-12-02 · 配置层面的三个隐性诱因（代理 / 登录缓存 / 重复登录）

三台音箱持续 999 不全是「限流」，配置和部署方式也在推着账号往风控上走：

- **小米请求不再跟随 `HTTP_PROXY`**（`packages/miot/src/utils/http.ts`）：以前只要设了代理（多数是为了访问 OpenAI），小米的登录、对话记录请求也一起从代理出口走，出口 IP 一变就会被判定异地登录，直接回 999 且重登录无效。现在**默认直连小米**，需要代理时显式设 `MIGPT_MI_PROXY=1`（或 `MIGPT_MI_PROXY=http://ip:port`）。
- **登录缓存可持久化**（`packages/miot/src/mi/index.ts`）：`.mi.json` 支持 `MIGPT_STORE_DIR` 指定目录，容器里挂数据卷后 `deviceId` 不再每次重启都变（新 `deviceId` = 小米眼里又多了一台新设备）。
- **同账号只登录一次**（`packages/next/src/service.ts`）：`getMiNA` / `getMIoT` 每调用一次就是一次完整登录，3 台音箱启动时原本要打 6 次登录；现在按 `userId` 缓存登录态，其余音箱只做设备绑定（`device_list`），启动登录次数从 2N 降到 2。
- **新增配置体检** `tools/check-config.mjs`（`pnpm check`）：纯本地检查占位符、`userId` 是否为纯数字、did 重复、`heartbeat` 过小、`callAIKeywords: []`、`baseURL` 结尾斜杠、代理设置、`.mi.json` 缺失等。
- `tests/miot-proxy.test.mjs` 改为两个用例（默认直连 / `MIGPT_MI_PROXY=1` 才走代理），`node --test` 共 58 例通过。

### 2026-12-02 · 999 的第二种可能：凭证失效伪装 + 账号级冷却

**背景**：三台音箱共用一个小米账号，即使把心跳放宽、请求串行化之后，日志仍然三台轮流刷 999。这说明问题不在「某台设备不支持」，而是账号层面被整体拒绝了。

- **999 不再一口咬定为限流**（`packages/miot/src/mi/mina.ts`）：连续 3 次 999 后先**重新登录一次**。小米对失效的 micoapi token 也可能回 999 而不是 401，此时重新登录后 `serviceToken` 会变、请求立刻恢复；只有 token 没变才判定为真的限流。
- **账号级冷却**（`mina.ts`）：判定为限流后，同一 `userId` 下的**所有音箱一起停**，30s → 2min → 5min → 15min → 30min 逐级加长，期间**一个请求都不发**，让风控窗口自然过期；任意一次请求成功即清零，回到正常节奏。
- **默认心跳按台数自动放缓**（`packages/next/src/index.ts`）：未显式配置 `heartbeat` 时，1 台 1000ms / 2 台 1400ms / 3 台 1800ms / 4 台及以上 2000ms，把账号级请求频率压在 1 次/秒附近。
- **日志再降噪**（`packages/miot/src/utils/log.ts`、`packages/next/src/index.ts`）：999 / 429 的失败日志间隔 60 秒 → 5 分钟；轮询层提示改为 10 分钟一条，并带上冷却剩余时间。
- **新增排障脚本** `tools/diag-mina.mjs`（`pnpm diag`）：重新登录 → 打印账号下所有音箱的 name / deviceID / hardware → 对每台真实请求对话记录接口并打印原始 `code` → 直接给出「接口正常 / 账号级问题 / 个别设备不支持」的结论。`Dockerfile.local` 已把它打进镜像，可 `docker exec -it <容器> node /app/tools/diag-mina.mjs`。
- 新增 `tests/throttle-cooldown.test.mjs`（2 例），`node --test` 共 57 例通过。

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

> 当前状态：`pnpm build` 8 个包全部成功，`pnpm test`（`node --test tests/*.test.mjs`）63 个用例全部通过，`pnpm lint` 无告警。

## 本地构建

```shell
pnpm install
pnpm build
pnpm test     # 63 个用例：多音箱 / 型号指令 / 共用账号 / 限流冷却 / 设备匹配…
pnpm lint     # biome 规范检查
```

## 常见问题

**问：一直提示登录失败？**
答：小米账号触发了安全验证，改用 `passToken` 登录。
**问：小爱还是抢话？**
答：本版已大幅缓解（会先播「正在思考中」占位、再真正打断小爱）。
**问：控制台有 AI 回答，但音箱播的还是小爱自己的话？**
答：多半是 TTS 指令和型号不匹配。本版已内置型号对照表并按型号自动选择（LX01 / S12A 是 `[5, 1]`，其余多为 `[5, 3]`）；若你的型号没被自动识别，在 `config.js` 里手动填 `model` 或 `ttsCommand` 即可（启动日志会打印实际使用的指令与型号）。
**问：`docker build` 报 `403 Forbidden` / `免费节点当前繁忙` / `failed to resolve source metadata`？**
答：镜像加速器被限流了，跟代码无关。用 `--build-arg BASE_IMAGE=<可用加速器>/idootop/migpt-next:latest` 换源构建，或先 `docker pull` + `docker tag` 打回官方 tag；也可以直接用 `Dockerfile.standalone` 从源码构建。详见上文「加速器拉取失败」。
**问：日志出现 `⚠️ MiNA 请求失败（getConversations）：999`？**
答：`999` 是小米对话记录接口的「拒绝服务」码，只有两种可能：**①账号级限流**（同一账号多台设备轮询太密）；**②micoapi 的 serviceToken 已失效**（小米有时用 999 伪装 401）。
判断方法很简单：**三台同时 999 → 账号级问题**（限流或凭证），跟单台型号无关，调大某台的 `heartbeat` 没用；只有某一台长期 999、其他台正常，才是那台设备不支持对话记录接口。
新版已自动处理：连续 3 次 999 先重新登录一次（token 变了就自动恢复）；token 没变说明不是凭证问题，**整个账号冷却** 30s→2m→5m→15m→30m→60m，期间一个请求都不发。冷却结束后**只让一台音箱先探活**，成功一次才放开其余音箱——过去 3 台在冷却到期时同时探活，往往立刻又被打回 999，于是永远走不出「冷却→解除→再冷却」的循环。冷却状态会写进 `MIGPT_STORE_DIR/.migpt-throttle.json`，**重启不会让冷却提前失效**（删掉这个文件可以强制清零，但账号没解封的话会立刻又进冷却）。
补充一个快速判断：把 `config.js` 里只留**一台**音箱再跑，若单台也一直 999，就是账号级问题（换网络 / 等风控过期 / 过一遍小米安全验证）；单台正常、三台齐上才 999，才是请求频率问题。

**最有用的一条判断**：日志里如果除了 999 还**偶尔冒出一条 `🔥 你的问题`**，说明接口没被封，只是速率超标——新版会自动降速适配（`🩺 账号请求预算下调到 N 次/分钟`），并把轮询节奏直接对齐额度，不需要你手改 `heartbeat`，代价是响应慢几秒到十几秒。反过来，一条 `🔥` 都没有、连续几十分钟全是 999，那就是账号被限制或设备不支持，只能停服等或用 `pnpm diag` 定位。

**日志突然「安静」了，多半是好事**：新版只在状态变化时打日志（升额、降额、被拒、空转），额度稳定后可以几十分钟没有一行输出。为了能区分「稳了」和「进程挂了」，加了每 5 分钟一条心跳：

```
📊 运行 26 分钟 · 额度 60/90 次/分钟 · 3 台每台约 3.2 秒轮询 · 近 5 分钟零 999 · 已处理消息 4 条
```

**看不到 📊 就是进程真的停了**（或跑的是旧镜像，旧版没有这行）。

## 排障：收不到消息 / 一直 999

### 先确认「容器里跑的到底是不是新代码」

改了代码、重建镜像、日志却一模一样，九成是下面某一步没做：

```shell
# 1) Dockerfile.local 用的是本地 dist，不构建就等于还在跑旧代码
pnpm build

# 2) 重建镜像后，必须删掉旧容器再起（只 restart 用的还是旧镜像）
docker rm -f migpt-next
docker build -f Dockerfile.local -t migpt-next:local .
docker run -d --name migpt-next ... migpt-next:local

# 3) compose 用户：up 默认不重建
docker compose up -d --build --force-recreate
```

**三步验证，任何一个不对就说明没更新**：

| 看什么 | 新版应该长这样 |
|---|---|
| 启动行 | `✅ 服务已启动...（...，构建 multi-speaker/2026-12-02.1615）` |
| 每行前缀 | `[12-02 14:30:05] ⚠️ MiNA 请求失败…` |
| 999 频率 | 同一台音箱 **5 分钟最多一条**；几分钟内连刷多条 = 旧版 |
| 节奏提示 | 额度不够时出现一条 `ℹ️ …当前额度 N 次/分钟，是真正的瓶颈` |
| 状态心跳 | 每 5 分钟一行 `📊 运行 N 分钟 · 额度 x/y 次/分钟 …`；**没有这行说明进程停了** |

```shell
pnpm diag
# 或：node tools/diag-mina.mjs --rounds 3
```

容器里跑（`Dockerfile.local` 与 `Dockerfile.standalone` 都已把脚本打进镜像）：

```shell
docker exec -it <容器名> node /app/tools/diag-mina.mjs
docker exec -it <容器名> node /app/tools/check-config.mjs
```

它会：重新登录（不复用 `.mi.json` 旧 token）→ 打印账号下所有音箱的 `name / deviceID / hardware`（确认 did 到底有没有匹配上）→ 对每台真实请求一次对话记录接口并打印原始 `code` → 给出结论：

| 输出 | 含义 | 处理 |
|---|---|---|
| 全部 `code=0` | 接口正常 | 问题在轮询节奏或 did 路由，不在账号 |
| 全部 `code=999` | 账号级（风控或凭证） | 换网络再跑一次；仍全 999 就**彻底停 1~2 小时**（不只是停止轮询，是别跑任何拉对话记录的程序），账号风控窗口以小时计 |
| 只有部分台 `code=999` | 个别设备不支持对话记录接口 | 把这些设备从 `config.js` 去掉，其余不受影响 |
| 登录 / 匹配失败 | 账号或 did 配错 | 检查 userId + password / passToken、did 是否与设备名完全一致 |

### 配置层面还有这些坑（都会表现成 999 / 收不到消息）

| 检查项 | 为什么会出问题 | 怎么处理 |
|---|---|---|
| **小米请求走了代理** | 为访问 OpenAI 设了 `HTTP_PROXY`，以前小米的登录和对话记录请求也一起走代理；出口 IP 一变，小米判定异地登录 → `999` | 新版**默认直连小米**（代理只影响 AI 请求）；确实需要代理时设 `MIGPT_MI_PROXY=1`，且保证出口 IP 稳定 |
| **`.mi.json` 没持久化** | 每次重启都重新登录并生成新的 `deviceId`，多台音箱反复重启 = 账号连续出现「新设备」 | 挂数据卷并设 `MIGPT_STORE_DIR`（见快速开始第 4 步） |
| **同一账号开了多份服务** | 本地调试 + NAS/容器同时跑，token 互相顶、请求量翻倍 | 只保留一份在跑，`docker ps` / 另一台机器都确认一下 |
| **启动瞬间密集登录** | 3 台音箱 × 2 个服务 = 6 次完整登录，全挤在几秒内 | 新版同账号**只登录一次**，其余音箱复用登录态只绑定设备 |
| **账号刚改过密码 / 退出过登录** | 旧 passToken 或旧缓存失效，接口只回 999 不回 401 | 跑 `pnpm diag` 看是否全 999；必要时删掉 `.mi.json` 后用新密码启动 |

```shell
pnpm check   # 配置体检：占位符、userId 格式、did 重复、心跳、代理、登录缓存、关键词
```

**问：运行几天后突然不理人了，日志也没有报错？**
答：这是老版本的凭证过期问题（MIoT 的 401 被 `validateStatus` 当成成功响应，永远不触发重新登录；拉取失败又被当成「没有新消息」静默吞掉）。现已修复：检测到 401 会重新登录并用新凭证重试，连续 3 次拉取失败会自动重连并按 1/5/15/30 分钟退避。若日志出现「❌ 重连失败」或「⚠️ MiNA 请求失败」，说明账号密码 / passToken 已失效，需要更新配置后重启。

## 免责声明

本项目仅供学习研究，与小米官方无关，请勿用于商业用途。继续使用即代表同意 [用户协议](agreement.md)。

## License

MIT License © 2024-PRESENT [Del Wang](https://del.wang)
