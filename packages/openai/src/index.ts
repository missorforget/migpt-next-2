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
  private _httpAgent?: ProxyAgent;
  private _abortCallbacks: Record<string, VoidFunction> = {};

  config: OpenAIConfig = {};

  init(config?: OpenAIConfig) {
    this.config = deepMerge(kDefaultOpenAIConfig, config);
    if (this._client) {
      return;
    }
    // ProxyAgent 持有 keep-alive 连接池，记下来给 dispose() 一起销毁
    this._httpAgent = this.config.enableProxy ? new ProxyAgent() : undefined;
    this._client = new OpenAIClient({
      baseURL: this.config.baseURL,
      apiKey: this.config.apiKey,
      httpAgent: this._httpAgent,
      ...(this.config.extra?.clientOptions as any),
    });
  }

  dispose() {
    // 停服时把仍在途的请求一并中止：否则旧请求会继续占着连接/计时器，
    // 甚至在重新 start 后把迟到结果播到新会话上。
    for (const cancel of Object.values(this._abortCallbacks)) {
      try {
        cancel();
      } catch {
        // 忽略：dispose 途中不再让单个回调影响其余清理
      }
    }
    this._abortCallbacks = {};
    this._client = undefined;
    // 不收尾的话每次重启都会留下一个代理连接池
    const agent = this._httpAgent;
    this._httpAgent = undefined;
    try {
      agent?.destroy();
    } catch {
      // 忽略：代理连接池销毁失败不影响停服
    }
  }

  cancel(requestId?: string) {
    if (requestId && this._abortCallbacks[requestId]) {
      this._abortCallbacks[requestId]();
      delete this._abortCallbacks[requestId];
    }
  }

  async chat(options: {
    requestId?: string;
    /**
     * 外部取消信号（消息处理超时 / 停服时由引擎传入）
     *
     * 触发后中止在途请求并按「已取消」返回空串，不再抛错或继续读流。
     */
    signal?: AbortSignal;
    onStream?: (text: string) => void;
    onError?: (error: Error) => Promise<void>;
    requestOptions?: Prettify<RequestOptions>;
    createParams: Prettify<Partial<ChatCompletionCreateParamsBase>>;
  }) {
    const {
      requestId,
      signal: externalSignal,
      onStream,
      requestOptions,
      createParams,
      onError,
    } = options;

    let signal: AbortSignal | undefined;
    // 本地中止标记：cancel() 回调里置 true；流式循环只读它，不再每个 chunk
    // 用 Object.keys(...).includes(requestId) 扫全表（既分配临时数组，也会随
    // 历史泄漏条目变慢）。
    let aborted = false;
    let cancelThis: VoidFunction | undefined;
    let detachExternal: VoidFunction | undefined;
    if (requestId || externalSignal) {
      const controller = new AbortController();
      const cancel = () => {
        aborted = true;
        controller.abort();
      };
      cancelThis = cancel;
      if (externalSignal) {
        if (externalSignal.aborted) {
          cancel();
        } else {
          const onAbort = () => cancel();
          externalSignal.addEventListener('abort', onAbort, { once: true });
          detachExternal = () => externalSignal.removeEventListener('abort', onAbort);
        }
      }
      if (requestId) {
        this._abortCallbacks[requestId] = cancelThis;
      }
      signal = controller.signal;
    }

    try {
      if (aborted) {
        return '';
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
          return result.text;
        } catch (error) {
          if (signal?.aborted) {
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
            if (aborted) {
              result = '';
              break;
            }
            const text = chunk.choices[0]?.delta?.content || '';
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

      return result;
    } finally {
      // 无论正常返回、提前 return 还是抛异常，都必须清掉回调表项：
      // 以前只有正常走到函数末尾才删，任何失败都会永久留下一个闭包。
      detachExternal?.();
      if (requestId && this._abortCallbacks[requestId] === cancelThis) {
        delete this._abortCallbacks[requestId];
      }
    }
  }
}

export const OpenAI = new _OpenAI();
