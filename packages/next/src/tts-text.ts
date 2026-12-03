/**
 * 播报前的文本清洗与分句
 *
 * 参考 xiaogpt 的做法（`_normalize` + `split_sentences` + `calculate_tts_elapse`）：
 *
 * 1. 大模型的回复默认带 Markdown。小爱的 TTS 不认语法，会把 `**`、`#`、`-`、
 *    表格竖线一起念出来，或者干脆在 `*` 处停顿，听感很差；
 * 2. 一次 `doAction(5, 3, 整段话)` 播报长文本，音箱只会念开头一小段（各家型号
 *    限制不同），后面全部丢掉 —— 必须自己切成句子逐句播；
 * 3. 逐句播的时候「下一句会顶掉上一句」，所以每句之间要按字数估一个时长等一等，
 *    否则用户只听到最后一句。
 */

/** 句末标点：在这些位置切句 */
const kSentenceEnders = new Set(['。', '！', '？', '；', '…', '!', '?', ';', '\n']);

/** 计入语速的字数（标点不计时） */
const kSpeakableChars = /[^\s，。！？；：、,.!?;:…—－\-"'“”‘’（）()《》【】\[\]]/gu;

/** 小爱 TTS 的中文语速：约每秒 4.5 个字（xiaogpt 里 trial and error 得到的经验值） */
const kCharsPerSecond = 4.5;

/** 单次播报的最大长度：超过就切开，避免整段被音箱截断 */
const kMaxChunkLength = 60;

/** 清洗后仍然超长的文本截断长度（防止一段几千字把播放占住好几分钟） */
const kMaxTextLength = 1200;

/** 超出「可播报时长」时补的收尾语：让用户知道是被截断了，而不是音箱卡住了 */
const kTruncatedTail = '……后面内容太多，就念到这里。';

/**
 * 把 Markdown / 富文本清洗成适合 TTS 朗读的纯文本
 */
export function normalizeTtsText(input: string): string {
  let text = (input ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) {
    return '';
  }
  text = text
    // 代码块整段丢掉：念出来只有噪音
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]*)`/g, '$1')
    // 图片丢掉，链接只留文字
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 标题井号、列表符号、引用符
    .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    // 有序列表：`1. 先这样` 会被念成「一、先这样」，序号保留没意义
    .replace(/^[ \t]*\d{1,2}[.)、][ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    // 强调 / 删除线：TTS 会把星号念出来
    .replace(/\*\*|__|~~|\*/g, '')
    // 表格竖线、分隔线
    .replace(/^\s*\|?[\s:|-]{0,}\|[\s:|-]*$/gm, '')
    .replace(/\|/g, '，')
    // 引号：小爱念到引号容易断句奇怪，统一换成停顿
    .replace(/["“”『』「」]/g, '，')
    // 换行、连续空白
    .replace(/[ \t]*\n+[ \t]*/g, '，')
    .replace(/[ \t]{2,}/g, '，')
    // 标点两侧的空格（表格竖线换成逗号后会留下）
    .replace(/[ \t]*[，,][ \t]*/g, '，')
    // 收拾重复和悬空的标点
    .replace(/[，,]{2,}/g, '，')
    .replace(/^[，,。；;、]+/g, '')
    .replace(/[，,]$/g, '')
    .trim();
  if (text.length > kMaxTextLength) {
    text = `${text.slice(0, kMaxTextLength)}……`;
  }
  return text;
}

/**
 * 估算一段话的朗读时长（毫秒）
 */
export function estimateTtsDurationMs(text: string): number {
  const count = (text.match(kSpeakableChars) ?? []).length;
  return Math.max(1000, Math.round((count / kCharsPerSecond) * 1000));
}

/**
 * 按句切分，并把短句合并到不超过 `maxLength` 的块里
 *
 * 合并是为了少发几次播报指令（每次都要走一遍 MIoT，3 台共用账号时能省则省），
 * 但超过 `maxLength` 一定切开——单次播报太长会被音箱截断。
 */
export function splitTtsSentences(text: string, maxLength = kMaxChunkLength): string[] {
  const normalized = normalizeTtsText(text);
  if (!normalized) {
    return [];
  }
  const sentences: string[] = [];
  let current = '';
  for (const char of normalized) {
    current += char;
    if (kSentenceEnders.has(char)) {
      sentences.push(current);
      current = '';
    }
  }
  if (current.trim()) {
    sentences.push(current);
  }

  const chunks: string[] = [];
  let buffer = '';
  for (const sentence of sentences) {
    if (sentence.length > maxLength) {
      if (buffer.trim()) {
        chunks.push(buffer.trim());
        buffer = '';
      }
      for (let i = 0; i < sentence.length; i += maxLength) {
        const part = sentence.slice(i, i + maxLength).trim();
        if (part) {
          chunks.push(part);
        }
      }
      continue;
    }
    if ((buffer + sentence).length > maxLength) {
      if (buffer.trim()) {
        chunks.push(buffer.trim());
      }
      buffer = sentence;
    } else {
      buffer += sentence;
    }
  }
  if (buffer.trim()) {
    chunks.push(buffer.trim());
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

export interface TtsChunkPlan {
  /** 实际要播报的分块（可能包含截断收尾语） */
  chunks: string[];
  /** 是否因为超出时长预算被截断 */
  truncated: boolean;
  /** 被省略的分块数 */
  omitted: number;
}

/**
 * 按时长预算裁剪分块，保证「每一句都等得起」
 *
 * 为什么需要这一步：`say()` 里每播一句都要按字数等它念完，否则下一句会顶掉上一句。
 * 但等待是有上限的（`kMaxTtsWaitMs`），预算用完之后如果继续把剩下的句子发出去，
 * 那些句子之间没有任何等待，**一句顶掉一句，用户最后只听到最后一句** ——
 * 中间内容丢了，结尾还很突兀。实测 660 字（20 句）的回答会触发这个问题。
 *
 * 所以这里先按预估时长把「念不完的部分」裁掉，并补一句收尾语。宁可少念，
 * 也不要念得乱七八糟。
 */
export function fitTtsChunksToBudget(chunks: string[], maxMs: number): TtsChunkPlan {
  const kept: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    // 每句都按「需要等它念完」计成本，包括最后一句。
    // 最后一句本来不用等（念完就结束了），但一旦发生截断，后面会补一句收尾语，
    // 它就不再是最后一句、必须等——统一计入才不会让实际等待超出预算。
    const cost = estimateTtsDurationMs(chunk);
    if (i > 0 && used + cost > maxMs) {
      omitted = chunks.length - i;
      break;
    }
    kept.push(chunk);
    used += cost;
  }
  if (omitted > 0) {
    kept.push(kTruncatedTail);
  }
  return { chunks: kept, truncated: omitted > 0, omitted };
}
