import { READ_ONLY_CLI_ENGINES } from '../../shared/types.js';
import type {
  AiProvenance,
  FeedItem,
  PaperPage,
  TranscriptSegment,
  WorkbenchSettings,
} from '../../shared/types.js';
import {
  generateLocalCopilotAnswer,
  generateLocalExtractiveItemDigestWithMeta,
} from '../local-extractive.js';
import { validatePageCitations } from '../pipelines/pdf-grounding.js';
import { formatTranscriptTimestamp } from '../pipelines/transcript.js';

import type { AiHarnessRegistry } from './registry.js';
import type { AiExecutionRequest, AiExecutionResult, AiProgressEvent } from './types.js';
import { MAX_ITEM_CONTEXT_CHARS, sanitizeUntrustedPayload } from './process.js';

type Execute = (request: AiExecutionRequest) => Promise<AiExecutionResult>;

// Only user-initiated reading tasks opt into CLI read access. Never relax an
// explicit policy or retry a failed execution with a more permissive engine.
export function userTaskExecutor(registry: AiHarnessRegistry): Execute {
  return async (request) => {
    const { settings, taskKind, signal } = request;
    if (request.policy || taskKind === 'plugin' || request.pluginIds?.length)
      return registry.execute(request);

    const selection = settings.aiEngine ?? 'auto';
    const readOnly = selection === 'auto'
      ? !(await registry.resolveEffectiveProvider(settings, taskKind, { mode: 'zero-tool' }, signal))
      : READ_ONLY_CLI_ENGINES.some((id) => id === selection);
    return registry.execute({
      ...request,
      policy: { mode: readOnly ? 'read-only-cli' : 'zero-tool' },
    });
  };
}

function formatTimedSegmentsForPrompt(segments: TranscriptSegment[]): string {
  return segments
    .slice(0, 160)
    .map((seg) => {
      if (seg.startSec === null) return seg.text;
      return `[${formatTranscriptTimestamp(seg.startSec)}] ${
        seg.speaker ? `${seg.speaker}: ` : ''
      }${seg.text}`;
    })
    .join('\n');
}

function escapeReservedPageMarkers(raw: string): string {
  return raw.replace(/\[\s*page\s+(\d+)\s*\]/gi, '⟦PAGE $1⟧');
}

/**
 * Sanitizes an individual untrusted metadata field or single PDF page body BEFORE structural
 * `[PAGE N]` assembly so `sanitizeUntrustedPayload` on the assembled prompt is guaranteed to be
 * a boundary-preserving identity map (`P0-03`).
 */
function sanitizeIndividualPaperField(raw: string): string {
  const noCtrl = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  const noDelims = noCtrl.replace(
    /<[ \t]*\/?[ \t]*UNTRUSTED_CONTENT\b(?:[^>\r\n]*>)?/gi,
    '[ESCAPED_DELIMITER]'
  );
  // Neutralize a trailing `<` at the very end of a field so concatenation can never begin a tag
  const noTrailingAngle = noDelims.replace(/<\s*$/, '‹');
  return escapeReservedPageMarkers(noTrailingAngle);
}

