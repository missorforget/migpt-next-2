/**
 * 小爱「自己说答不上来」的话术特征
 *
 * 拆成数组逐条维护，方便增删和定位误判（合并成一条超长正则时很难看清命中了哪段）。
 * 注意「我要/还/得/会 …学习」这一条不能写成单独的 `需要`：
 * 「孩子需要再学习一下基础知识」「你需要再学习吗」都是正常回答，
 * 而它是目前唯一接管入口，误判成失败就会把正常回答也接管掉。
 */
const kXiaoAIAnswerFailurePatterns = [
  /我(?:还|暂时|暂不|也)?(?:不知道|不知道咋说|不太清楚|不支持|不会|回答不上)/i,
  /不太清楚/i,
  /无法(?:回答|理解|获取|处理)/i,
  /没法回答/i,
  /回答不了/i,
  /没听懂/i,
  /不明白.{0,8}(?:说|意思)/i,
  /换个问题/i,
  /我还在学习/i,
  /(?:我的|知识|认知|能力).{0,2}盲区/i,
  /难倒我/i,
  /我(?:要|还|得|会).{0,3}(?:加紧|继续|再).{0,3}学习/i,
  /(?:你|我).{0,4}(?:问住|难住)了/i,
  /被难住了(?:诶|呢|呀|哦)?/i,
  /暂不支持(?:该|此)?功能/i,
  /不知道咋说/i,
  /还.{0,4}(?:支持.{0,6}功能|学习)/i,
  /不如换.{0,6}(?:方式|问题|说)/i,
  /超出.{0,6}(?:能力|范围)/i,
  /(?:没有|无法)找到.{0,8}(?:答案|结果|内容)/i,
  /(?:暂时|还)回答不/i,
];

function isXiaoAIAnswerFailure(text) {
  return kXiaoAIAnswerFailurePatterns.some((pattern) => pattern.test(text));
}

/**
 * 让消息来源的音箱播报一段文字
 *
 * 优先走引擎的 say()：它会按音箱型号自动选择正确的 TTS 指令
 * （LX01 / S12A 是 [5, 1]，LX06/L09A/X08A/X08E/智能家庭屏 等是 [5, 3]），
 * 老版本引擎没有 say() 时，回退到该型号的 TTS 指令（再兜底 [5, 3]）。
 */
async function speak(engine, msg, text, signal) {
  // 超时或服务已停止时不再开口：不再下发任何 TTS 分块
  if (signal?.aborted) {
    return false;
  }
  const did = msg.metadata?.did;
  if (typeof engine.say === 'function') {
    return signal ? engine.say(text, did, { signal }) : engine.say(text, did);
  }
  const MiOT = typeof engine.getMiOT === 'function' ? engine.getMiOT(did) : engine.MiOT;
  if (!MiOT) {
    console.warn(`⚠️ 未找到音箱（${did ?? '默认'}）的 MIoT 服务，已跳过播报`);
    return false;
  }
  const [siid, aiid] = (typeof engine.getSpeakerCapability === 'function'
    ? engine.getSpeakerCapability(did)?.ttsCommand
    : undefined) ?? [5, 3];
  return MiOT.doAction(siid, aiid, text);
}

/** 「关键词没配好」这条提示只说一次，避免每条消息都刷一遍 */
let callKeywordHintShown = false;

/**
 * 所有运行参数都在这个文件里配。环境变量只剩一个必须的：
 *
 * - MIGPT_CONFIG  Dockerfile.standalone / docker/start.mjs 去哪里读这份配置
 *                 （默认 /app/config.js）。这是「配置本身的位置」，没法写进配置里；
 *
 * 以前需要 `-e` 传的 6 项现在都是下面的字段，**不需要再在 docker run 里写 -e**：
 *
 * | 旧环境变量      | config.js 字段 | 说明 |
 * | --------------- | -------------- | ---- |
 * | MIGPT_MAX_RATE  | maxRate        | 账号总请求量（次/分钟），3 台跑满心跳要 100 |
 * | MIGPT_ADAPTIVE  | adaptive       | 是否启用自适应额度（默认 false） |
 * | MIGPT_STORE_DIR | storeDir       | 登录缓存/冷却/额度的落盘目录 |
 * | MIGPT_MI_PROXY  | miProxy        | 小米接口是否走代理（默认直连） |
 * | MIGPT_LOG_TIME  | logTime        | 日志时间戳开关（默认开） |
 * | MIGPT_LOG_TZ    | logTz          | 日志时区（默认 Asia/Shanghai） |
 *
 * 优先级：config.js 里写了就用它；没写才看环境变量；都没有用默认值。
 * 改完配置先跑 `pnpm check` 体检，再启动服务。
 */
