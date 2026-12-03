interface ConversationRecordWithAnswers {
  answers?: Array<{
    type: string;
    tts?: { text?: string };
    llm?: { text?: string };
  }> | null;
}

export interface NativeAnswer {
  text: string;
  type: 'TTS' | 'LLM';
}

/** 文本字段只认字符串：小米偶尔回 `text: 123` 之类，`undefined.trim()` 会直接抛 */
function textOf(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Extract the text XiaoAI already generated for a conversation record.
 *
 * 这里必须写得比「数据结构长什么样」更宽容：一条畸形记录（`answers` 缺失、
 * `tts.text` 是数字）抛异常的话，`_fetchHistoryMsgs` 整页都会失败，
 * 游标永远推不动——表现就是那台音箱突然彻底不吭声，日志里每轮一条 ❌。
 */
export function extractNativeAnswer(
  record: ConversationRecordWithAnswers,
): NativeAnswer | undefined {
  const answer = record?.answers?.[0];
  if (answer?.type === 'TTS') {
    const text = textOf(answer.tts?.text);
    return text ? { text, type: 'TTS' } : undefined;
  }
  if (answer?.type === 'LLM') {
    const text = textOf(answer.llm?.text);
    return text ? { text, type: 'LLM' } : undefined;
  }
  return undefined;
}
