import assert from 'node:assert/strict';
import test from 'node:test';

import { MiGPT } from '../packages/next/dist/index.js';
import { MiService } from '../packages/next/dist/service.js';
import { playChunkedTts } from '../packages/next/dist/tts-play.js';
import {
  estimateTtsDurationMs,
  fitTtsChunksToBudget,
  normalizeTtsText,
  splitTtsSentences,
} from '../packages/next/dist/tts-text.js';

test('播报前清掉 Markdown：星号、井号、列表符号不会被念出来', () => {
  // xiaogpt 的 _normalize 就干这件事：小爱不认 Markdown，会把符号一起读
  assert.equal(normalizeTtsText('**答案是 42**'), '答案是 42');
  assert.equal(normalizeTtsText('## 标题\n正文'), '标题，正文');
  assert.equal(normalizeTtsText('- 第一项\n- 第二项'), '第一项，第二项');
  assert.equal(
    normalizeTtsText('1. 先这样\n2. 再那样'),
    '先这样，再那样',
    '有序列表的序号也不该被念出来',
  );
  assert.equal(normalizeTtsText('3.5 倍'), '3.5 倍', '小数不能被当成列表序号吃掉');
  assert.equal(
    normalizeTtsText('这是 ~~错的~~ 对的'),
    '这是 错的 对的',
    '只去掉删除线符号，内容保留',
  );
  assert.equal(normalizeTtsText('看这个 [链接](https://example.com) 就行'), '看这个 链接 就行');
  assert.equal(normalizeTtsText('![图](https://a.com/b.png)只剩文字'), '只剩文字');
});

test('代码块整段丢掉，不会被朗读', () => {
  assert.equal(normalizeTtsText('先这样：\n```js\nconsole.log(1)\n```\n完事'), '先这样：，完事');
  assert.equal(normalizeTtsText('```js\nconsole.log(1)\n```'), '', '只有代码块时没有可播报内容');
});

test('换行 / 引号 / 表格竖线统一变成停顿，避免 TTS 断句奇怪', () => {
  assert.equal(normalizeTtsText('他说“好”\n然后走了'), '他说，好，然后走了');
  assert.equal(normalizeTtsText('| 名称 | 价格 |'), '名称，价格');
  assert.equal(normalizeTtsText('多个逗号，，，合并'), '多个逗号，合并');
});

test('短句会被合并，长句一定切开（单次播报太长会被音箱截断）', () => {
  const text = '第一句话说完了。第二句话也说完了。第三句话同样说完了。';
  const chunks = splitTtsSentences(text);
  assert.equal(chunks.length, 1, '三句短句加起来没超过 60 字，应当合并成一次播报');
  assert.equal(chunks.join(''), text);

  const long = Array.from({ length: 12 }, (_, i) => `这是第${i + 1}句用来凑长度的话。`).join('');
  const longChunks = splitTtsSentences(long);
  assert.ok(longChunks.length >= 2, `长文本应当切开，实际 ${longChunks.length} 段`);
  for (const chunk of longChunks) {
    assert.ok(chunk.length <= 60, `单段不应超过 60 字，实际 ${chunk.length}`);
  }
  assert.equal(longChunks.join(''), normalizeTtsText(long), '切句不能丢内容');
});

test('没有标点的超长文本也会按长度硬切', () => {
  const chunks = splitTtsSentences('啊'.repeat(150));
  assert.ok(chunks.length >= 3);
  assert.equal(chunks.join(''), '啊'.repeat(150));
});

test('朗读时长按字数估算，并留出启动延迟与安全余量', () => {
  // 纯语速仍是 4.5 字/秒，但 doAction 返回 ≠ 音箱念完：
  // 每句额外加 800ms 冷启动延迟和 6% 余量，避免下一句顶掉上一句结尾。
  assert.equal(estimateTtsDurationMs('一二三四五六七八九'), 2920, '9 个字 ≈ 2.9 秒');
  assert.equal(estimateTtsDurationMs('好'), 1036, '再短也至少按 1 秒算，避免连发顶掉上一句');
  // 4 个可读字 + 2 个标点的自然停顿
  assert.equal(estimateTtsDurationMs('你好，世界！'), 1954);
});

test('每个分块都保留完整的启动延迟，避免下一块压到上一块结尾', () => {
  const sentence = '汽油闪点约-43℃，极易挥发，蒸气爆炸范围宽，燃烧热值高。';
  const wait = estimateTtsDurationMs(sentence);
  const speechOnly = estimateTtsDurationMs(sentence, { startupLatencyMs: 0 });
  assert.equal(wait - speechOnly, 800, '每块都必须留出完整的 800ms 启动延迟');
  assert.ok(wait > speechOnly, '语速余量也不能省');
});