function buildBoundedPaperGroundedContext(
  item: FeedItem,
  totalExtractedPages: number,
  sampledPages: PaperPage[],
  options: {
    maxContextChars?: number;
    perPageSliceChars?: number;
    preamble?: string;
    includeSummaryInHeader?: boolean;
  } = {}
): { fullUntrustedPayload: string; contextBody: string; suppliedPageNumbers: number[] } {
  const maxContextChars = Math.max(
    0,
    Math.floor(options.maxContextChars ?? MAX_ITEM_CONTEXT_CHARS)
  );
  const perPageSliceChars = options.perPageSliceChars ?? 1700;
  const rawPreamble = options.preamble ?? '';
  const preamble = rawPreamble ? `${sanitizeIndividualPaperField(rawPreamble).trimEnd()}\n\n` : '';
  const boundedTitle = sanitizeIndividualPaperField(item.title).slice(0, 600);
  const boundedVenue = sanitizeIndividualPaperField(item.venue ?? 'Paper').slice(0, 160);
  const boundedAuthors = sanitizeIndividualPaperField(item.author ?? '').slice(0, 2000);
  const summaryPart = options.includeSummaryInHeader
    ? `\nFulltext Status: ${item.fulltextStatus}\nSummary: ${sanitizeIndividualPaperField(
        item.summaryText
      ).slice(0, 2400)}`
    : '';
  const header = `Title: ${boundedTitle}\nVenue: ${boundedVenue}\nAuthors: ${boundedAuthors}\nTotal Extracted Pages: ${totalExtractedPages}${summaryPart}`;

  const acceptedBlocks: Array<{ page: number; body: string; block: string }> = [];
  const seenPages = new Set<number>();

  for (const p of sampledPages) {
    if (!Number.isInteger(p.page) || p.page < 1 || p.page > totalExtractedPages) {
      continue;
    }
    if (seenPages.has(p.page)) {
      continue;
    }
    // Use `.trimStart()` BEFORE slicing so Unicode layout whitespace (`\u00a0`, `\u3000`, etc.)
    // never consumes the per-page character slice before substantive content (`P0-03` A).
    const sanitizedPageBody = sanitizeIndividualPaperField(p.text).trimStart();
    if (sanitizedPageBody.trim().length === 0) {
      continue;
    }

    const rawSlice = sanitizeIndividualPaperField(
      sanitizedPageBody.slice(0, perPageSliceChars)
    ).trim();
    if (rawSlice.length === 0) {
      continue;
    }

    const fullCandidateBlock = `[PAGE ${p.page}]\n${rawSlice}`;
    const candidateBlocks = [...acceptedBlocks.map((b) => b.block), fullCandidateBlock];
    const candidatePayload = `${preamble}${header}\n\n${candidateBlocks.join('\n\n')}`;
    const sanitizedFull = sanitizeUntrustedPayload(candidatePayload, maxContextChars);
    // Use exact length & serialized identity rather than `.endsWith('\n...[TRUNCATED]')` so literal
    // `\n...[TRUNCATED]` printed in a paper's own text never terminates page packing (`P0-03` B).
    if (candidatePayload.length <= maxContextChars && sanitizedFull === candidatePayload) {
      seenPages.add(p.page);
      acceptedBlocks.push({ page: p.page, body: rawSlice, block: fullCandidateBlock });
      continue;
    }

    // Only fall back to partial page slicing if even the VERY FIRST page could not fit alongside metadata
    if (acceptedBlocks.length === 0) {
      const prefix = `${preamble}${header}\n\n[PAGE ${p.page}]\n`;
      if (prefix.length < maxContextChars - 32) {
        const availableForBody = maxContextChars - prefix.length;
        const fittedBody = sanitizeIndividualPaperField(rawSlice.slice(0, availableForBody)).trim();
        if (fittedBody.length > 0) {
          const fittedBlock = `[PAGE ${p.page}]\n${fittedBody}`;
          const fittedCandidate = `${preamble}${header}\n\n${fittedBlock}`;
          const sanitizedFitted = sanitizeUntrustedPayload(fittedCandidate, maxContextChars);
          if (fittedCandidate.length <= maxContextChars && sanitizedFitted === fittedCandidate) {
            seenPages.add(p.page);
            acceptedBlocks.push({ page: p.page, body: fittedBody, block: fittedBlock });
          }
        }
      }
    }
    break;
  }

  const contextBody =
    acceptedBlocks.length > 0
      ? `${header}\n\n${acceptedBlocks.map((b) => b.block).join('\n\n')}`
      : header;
  const fullUntrustedPayload = `${preamble}${contextBody}`;
  const finalSerialized = sanitizeUntrustedPayload(fullUntrustedPayload, maxContextChars);

  // Verify every admitted page block survived final serialization intact without budget overflow (`P0-03`)
  const suppliedPageNumbers =
    fullUntrustedPayload.length <= maxContextChars && finalSerialized === fullUntrustedPayload
      ? acceptedBlocks
          .filter((b) => b.body.trim().length > 0 && finalSerialized.includes(b.block))
          .map((b) => b.page)
      : [];

  return {
    fullUntrustedPayload,
    contextBody,
    suppliedPageNumbers,
  };
}