/**
 * @type {import('./packages/next/dist/index.js').MiGPTConfig}
 *
 * 这一行必须紧贴 `export default`：JSDoc 只认「紧挨着」的那一段注释，
 * 中间再插一段说明文字，编辑器里的字段补全和类型检查就全没了。
 *
 * 用相对路径而不是 `@mi-gpt/next`：这个包里没有把 workspace 包链接到根
 * `node_modules`，写成包名会解析失败、`@type` 直接退化成 any（字段名打错也不报错）。
 */
export default {
  debug: false, // 是否开启调试模式

  /**
   * 账号级请求额度（次/分钟，1~600）
   *
   * 本项目自己加的闸，用来避免多台音箱共用一个账号时踩 999
   * （上游 migpt-next / xiaogpt 没有这个限制，它们就是每台 1 秒裸轮询）。
   *
   * 3 台音箱的对应关系（心跳 1.8 秒是下限，再高也不会更快）：
   * - 100：每台 1.8 秒一轮，账号 ≈100 次/分钟，最跟手（正好等于 3×心跳的需求）
   * - 90 ：每台 2.0 秒，想快又留一点余量
   * - 60 ：每台 3 秒一轮，账号 ≈60 次/分钟，日常够用、账号压力小
   * - 30 ：每台 6.3 秒，账号被风控过、先求稳
   *
   * 为什么不再往上调：3 台心跳就是 1.8 秒，实测 300 和 100 完全一样（都是 ≈100 次/分钟），
   * 调大只是把账号保护白白让出去。9 台以内 100 都够，真加到更多台再往上调。
   *
   * 判断依据看日志里的 📊：`额度 100/100 次/分钟（实测 97）`，
   * 实测明显低于额度说明是心跳在限速，调大 maxRate 没用；
   * 999 变多说明额度给多了，往下调到 90 或 60。
   *
   * 实测记录（2026-12-06）：同一账号、3 台、实测 85 次/分钟，整夜 999 约 5%，
   * 且三台会在同一窗口内一起被拒——说明当时这个账号的容忍度低于 85。
   * 这类接口的限制是风控式、会随账号历史浮动，不是固定配额，所以「昨天 100 没事」
   * 不代表今天也行。遇到这种情况先降到 70（每台 2.6 秒），别只靠重试硬扛。
   */
  maxRate: 100,

  /**
   * 是否启用自适应额度（AIMD）
   *
   * 默认 false：遇到 999 只跳过本轮、不降速，和原版 migpt-next / xiaogpt 一致。
   * 只有确认「账号确实被速率卡住」（只剩一台也满屏 999）才值得设 true 打开学习。
   */
  adaptive: false,

  /**
   * 运行数据目录（留空 = 启动目录）
   *
   * 这里放三样东西，**一定要落在持久化目录**：
   * - `.mi.json`：登录缓存（deviceId / serviceToken），丢了就等于每次重启都当新设备登录，
   *   很容易被小米判定异常（典型表现就是对话记录接口一直 999）；
   * - `.migpt-throttle.json`：限流冷却截止时间，丢了重启后 3 台会立刻一起打满；
   * - `.migpt-budget.json`：自适应模式下学到的额度（仅 adaptive: true 时写）。
   *
   * 本机跑可以留空（就写在当前目录）；Docker 里写数据卷路径：
   * ```yaml
   * volumes: ["./data:/app/data"]
   * # config.js: storeDir: '/app/data'
   * ```
   */
  storeDir: '',

  /**
   * 小米接口是否走代理
   *
   * 默认 false（直连）：很多人设代理只是为了访问 OpenAI，结果小米的登录、
   * 对话记录请求也一起从代理出口出去，出口 IP 一变就会被判定「异地登录」，
   * 直接回 code 999，重登录、调心跳都没用。
   *
   * - false：直连（默认）
   * - true：走系统代理（HTTP_PROXY / HTTPS_PROXY）
   * - 'http://127.0.0.1:7890'：指定代理地址
   */
  miProxy: false,

  /**
   * 日志是否加时间戳（默认开）
   *
   * 常驻服务排障时没有时间戳，很难对上「几点说的什么、几点开始出错」。
   */
  logTime: true,

  /**
   * 日志时间戳的时区（默认 Asia/Shanghai）
   *
   * 容器默认是 UTC，不写会出现「日志比本地慢 8 小时」的错觉。
   */
  logTz: 'Asia/Shanghai',

  /**
   * 同时进行的 AI 请求上限（默认 2）
   *
   * 每台音箱都有独立的轮询循环，可以同时被唤醒、同时回复；
   * 这里限制的是「真正在调 AI」的并发数，避免多台一起提问把上游 API 打到限流。
   * 设为 1 就是一次只回答一台音箱（排队，不丢消息）。
   */
  llmConcurrency: 2,

  /**
   * 静默期轮询间隔上限（毫秒，0 = 关闭）
   *
   * 一段时间没新消息后，轮询会自动放缓，最多放到这个间隔；拉到消息立刻回到正常心跳。
   * 默认 0（关闭）：节奏完全交给 maxRate 的令牌桶决定。
   *
   * 以前 3 台默认开 4000，实测反而变慢：额度算出来每台 3.15 秒，被它压到 4 秒一轮
   * （账号 45 次/分钟），额度一点没省下来。现在默认关；只有「反复 999、又不想把
   * maxRate 调小」时，才把它设成 4000~6000 让空闲期少发点请求。
   */
  idleHeartbeat: 0,

  /**
   * 共享的小米账号：多个音箱共用一个账号时，只需在这里写一次，
   * 下面 speaker 数组里的每台音箱只填各自的 did 即可（userId / password 为可选项）。
   *
   * 也兼容旧写法：把账号写在数组里第一个音箱上，其余音箱会自动继承。
   * 如果某台音箱属于另一个小米账号，在它自己的配置里单独写账号即可覆盖。
   */
  account: {
    /**
     * 小米 ID（一串数字）
     *
     * 注意：不是手机号或邮箱，请在小米账号「个人信息」-「小米 ID」查看
     */
    userId: 'xiaomizhanghaoidxxxx',
    /**
     * 小米账号登录密码
     *
     * 如果提示登录失败，请改用 passToken 登录
     */
    password: 'xiaomizhanghaomimaxxxx',
    /**
     * （可选）小米账号 passToken，与 userId + password 二选一
     *
     * 获取教程：https://github.com/idootop/migpt-next/issues/4
     */
    // passToken: 'xiaomizhanghaopasstokenxxxx',
  },

  /**
   * 音箱配置（支持多音箱，兼容多个型号）
   *
   * 支持两种写法：
   * 1. speaker: { did, userId, password, ... }              单个音箱（兼容旧版）
   * 2. speaker: [{ did: '音箱A' }, { did: '音箱B' }]         多个音箱（不同型号可混搭）
   *    也可以写成 speakers: [{ ... }, { ... }]
   *
   * 共用一个小米账号时只需分别填写 did；每台音箱也能单独配置不同账号
   */
  speaker: [
    {
      /**
       * 音箱标识：可以填米家里的「设备名称」「备注名」「miotDID」或「mac 地址」，任选其一
       *
       * - 名称：'客厅音箱'（与米家里显示的完全一致，注意错别字/空格/大小写，
       *   比如「音响」和「音箱」不是一回事）
       * - miotDID：纯数字串，改名后也不会失效，多音箱时最稳
       * - mac：'AA:BB:CC:DD:EE:FF'（大小写、分隔符不敏感）
       *
       * ⚠️ 多音箱时每项必须能唯一区分：如果两台音箱名称相同，
       * 请改用各自的 miotDID 或 mac，否则会被当成同一台设备跳过。
       *
       * 找不到设备时，打开上面的 debug 选项，日志里会打印真实的 name / miotDID / mac。
       */
      did: '小爱音箱Play',
      /**
       * （可选）音箱型号，一般会自动识别，识别不到时可手动填写
       *
       * 不同型号的 TTS/唤醒指令不一样，内置对照表如下：
       * - LX01（小爱音箱）      TTS [5, 1]  唤醒 [5, 3]
       * - S12A（小爱音箱 二代） TTS [5, 1]  唤醒 [5, 3]
       * - LX06（小爱音箱 Pro）  TTS [5, 3]  唤醒 [5, 4]
       * - L09A（小爱音箱 Art）  TTS [5, 3]  唤醒 [5, 4]
       * - X08A（小爱音箱 Play） TTS [5, 3]  唤醒 [5, 5]
       * - X08E（小爱音箱 Play） TTS [5, 3]  唤醒 [5, 4]
       * - L05B / L05C / L06A / L07A   TTS [5, 3]  唤醒 [5, 4]
       * - 智能家庭屏系列        TTS [5, 3]  唤醒 [5, 4]
       *
       * 未收录的型号默认按 TTS [5, 3] / 唤醒 [5, 4] 处理
       */
      // model: 'LX06',
      /**
       * （可选）自定义指令，特殊固件需要时可以覆盖，格式：[siid, aiid]
       */
      // ttsCommand: [5, 3],
      // wakeUpCommand: [5, 4],
      /**
       * （可选）播放状态查询指令 [siid, piid, playingValue]
       *
       * 分块播报默认用 MiNA 的 `player_get_play_status` 判断这一段有没有念完，
       * 这样两台同型号音箱不会一台停顿、一台重叠。只有部分型号 MiNA 状态不准，
       * 才需要改成 MIoT 属性，比如 `playingCommand: [3, 1, 1]`。
       */
      // playingCommand: [3, 1, 1],
      /**
       * （可选）播放状态检测参数
       *
       * checkTTSStatusAfter：下发 TTS 后多久开始查询（秒，默认按估算时长提前 3 秒）
       * checkInterval：查询间隔（毫秒，默认 800，最低 500）
       * ttsStatusCheck：设为 false 时关闭状态回读，退回固定语速估算
       *
       * 状态查询走的是 ubus / MIoT，不占轮询额度，但小米那边算请求。
       * 所以它有一条独立的小预算（35 次/分钟，按账号共享），用光就按估算等待；
       * 一块估算不足 6 秒的短句则完全不查，把预算留给长句。
       *
       * 觉得句间停顿明显时，先调小 checkInterval（如 500）：发现「念完了」
       * 越早，下一块接得越紧。调大反而会让接缝变成两三秒的静默。
       *
       * 注意：写了 checkTTSStatusAfter 就等于放弃默认的「1.5 秒早期确认」，
       * 改成从那一秒起每 checkInterval 查一次。非必要别填，让它走默认。
       */
      // checkTTSStatusAfter: 3,
      // checkInterval: 800,
      // ttsStatusCheck: true,
      /**
       * （可选）这台音箱的轮询间隔（毫秒，最低 500）
       *
       * 不填时按在线音箱数量自动放缓：
       *   1 台 1000、2 台 1400、3 台 1800、4 台及以上 2000。
       * 因为多台共用一个小米账号时，请求频率看的是「账号总和」，
       * 3 台各 500ms ≈ 每秒 6 次，很容易被对话记录接口限流（日志出现 `999`）。
       * 只有确实想要更快响应时才需要手动填，比如单台设 800。
       *
       * 注意：这里填的是「最快间隔」。实际间隔取「本值」和「账号额度 ÷ 台数」
       * 中较大的那个（额度由 maxRate 决定，默认 100 次/分钟，3 台正好等于心跳 1.8 秒），
       * 所以看到每台 5 秒才轮询一次时，说明是额度在限制，调小这里没用。
       * 默认模式下遇到 999 不会自动降速（只跳过本轮）；只有设了
       * adaptive: true 才会根据失败情况自动调额度。
       */
      // heartbeat: 1000,
    },
    {
      // 第二个音箱（不同型号也可以），共用顶层 account，不需要重复写账号
      did: '小爱音箱Pro',
      // model: 'LX06', // 一般会自动识别，无需填写
      // heartbeat: 1000, // 每台音箱可以有不同的轮询间隔
      // 如果这台音箱属于另一个账号，在这里单独写即可覆盖顶层：
      // userId: '另一个小米ID', password: '另一个密码',
    },
  ],
  openai: {
    enableProxy: true,
    /**
     * 你的大模型服务提供商的接口地址
     *
     * 支持兼容 OpenAI 接口的大模型服务，比如：DeepSeek V3 等
     *
     * 注意：一般以 /v1 结尾，不包含 /chat/completions 部分
     * - ✅ https://api.openai.com/v1
     * - ❌ https://api.openai.com/v1/（最后多了一个 /
     * - ❌ https://api.openai.com/v1/chat/completions（不需要加 /chat/completions）
     */
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3', //这里是火山引擎 baseURL示例
    /**
     * API 密钥
     */
    apiKey: 'apikeyxxxxxxxxxxxxxxxxxxx',
    /**
     * 模型名称，注意这里填的是火山引擎的模型接入点，ep 开头
     */
    model: 'ep-202608xxxxxxxxx',
    /**
     * 单次请求超时（毫秒，默认 120000 = 2 分钟）
     *
     * 上游卡住（服务端不返回、TCP 半开）时，这台音箱会一直占着「正在处理」，
     * 之后每条消息都被跳过，表现就是「喊它没反应」。默认 2 分钟自动放弃、继续轮询，
     * 想放宽就取消下面这行的注释（openai-node 自己的默认值是 10 分钟，太久了）。
     */
    // timeout: 120000,
    /**
     * 按需联网：由模型判断当前问题是否需要搜索最新信息。
     */
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
    },
    /**
     * 扩展配置
     */
    extra: {
      /**
       * 请求超时时间（毫秒），默认 30 秒
       */
      requestOptions: {
        timeout: 60000,
      },
    },
  },
  prompt: {
    /**
     * 系统提示词，如需关闭可设置为：''（空字符串）
     */
    system: '你是一个智能助手，请用简洁的语言回答用户的问题，每次回答控制在150字以内。',
  },
  context: {
    /**
     * 每次对话携带的最大历史消息数（如需关闭可设置为：0）
     */
    historyMaxLength: 10,
  },
  /**
   * 流式响应配置
   */
  stream: {
    /**
     * 单次响应的最大长度（控制分句大小）
     * 小爱音箱 L05B 对 TTS 文本长度有限制，建议不超过 100
     */
    maxReplyLength: 100,
  },
  /**
   * 只回答以下关键词开头的消息
   *
   * 三种写法语义完全不同，别写错（中文口语很难刚好以某个词开头，所以默认全触发）：
   *
   * - `['']`    ：**全部触发**（空串对任何文本都 startsWith，是「不限制」的写法）
   * - `[]`      ：**全部跳过**（空数组不是「不限制」，是「一条都不答」——最容易踩的坑）
   * - `['请', '你']`：只答以「请」「你」开头的，像「现在几点啦」这种会被跳过
   *
   * 被跳过时日志会打 `💤 未匹配 callAIKeywords`，第一次还会带上当前值和改法。
   *
   * 注意：**不要把这行删掉**。删了不是「不限制」，而是退回引擎默认的 `['请', '你']`，
   * 于是「现在几点啦」这类正常提问会被直接跳过（现场踩过，还以为是服务卡了）。
   */
  callAIKeywords: [''],
  /**
   * 自定义消息回复
   *
   * 多音箱场景：消息轮询会自动在 msg.metadata.did 标记消息来自哪个音箱，
   * 通过 engine.getSpeaker(msg) / engine.getMiOT(did) 可路由到对应的音箱
   */
  async onMessage(engine, msg) {
    // 多音箱时，所有「某一条消息」的日志都带上来源，避免只知道有人说话、
    // 却不知道是哪台音箱。统计类日志（📊）保持账号级汇总，不加前缀。
    const speakerPrefix = msg.metadata?.did ? `音箱（${msg.metadata.did}） ` : '';
    const keywords = engine.config.callAIKeywords ?? [];
    if (!keywords.some((keyword) => msg.text.startsWith(keyword))) {
      // 以前这里直接 return：日志里只留一行 🔥 然后再无下文，
      // 分不清是「故意不回答」还是「卡住了」，所以补一行说明。
      console.log(`💤 ${speakerPrefix}未匹配 callAIKeywords，跳过：${msg.text}`);
      // 空数组 = 全部跳过，这是最常见的配错方式（大概率是想写「不限制」）。
      // 第一次命中时把当前值和改法一起打出来，省得对着 💤 猜。
      if (!callKeywordHintShown) {
        callKeywordHintShown = true;
        const current = keywords.length ? JSON.stringify(keywords) : '[]（空数组 = 一条都不答）';
        console.log(
          `   ↳ 当前 callAIKeywords = ${current}；想让所有消息都触发 AI 就写成 ['']，只答特定开头写成 ['请', '你']（本条提示只说一次）`,
        );
      }
      return;
    }

    const xiaoAIAnswer =
      typeof msg.metadata?.xiaoAIAnswer === 'string' ? msg.metadata.xiaoAIAnswer.trim() : '';
    if (xiaoAIAnswer && !isXiaoAIAnswerFailure(xiaoAIAnswer)) {
      console.log(`🔈 ${speakerPrefix}保留小爱原生回答：${xiaoAIAnswer}`);
      return { handled: true };
    }
    if (!xiaoAIAnswer) {
      // 没有原生回答 ≠ 小爱答不上来。
      //
      // 停止 / 暂停 / 切歌、定闹钟、开关灯这些本地动作，小爱在音箱上直接执行，
      // 多数型号不把 TTS 回答写进对话记录。把它交给外接 LLM 只会换来一句
      // 「我无法直接控制你的设备」，还会打断正在播的东西——而小爱其实早就办好了。
      //
      // 所以这里不接话、也不去猜「哪些词算本地指令」（那种名单永远列不全）。
      // 唯一该接管的入口在下面：小爱**自己说了**答不上来，也就是
      // isXiaoAIAnswerFailure 命中的失败话术。原则是「只处理音箱原生处理不了的」。
      console.log(`⏳ ${speakerPrefix}没有原生回答，视为小爱已本地处理，不接话：${msg.text}`);
      return { handled: true };
    }
    console.log(`🤖 ${speakerPrefix}小爱无法回答，切换外接 LLM：${xiaoAIAnswer}`);

    // 消息来源音箱（多音箱时路由到对应的音箱；找不到来源时保持兼容旧行为）
    const speaker = engine.getSpeaker ? engine.getSpeaker(msg) : engine.speaker;
    if (msg.metadata?.did) {
      console.log(`📢 来自音箱（${msg.metadata.did}）的消息：${msg.text}`);
    }

    // 这条消息处理链路的取消信号（超时 / 停止服务时由引擎触发）：
    // 触发后不再调 LLM、不再播报（包括报错话术），避免旧任务继续占用资源或迟到出声。
    const signal =
      typeof engine.getProcessSignal === 'function' ? engine.getProcessSignal(msg) : undefined;
    const cancelled = () => !!signal?.aborted;
    if (cancelled()) {
      return { handled: true };
    }

    // 不少型号的 MiNA TTS 无法稳定抢占小爱原生回复，改用 MIoT 的“播放文本”动作。
    const stopped = await speaker.abortXiaoAI();
    if (!stopped) {
      console.warn(`⚠️ ${speakerPrefix}未能确认已停止小爱原生播报，继续切换外接 LLM`);
    }
    if (cancelled()) {
      return { handled: true };
    }
    await speak(engine, msg, '正在思考中', signal);
    if (cancelled()) {
      return { handled: true };
    }

    // 大模型调用失败时也要「说一声」：否则音箱念完「正在思考中」就彻底安静，
    // 用户只会以为服务挂了
    let text = '';
    try {
      ({ text } = await engine.askAI(msg, signal ? { stream: false, signal } : { stream: false }));
    } catch (error) {
      // 超时/停服导致的中断不是「连不上大模型」，不播报报错话术
      if (cancelled()) {
        return { handled: true };
      }
      console.error(`❌ ${speakerPrefix}调用大模型失败：`, error);
      text = '抱歉，我这边连不上大模型，请稍后再试。';
    }
    if (cancelled()) {
      return { handled: true };
    }
    if (text) {
      console.log(`🔊 ${speakerPrefix}${text}`);
      await speak(engine, msg, text, signal);
    }

    // 阻止引擎再走默认的 MiNA TTS 链路。
    return { handled: true };
  },
};
