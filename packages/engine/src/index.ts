import { ChatBot, type IMessage } from '@mi-gpt/chat';
import type { ChatConfig } from '@mi-gpt/chat/config';
import { OpenAI } from '@mi-gpt/openai';
import { deepMerge, sleep } from '@mi-gpt/utils';
import { jsonEncode } from '@mi-gpt/utils/parse';
import { redactSensitive } from '@mi-gpt/utils/redact';
import { BaseEngine, type IReply, type ISpeaker } from './base.js';

// @ts-ignore
import { version } from '../package.json';

const kBannerASCII = `

/ $$      /$$ /$$   /$$$$$$  /$$$$$$$ /$$$$$$$$$
| $$$    /$$$|__/ /$$__  $$| $$__  $$|__  $$__/
| $$$$  /$$$$ /$$| $$  \\__/| $$  \\ $$   | $$   
| $$ $$/$$ $$| $$| $$ /$$$$| $$$$$$$/   | $$   
| $$  $$$| $$| $$| $$|_  $$| $$____/    | $$   
| $$\\  $ | $$| $$| $$  \\ $$| $$         | $$   
| $$ \\/  | $$| $$|  $$$$$$/| $$         | $$   
|__/     |__/|__/ \\______/ |__/         |__/                         
                                                                                                                 
    MiGPT-Next v0.0.0  by: https://del.wang

`.replace('0.0.0', version);

export type EngineConfig<E extends BaseEngine> = ChatConfig & {
  debug?: boolean;
  /**
   * 唤醒词
   *
   * 当消息以唤醒词开头时，会调用 AI 来响应用户消息
   *
   * 比如：请，你
   */
  callAIKeywords?: string[];
  /**
   * 自定义消息处理钩子
   */
  onMessage?: (engine: E, msg: IMessage) => Promise<IReply | undefined>;
};

const kDefaultConfig: EngineConfig<BaseEngine> = {
  debug: false,
  callAIKeywords: ['请', '你'],
};

export abstract class MiGPTEngine extends BaseEngine {
  config: EngineConfig<this> = {};

  /**
   * 获取消息对应的 Speaker
   *
   * 多音箱场景下，可根据消息来源（如 msg.metadata.did）路由到对应的音箱；
   * 默认返回 engine.speaker（单音箱或广播所有音箱的 Speaker 管理器）
   */
  getSpeaker(_msg?: IMessage): ISpeaker {
    return this.speaker;
  }

  async start(config?: EngineConfig<this>) {
    console.log(kBannerASCII);

    this.status = 'running';
    this.config = deepMerge(kDefaultConfig, config as any);

    if (this.config.debug) {
      // 配置里有小米密码 / passToken、OpenAI apiKey：debug 日志常被贴出来排障，
      // 必须先脱敏，否则等于把凭证发到公开渠道。
      console.log('🐛 配置参数：', jsonEncode(redactSensitive(config), { prettier: true }));
    }

    ChatBot.init(config);
  }

  async stop(): Promise<void> {
    this.status = 'stopped';
    ChatBot.dispose();
  }

  /**
   * 最近一条消息（全局，兼容旧版）
   *
   * 多音箱并发时请用 getLastMsg(msg) 取「同一台音箱」的上一条消息
   */
  lastMsg?: IMessage;

  /**
   * 按音箱记录上一条消息（多音箱并发处理时互不干扰）
   */
  #lastMsgBySpeaker = new Map<string, IMessage>();

  /**
   * 音箱标识：优先用消息来源 did，单音箱/无来源时为空串
   */
  protected getSpeakerKey(msg?: IMessage) {
    return (msg?.metadata?.did as string | undefined) ?? '';
  }

  /**
   * 消息级日志的音箱前缀
   *
   * 单音箱 / 拿不到 did 时返回空串，日志格式与旧版完全一致；
   * 多音箱时返回 `音箱（did） `，`🔥` / `🔊` 一眼就能看出是哪台在说话。
   */
  protected getSpeakerLogPrefix(msg?: IMessage) {
    const did = this.getSpeakerKey(msg);
    return did ? `音箱（${did}） ` : '';
  }

