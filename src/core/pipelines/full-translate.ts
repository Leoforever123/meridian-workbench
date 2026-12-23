import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type {
  FeedItem,
  ItemFullTranslation,
  Locale,
  TranslationBlock,
} from '../../shared/types.js';
import { protectedTerm } from '../../shared/reading.js';
import { userTaskExecutor } from '../ai/tasks.js';
import { aiHarness } from '../ai/registry.js';
import type { AiExecutionRequest, AiExecutionResult } from '../ai/types.js';
import type { MeridianDatabase } from '../database.js';
import { formatTranscriptTimestamp } from './transcript.js';
import { requestTranslation } from './translate.js';

const markdown = unified().use(remarkParse).use(remarkMath).use(remarkGfm);
type Node = ReturnType<typeof markdown.parse>['children'][number];
type Piece = { text: string; prose: boolean };
type Prepared = { block: TranslationBlock; pieces: Piece[] };

function kind(node: Node, source: string): TranslationBlock['kind'] {
  switch (node.type) {
    case 'heading':
    case 'blockquote':
    case 'list':
    case 'code':
    case 'math':
      return node.type;
    case 'thematicBreak':
      return 'hr';
    default:
      return /^\$\$[\s\S]+\$\$$/.test(source) ? 'math' : 'paragraph';
  }
}

// Keep the source slices between text nodes byte-for-byte, including Markdown delimiters,
// URLs, link titles, code spans, inline math, list markers and table separators.
function prepare(input: string): Prepared[] {
  const result: Prepared[] = [];
  for (const node of markdown.parse(input).children) {
    const start = node.position!.start.offset!;
    const end = node.position!.end.offset!;
    const source = input.slice(start, end);
    const type = kind(node, source);
    const pieces: Piece[] = [];
    let cursor = start;
    const literal = (text: string) => {
      if (!text) return;
      const prev = pieces.at(-1);
      if (prev && !prev.prose) prev.text += text;
      else pieces.push({ text, prose: false });
    };
    function visit(child: Node) {
      if (
        child.type === 'link' &&
        !input.slice(child.position!.start.offset!, child.position!.end.offset!).startsWith('[')
      )
        return; // GFM URL or email autolink. Its visible text is the destination.
      if (child.type === 'text') {
        const offset = child.position!.start.offset!;
        const stop = child.position!.end.offset!;
        literal(input.slice(cursor, offset));
        // Keep Markdown escapes, citations and transcript timecodes out of the fast translator.
        const parts = input
          .slice(offset, stop)
          .split(/(\r?\n[ \t>]*|\\[^\w]|⟦\d+⟧|\[(?:p\.\s*)?[\d:,\s–-]+\])/i);
        for (const [i, part] of parts.entries()) {
          const text = part.trim();
          if (i % 2 || !/\p{L}/u.test(text.replace(protectedTerm, ''))) {
            literal(part);
          } else {
            literal(part.slice(0, part.indexOf(text)));
            pieces.push({ text, prose: true });
            literal(part.slice(part.indexOf(text) + text.length));
          }
        }
        cursor = stop;
      } else if ('children' in child) {
        for (const next of child.children) visit(next as Node);
      }
    }
    if (!['hr', 'code', 'math'].includes(type)) visit(node);
    literal(input.slice(cursor, end));
    result.push({
      block: {
        index: result.length,
        kind: type,
        source,
        translated: null,
        translatable: pieces.some((p) => p.prose),
      },
      pieces,
    });
  }
  return result;
}

export function parseMarkdownBlocks(input: string) {
  return prepare(input).map((entry) => entry.block);
}

