import type { FeedItem, MessageRecord, PaperPage } from '../shared/types.js';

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
    .filter((s) => s.length >= 24 && s.length <= 320);

  if (parts.length === 0) {
    return [cleaned.slice(0, 260)];
  }
  return parts.slice(0, maxSentences);
}

export function generateLocalExtractiveItemDigest(
  item: FeedItem,
  pages: PaperPage[] = []
): string {
  const bullets = pickTopSentences(
    `${item.summaryText}\n${item.contentMd}`,
    item.partition === 'paper' ? 5 : 4
  );

  if (item.partition === 'paper') {
    const groundingNote =
      item.fulltextStatus === 'pdf_extracted' && pages.length > 0
        ? `本地全文页级抽取（共 ${pages.length} 页 PDF）`
        : '仅基于元数据摘要预览（下载 PDF 后可生成页级引用拆解）';
    const pageSnippets =
      pages.length > 0
        ? pages
            .slice(0, 3)
            .map((p) => {
              const firstLine = pickTopSentences(p.text, 1)[0] ?? p.text.slice(0, 160).trim();
              return firstLine ? `- **页级摘录 [p. ${p.page}]**：${firstLine}` : null;
            })
            .filter(Boolean)
            .join('\n')
        : '';

    return [
      `#### 论文结构化速览（本地抽取 · ${groundingNote}）`,
      `- **会议 / 来源**：${item.venue ?? item.platform.toUpperCase()} · **作者**：${item.author ?? '未知'}`,
      ...bullets.map((b, idx) => `- **要点 ${idx + 1}**：${b}`),
      pageSnippets,
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (item.partition === 'podcast') {
    const provenanceNote =
      item.transcriptKind === 'timed'
        ? '已关联精确时间戳字幕'
        : '基于单集 Show Notes 导读（无虚构语音时间戳）';
    return [
      `#### 播客导读提要（本地抽取 · ${provenanceNote}）`,
      `- **节目**：${item.author ?? item.sourceTitle ?? 'Podcast'}`,
      ...bullets.map((b) => `- ${b}`),
    ].join('\n');
  }

  return [
    `#### 核心内容提要（本地无云端抽取）`,
    ...bullets.map((b) => `- ${b}`),
    bullets.length === 0 ? `- ${item.title}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function generateLocalExtractiveMessageTriage(msg: MessageRecord): {
  summary: string;
  draftReply: string;
} {
  if (msg.isRedacted) {
    return {
      summary: '通知正文已被原客户端隐藏（仅捕获到新消息提醒），请切回原客户端查看详情或在系统通知设置中开启预览。',
      draftReply: '收到，我刚看到提醒，稍后详细回复你。',
    };
  }

  const body = msg.body.trim();
  const isUrgent = /紧急|尽快|今天|deadline|meeting|会议|报错|审批|review|urgent|asap/i.test(body);
  const isQuestion = /[?？]|能不能|可以吗|方便吗|什么时候|进度/.test(body);

  const summary = `${isUrgent ? '【高优先级待办】' : '【消息摘要】'}来自 ${msg.senderName}（${
    msg.threadName
  }）：${body.slice(0, 110)}${body.length > 110 ? '…' : ''}`;

  const draftReply = isQuestion
    ? `收到，关于「${body.slice(0, 24)}」我确认一下细节，稍后给你明确答复。`
    : isUrgent
      ? `已收到，我这边马上处理，有进展第一时间同步你。`
      : `收到，感谢同步，我稍后仔细看一下。`;

  return { summary, draftReply };
}

export function generateLocalCopilotAnswer(
  question: string,
  item: FeedItem | null,
  pages: PaperPage[] = []
): string {
  if (!item) {
    return `当前处于本地离线/免云端抽取模式。请先在左侧流中选择一篇论文、播客、Newsletter 或视频，或在设置中确认 DeepSeek Harness 账号连接以启用多轮推理。`;
  }
  const digest = generateLocalExtractiveItemDigest(item, pages);
  return `*(本地抽取回退回答 — 针对你的问题：「${question.slice(0, 80)}」)*\n\n${digest}`;
}