export async function summarizeFeedItem(
  execute: Execute,
  item: FeedItem,
  pages: PaperPage[],
  settings: WorkbenchSettings,
  onProgress?: (ev: AiProgressEvent) => void
): Promise<{
  digestMd: string;
  provenance: AiProvenance;
  modelId: string | null;
  fallbackReason?: string;
  suppliedPageNumbers: number[];
  nonBlankPagesCount: number;
  samplingMode: 'ai_14p_1700c' | 'local_extractive_3p' | 'none';
}> {
  let instruction: string;
  let contextBody: string;
  const nonBlankPages = pages.filter((p) => p.text.trim().length > 0);
  const isPdfGrounded = item.fulltextStatus === 'pdf_extracted' && nonBlankPages.length > 0;
  const sampledPages = isPdfGrounded ? nonBlankPages.slice(0, 14) : [];
  let suppliedPageNumbers: number[] = [];

  if (item.partition === 'paper') {
    if (isPdfGrounded) {
      const packed = buildBoundedPaperGroundedContext(item, pages.length, sampledPages, {
        maxContextChars: MAX_ITEM_CONTEXT_CHARS,
        perPageSliceChars: 1700,
      });
      instruction =
        '请对这篇计算机系统/前沿学术论文进行严谨拆解，输出 Markdown（包含：1. 核心解决的问题；2. 关键系统机制与架构创新；3. 实验收益与局限性）。每个关键论断必须附上文中对应的真实页码标记，格式严格为 `[p. N]`（仅限输入中出现的页码）。';
      contextBody = packed.contextBody;
      suppliedPageNumbers = packed.suppliedPageNumbers;
    } else {
      instruction =
        '当前仅获取到该论文的元数据/摘要（尚未提取 PDF 全文）。请基于现有摘要输出简明 Markdown 速览（研究问题、核心思路、是否值得下载全文精读），并明确注明“当前基于摘要预览，未引用具体页码”，严禁编造任何 `[p. N]` 页码。';
      contextBody = `Title: ${item.title}\nVenue: ${item.venue ?? 'Paper'}\nAuthors: ${
        item.author ?? ''
      }\nSummary:\n${item.summaryText}\n\n${item.contentMd}`;
    }
  } else if (item.partition === 'podcast') {
    const hasTimed = item.transcriptKind === 'timed' && item.transcript.length > 0;
    instruction = hasTimed
      ? '请根据这期播客的真实带时间戳字幕提炼核心观点与分段要点（Markdown 列表，可保留真实时间点）。'
      : '这期播客目前仅有单集简介（Show Notes），没有精确语音时间戳。请提炼核心商业/技术议题与关键背景（Markdown 列表），严禁伪造语音时间点。';
    contextBody = hasTimed
      ? `Podcast: ${item.author ?? ''}\nEpisode: ${item.title}\nTimed Transcript:\n${formatTimedSegmentsForPrompt(
          item.transcript
        )}\n\nShow Notes:\n${item.summaryText}`
      : `Podcast: ${item.author ?? ''}\nEpisode: ${item.title}\n\n${item.summaryText}\n\n${item.contentMd}`;
  } else {
    instruction =
      '请用精炼的 Markdown（3–5 条高信息密度要点 + 1 句行动/研究启发）提炼下面这篇订阅内容的核心价值。';
    contextBody = `Title: ${item.title}\nAuthor: ${item.author ?? ''}\nSource: ${
      item.platform
    }\n\n${item.summaryText}\n\n${item.contentMd}`;
  }

  const res = await execute({
    instruction: `Write the response in ${settings.locale ?? 'zh-CN'}. ${instruction}`,
    untrustedContent: contextBody,
    settings,
    reasoningEffort:
      item.partition === 'paper' && (settings.aiModel ?? settings.dshModel) === 'deepseek-v4-pro'
        ? 'high'
        : 'low',
    onProgress,
    taskKind: 'summary',
  });

  if (res.ok) {
    const cleaned =
      item.partition === 'paper'
        ? validatePageCitations(res.text, isPdfGrounded ? pages.length : 0, suppliedPageNumbers)
        : res.text;
    return {
      digestMd: cleaned,
      provenance: res.provenance,
      modelId: res.modelId,
      suppliedPageNumbers: item.partition === 'paper' ? suppliedPageNumbers : [],
      nonBlankPagesCount: item.partition === 'paper' ? nonBlankPages.length : 0,
      samplingMode: item.partition === 'paper' && isPdfGrounded ? 'ai_14p_1700c' : 'none',
    };
  }

  onProgress?.({ phase: 'fallback', detail: res.reason });
  const localRes = generateLocalExtractiveItemDigestWithMeta(item, pages, settings.locale);
  return {
    digestMd: localRes.digestMd,
    provenance: 'local_extractive',
    modelId: 'local-extractive',
    fallbackReason: res.reason,
    suppliedPageNumbers: localRes.suppliedPageNumbers,
    nonBlankPagesCount: localRes.nonBlankPagesCount,
    samplingMode: localRes.samplingMode,
  };
}