export function readableContent(item: FeedItem, db: MeridianDatabase) {
  let body = item.contentMd.trim() ? item.contentMd : item.summaryText;
  if (item.fulltextStatus === 'pdf_extracted') {
    const pages = db.getItemPages(item.id).filter((p) => p.text.trim());
    if (pages.length)
      body = pages.map((p) => '### Page ' + p.page + '\n\n' + p.text).join('\n\n---\n\n');
  }
  const segments = item.transcript.filter((seg) => seg.text.trim());
  const alreadyIncluded = segments.length && segments.every((seg) => body.includes(seg.text));
  const transcript = (alreadyIncluded ? [] : segments).map((seg) =>
    [
      seg.startSec === null ? '' : '[' + formatTranscriptTimestamp(seg.startSec) + ']',
      seg.speaker,
      seg.text,
    ]
      .filter(Boolean)
      .join(' ')
  );
  return [body, ...transcript].filter((part) => part.trim()).join('\n\n') || item.title;
}

interface Options {
  itemId: string;
  targetLocale?: Locale;
  force?: boolean;
  signal?: AbortSignal;
}
interface Dependencies {
  execute?: (request: AiExecutionRequest) => Promise<AiExecutionResult>;
  fast?: (text: string, locale: Locale, signal: AbortSignal) => Promise<string | undefined>;
}

// Generated IDs are array indices (at most ten digits). Longer runs and
// unclosed brackets are prose and must never back the split up to zero.
const protectedToken = new RegExp('⟦[0-9]{1,10}⟧|' + protectedTerm.source, protectedTerm.flags);

function splitText(text: string, limit: number) {
  const chunks: string[] = [];
  while (text.length > limit) {
    let at = text.slice(0, limit).search(/[\s。！？.!?][^\s。！？.!?]*$/u) + 1;
    if (at < limit / 2) at = limit;
    const windowStart = Math.max(0, at - 80);
    for (const match of text.slice(windowStart, at + 80).matchAll(protectedToken)) {
      const start = windowStart + match.index;
      if (start > 0 && start < at && start + match[0].length > at) {
        at = start;
        break;
      }
    }
    if (/[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]))
      at = at > 1 ? at - 1 : 2;
    chunks.push(text.slice(0, at));
    text = text.slice(at);
  }
  if (text) chunks.push(text);
  return chunks;
}

function forModel({ block, pieces }: Prepared) {
  const saved: string[] = [];
  const mask = (value: string) => '⟦' + (saved.push(value) - 1) + '⟧';
  const text = pieces
    .map((p) => (p.prose ? p.text.replace(protectedTerm, mask) : mask(p.text)))
    .join('');
  return {
    index: block.index,
    text,
    restore(raw: string) {
      let next = 0;
      const translated = raw.replace(/⟦(\d+)⟧/g, (_, id) => {
        if (Number(id) !== next || next >= saved.length) throw Error('Changed placeholder');
        return saved[next++];
      });
      if (next !== saved.length || !raw.replace(/⟦\d+⟧/g, '').trim()) throw Error('Missing text');
      return translated;
    },
  };
}

async function translateWithAi(
  entries: Prepared[],
  locale: Locale,
  execute: NonNullable<Dependencies['execute']>,
  settings: AiExecutionRequest['settings'],
  signal: AbortSignal
) {
  const batches: { index: number; text: string }[][] = [];
  const rows = entries.map(forModel);
  let size = 0;
  for (const row of rows) {
    for (const text of splitText(row.text, 3000)) {
      const part = { index: row.index, text };
      const chars = JSON.stringify(part).length + 1;
      if (!batches.length || size + chars > 6500 || batches.at(-1)!.at(-1)?.index === row.index) {
        batches.push([]);
        size = 0;
      }
      batches.at(-1)!.push(part);
      size += chars;
    }
  }
  const output = new Map<number, string>();
  let engine: Pick<ItemFullTranslation, 'provenance' | 'modelId'> | undefined;
  for (const batch of batches) {
    signal.throwIfAborted();
    const response = await execute({
      settings,
      signal,
      taskKind: 'translation',
      instruction:
        'Translate each numbered Markdown block into natural, accurate ' +
        (locale === 'zh-CN' ? 'Simplified Chinese' : 'English') +
        '. Preserve technical terms, inline Markdown and every ⟦number⟧ placeholder exactly once in order. ' +
        'Return only a JSON array [{"index":0,"text":"translation"}] with the same indices and order. No fences.',
      untrustedContent: JSON.stringify(batch),
    });
    if (!response.ok) throw Error(response.reason);
    if (
      engine &&
      (engine.provenance !== response.provenance || engine.modelId !== response.modelId)
    )
      throw Error('Engine changed');
    engine = { provenance: response.provenance, modelId: response.modelId };
    const result: unknown = JSON.parse(response.text);
    if (!Array.isArray(result) || result.length !== batch.length) throw Error('Invalid alignment');
    for (const [i, { index }] of batch.entries()) {
      const translated = result[i];
      if (
        translated?.index !== index ||
        typeof translated.text !== 'string' ||
        !translated.text.trim() ||
        /[\r\n<>]|\]\(|https?:\/\//i.test(translated.text)
      )
        throw Error('Invalid translation');
      const previous = output.get(index) ?? '';
      const suffix = /\s$/.test(batch[i].text) && !/\s$/.test(translated.text) ? ' ' : '';
      output.set(index, previous + translated.text + suffix);
    }
  }
  const restored = rows.map((row) => row.restore(output.get(row.index)!));
  entries.forEach(({ block }, i) => {
    block.translated = restored[i];
  });
  return engine;
}

