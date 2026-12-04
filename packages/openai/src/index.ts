import { deepMerge } from '@mi-gpt/utils';
import type { Prettify } from '@mi-gpt/utils/typing';
import OpenAIClient from 'openai';
import type { RequestOptions } from 'openai/core';
import type { ChatCompletionCreateParamsBase } from 'openai/resources/chat/completions';
import { ProxyAgent } from 'proxy-agent';
import { type OpenAIConfig, kDefaultOpenAIConfig } from './config.js';
import { parseWebSearchResponse, shouldUseWebSearch } from './web-search.js';

export {
  parseWebSearchResponse,
  sanitizeWebSearchText,
  shouldUseWebSearch,
} from './web-search.js';
export type { WebSearchResult, WebSearchSource } from './web-search.js';

/**
 * 单次请求默认超时（2 分钟）
 *
 * openai-node 的默认值是 10 分钟，对音箱场景太长：上游一旦卡住，这台音箱会一直
 * 占着「正在处理」的锁，之后每条消息都被跳过，用户只会觉得「喊它没反应」。
 */
const kDefaultTimeoutMs = 120_000;

class _OpenAI {
  private _client?: OpenAIClient;
  private _abortCallbacks: Record<string, VoidFunction> = {};

  config: OpenAIConfig = {};

  init(config?: OpenAIConfig) {
    this.config = deepMerge(kDefaultOpenAIConfig, config);
    this._client ??= new OpenAIClient({
      baseURL: this.config.baseURL,
      apiKey: this.config.apiKey,
      httpAgent: this.config.enableProxy ? new ProxyAgent() : undefined,
      ...(this.config.extra?.clientOptions as any),
    });
  }

  dispose() {
    this._client = null as any;
    this._abortCallbacks = {};
  }

  cancel(requestId?: string) {
    if (requestId && this._abortCallbacks[requestId]) {
      this._abortCallbacks[requestId]();
      delete this._abortCallbacks[requestId];
    }
  }

  async chat(options: {
    requestId?: string;
    onStream?: (text: string) => void;
    onError?: (error: Error) => Promise<void>;
    requestOptions?: Prettify<RequestOptions>;
    createParams: Prettify<Partial<ChatCompletionCreateParamsBase>>;
  }) {
    const { requestId, onStream, requestOptions, createParams, onError } = options;

    let signal: AbortSignal | undefined;
    if (requestId) {
      const controller = new AbortController();
      this._abortCallbacks[requestId] = () => controller.abort();
      signal = controller.signal;
    }

    const params = deepMerge(
      {
        model: this.config.model,
        ...(this.config.extra?.createParams as any),
      },
      createParams,
    );

    const mergedRequestOptions = deepMerge(
      {
        // openai-node 默认 10 分钟才放弃：上游挂住时这台音箱会一直占着
        // 「正在处理」的锁，之后每条消息都被跳过，日志只剩一行 ⚠️，像哑了一样。
        // 用 config.timeout 覆盖，extra.requestOptions.timeout 仍可再覆盖。
        timeout: this.config.timeout ?? kDefaultTimeoutMs,
        ...(this.config.extra?.requestOptions as any),
      },
      { ...requestOptions, signal },
    );

    let fallbackNotice = '';
    const webSearchEnabled =
      !params.stream &&
      this.config.webSearch?.enabled &&
      (this.config.webSearch.strategy === 'auto' || shouldUseWebSearch(params.messages as any[]));
    if (webSearchEnabled) {
      try {
        const response = await this._client!.responses.create(
          {
            model: params.model!,
            input: params.messages as any,
            tools: [{ type: 'web_search' }],
            tool_choice: 'auto',
          } as any,
          mergedRequestOptions,
        );
        const result = parseWebSearchResponse(response);
        if (!result.text) {
          throw new Error('Responses API 未返回可播放的文字');
        }
        if (result.searched) {
          if (result.sources.length > 0) {
            console.log(
              '🌐 联网来源：',
              result.sources.map((source) => `${source.title}: ${source.url}`).join('\n'),
            );
          } else {
            console.log('🌐 已使用联网搜索');
          }
        }
        if (requestId) {
          delete this._abortCallbacks[requestId];
        }
        return result.text;
      } catch (error) {
        if (signal?.aborted) {
          if (requestId) {
            delete this._abortCallbacks[requestId];
          }
          return '';
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`❌ 联网搜索异常，将使用普通模型回答：${message}`);
        fallbackNotice = this.config.webSearch?.fallbackNotice ?? '';
      }
    }

    const res = await this._client!.chat.completions.create(params, mergedRequestOptions).catch(
      async (e) => {
        if (signal?.aborted) {
          if (requestId) {
            delete this._abortCallbacks[requestId];
          }
          return null;
        }
        const message = e instanceof Error ? e.message : String(e);
        console.error(`❌ LLM 响应异常：${message}`);
        if (onError) {
          // 流式调用由 ChatBot 负责取消 stream；这里只通知一次。
          try {
            await onError(e);
          } catch (notifyError) {
            console.error('❌ 处理 LLM 错误回调时又出错：', notifyError);
          }
          return null;
        }
        // 非流式调用没有 onError，继续返回空串会让上层「静默无声」；
        // 抛出去交给调用方决定是播报兜底话术还是重试。
        throw e;
      },
    );

    let result = '';

    if (params.stream) {
      try {
        for await (const chunk of (res ?? []) as any) {
          const text = chunk.choices[0]?.delta?.content || '';
          const aborted = requestId && !Object.keys(this._abortCallbacks).includes(requestId);
          if (aborted) {
            result = '';
            break;
          }
          if (text) {
            result += text;
            onStream?.(text);
          }
        }
      } catch (e) {
        // 创建请求成功、读流中途断开（网关超时、连接重置）以前会直接
        // unhandled rejection，stream 永远停在 responding，引擎 while(true) 空转。
        if (signal?.aborted) {
          result = '';
        } else {
          const message = e instanceof Error ? e.message : String(e);
          console.error(`❌ LLM 流式响应中断：${message}`);
          try {
            await onError?.(e as Error);
          } catch (notifyError) {
            console.error('❌ 处理 LLM 错误回调时又出错：', notifyError);
          }
          result = '';
        }
      }
    } else {
      result = res?.choices?.[0]?.message?.content ?? '';
      if (fallbackNotice && result) {
        result = `${fallbackNotice}${result}`;
      }
    }

    if (requestId) {
      delete this._abortCallbacks[requestId];
    }

    return result;
  }
}

export const OpenAI = new _OpenAI();