export async function askCopilot(
  execute: Execute,
  options: {
    question: string;
    item: FeedItem | null;
    pages: PaperPage[];
    recentItems?: FeedItem[];
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
    settings: WorkbenchSettings;
    signal?: AbortSignal;
    onProgress?: (ev: AiProgressEvent) => void;
  }
): Promise<{
  answer: string;
  provenance: AiProvenance;
  modelId: string | null;
  fallbackReason?: string;
  suppliedPages?: number[];
}> {
  const historyBlock = options.history
    .slice(-6)
    .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 600)}`)
    .join('\n');

  const nonBlankPages = options.pages.filter((p) => p.text.trim().length > 0);
  const isPdfGrounded =
    options.item?.fulltextStatus === 'pdf_extracted' && nonBlankPages.length > 0;
  const globalLedgerSummary =
    !options.item && options.recentItems && options.recentItems.length > 0
      ? [
          'Recent Subscribed Workbench Items:',
          ...options.recentItems
            .slice(0, 12)
            .map(
              (it, idx) =>
                `[${idx + 1}] (${it.partition} / ${it.venue ?? it.platform}) ${it.title} — ${it.summaryText.slice(
                  0,
                  180
                )}`
            ),
        ].join('\n')
      : 'No specific item is currently pinned and the local ledger has no synced items yet.';
  const historyPreamble = historyBlock ? `Recent Conversation:\n${historyBlock}\n\n---\n\n` : '';
  let copilotSuppliedPageNumbers: number[] = [];
  let fullUntrustedPayload: string;

  if (options.item?.partition === 'paper' && isPdfGrounded) {
    const packed = buildBoundedPaperGroundedContext(
      options.item,
      options.pages.length,
      nonBlankPages.slice(0, 10),
      {
        maxContextChars: MAX_ITEM_CONTEXT_CHARS,
        perPageSliceChars: 1500,
        preamble: historyPreamble,
        includeSummaryInHeader: true,
      }
    );
    copilotSuppliedPageNumbers = packed.suppliedPageNumbers;
    fullUntrustedPayload = packed.fullUntrustedPayload;
  } else {
    const itemContext = options.item
      ? [
          `Selected Item Title: ${options.item.title}`,
          `Partition: ${options.item.partition} | Platform: ${options.item.platform} | Venue: ${
            options.item.venue ?? 'N/A'
          }`,
          `Fulltext Status: ${options.item.fulltextStatus}`,
          `Summary: ${options.item.summaryText}`,
          options.item.transcriptKind === 'timed' && options.item.transcript.length > 0
            ? formatTimedSegmentsForPrompt(options.item.transcript)
            : options.item.contentMd,
        ].join('\n\n')
      : globalLedgerSummary;
    fullUntrustedPayload = `${historyPreamble}${itemContext}`;
  }

  const res = await execute({
    instruction: `Use ${options.settings.locale ?? 'zh-CN'} for the answer. 你是 Meridian 个人研究工作台的 AI 副驾驶。结合下方当前选中内容或全局订阅账本摘要，直接、严谨地回答用户问题：「${options.question.slice(
      0,
      1000
    )}」。如果引用了已提取的 PDF 页面，请用 [p. N] 标注真实页码（仅限输入中实际出现的页码）。`,
    untrustedContent: fullUntrustedPayload,
    settings: options.settings,
    reasoningEffort:
      (options.settings.aiModel ?? options.settings.dshModel) === 'deepseek-v4-pro'
        ? 'high'
        : 'low',
    signal: options.signal,
    onProgress: options.onProgress,
    taskKind: 'copilot',
  });

  if (res.ok) {
    const cleaned =
      options.item?.partition === 'paper'
        ? validatePageCitations(
            res.text,
            isPdfGrounded ? options.pages.length : 0,
            copilotSuppliedPageNumbers
          )
        : res.text;
    return {
      answer: cleaned,
      suppliedPages: copilotSuppliedPageNumbers,
      provenance: res.provenance,
      modelId: res.modelId,
    };
  }

  return {
    answer: generateLocalCopilotAnswer(
      options.question,
      options.item,
      options.pages,
      options.recentItems ?? [],
      options.settings.locale
    ),
    provenance: 'local_extractive',
    modelId: 'local-extractive',
    fallbackReason: res.reason,
  };
}
