function isXiaoAIAnswerFailure(text) {
  return /(?:我(?:还|暂时|暂不|也)?(?:不知道|不知道咋说|不太清楚|不支持|不会|回答不上)|不太清楚|无法(?:回答|理解|获取|处理)|没法回答|回答不了|没听懂|不明白.{0,8}(?:说|意思)|换个问题|我还在学习|(?:你|我).{0,4}(?:问住|难住)了|被难住了(?:诶|呢|呀|哦)?|暂不支持(?:该|此)?功能|不知道咋说|还.{0,4}(?:支持.{0,6}功能|学习)|不如换.{0,6}(?:方式|问题|说)|超出.{0,6}(?:能力|范围)|(?:没有|无法)找到.{0,8}(?:答案|结果|内容)|(?:暂时|还)回答不)/i.test(
    text,
  );
}

/**
 * 让消息来源的音箱播报一段文字
 *
 * 优先走引擎的 say()：它会按音箱型号自动选择正确的 TTS 指令
 * （LX01 / S12A 是 [5, 1]，LX06/L09A/X08A/X08E/智能家庭屏 等是 [5, 3]），
 * 老版本引擎没有 say() 时，回退到该型号的 TTS 指令（再兜底 [5, 3]）。
 */
async function speak(engine, msg, text) {
  const did = msg.metadata?.did;
  if (typeof engine.say === 'function') {
    return engine.say(text, did);
  }
  const MiOT = typeof engine.getMiOT === 'function' ? engine.getMiOT(did) : engine.MiOT;
  const [siid, aiid] = (typeof engine.getSpeakerCapability === 'function'
    ? engine.getSpeakerCapability(did)?.ttsCommand
    : undefined) ?? [5, 3];
  return MiOT.doAction(siid, aiid, text);
}

/**
 * @type {import('@mi-gpt/next').MiGPTConfig}
 */
/**
 * 相关环境变量（不用改这个文件，启动时设置在容器/系统里即可）
 *
 * - MIGPT_STORE_DIR   登录缓存 `.mi.json`、限流冷却 `.migpt-throttle.json` 的目录，
 *                     Docker 里建议 `/app/data`（挂数据卷）
 *                     不持久化的后果：每次重启都算「新设备登录」，容易被小米风控（日志 999）；
 *                     限流冷却也会清零，重启后 3 台音箱立刻一起打满接口
 * - MIGPT_MI_PROXY    小米接口是否走代理。默认**直连**；设 1 走环境代理，或填 http://ip:port
 *                     ⚠️ 小米请求走海外/机房代理容易被判定异地登录，直接回 999
 * - MIGPT_MAX_RATE    固定节奏的总请求量（次/分钟，默认 60，可填 1~600）
 *                     3 台按 60 次/分钟摊：额度间隔约 3.15 秒，但实际还要服从静默上限
 *                     （3 台默认 4 秒），所以每台实际约 4 秒一轮、账号总共 ≈45 次/分钟。
 *                     想更稳设 30（≈29 次/分钟，现场最稳的一档），想更快设 90。
 * - MIGPT_ADAPTIVE    请求额度是否自适应（默认关闭）。默认遇到 999 只跳过本轮、不降速，
 *                     跟原版 migpt-next / xiaogpt 的行为一致；只有确认「账号确实被速率卡住」
 *                     （比如单台也是满屏 999）才值得设 1 打开 AIMD 学习。
 * - MIGPT_CONFIG      Dockerfile.standalone 启动时读取的配置文件路径（默认 /app/config.js）
 * - MIGPT_LOG_TIME    日志时间戳开关：默认开启（`[12-02 14:30:05]`），设 off 关闭
 * - MIGPT_LOG_TZ      日志时区，默认 Asia/Shanghai；容器里 `-e TZ=Asia/Shanghai` 也行
 *
 * 改完配置先跑 `pnpm check` 体检，再启动服务。
 */
