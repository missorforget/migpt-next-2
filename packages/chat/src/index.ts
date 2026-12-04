import { randomUUID } from 'node:crypto';
import { OpenAI } from '@mi-gpt/openai';
import { StreamResponse } from '@mi-gpt/stream';
import { deepMerge } from '@mi-gpt/utils';
import { replaceVars, toUTC8Time } from '@mi-gpt/utils/string';
import { type ChatConfig, kDefaultChatConfig } from './config.js';

export interface IMessage {
  id: string;
  text: string;
  timestamp: number;
  sender: 'user' | 'assistant';
  /** Transport-specific context that is not sent to the language model. */
  metadata?: Record<string, unknown>;
}

export class _ChatBot {
  /** 默认会话历史（单音箱，或消息没带 did 时使用） */
  history: IMessage[] = [];

  /**
   * 按音箱分开的会话历史
   *
   * 多台音箱共用同一个 ChatBot，如果只有一份 history，客厅问「现在几点」、
   * 卧室问「明天天气」时，两边的问题和答案会混进同一个上下文，
   * 模型会答得莫名其妙（甚至把另一台的问题当成当前对话的前文）。
   * 这里按 `metadata.did` 分桶，各台互不影响。
   */
  #historyBySpeaker = new Map<string, IMessage[]>();

  config: ChatConfig = {};

  init(config?: ChatConfig) {
    this.config = deepMerge(kDefaultChatConfig, config);
    OpenAI.init(config?.openai);
    StreamResponse.init(config?.stream);
  }

  dispose() {
    this.history = [];
    this.#historyBySpeaker.clear();
    OpenAI.dispose();
  }

  /**
   * 取某条消息所属会话的历史
   *
   * 没有 did（单音箱 / 老调用方）时退回全局 `history`，行为和以前一致。
   */
  private _historyOf(msg?: IMessage) {
    const did = typeof msg?.metadata?.did === 'string' ? msg.metadata.did : '';
    if (!did) {
      return this.history;
    }
    let history = this.#historyBySpeaker.get(did);
    if (!history) {
      history = [];
      this.#historyBySpeaker.set(did, history);
    }
    return history;
  }

  async chat(msg: IMessage) {
    // 先按来源音箱取历史：同一个 requestId 的多轮问答必须用同一份上下文
    const history = this._historyOf(msg);
    const answer = await OpenAI.chat({
      requestId: msg.id,
      createParams: {
        messages: this._getMessages(msg, history),
        stream: false,
      },
    });

    if (answer) {
      this._addMessage(
        {
          id: randomUUID(),
          text: answer,
          timestamp: Date.now(),
          sender: 'assistant',
        },
        history,
      );
    }

    return answer;
  }

  /**
   * 处理用户消息，返回流式响应
   */
  async chatWithStream(msg: IMessage, onError?: (error: Error) => Promise<void>) {
    const history = this._historyOf(msg);
    const stream = new StreamResponse();
    let notifiedError = false;
    const notifyError = async (error: Error) => {
      stream.cancel();
      if (notifiedError) {
        return;
      }
      notifiedError = true;
      await onError?.(error);
    };

    OpenAI.chat({
      requestId: msg.id,
      createParams: {
        messages: this._getMessages(msg, history),
        stream: true,
      },
      onStream: (text) => {
        if (stream.status === 'canceled') {
          return OpenAI.cancel(msg.id);
        }
        stream.write(text);
      },
      onError: async (error) => {
        await notifyError(error);
      },
    })
      .then((answer) => {
        if (answer) {
          stream.flush();
          this._addMessage(
            {
              id: randomUUID(),
              text: answer,
              timestamp: Date.now(),
              sender: 'assistant',
            },
            history,
          );
        } else {
          stream.cancel();
        }
      })
      .catch(async (error) => {
        // 非流式错误现在会抛出来；流式读流中断也可能走到这里。
        // 不 catch 的话会变成 unhandled rejection，而且 stream 会一直不结束。
        console.error(
          '❌ 对话请求失败，已取消本次播报：',
          error instanceof Error ? error.message : error,
        );
        await notifyError(error instanceof Error ? error : new Error(String(error)));
      });

    return stream;
  }

  private _getMessages(msg: IMessage, history = this._historyOf(msg)) {
    const { context } = this._addMessage(msg, history);

    const messages: any[] = history.map((m) => ({
      role: m.sender,
      content: m.text,
    }));

    if (this.config.prompt!.system) {
      messages.unshift({
        role: 'system',
        content: replaceVars(this.config.prompt!.system, context),
      });
    }

    return messages;
  }

  private _addMessage(msg: IMessage, history = this._historyOf(msg)) {
    const context = {
      msg: msg.text,
      time: toUTC8Time(new Date(msg.timestamp)),
      ...this.config.context!.vars,
    };

    const message: IMessage = {
      ...msg,
      text: replaceVars(this.config.prompt![msg.sender]!, context),
    };

    const maxHistoryLength = Math.max(1, this.config.context!.historyMaxLength!);

    // 用 while 而不是 `if (length === max)`：历史长度可能因为把
    // historyMaxLength 调小而**超过**上限（10 → 4），等值判断这时永远不成立，
    // 旧消息就再也删不掉了。
    while (history.length >= maxHistoryLength) {
      history.shift();
    }
    history.push(message);

    return { message, context };
  }
}

export const ChatBot = new _ChatBot();
