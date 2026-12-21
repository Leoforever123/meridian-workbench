import type { FeedItem, Locale, MessageRecord, PaperPage } from '../shared/types.js';
import { validatePageCitations } from './pipelines/pdf-grounding.js';
import { formatTranscriptTimestamp } from './pipelines/transcript.js';

function pickTopSentences(text: string, maxSentences = 4): string[] {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`~-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];

  const parts = cleaned
    .split(/(?<=[.!?。！？；])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16 && s.length <= 320);

  if (parts.length === 0) {
    return [cleaned.slice(0, 260)];
  }
  return parts.slice(0, maxSentences);
}

export interface LocalExtractiveDigestResult {
  digestMd: string;
  suppliedPageNumbers: number[];
  nonBlankPagesCount: number;
  samplingMode: 'local_extractive_3p' | 'none';
}

export function generateLocalExtractiveItemDigestWithMeta(
  item: FeedItem,
  pages: PaperPage[] = [],
  locale: Locale = 'zh-CN'
): LocalExtractiveDigestResult {
  const zh = locale === 'zh-CN';
  if (item.partition === 'paper') {
    const nonBlankPages = pages.filter((p) => p.text.trim().length > 0);
    const isPdfGrounded = item.fulltextStatus === 'pdf_extracted' && nonBlankPages.length > 0;
    const sampledPages = isPdfGrounded ? nonBlankPages.slice(0, 3) : [];
    const suppliedPageNumbers: number[] = [];
    const snippetLines: string[] = [];

    if (isPdfGrounded) {
      for (const p of sampledPages) {
        const firstLine = pickTopSentences(p.text, 1)[0] ?? p.text.slice(0, 160).trim();
        if (firstLine) {
          suppliedPageNumbers.push(p.page);
          snippetLines.push(
            zh
              ? `- **页级摘录 [p. ${p.page}]**：${firstLine}`
              : `- **Excerpt [p. ${p.page}]** — ${firstLine}`
          );
        }
      }
    }

    // Strip any unverified `[p. N]` literals from raw summary/content before bulleting so unsupplied pages cannot leak
    const sanitizedSource = validatePageCitations(`${item.summaryText}\n${item.contentMd}`, 0);
    const bullets = pickTopSentences(sanitizedSource, 5);

    const groundingNote = !zh
      ? isPdfGrounded
        ? `${pages.length} PDF pages, ${nonBlankPages.length} with text, first ${suppliedPageNumbers.length} sampled`
        : 'Abstract only. Download the PDF for page citations.'
      : isPdfGrounded
        ? `本地全文页级抽取（共 ${pages.length} 页 PDF，有效文本 ${nonBlankPages.length} 页，摘录前 ${suppliedPageNumbers.length} 个非空页）`
        : '仅基于元数据摘要预览（下载 PDF 后可生成页级引用拆解）';
    const pageSnippets = snippetLines.join('\n');

    const rawOut = [
      zh
        ? `#### 论文结构化速览（本地抽取 · ${groundingNote}）`
        : `#### Paper overview (local · ${groundingNote})`,
      zh
        ? `- **会议 / 来源**：${item.venue ?? item.platform.toUpperCase()} · **作者**：${item.author ?? '未知'}`
        : `- **Venue / source** — ${item.venue ?? item.platform.toUpperCase()} · **Author** — ${item.author ?? 'Unknown'}`,
      ...bullets.map((b, idx) =>
        zh ? `- **要点 ${idx + 1}**：${b}` : `- **Finding ${idx + 1}** — ${b}`
      ),
      pageSnippets,
    ]
      .filter(Boolean)
      .join('\n');

    return {
      digestMd: validatePageCitations(
        rawOut,
        isPdfGrounded ? pages.length : 0,
        suppliedPageNumbers
      ),
      suppliedPageNumbers,
      nonBlankPagesCount: nonBlankPages.length,
      samplingMode: isPdfGrounded ? 'local_extractive_3p' : 'none',
    };
  }

  if (item.partition === 'podcast') {
    const hasTimed = item.transcriptKind === 'timed' && item.transcript.length > 0;
    const provenanceNote = !zh
      ? hasTimed
        ? 'Timed transcript'
        : 'Show notes only'
      : hasTimed
        ? '已关联精确时间戳字幕'
        : '基于单集 Show Notes 导读（无虚构语音时间戳）';

    const timedBullets = hasTimed
      ? item.transcript.slice(0, 5).map((seg) => {
          if (seg.startSec === null) return `- ${seg.text}`;
          return `- **[${formatTranscriptTimestamp(seg.startSec)}]** ${seg.text}`;
        })
      : pickTopSentences(`${item.summaryText}\n${item.contentMd}`, 4).map((b) => `- ${b}`);

    return {
      digestMd: [
        zh
          ? `#### 播客导读提要（本地抽取 · ${provenanceNote}）`
          : `#### Podcast overview (local · ${provenanceNote})`,
        `- **${zh ? '节目' : 'Show'}** ${item.author ?? item.sourceTitle ?? 'Podcast'}`,
        ...timedBullets,
      ].join('\n'),
      suppliedPageNumbers: [],
      nonBlankPagesCount: 0,
      samplingMode: 'none',
    };
  }

  const bullets = pickTopSentences(`${item.summaryText}\n${item.contentMd}`, 4);
  return {
    digestMd: [
      zh ? '#### 核心内容提要（本地无云端抽取）' : '#### Key points (local summary)',
      ...bullets.map((b) => `- ${b}`),
      bullets.length === 0 ? `- ${item.title}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    suppliedPageNumbers: [],
    nonBlankPagesCount: 0,
    samplingMode: 'none',
  };
}

export function generateLocalExtractiveItemDigest(
  item: FeedItem,
  pages: PaperPage[] = [],
  locale: Locale = 'zh-CN'
): string {
  return generateLocalExtractiveItemDigestWithMeta(item, pages, locale).digestMd;
}

export function generateLocalExtractiveMessageTriage(
  msg: MessageRecord,
  locale: Locale = 'zh-CN'
): {
  summary: string;
  draftReply: string;
} {
  const zh = locale === 'zh-CN';
  if (msg.isRedacted) {
    if (!zh)
      return {
        summary: 'The notification hides the message. Open the original app to read it.',
        draftReply: 'I just saw the notification. I’ll get back to you soon.',
      };
    return {
      summary:
        '通知正文已被原客户端隐藏（仅捕获到新消息提醒），请切回原客户端查看详情或在系统通知设置中开启预览。',
      draftReply: '收到，我刚看到提醒，稍后详细回复你。',
    };
  }

  const body = msg.body.trim();
  const isUrgent = /紧急|尽快|今天|deadline|meeting|会议|报错|审批|review|urgent|asap/i.test(body);
  const isQuestion = /[?？]|能不能|可以吗|方便吗|什么时候|进度/.test(body);

  const summary = zh
    ? `${isUrgent ? '【高优先级待办】' : '【消息摘要】'}来自 ${msg.senderName}（${
        msg.threadName
      }）：${body.slice(0, 110)}${body.length > 110 ? '…' : ''}`
    : `${isUrgent ? 'Priority' : 'Summary'} · ${msg.senderName} (${msg.threadName}) — ${body.slice(0, 110)}${body.length > 110 ? '…' : ''}`;

  // Match the sender when the language is clear. Use the UI language for ambiguous text.
  const replyZh = /\p{Script=Han}/u.test(body) || (zh && !/[a-z]{2,}/i.test(body));
  const draftReply = !replyZh
    ? isQuestion
      ? 'Let me check the details and get back to you.'
      : isUrgent
        ? 'I’ll look into this now and keep you posted.'
        : 'Thanks for the update. I’ll take a closer look.'
    : isQuestion
      ? `收到，关于「${body.slice(0, 24)}」我确认一下细节，稍后给你明确答复。`
      : isUrgent
        ? '已收到，我这边马上处理，有进展第一时间同步你。'
        : '收到，感谢同步，我稍后仔细看一下。';

  return { summary, draftReply };
}

export function generateLocalCopilotAnswer(
  question: string,
  item: FeedItem | null,
  pages: PaperPage[] = [],
  recentLedgerItems: FeedItem[] = [],
  locale: Locale = 'zh-CN'
): string {
  const zh = locale === 'zh-CN';
  if (!item) {
    if (recentLedgerItems.length > 0) {
      const topLines = recentLedgerItems
        .slice(0, 5)
        .map(
          (it, idx) =>
            `${idx + 1}. **[${it.venue ?? it.partition}] ${it.title}** — ${
              it.summaryText.slice(0, 110) ||
              (zh ? '点击条目查看全文' : 'Open the item for the full text')
            }`
        );
      return [
        !zh
          ? `*Local answer · ${question.slice(0, 80)}*`
          : `*(本地确定性抽取回答 — 针对全局问题：「${question.slice(0, 80)}」)*`,
        '',
        !zh ? '#### Recent subscriptions' : '#### 当前订阅账本最新高信号条目概览',
        ...topLines,
      ].join('\n');
    }
    if (!zh) return 'Sync your subscriptions or select an item to ask a question offline.';
    return '当前处于本地离线/免云端抽取模式。请先在左侧流中同步或选择一篇论文、播客、Newsletter 或视频，或在设置中确认 DeepSeek Harness 账号连接以启用多轮推理。';
  }
  const safeQuestionEcho =
    item.partition === 'paper'
      ? validatePageCitations(question.slice(0, 80), 0, [])
      : question.slice(0, 80);
  const digest = generateLocalExtractiveItemDigest(item, pages, locale);
  if (!zh) return `*Local answer · ${safeQuestionEcho}*\n\n${digest}`;
  return `*(本地抽取回退回答 — 针对你的问题：「${safeQuestionEcho}」)*\n\n${digest}`;
}