test('超长单句优先在逗号处切开，不会从词中间硬切', () => {
  const sentence =
    '这是第一段比较长的话，用来验证切句会优先停在逗号处，' +
    '而不是数到四十多个字就直接把后面的词语劈开，导致小爱把中间的字吞掉。';
  const chunks = splitTtsSentences(sentence);
  assert.ok(chunks.length >= 2, `长句应当切开，实际 ${chunks.length} 段`);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 45, `单段不应超过 45 字，实际 ${chunk.length}`);
  }
  // 除首段外，每段都应从逗号后的完整短语开始；至少不能以半个词结尾
  for (const chunk of chunks.slice(0, -1)) {
    assert.match(chunk, /[，、：,;；]$/, `切点应落在标点处：${chunk}`);
  }
  assert.equal(chunks.join(''), normalizeTtsText(sentence), '切句不能丢内容');
});

test('engine.say 单句只发一次指令，空内容不发', async () => {
  const original = MiService.devices;
  try {
    const calls = [];
    MiService.devices = [
      {
        did: '客厅音箱',
        model: 'LX06',
        capability: { ttsCommand: [5, 3], wakeUpCommand: [5, 4] },
        MiOT: {
          doAction: async (...args) => {
            calls.push(args);
            return true;
          },
        },
      },
    ];

    assert.equal(await MiGPT.say('你好', '客厅音箱'), true);
    assert.deepEqual(calls, [[5, 3, '你好']]);

    calls.length = 0;
    assert.equal(await MiGPT.say('```\ncode\n```', '客厅音箱'), false, '清洗后为空就不该发指令');
    assert.deepEqual(calls, []);
  } finally {
    MiService.devices = original;
  }
});

test('超长回答按时长预算裁剪，不会出现「无等待连发」', () => {
  // 现场问题：660 字的回答分成 20 段，等待预算 60 秒在第 9 段就用完了，
  // 之后 11 段是「无等待连发」——一句顶掉一句，用户只听到最后一句。
  const sentence = '这是一个用于测试播报分句行为的比较长的句子，它大约有三十个字左右。';
  const chunks = splitTtsSentences(Array.from({ length: 20 }, () => sentence).join(''));
  assert.ok(chunks.length > 10, `前提：文本要足够长，实际 ${chunks.length} 段`);

  const plan = fitTtsChunksToBudget(chunks, 60_000);
  assert.equal(plan.truncated, true, '60 秒念不完这么多字，应当裁剪');
  assert.ok(plan.chunks.length < chunks.length, '裁剪后段数必须减少');

  const spoken = plan.chunks.slice(0, -1);
  const waited = spoken.reduce((total, chunk) => total + estimateTtsDurationMs(chunk), 0);
  assert.ok(waited <= 60_000, `保留部分的累计等待不能超预算，实际 ${waited}ms`);
  assert.equal(plan.omitted, chunks.length - spoken.length, '省略段数要如实报告');
  assert.match(plan.chunks.at(-1), /后面内容太多/, '要补一句收尾语，别让用户以为音箱卡了');
});

test('预算够用时不裁剪，也不补收尾语', () => {
  const plan = fitTtsChunksToBudget(['好的。'], 60_000);
  assert.deepEqual(plan, { chunks: ['好的。'], truncated: false, omitted: 0 });
});

test('默认/流式播报共用分块等待：长文本逐块发、最后一块不等待', async () => {
  const text = Array.from(
    { length: 4 },
    (_, i) => `这是第${i + 1}句用来验证分块播放的长句子，长度要超过四十五个字才能切开。`,
  ).join('');
  const played = [];
  const waits = [];

  const ok = await playChunkedTts(text, {
    playChunk: async (chunk) => {
      played.push(chunk);
      return true;
    },
    wait: async (ms) => {
      waits.push(ms);
    },
  });

  assert.equal(ok, true);
  assert.ok(played.length >= 2, `长文本必须分块，实际 ${played.length} 块`);
  assert.equal(waits.length, played.length - 1, '最后一块播完不需要再等');
  assert.ok(
    waits.every((ms) => ms >= 1000),
    `每块之间都要留出等待，实际 ${waits.join(',')}`,
  );
  assert.equal(played.join(''), normalizeTtsText(text), '分块播放不能丢字');
});

test('任一分块播放失败时立即停止，不继续发后面的块', async () => {
  const text = Array.from(
    { length: 4 },
    (_, i) => `这是第${i + 1}句用来验证失败停止的长句子，长度要超过四十五个字才能切开。`,
  ).join('');
  let calls = 0;

  const ok = await playChunkedTts(text, {
    playChunk: async () => {
      calls += 1;
      return false;
    },
    wait: async () => {},
  });

  assert.equal(ok, false);
  assert.equal(calls, 1);
});

