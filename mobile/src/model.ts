import type { Tr } from './i18n';
import { canonicalUrl, mediaPartIdentity, orderSample, type Sample } from '../../src/shared/mobile';
export { canonicalUrl, mediaPartIdentity, orderSample };
export type Kind = 'paper' | 'article' | 'video' | 'audio' | 'document';
export type Theme = 'dark' | 'paper' | 'matcha';
export type Mode = '原文' | '双语对照' | '译文';
export type Source = {
  id: string;
  title: string;
  feedUrl?: string;
  muteFromAll?: boolean;
  platform?: string;
  error?: string;
  removed?: boolean;
};
export type Hub = { id: string; title: string; sourceIds: string[] };
export type Brief = {
  id: string;
  hubId: string;
  createdAt: string;
  title: string;
  text: string;
  citations: { itemId: string }[];
};
export type Provenance = { who: string; scope: string; origin: string };
export type Paragraph = { source: string; translated?: string | null };
export type Translation = { blocks: Paragraph[]; provenance: Provenance };
export type Checkpoint = Sample & { itemId: string; partId: string; conflict?: Sample };
export type Item = {
  id: string;
  url: string;
  title: string;
  medium: Kind;
  revision: number;
  sourceId?: string | null;
  sourceTitle?: string;
  publishedAt: string;
  summaryText: string;
  contentMd?: string;
  author?: string;
  venue?: string;
  platform?: string;
  canonicalExternalId?: string;
  remoteId?: string;
  localOnly?: boolean;
  updatedAtSeq?: number;
  isRead?: boolean;
  isStarred?: boolean;
  desktopQueueState?: 'queued' | 'completed' | 'none';
  delivered?: boolean;
  mediaUrl?: string;
  durationSec?: number;
  thumbnailUrl?: string;
  transcriptKind?: 'none' | 'timed' | 'untimed_guide';
  transcript?: { text: string; startSec: number | null }[];
  pdfSha256?: string;
  pdfUrl?: string;
  pdfUri?: string;
  pages?: { page: number; text: string }[];
  aiGrounding?: { suppliedPageNumbers?: number[] };
  aiDigestMd?: string;
  aiProvenance?: string;
  digestTag?: Provenance;
  metrics?: Record<string, string | number>;
  sample?: boolean;
  fullTranslation?: {
    blocks: Paragraph[];
    provenance: string;
    targetLocale: string;
    revision: number;
  };
};
export type Anchor = { index: number; offsetRatio: number; mode: Mode };
export type Frame = {
  sourceTab: number;
  queryScope: string;
  itemId?: string;
  blockAnchor?: Anchor;
  assistantState?: string;
  assistantOpen?: boolean;
  assistantScope?: Scope;
  routeKey?: string;
  page?: number;
  hash?: string;
};
// Expo Router nests our Stack inside its root slot. Track the leaf route
// key so two pushes of the same item still have separate return targets.
type StackState = { index?: number; routes: readonly { key?: string; state?: StackState }[] };
export function activeRouteKey(nav?: StackState): string | undefined {
  const route = nav?.routes[nav.index ?? 0];
  return route?.state ? (activeRouteKey(route.state) ?? route.key) : route?.key;
}
export class CitationStack {
  private frames: Frame[] = [];
  push(f: Frame) {
    this.frames.push(JSON.parse(JSON.stringify(f)));
  }
  peek() {
    return this.frames.at(-1);
  }
  back() {
    return this.frames.pop();
  }
}
export function citePage(hash: string | undefined, item: Item, n: number, supplied?: number[]) {
  if (!hash || hash !== item.pdfSha256) throw Error('PDF 版本已更改或缺少指纹');
  if (!supplied?.includes(n)) throw Error('本次回答没有提供该页');
  return n;
}
export function normalize(v: number[]) {
  const sum = v.reduce((a, b) => a + b, 0);
  return v.map((x) => (sum ? x / sum : 1 / v.length));
}
export function weights(v: number[], tr: Tr = (zh) => zh) {
  const w = normalize(v);
  return v.every((n) => n === 0)
    ? tr('等权，各 ⅓', 'Equal · ⅓ each')
    : w.map((x, i) => tr('深新异', 'DRN')[i] + ' ' + x.toFixed(2).replace(/^0/, '')).join(' · ');
}
export const provenance = (v: Provenance) => [v.who, v.scope, v.origin].join(' · ');
export function clock(t = 0) {
  return [Math.floor(t / 60), Math.floor(t % 60)].map((v) => String(v).padStart(2, '0')).join(':');
}
export function fingerprint(s: string) {
  let a = 2166136261,
    b = 0;
  for (let i = 0; i < s.length; i++) {
    a = Math.imul(a ^ s.charCodeAt(i), 16777619);
    b = (Math.imul(b, 31) + s.charCodeAt(i)) | 0;
  }
  return s.length + '-' + (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36);
}
export function link(text: string) {
  const raw = text.trim();
  if (/^BV[\w]{10}$/i.test(raw)) return 'https://www.bilibili.com/video/' + raw;
  if (/^(arxiv:)?\d{4}\.\d{4,5}(v\d+)?$/i.test(raw))
    return 'https://arxiv.org/abs/' + raw.replace(/^arxiv:/i, '');
  const u = raw.match(/https?:\/\/[^\s<>「」]+/i)?.[0].replace(/[)。，,;！]+$/, '');
  return u ? canonicalUrl(u) : '';
}
export function content(item: Item) {
  return (
    item.contentMd || item.pages?.map((p) => p.text).join('\n\n') || item.summaryText || item.title
  );
}
export function extract(text: string, n = 3) {
  const sentences = text
    .replace(/[#*_`]/g, '')
    .split(/(?<=[。！？.!?])\s*|\n+/)
    .map((s) => s.trim())
    .filter((v) => v.length > 8);
  return [...new Set(sentences)].slice(0, n).join('\n\n') || text.slice(0, 300);
}
export function resume(p?: Sample | null) {
  return p && p.positionSec >= 5 && p.durationSec - p.positionSec > 10 ? p.positionSec : 0;
}
export type Scope = {
  kind?: 'venue';
  ids: string[];
  label: string;
  anchor?: string;
  page?: number;
  partId?: string;
  timestampSec?: number;
  hash?: string;
  revision?: number;
};
export const contextKey = (s: Scope) =>
  JSON.stringify([s.ids, s.anchor, s.partId, s.page, s.timestampSec, s.revision, s.hash]);

export function batchProvenance(tags: Provenance[]): Provenance {
  const combine = (key: keyof Provenance) => [...new Set(tags.map((t) => t[key]))].join(' + ');
  return { who: combine('who'), scope: combine('scope'), origin: combine('origin') };
}
export function cached(tag: Provenance) {
  return { ...tag, origin: '本机缓存' };
}
export function videoEvidence(item: Item) {
  const subtitles =
    item.transcriptKind === 'timed'
      ? item.transcript
          ?.map((s) => s.text)
          .join(' ')
          .trim()
      : '';
  return subtitles
    ? { text: subtitles + '\n' + content(item), scope: '字幕与简介' }
    : { text: content(item), scope: '视频简介' };
}
export function nextReaderItem(current: Item, items: Item[], sources: Source[]) {
  const muted = new Set(sources.filter((s) => s.muteFromAll).map((s) => s.id));
  const excluded = (i: Item) => i.platform === 'discovery' || muted.has(i.sourceId ?? '');
  const includeHidden = excluded(current);
  const ordered = items
    .filter((i) => ['article', 'paper', 'document'].includes(i.medium))
    .filter((i) => includeHidden || !excluded(i))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const index = ordered.findIndex((i) => i.id === current.id);
  return index < 0 ? undefined : ordered[index + 1];
}

export function prevReaderItem(current: Item, items: Item[], sources: Source[]) {
  const muted = new Set(sources.filter((s) => s.muteFromAll).map((s) => s.id));
  const excluded = (i: Item) => i.platform === 'discovery' || muted.has(i.sourceId ?? '');
  const includeHidden = excluded(current);
  const ordered = items
    .filter((i) => ['article', 'paper', 'document'].includes(i.medium))
    .filter((i) => includeHidden || !excluded(i))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const index = ordered.findIndex((i) => i.id === current.id);
  return index <= 0 ? undefined : ordered[index - 1];
}

export function readerEvent(data: string, token: string, count: number, imageCount = 0) {
  const msg = JSON.parse(data);
  if (msg.token !== token) return;
  const { kind, n, y } = msg;
  if (kind === 'toggle' || kind === 'hide' || kind === 'show' || kind === 'top' || kind === 'next')
    return { kind };
  if (kind === 'progress' && Number.isFinite(y) && y >= 0 && y <= 1) return { kind, y };
  if (!Number.isSafeInteger(n) || n < 0) return;
  if (kind === 'image') return n < imageCount ? { kind, n } : undefined;
  if (kind === 'page') return n > 0 ? { kind, n } : undefined;
  if (n >= count) return;
  if (kind === 'anchor' && Number.isFinite(y) && y >= 0 && y <= 1) return { kind, n, y };
  if (kind === 'tap' || kind === 'select') return { kind, n };
}

export function shouldFoldVideo(
  visible: number,
  stage: number,
  tabs: number,
  header: number,
  composer: number,
  lineHeight: number,
) {
  return visible - stage - tabs - header - composer < 3 * lineHeight;
}

export function quickPrompts(
  scope: Scope,
  item: (Pick<Item, 'medium' | 'platform'> & { url?: string }) | undefined,
  tr: Tr,
) {
  const prompts = [
    tr('总结核心观点与依据', 'Main claims & evidence'),
    tr('有哪些局限或不同意见？', 'Limitations & counterpoints'),
  ];
  if (scope.kind === 'venue' || item?.medium === 'paper' || item?.medium === 'document')
    prompts.push(tr('评估研究证据', 'Research evidence'));
  if (
    item?.platform === 'github' ||
    /^https?:\/\/github\.com\/[^/]+\/[^/]+\/releases(?:[/?#]|$)/i.test(item?.url ?? '')
  )
    prompts.push(tr('升级检查清单', 'Upgrade checklist'));
  if (item?.medium === 'video' || item?.medium === 'audio')
    prompts.push(tr('提炼关键时间点与结论', 'Key timestamps & takeaways'));
  return prompts;
}
export const initialColumn = (width: number) => (width < 430 ? 1 : 0);