export default {
  debug: false, // 是否开启调试模式

  /**
   * 同时进行的 AI 请求上限（默认 2）
   *
   * 每台音箱都有独立的轮询循环，可以同时被唤醒、同时回复；
   * 这里限制的是「真正在调 AI」的并发数，避免多台一起提问把上游 API 打到限流。
   * 设为 1 就是一次只回答一台音箱（排队，不丢消息）。
   */
  llmConcurrency: 2,

  /**
   * 静默期轮询间隔上限（毫秒）
   *
   * 一段时间没新消息后，轮询会自动放缓，最多放到这个间隔；
   * 一旦拉到消息立刻回到正常心跳。默认：3 台及以上开 4000，1~2 台关闭（0）。
   *
   * 如果日志里反复出现 999，把它设成 4000~6000 能明显降低账号请求量；
   * 想关掉就写 0（代价是被限流的概率变高）。
   */
  // idleHeartbeat: 4000,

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
       * （可选）这台音箱的轮询间隔（毫秒，最低 500）
       *
       * 不填时按在线音箱数量自动放缓：
       *   1 台 1000、2 台 1400、3 台 1800、4 台及以上 2000。
       * 因为多台共用一个小米账号时，请求频率看的是「账号总和」，
       * 3 台各 500ms ≈ 每秒 6 次，很容易被对话记录接口限流（日志出现 `999`）。
       * 只有确实想要更快响应时才需要手动填，比如单台设 800。
       *
       * 注意：这里填的是「最快间隔」。实际间隔取「本值」和「账号额度 ÷ 台数」
       * 中较大的那个（额度由 MIGPT_MAX_RATE 决定，默认 60 次/分钟），
       * 所以看到每台 5 秒才轮询一次时，说明是额度在限制，调小这里没用。
       * 默认模式下遇到 999 不会自动降速（只跳过本轮）；只有设了
       * MIGPT_ADAPTIVE=1 才会根据失败情况自动调额度。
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
   * 只回答以下关键词开头的消息：
   *
   * - 请问地球为什么是圆的？
   * - 你知道世界上跑的最快的动物是什么吗？
   */
  callAIKeywords: [''],
  /**
   * 自定义消息回复
   *
   * 多音箱场景：消息轮询会自动在 msg.metadata.did 标记消息来自哪个音箱，
   * 通过 engine.getSpeaker(msg) / engine.getMiOT(did) 可路由到对应的音箱
   */
  async onMessage(engine, msg) {
    if (!engine.config.callAIKeywords?.some((keyword) => msg.text.startsWith(keyword))) {
      return;
    }

    const xiaoAIAnswer =
      typeof msg.metadata?.xiaoAIAnswer === 'string' ? msg.metadata.xiaoAIAnswer.trim() : '';
    if (xiaoAIAnswer && !isXiaoAIAnswerFailure(xiaoAIAnswer)) {
      console.log(`🔈 保留小爱原生回答：${xiaoAIAnswer}`);
      return { handled: true };
    }
    if (xiaoAIAnswer) {
      console.log(`🤖 小爱无法回答，切换外接 LLM：${xiaoAIAnswer}`);
    }

    // 消息来源音箱（多音箱时路由到对应的音箱；找不到来源时保持兼容旧行为）
    const speaker = engine.getSpeaker ? engine.getSpeaker(msg) : engine.speaker;
    if (msg.metadata?.did) {
      console.log(`📢 来自音箱（${msg.metadata.did}）的消息：${msg.text}`);
    }

    // 不少型号的 MiNA TTS 无法稳定抢占小爱原生回复，改用 MIoT 的“播放文本”动作。
    const stopped = await speaker.abortXiaoAI();
    if (!stopped) {
      console.warn('⚠️ 未能确认已停止小爱原生播报，继续切换外接 LLM');
    }
    await speak(engine, msg, '正在思考中');

    // 大模型调用失败时也要「说一声」：否则音箱念完「正在思考中」就彻底安静，
    // 用户只会以为服务挂了
    let text = '';
    try {
      ({ text } = await engine.askAI(msg, { stream: false }));
    } catch (error) {
      console.error('❌ 调用大模型失败：', error);
      text = '抱歉，我这边连不上大模型，请稍后再试。';
    }
    if (text) {
      console.log(`🔊 ${text}`);
      await speak(engine, msg, text);
    }

    // 阻止引擎再走默认的 MiNA TTS 链路。
    return { handled: true };
  },
};