  /**
   * 获取同一台音箱的上一条消息
   */
  getLastMsg(msg?: IMessage): IMessage | undefined {
    return this.#lastMsgBySpeaker.get(this.getSpeakerKey(msg));
  }

  /**
   * 取某条消息处理链路的取消信号
   *
   * 由具体引擎在启动处理时注入（超时 / 停服触发），基类默认没有信号。
   */
  getProcessSignal(_msg?: IMessage): AbortSignal | undefined {
    return undefined;
  }

  async onMessage(msg: IMessage) {
    console.log(`🔥 ${this.getSpeakerLogPrefix(msg)}${msg.text}`);

    // 只取消「同一台音箱」上一次的请求：
    // 否则 A 音箱提问会把 B 音箱正在进行的 AI 请求一起打断
    OpenAI.cancel(this.getLastMsg(msg)?.id);

    this.#lastMsgBySpeaker.set(this.getSpeakerKey(msg), msg);
    this.lastMsg = msg;

    const signal = this.getProcessSignal(msg);
    let reply = await this.config.onMessage?.(this, msg);

    if (reply?.handled) {
      return;
    }

    if (signal?.aborted) {
      return;
    }

    if (reply && !reply.default) {
      await this._response(msg, reply, signal);
      return;
    }

    if (this.config.callAIKeywords?.some((k) => msg.text.startsWith(k))) {
      const speaker = this.getSpeaker(msg);
      // 打断原来的小爱回复（多音箱时路由到消息来源的音箱）
      await speaker.abortXiaoAI();
      if (signal?.aborted) {
        return;
      }

      // 先播放思考提示，防止小爱超时说"不知道"
      await speaker.play({ text: '正在思考中', signal });
      if (signal?.aborted) {
        return;
      }
      // 等待 500ms 让 TTS 开始播放
      await sleep(500);
      if (signal?.aborted) {
        return;
      }

      // 调用 AI 回答问题
      reply = await this.askAI(msg, signal ? { signal } : undefined);
      if (signal?.aborted) {
        return;
      }

      // 播放回复
      await this._response(msg, reply, signal);
    }
  }

  async askAI(
    msg: IMessage,
    options?: { stream?: boolean; signal?: AbortSignal },
  ): Promise<IReply> {
    const signal = options?.signal;
    if (options?.stream === false) {
      const text = await ChatBot.chat(msg, signal ? { signal } : undefined);
      return { text };
    }
    const stream = await ChatBot.chatWithStream(
      msg,
      async () => {
        await this._response(msg, { text: '出错了，请稍后再试吧！' }, signal);
      },
      signal ? { signal } : undefined,
    );
    return { stream };
  }

  private async _response(ctx: IMessage, reply?: IReply, signal?: AbortSignal) {
    const { text, url, stream } = reply ?? {};

    if (!text && !stream && !url) {
      return;
    }

    if (this._hasNewMsg(ctx) || this.status !== 'running' || signal?.aborted) {
      stream?.cancel();
      return;
    }

    // 多音箱：优先回复到 reply.did 指定的音箱，否则回复到消息来源的音箱
    const target = reply?.did ? { ...ctx, metadata: { ...ctx.metadata, did: reply.did } } : ctx;
    const speaker = this.getSpeaker(target);
    const prefix = this.getSpeakerLogPrefix(target);

    if (url || text) {
      console.log(`🔊 ${prefix}${url || text}`);
      return speaker.play({ url, text, blocking: true, signal });
    }

    while (true) {
      const { next, noMore } = stream!.read();
      if (!next && noMore) {
        break;
      }
      if (next) {
        if (this._hasNewMsg(ctx) || this.status !== 'running' || signal?.aborted) {
          stream!.cancel();
          return;
        }
        console.log(`🔊 ${prefix}${next}`);
        await speaker.play({ text: next, blocking: true, signal });
      }
      await sleep(100);
    }
  }

  private _hasNewMsg(ctx: IMessage) {
    return (this.getLastMsg(ctx)?.timestamp ?? 0) > ctx.timestamp;
  }
}