test('状态回读可用时，用实际播放等待替代固定估算', async () => {
  const text = Array.from(
    { length: 4 },
    (_, i) => `这是第${i + 1}句用来验证状态回读的长句子，长度要超过四十五个字才能切开。`,
  ).join('');
  const fallbacks = [];
  let fixedWaits = 0;

  const ok = await playChunkedTts(text, {
    playChunk: async () => true,
    wait: async () => {
      fixedWaits++;
    },
    waitForChunk: async (_chunk, fallbackMs, _index, playMs) => {
      fallbacks.push({ fallbackMs, playMs });
      return 500;
    },
  });

  assert.equal(ok, true);
  assert.ok(fallbacks.length >= 1, '长文本至少有一个块需要等待');
  assert.equal(fixedWaits, 0, '有状态回读时不再走固定 sleep');
  assert.ok(
    fallbacks.every((item) => item.fallbackMs > 0 && item.playMs >= 0),
    '每块都应拿到估算兜底与实际下发耗时',
  );
});

test('状态回读单块超时不会把后续分块的等待预算吃光', async () => {
  const text = Array.from(
    { length: 5 },
    (_, i) => `这是第${i + 1}句用来验证预算隔离的长句子，长度要超过四十五个字才能切开。`,
  ).join('');
  const chunks = splitTtsSentences(text);
  let waits = 0;

  const ok = await playChunkedTts(text, {
    playChunk: async () => true,
    waitForChunk: async (_chunk, fallbackMs) => {
      waits++;
      return fallbackMs * 100;
    },
  });

  assert.equal(ok, true);
  assert.ok(chunks.length >= 3, `前提：文本要切成至少 3 块，实际 ${chunks.length}`);
  assert.equal(waits, chunks.length - 1, '每一块（最后一块除外）都必须继续等待');
});

test('状态回读每块都严重超时也不会越过整段播报的墙钟上限', async () => {
  // 旧实现只按「计划等待」扣 waitBudgetMs：每块计划扣掉 8 秒，但状态回读
  // 实际拖了十几秒也不会被扣——5 块叠加能远远越过 maxWaitMs，甚至越过
  // kProcessTimeoutMs。现在再记一个绝对截止时间，过了就不再等后续分块。
  const text = Array.from(
    { length: 5 },
    (_, i) => `这是第${i + 1}句用来验证墙钟上限的长句子，长度要超过四十五个字才能切开。`,
  ).join('');
  const chunks = splitTtsSentences(text);
  const realNow = Date.now;
  let time = 1_000_000;
  Date.now = () => time;

  const played = [];
  const seen = [];
  let waits = 0;
  try {
    const ok = await playChunkedTts(text, {
      maxWaitMs: 50_000,
      playChunk: async (chunk) => {
        played.push(chunk);
        return true;
      },
      waitForChunk: async (_chunk, fallbackMs, _index, _playMs, remainingMs) => {
        waits++;
        seen.push({ fallbackMs, remainingMs });
        // 每次状态回读都拖出整段预算之外
        time += 100_000;
        return 100_000;
      },
    });

    assert.equal(ok, true);
    assert.equal(chunks.length, 5, `前提：文本要切成 5 块，实际 ${chunks.length}`);
    assert.equal(waits, 1, '第一次等待后墙钟预算已耗尽，后续分块不能再继续等待');
    assert.equal(played.length, 5, '不再等待不等于停止播放：剩余分块仍要下发');
    assert.equal(seen[0].remainingMs, 50_000, '第一次等待应拿到完整剩余预算');
  } finally {
    Date.now = realNow;
  }
});

test('播报过程中被取消后，不再下发剩余分块', async () => {
  // 旧实现没有取消概念：超时/停服后仍会把整段回答一块块念完。
  const controller = new AbortController();
  const text = Array.from(
    { length: 5 },
    (_, i) => `这是第${i + 1}句用来验证取消信号的长句子，长度要超过四十五个字才能切开。`,
  ).join('');
  const chunks = splitTtsSentences(text);
  const played = [];

  const ok = await playChunkedTts(text, {
    signal: controller.signal,
    maxWaitMs: 50_000,
    wait: async () => {},
    playChunk: async (chunk) => {
      played.push(chunk);
      // 第一块刚下发就触发取消（模拟超时或 stop()）
      controller.abort();
      return true;
    },
  });

  assert.ok(chunks.length >= 3, `前提：文本要切成至少 3 块，实际 ${chunks.length}`);
  assert.equal(ok, false);
  assert.equal(played.length, 1, '取消后只能下发已经发出去的第一块');
});

test('进入时已经被取消则不播报任何分块', async () => {
  const controller = new AbortController();
  controller.abort();
  const played = [];
  const ok = await playChunkedTts('这是一句很长的测试文本，用来验证取消状态。', {
    signal: controller.signal,
    playChunk: async (chunk) => {
      played.push(chunk);
      return true;
    },
  });
  assert.equal(ok, false);
  assert.deepEqual(played, []);
});