async function translateFast(
  entries: Prepared[],
  locale: Locale,
  signal: AbortSignal,
  fast: NonNullable<Dependencies['fast']> = (text, target, abort) =>
    requestTranslation(text, fetch, abort, target)
) {
  async function translateBlock({ block, pieces }: Prepared) {
    let result = '';
    for (const piece of pieces) {
      if (!piece.prose) {
        result += piece.text;
        continue;
      }
      for (const chunk of splitText(piece.text, 1100)) {
        signal.throwIfAborted();
        const text = chunk.trim();
        if (!text) {
          result += chunk;
          continue;
        }
        const translated = await fast(text, locale, signal);
        if (
          !translated?.trim() ||
          text.match(protectedTerm)?.some((term) => !translated.includes(term))
        )
          throw Error('Translation incomplete');
        result += chunk.replace(text, () => translated.trim());
      }
    }
    block.translated = result;
  }
  // Limit concurrent requests without imposing the cover pool's 240-job ceiling on books.
  for (let start = 0; start < entries.length; start += 3) {
    await Promise.all(entries.slice(start, start + 3).map(translateBlock));
  }
}

export async function translateItemFullText(
  db: MeridianDatabase,
  options: Options,
  deps: Dependencies = {}
): Promise<ItemFullTranslation> {
  const {
    itemId,
    targetLocale = db.locale,
    force,
    signal = new AbortController().signal,
  } = options;
  const item = db.getItemById(itemId);
  if (!item) throw Error('Item not found');
  const revision = item.revision!;
  const cached =
    item.fullTranslation?.targetLocale === targetLocale
      ? item.fullTranslation
      : db.getItemTranslation(itemId, revision, targetLocale);
  if (!force && cached) return cached;
  const entries = prepare(readableContent(item, db));
  if (!entries.length) throw Error('No readable content');
  const prose = entries.filter((entry) => entry.block.translatable);
  const settings = db.getWorkbenchSettings();
  let engine;
  if (settings.translationEngine === 'ai' && prose.length) {
    engine = await translateWithAi(
      prose,
      targetLocale,
      deps.execute ?? userTaskExecutor(aiHarness),
      settings,
      signal
    ).catch(() => undefined);
  }
  // Use one engine for the whole document. Never persist a partially translated cache entry.
  if (!engine) await translateFast(prose, targetLocale, signal, deps.fast);
  signal.throwIfAborted();
  const blocks = entries.map((entry) => entry.block);
  const result: ItemFullTranslation = {
    itemId,
    revision,
    targetLocale,
    blocks,
    translatedMd: blocks.map((b) => b.translated ?? b.source).join('\n\n'),
    provenance: engine?.provenance ?? (prose.length ? 'fast-translate' : 'none'),
    modelId: engine?.modelId ?? null,
    updatedAt: new Date().toISOString(),
  };
  db.saveItemTranslation(result);
  return result;
}
