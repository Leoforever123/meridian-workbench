import net from 'node:net';
import { XMLParser } from 'fast-xml-parser';
import { parseHTML } from 'linkedom';
import type {
  AmbiguousPodcastCandidate,
  SourceRecord,
  TranscriptKind,
  TranscriptSegment,
} from '../../shared/types.js';
import type { UpsertItemInput, UpsertSourceInput } from '../database.js';
import { safeFetchJson, safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import { purifyHtmlToMarkdown, stripHtmlToPlainText } from './markdown.js';
import {
  buildUntimedShowNotesGuide,
  parseTimedTranscriptPayload,
  parseTimestampToSeconds,
} from './transcript.js';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false,
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function readXmlText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (typeof node === 'object' && node !== null) {
    const obj = node as Record<string, unknown>;
    if (typeof obj['#text'] === 'string') return obj['#text'];
    if (typeof obj.__cdata === 'string') return obj.__cdata;
  }
  return '';
}

function normalizeIsoDate(raw: string | undefined | null, fallbackIso?: string): string {
  if (!raw) return fallbackIso ?? '';
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed)
    ? fallbackIso ?? ''
    : new Date(parsed).toISOString();
}

function parseItunesDuration(raw: unknown): number | null {
  const str = readXmlText(raw).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) return Number(str);
  const sec = parseTimestampToSeconds(str);
  return sec !== null ? Math.round(sec) : null;
}

export function canonicalizeFeedHandleUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    const protocol = u.protocol.toLowerCase();
    const hostname = u.hostname.toLowerCase();
    const port =
      (protocol === 'https:' && u.port === '443') || (protocol === 'http:' && u.port === '80')
        ? ''
        : u.port
          ? `:${u.port}`
          : '';
    // Preserve exact case of pathname and search query so distinct case-sensitive feeds never collide!
    return `${protocol}//${hostname}${port}${u.pathname}${u.search}`;
  } catch {
    return rawUrl.trim();
  }
}

export function resolveCasePreservingFeedScope(
  source: Pick<SourceRecord, 'id' | 'siteUrl'> & { canonicalHandle?: string }
): string {
  const raw = (source.canonicalHandle || source.id || source.siteUrl).trim();
  if (raw.toLowerCase().startsWith('rss:')) {
    return `rss:${canonicalizeFeedHandleUrl(raw.slice(4))}`;
  }
  if (/^https?:\/\//i.test(raw)) {
    return `rss:${canonicalizeFeedHandleUrl(raw)}`;
  }
  return raw;
}

export function parseYouTubeHandleCandidate(rawInput: string): {
  handlePath: string;
  fetchUrl: string;
} | null {
  const trimmed = rawInput.trim();
  const bareMatch = trimmed.match(/^@([\p{L}\p{N}._\-·]{2,40})$/u);
  if (bareMatch?.[1]) {
    const encoded = `@${encodeURIComponent(bareMatch[1]).replace(/%2E/gi, '.').replace(/%5F/gi, '_').replace(/%2D/gi, '-')}`;
    return {
      handlePath: `/@${bareMatch[1]}`,
      fetchUrl: `https://www.youtube.com/${encoded}`,
    };
  }
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    if (host !== 'youtube.com' && host !== 'www.youtube.com' && host !== 'm.youtube.com') {
      return null;
    }
    if (u.username || u.password || u.port) {
      return null;
    }
    const cleanPath = u.pathname.replace(/\/+$/, '');
    const segs = cleanPath.split('/').filter(Boolean);
    if (segs.length >= 1 && segs[0]!.startsWith('@')) {
      if (segs.length > 2 || (segs.length === 2 && !/^(?:videos|featured|streams|shorts)$/i.test(segs[1]!))) {
        return null;
      }
      let decodedHandle = '';
      try {
        decodedHandle = decodeURIComponent(segs[0]!.slice(1));
      } catch {
        return null;
      }
      if (!/^[\p{L}\p{N}._\-·]{2,40}$/u.test(decodedHandle)) {
        return null;
      }
      const encoded = `@${encodeURIComponent(decodedHandle).replace(/%2E/gi, '.').replace(/%5F/gi, '_').replace(/%2D/gi, '-')}`;
      return {
        handlePath: `/@${decodedHandle}`,
        fetchUrl: `https://www.youtube.com/${encoded}`,
      };
    }
    if (
      segs.length >= 2 &&
      /^(?:c|user)$/i.test(segs[0]!) &&
      /^[\p{L}\p{N}._%-]{2,60}$/u.test(segs[1]!)
    ) {
      const canonicalPath = `/${segs[0]}/${segs[1]}`;
      return {
        handlePath: canonicalPath,
        fetchUrl: `https://www.youtube.com${canonicalPath}`,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function extractYouTubeChannelIdFromChannelHtml(
  html: string
): { channelId: string; title: string | null } | null {
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]+href=["']https:\/\/www\.youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,28})["']/i,
    /<meta[^>]+itemprop=["'](?:identifier|channelId)["'][^>]+content=["'](UC[a-zA-Z0-9_-]{20,28})["']/i,
    /"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,28})"/,
    /https:\/\/www\.youtube\.com\/feeds\/videos\.xml\?channel_id=(UC[a-zA-Z0-9_-]{20,28})/,
  ];
  let channelId: string | null = null;
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) {
      channelId = m[1];
      break;
    }
  }
  if (!channelId) {
    return null;
  }
  const titleMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']{1,160})["']/i) ??
    html.match(/<title>([^<]{1,160})<\/title>/i);
  const rawTitle = titleMatch?.[1]
    ? stripHtmlToPlainText(titleMatch[1]).replace(/\s*-\s*YouTube\s*$/i, '').trim()
    : null;
  return { channelId, title: rawTitle || null };
}

export async function resolveYouTubeHandleToSource(
  rawInput: string,
  customTitle?: string,
  fetchOpts: SafeFetchOptions = {}
): Promise<UpsertSourceInput> {
  const cand = parseYouTubeHandleCandidate(rawInput);
  if (!cand) {
    throw new Error(`无效的 YouTube Handle 或频道链接：${rawInput}`);
  }
  const res = await safeFetchText(cand.fetchUrl, {
    timeoutMs: 10_000,
    ...fetchOpts,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`解析 YouTube 频道 ${cand.handlePath} 失败 (HTTP ${res.status})`);
  }
  const extracted = extractYouTubeChannelIdFromChannelHtml(res.text);
  if (!extracted) {
    throw new Error(
      `未能从 ${cand.handlePath} 页面解析出规范 UC 频道 ID，请直接输入 UC... 频道 ID 或 RSS 链接`
    );
  }
  return {
    kind: 'video',
    platform: 'youtube',
    canonicalHandle: `channel:${extracted.channelId}`,
    title: customTitle?.trim() || extracted.title || `YouTube ${cand.handlePath}`,
    feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${extracted.channelId}`,
    siteUrl: `https://www.youtube.com/channel/${extracted.channelId}`,
  };
}

export function canonicalizeYouTubeFeedOrChannelUrl(
  rawUrl: string
): { channelId: string; feedUrl: string; siteUrl: string } | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host !== 'youtube.com' && host !== 'www.youtube.com' && host !== 'm.youtube.com') {
      return null;
    }
    const qId = u.searchParams.get('channel_id') ?? '';
    if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(qId)) {
      return {
        channelId: qId,
        feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${qId}`,
        siteUrl: `https://www.youtube.com/channel/${qId}`,
      };
    }
    const pathMatch = u.pathname.match(/\/channel\/(UC[a-zA-Z0-9_-]{20,28})/);
    if (pathMatch?.[1]) {
      const cid = pathMatch[1];
      return {
        channelId: cid,
        feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`,
        siteUrl: `https://www.youtube.com/channel/${cid}`,
      };
    }
  } catch {
    // not a valid URL
  }
  return null;
}

export function reconstructOpenAlexAbstract(
  invertedIndex: Record<string, number[]> | null | undefined
): string {
  if (!invertedIndex || typeof invertedIndex !== 'object') return '';
  const positioned: string[] = [];
  for (const [word, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 10_000) {
        positioned[pos] = word;
      }
    }
  }
  return positioned.filter(Boolean).join(' ').trim();
}

// ── 1. YouTube Official Atom Connector ──────────────────────────────────────

export function parseYouTubeAtomXml(
  xml: string,
  sourceId: string | null
): UpsertItemInput[] {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const feed = (doc.feed ?? {}) as Record<string, unknown>;
  const feedAuthor = readXmlText((feed.author as Record<string, unknown> | undefined)?.name);
  const entries = asArray(feed.entry as Record<string, unknown> | Record<string, unknown>[]);

  const out: UpsertItemInput[] = [];
  for (const entry of entries.slice(0, 20)) {
    const videoId =
      readXmlText(entry['yt:videoId']) ||
      readXmlText(entry.id).replace(/^yt:video:/, '');
    const title = readXmlText(entry.title).trim();
    if (!videoId || !title) continue;

    const mediaGroup = (entry['media:group'] ?? {}) as Record<string, unknown>;
    const rawDesc = readXmlText(mediaGroup['media:description']);
    const thumbNode = asArray(mediaGroup['media:thumbnail'] as Record<string, unknown>[])[0];
    const thumbnailUrl =
      typeof thumbNode?.['@_url'] === 'string'
        ? thumbNode['@_url']
        : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    const author =
      readXmlText((entry.author as Record<string, unknown> | undefined)?.name) ||
      feedAuthor ||
      'YouTube Channel';
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

    out.push({
      sourceId,
      platform: 'youtube',
      canonicalExternalId: `yt:${videoId}`,
      partition: 'video',
      title,
      author,
      url: watchUrl,
      mediaUrl: watchUrl,
      thumbnailUrl,
      publishedAt: normalizeIsoDate(readXmlText(entry.published || entry.updated)),
      summaryText: rawDesc.slice(0, 420),
      contentMd: rawDesc
        ? `### 视频简介\n\n${rawDesc}\n\n---\n- **原生播放链接**: [${watchUrl}](${watchUrl})`
        : `### ${title}\n\n点击上方「原生画质播放」在内嵌持久化 Chromium 视图中直接观看。`,
      fulltextStatus: rawDesc.length > 160 ? 'markdown_full' : 'abstract_only',
      tags: ['YouTube', author],
    });
  }
  return out;
}

// ── 2. Podcast RSS 2.0 + Podcasting 2.0 Timed Transcript Connector ──────────

export async function parsePodcastRssXml(
  xml: string,
  source: Pick<SourceRecord, 'id' | 'title' | 'siteUrl'> & { canonicalHandle?: string },
  fetchOpts: SafeFetchOptions = {}
): Promise<UpsertItemInput[]> {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const rss = (doc.rss ?? {}) as Record<string, unknown>;
  const channel = (rss.channel ?? {}) as Record<string, unknown>;
  const channelTitle = readXmlText(channel.title) || source.title;
  const channelImage =
    (channel['itunes:image'] as Record<string, unknown> | undefined)?.['@_href'] ??
    readXmlText((channel.image as Record<string, unknown> | undefined)?.url);

  // Scope feed-local GUIDs by case-preserving canonical feed handle so distinct case-sensitive feeds never collide!
  const feedScope = resolveCasePreservingFeedScope(source);

  const items = asArray(channel.item as Record<string, unknown> | Record<string, unknown>[]);
  const out: UpsertItemInput[] = [];

  for (const item of items.slice(0, 12)) {
    const title = readXmlText(item.title).trim();
    if (!title) continue;

    const enclosure = (item.enclosure ?? {}) as Record<string, unknown>;
    const audioUrl = typeof enclosure['@_url'] === 'string' ? enclosure['@_url'] : null;
    const link = readXmlText(item.link) || audioUrl || source.siteUrl;
    const rawGuid = readXmlText(item.guid) || audioUrl || title;
    const rawHtml =
      readXmlText(item['content:encoded']) ||
      readXmlText(item.description) ||
      readXmlText(item['itunes:summary']);
    const { markdown, plainSummary } = purifyHtmlToMarkdown(rawHtml, link);

    const epImg =
      (item['itunes:image'] as Record<string, unknown> | undefined)?.['@_href'] ??
      channelImage ??
      null;

    let transcriptKind: TranscriptKind = 'none';
    let transcript: TranscriptSegment[] = [];
    const transcriptNodes = asArray(
      item['podcast:transcript'] as Record<string, unknown> | Record<string, unknown>[]
    );
    for (const tNode of transcriptNodes.slice(0, 2)) {
      const tUrl = typeof tNode['@_url'] === 'string' ? tNode['@_url'] : '';
      const tType = typeof tNode['@_type'] === 'string' ? tNode['@_type'] : '';
      if (!tUrl.startsWith('http')) continue;
      try {
        const fetched = await safeFetchText(tUrl, {
          ...fetchOpts,
          timeoutMs: 6000,
          maxBytes: 2 * 1024 * 1024,
        });
        const parsed = parseTimedTranscriptPayload(
          fetched.text,
          tType || fetched.contentType
        );
        if (parsed.kind === 'timed' && parsed.segments.length > 0) {
          transcriptKind = 'timed';
          transcript = parsed.segments;
          break;
        }
      } catch {
        // Fallback cleanly to untimed show-notes guide below
      }
    }

    if (transcriptKind === 'none') {
      const untimed = buildUntimedShowNotesGuide(markdown || plainSummary);
      transcriptKind = untimed.kind;
      transcript = untimed.segments;
    }

    out.push({
      sourceId: source.id,
      platform: 'podcast',
      canonicalExternalId: `pod:${feedScope}::${rawGuid}`,
      partition: 'podcast',
      title,
      author: readXmlText(item['itunes:author']) || channelTitle,
      url: link,
      mediaUrl: audioUrl,
      thumbnailUrl: typeof epImg === 'string' ? epImg : null,
      publishedAt: normalizeIsoDate(readXmlText(item.pubDate)),
      durationSec: parseItunesDuration(item['itunes:duration']),
      summaryText: plainSummary || stripHtmlToPlainText(rawHtml).slice(0, 380),
      contentMd: markdown || plainSummary,
      fulltextStatus: markdown.length > 180 ? 'markdown_full' : 'abstract_only',
      transcriptKind,
      transcript,
      tags: ['Podcast', channelTitle],
    });
  }
  return out;
}

// ── 3. Newsletter & Engineering Blog RSS/Atom → Purified Markdown ───────────

function newsletterEnclosure(files: Record<string, unknown>[], base: string) {
  for (const file of files) {
    const url = readXmlText(file?.['@_url'] ?? file?.['@_href']);
    if (!url || (!/^(audio|video)\//i.test(readXmlText(file['@_type'])) &&
      !/\.(mp3|m4a|ogg|opus|wav|mp4|webm|mov)(?:[?#]|$)/i.test(url))) continue;
    try {
      const parsed = new URL(url, base);
      if (/^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password) return parsed.href;
    } catch {
      // Ignore malformed enclosures and retain any playable HTML embed.
    }
  }
  return null;
}

export function parseNewsletterFeedXml(
  xml: string,
  source: Pick<SourceRecord, 'id' | 'title' | 'platform' | 'siteUrl'> & {
    canonicalHandle?: string;
  }
): UpsertItemInput[] {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const feedScope = resolveCasePreservingFeedScope(source);
  const out: UpsertItemInput[] = [];

  if (doc.rss) {
    const channel = ((doc.rss as Record<string, unknown>).channel ?? {}) as Record<
      string,
      unknown
    >;
    const pubTitle = readXmlText(channel.title) || source.title;
    const items = asArray(channel.item as Record<string, unknown>[]);
    for (const item of items.slice(0, 15)) {
      const title = readXmlText(item.title).trim();
      const link = readXmlText(item.link).trim() || source.siteUrl;
      if (!title) continue;
      const guid = readXmlText(item.guid) || link;
      const rawHtml =
        readXmlText(item['content:encoded']) || readXmlText(item.description);
      const { markdown, plainSummary, mediaUrl } = purifyHtmlToMarkdown(rawHtml, link);

      out.push({
        sourceId: source.id,
        platform: source.platform,
        canonicalExternalId: `rss:${feedScope}::${guid}`,
        partition: 'newsletter',
        medium: 'article',
        mediaUrl: newsletterEnclosure(asArray(item.enclosure as Record<string, unknown>[]), link) ?? mediaUrl,
        title,
        author: readXmlText(item['dc:creator']) || readXmlText(item.author) || pubTitle,
        url: link,
        publishedAt: normalizeIsoDate(readXmlText(item.pubDate)),
        summaryText: plainSummary,
        contentMd: markdown || plainSummary,
        fulltextStatus: markdown.length > 200 ? 'markdown_full' : 'abstract_only',
        tags: ['Newsletter', pubTitle],
      });
    }
    return out;
  }

  const feed = (doc.feed ?? {}) as Record<string, unknown>;
  const pubTitle = readXmlText(feed.title) || source.title;
  const entries = asArray(feed.entry as Record<string, unknown>[]);
  for (const entry of entries.slice(0, 15)) {
    const title = stripHtmlToPlainText(readXmlText(entry.title)).trim();
    if (!title) continue;
    const links = asArray(entry.link as Array<Record<string, unknown> | string>);
    let href = source.siteUrl;
    for (const l of links) {
      if (typeof l === 'string') {
        href = l;
        break;
      }
      const rel = String(l['@_rel'] ?? 'alternate');
      if (rel === 'alternate' && typeof l['@_href'] === 'string') {
        href = l['@_href'];
        break;
      }
    }
    const id = readXmlText(entry.id) || href;
    const rawHtml = readXmlText(entry.content) || readXmlText(entry.summary);
    const { markdown, plainSummary, mediaUrl } = purifyHtmlToMarkdown(rawHtml, href);

    out.push({
      sourceId: source.id,
      platform: source.platform,
      canonicalExternalId: `atom:${feedScope}::${id}`,
      partition: 'newsletter',
      medium: 'article',
      mediaUrl: newsletterEnclosure(links.filter((l): l is Record<string, unknown> =>
        typeof l !== 'string' && l['@_rel'] === 'enclosure'), href) ?? mediaUrl,
      title,
      author:
        readXmlText((entry.author as Record<string, unknown> | undefined)?.name) ||
        pubTitle,
      url: href,
      publishedAt: normalizeIsoDate(readXmlText(entry.published || entry.updated)),
      summaryText: plainSummary,
      contentMd: markdown || plainSummary,
      fulltextStatus: markdown.length > 200 ? 'markdown_full' : 'abstract_only',
      tags: ['Blog', pubTitle],
    });
  }
  return out;
}

// ── 4. Academic Frontier Papers: USENIX OSDI / NSDI + OpenAlex/Crossref + arXiv ─

function matchesUsenixVenueMembership(
  venueText: string,
  venueShort: 'OSDI' | 'NSDI'
): boolean {
  if (!venueText.trim()) return false;
  // Exclude workshops, tutorials, posters, or co-located satellite events!
  if (/\bworkshops?\b|\bco-located\b|\bposters?\b|\btutorials?\b|\bwip\b/i.test(venueText)) {
    return false;
  }
  if (venueShort === 'OSDI') {
    return /\bosdi\b|operating systems design and implementation/i.test(venueText);
  }
  return /\bnsdi\b|networked systems design and implementation/i.test(venueText);
}

function isValidUtcCalendarDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1990 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function parseStrictIntegerComponent(val: unknown): number | null {
  if (typeof val === 'number' && Number.isInteger(val)) {
    return val;
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isInteger(n) ? n : null;
  }
  return null;
}

// Exact RFC 4287 §1 case-sensitive Atom 1.0 XML namespace URI
const ATOM_NAMESPACE_URI = 'http://www.w3.org/2005/Atom';
const XML_NAMESPACE_URI = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NAMESPACE_URI = 'http://www.w3.org/2000/xmlns/';
const MAX_XML_ELEMENT_DEPTH = 256;

const XML_NCNAME_RE =
  /^[A-Za-z_\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}][A-Za-z0-9._\-\u00B7\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u037D\u037F-\u1FFF\u200C-\u200D\u203F-\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}]*$/u;

function isXmlWhitespaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function isValidXmlNCName(name: string): boolean {
  return XML_NCNAME_RE.test(name);
}

function isValidXmlQName(name: string): boolean {
  const parts = name.split(':');
  if (parts.length === 1) return isValidXmlNCName(parts[0]!);
  if (parts.length === 2) return isValidXmlNCName(parts[0]!) && isValidXmlNCName(parts[1]!);
  return false;
}

function isValidXml10CharCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXml10ReferenceAt(
  s: string,
  ampIdx: number
): { char: string; nextIdx: number } | null {
  const semi = s.indexOf(';', ampIdx + 1);
  if (semi < 0) return null;
  const body = s.slice(ampIdx + 1, semi);
  if (body === 'amp') return { char: '&', nextIdx: semi + 1 };
  if (body === 'lt') return { char: '<', nextIdx: semi + 1 };
  if (body === 'gt') return { char: '>', nextIdx: semi + 1 };
  if (body === 'quot') return { char: '"', nextIdx: semi + 1 };
  if (body === 'apos') return { char: "'", nextIdx: semi + 1 };
  if (/^#\d+$/.test(body)) {
    const trimmedDigits = body.slice(1).replace(/^0+/, '') || '0';
    if (trimmedDigits.length > 8) return null;
    const cp = Number(trimmedDigits);
    if (!Number.isSafeInteger(cp) || !isValidXml10CharCodePoint(cp)) return null;
    return { char: String.fromCodePoint(cp), nextIdx: semi + 1 };
  }
  if (/^#x[0-9a-fA-F]+$/.test(body)) {
    const trimmedHex = body.slice(2).replace(/^0+/, '') || '0';
    if (trimmedHex.length > 6) return null;
    const cp = Number.parseInt(trimmedHex, 16);
    if (!Number.isSafeInteger(cp) || !isValidXml10CharCodePoint(cp)) return null;
    return { char: String.fromCodePoint(cp), nextIdx: semi + 1 };
  }
  return null;
}

const RFC3986_UNRESERVED_SUBDELIMS_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=]*$/;
const RFC3986_IPVFUTURE_RE = /^[vV][0-9A-Fa-f]+\.[A-Za-z0-9\-._~!$&'()*+,;=:]+$/;

function isValidRfc3986SegmentChars(
  input: string,
  extraAllowedChars: string
): boolean {
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === '%') {
      if (i + 2 >= input.length || !/^[0-9A-Fa-f]{2}$/.test(input.slice(i + 1, i + 3))) {
        return false;
      }
      i += 2;
      continue;
    }
    if (extraAllowedChars.includes(ch)) continue;
    if (!RFC3986_UNRESERVED_SUBDELIMS_RE.test(ch)) {
      return false;
    }
  }
  return true;
}

/**
 * Validates decoded XML namespace values against RFC 3986 `URI-reference` (`URI / relative-ref`),
 * rejecting whitespace (including character-reference-decoded `&#32;`, `&#9;`, `&#10;`), non-ASCII
 * or control characters, malformed `%` escapes (`%GG`, trailing `%`), bad schemes, and multiple `#`.
 */
export function isValidRfc3986UriReference(uri: string): boolean {
  if (!uri) return false;
  // Printable ASCII only, no whitespace or RFC 3986 unwise delimiters
  if (!/^[\x21-\x7E]+$/.test(uri)) return false;

  const hashIdx = uri.indexOf('#');
  let beforeFrag = uri;
  if (hashIdx >= 0) {
    const fragment = uri.slice(hashIdx + 1);
    if (fragment.includes('#') || !isValidRfc3986SegmentChars(fragment, ':@/?')) {
      return false;
    }
    beforeFrag = uri.slice(0, hashIdx);
  }

  const qIdx = beforeFrag.indexOf('?');
  let hierOrRel = beforeFrag;
  if (qIdx >= 0) {
    const query = beforeFrag.slice(qIdx + 1);
    if (!isValidRfc3986SegmentChars(query, ':@/?')) {
      return false;
    }
    hierOrRel = beforeFrag.slice(0, qIdx);
  }

  const colonIdx = hierOrRel.indexOf(':');
  const slashIdx = hierOrRel.indexOf('/');
  let hierPart = hierOrRel;
  const hasScheme = colonIdx >= 0 && (slashIdx < 0 || colonIdx < slashIdx);
  if (hasScheme) {
    const scheme = hierOrRel.slice(0, colonIdx);
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
      return false;
    }
    hierPart = hierOrRel.slice(colonIdx + 1);
  }

  if (hierPart.startsWith('//')) {
    const rest = hierPart.slice(2);
    const pathSlash = rest.indexOf('/');
    const authority = pathSlash >= 0 ? rest.slice(0, pathSlash) : rest;
    const pathAbempty = pathSlash >= 0 ? rest.slice(pathSlash) : '';

    const atIdx = authority.indexOf('@');
    let hostPort = authority;
    if (atIdx >= 0) {
      const userinfo = authority.slice(0, atIdx);
      hostPort = authority.slice(atIdx + 1);
      if (hostPort.includes('@') || !isValidRfc3986SegmentChars(userinfo, ':')) {
        return false;
      }
    }

    if (hostPort.startsWith('[')) {
      const closeBracket = hostPort.indexOf(']');
      if (closeBracket <= 1) return false;
      const afterBracket = hostPort.slice(closeBracket + 1);
      if (afterBracket && !/^:\d*$/.test(afterBracket)) return false;
      const ipLiteralBody = hostPort.slice(1, closeBracket);
      const isIpv6 = !ipLiteralBody.includes('%') && net.isIPv6(ipLiteralBody);
      const isIpvFuture = RFC3986_IPVFUTURE_RE.test(ipLiteralBody);
      if (!isIpv6 && !isIpvFuture) {
        return false;
      }
    } else {
      const portColon = hostPort.indexOf(':');
      const host = portColon >= 0 ? hostPort.slice(0, portColon) : hostPort;
      const port = portColon >= 0 ? hostPort.slice(portColon + 1) : '';
      if (port.includes(':') || !/^\d*$/.test(port)) return false;
      if (!isValidRfc3986SegmentChars(host, '')) return false;
    }

    return isValidRfc3986SegmentChars(pathAbempty, ':@/');
  }

  // Relative-ref without scheme cannot contain `:` before the first `/` (already caught by `hasScheme`),
  // while scheme-prefixed opaque/rootless paths and post-`/` segments allow `:@/`.
  return isValidRfc3986SegmentChars(hierPart, ':@/');
}

interface NsContext {
  defaultNs: string | null;
  prefixes: Map<string, string>;
}

interface StrictXmlAttribute {
  qname: string;
  ns: string | null;
  local: string;
  value: string;
}

interface StrictXmlElementNode {
  qname: string;
  ns: string | null;
  local: string;
  attrs: StrictXmlAttribute[];
  children: Array<StrictXmlElementNode | string>;
}

export interface ParsedAtomEntryRecord {
  id: string;
  title: string;
  summary: string;
  published: string;
  updated: string;
  authors: string[];
  categories: string[];
}

function resolveNamespaceScopeFromDecodedAttrs(
  rawAttrs: Map<string, string>,
  parent: NsContext
): NsContext | null {
  let defaultNs = parent.defaultNs;
  const prefixes = new Map(parent.prefixes);
  prefixes.set('xml', XML_NAMESPACE_URI);

  for (const [attrName, val] of rawAttrs.entries()) {
    if (attrName === 'xmlns') {
      if (val === XML_NAMESPACE_URI || val === XMLNS_NAMESPACE_URI) {
        return null;
      }
      if (val !== '' && !isValidRfc3986UriReference(val)) {
        return null;
      }
      defaultNs = val === '' ? null : val;
    } else if (attrName.startsWith('xmlns:')) {
      const prefix = attrName.slice(6);
      if (
        !prefix ||
        prefix === 'xmlns' ||
        val === '' ||
        val === XMLNS_NAMESPACE_URI ||
        !isValidRfc3986UriReference(val)
      ) {
        return null;
      }
      if (prefix === 'xml') {
        if (val !== XML_NAMESPACE_URI) return null;
      } else if (val === XML_NAMESPACE_URI) {
        return null;
      }
      prefixes.set(prefix, val);
    }
  }
  return { defaultNs, prefixes };
}

function expandElementQName(
  qname: string,
  scope: NsContext
): { ns: string | null; local: string } | null {
  const colonIdx = qname.indexOf(':');
  if (colonIdx < 0) {
    return { ns: scope.defaultNs, local: qname };
  }
  const prefix = qname.slice(0, colonIdx);
  const local = qname.slice(colonIdx + 1);
  if (!prefix || !local || prefix === 'xmlns') return null;
  const uri = scope.prefixes.get(prefix);
  if (uri === undefined) return null;
  return { ns: uri, local };
}

function expandAndValidateElementAttributes(
  rawAttrs: Map<string, string>,
  scope: NsContext
): StrictXmlAttribute[] | null {
  const out: StrictXmlAttribute[] = [];
  const seenExpandedAttrs = new Set<string>();
  for (const [attrName, value] of rawAttrs.entries()) {
    if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) continue;
    const cIdx = attrName.indexOf(':');
    if (cIdx < 0) {
      out.push({ qname: attrName, ns: null, local: attrName, value });
    } else {
      const p = attrName.slice(0, cIdx);
      const local = attrName.slice(cIdx + 1);
      if (!p || !local || p === 'xmlns') return null;
      const uri = scope.prefixes.get(p);
      if (!uri) return null;
      const expandedKey = `${uri}\u0000${local}`;
      if (seenExpandedAttrs.has(expandedKey)) return null;
      seenExpandedAttrs.add(expandedKey);
      out.push({ qname: attrName, ns: uri, local, value });
    }
  }
  return out;
}

/**
 * Single-pass XML 1.0 + Namespaces in XML 1.0 document parser.
 * Enforces prolog/XMLDecl placement, unique root element, epilog `Misc*` (rejecting trailing text),
 * no DTD/ENTITY declarations, single-pass character/entity reference decoding in attributes and text,
 * declared element/attribute namespace prefixes, reserved `xml`/`xmlns` bindings, and expanded
 * `{namespaceURI, localName}` attribute uniqueness.
 */
function parseXml10SingleRootDocument(rawXml: string): StrictXmlElementNode | null {
  const withoutBom = rawXml.startsWith('\uFEFF') ? rawXml.slice(1) : rawXml;
  if (!withoutBom) return null;
  if (
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(withoutBom) ||
    /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(withoutBom)
  ) {
    return null;
  }

  // XML 1.0 §2.11 end-of-line normalization before lexical scanning
  const src = withoutBom.replace(/\r\n?/g, '\n');
  let i = 0;
  const len = src.length;

  // Optional XML 1.0 declaration MUST appear at offset 0 and match XMLDecl grammar
  if (
    src.startsWith('<?xml') &&
    (src.length === 5 || isXmlWhitespaceChar(src[5]) || src[5] === '?')
  ) {
    const declEnd = src.indexOf('?>', 5);
    if (declEnd < 0) return null;
    const decl = src.slice(0, declEnd + 2);
    if (
      !/^<\?xml[\t\n ]+version[\t\n ]*=[\t\n ]*(?:"1\.0"|'1\.0')(?:[\t\n ]+encoding[\t\n ]*=[\t\n ]*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:[\t\n ]+standalone[\t\n ]*=[\t\n ]*(?:"(?:yes|no)"|'(?:yes|no)'))?[\t\n ]*\?>$/.test(
        decl
      )
    ) {
      return null;
    }
    i = declEnd + 2;
  }

  const rootBaseScope: NsContext = {
    defaultNs: null,
    prefixes: new Map([['xml', XML_NAMESPACE_URI]]),
  };
  const stack: Array<{ node: StrictXmlElementNode; scope: NsContext }> = [];
  let rootElement: StrictXmlElementNode | null = null;

  while (i < len) {
    const ch = src[i]!;
    if (ch !== '<') {
      if (stack.length === 0) {
        // XML 1.0 `[1] document ::= prolog element Misc*` — only S allowed outside root!
        if (!isXmlWhitespaceChar(ch)) {
          return null;
        }
        i++;
        continue;
      }

      const textParts: string[] = [];
      while (i < len && src[i] !== '<') {
        if (src[i] === '&') {
          const ref = decodeXml10ReferenceAt(src, i);
          if (!ref) return null;
          textParts.push(ref.char);
          i = ref.nextIdx;
        } else if (src[i] === ']' && src.startsWith(']]>', i)) {
          return null;
        } else {
          textParts.push(src[i]!);
          i++;
        }
      }
      if (textParts.length > 0) {
        stack[stack.length - 1]!.node.children.push(textParts.join(''));
      }
      continue;
    }

    // Markup `<`
    if (src.startsWith('<!--', i)) {
      const endComment = src.indexOf('-->', i + 4);
      if (endComment < 0) return null;
      const body = src.slice(i + 4, endComment);
      if (body.includes('--') || body.endsWith('-')) return null;
      i = endComment + 3;
      continue;
    }

    if (src.startsWith('<![CDATA[', i)) {
      if (stack.length === 0) return null;
      const endCdata = src.indexOf(']]>', i + 9);
      if (endCdata < 0) return null;
      const rawCdata = src.slice(i + 9, endCdata);
      if (rawCdata.length > 0) {
        stack[stack.length - 1]!.node.children.push(rawCdata);
      }
      i = endCdata + 3;
      continue;
    }

    if (src.startsWith('<!', i)) {
      // Reject DOCTYPE / ENTITY / DTD declarations in untrusted network feeds
      return null;
    }

    if (src.startsWith('<?', i)) {
      const endPi = src.indexOf('?>', i + 2);
      if (endPi < 0) return null;
      const piBody = src.slice(i + 2, endPi);
      const targetMatch = piBody.match(/^([^\t\n ]+)([\t\n ][\s\S]*)?$/);
      if (
        !targetMatch ||
        !isValidXmlNCName(targetMatch[1]!) ||
        targetMatch[1]!.toLowerCase() === 'xml'
      ) {
        return null;
      }
      i = endPi + 2;
      continue;
    }

    if (src.startsWith('</', i)) {
      i += 2;
      const nameStart = i;
      while (
        i < len &&
        !isXmlWhitespaceChar(src[i]) &&
        src[i] !== '/' &&
        src[i] !== '>' &&
        src[i] !== '='
      ) {
        i++;
      }
      const closeName = src.slice(nameStart, i);
      if (!isValidXmlQName(closeName)) return null;
      while (i < len && isXmlWhitespaceChar(src[i])) {
        i++;
      }
      if (src[i] !== '>') return null;
      if (stack.length === 0 || stack[stack.length - 1]!.node.qname !== closeName) {
        return null;
      }
      stack.pop();
      i++;
      continue;
    }

    // Opening or self-closing element `<QName ...>`
    if (stack.length === 0 && rootElement !== null) {
      return null;
    }
    if (stack.length >= MAX_XML_ELEMENT_DEPTH) {
      return null;
    }
    i++;
    const nameStart = i;
    while (
      i < len &&
      !isXmlWhitespaceChar(src[i]) &&
      src[i] !== '/' &&
      src[i] !== '>' &&
      src[i] !== '='
    ) {
      i++;
    }
    const openName = src.slice(nameStart, i);
    if (!isValidXmlQName(openName)) return null;

    const rawAttrs = new Map<string, string>();
    let selfClosing = false;

    while (i < len) {
      const wsStart = i;
      while (i < len && isXmlWhitespaceChar(src[i])) {
        i++;
      }
      const hadWs = i > wsStart;
      if (i >= len) return null;

      if (src[i] === '>') {
        i++;
        break;
      }
      if (src.startsWith('/>', i)) {
        selfClosing = true;
        i += 2;
        break;
      }
      if (!hadWs) return null;

      const attrStart = i;
      while (
        i < len &&
        !isXmlWhitespaceChar(src[i]) &&
        src[i] !== '=' &&
        src[i] !== '/' &&
        src[i] !== '>'
      ) {
        i++;
      }
      const attrName = src.slice(attrStart, i);
      if (!isValidXmlQName(attrName) || rawAttrs.has(attrName)) {
        return null;
      }

      while (i < len && isXmlWhitespaceChar(src[i])) {
        i++;
      }
      if (src[i] !== '=') return null;
      i++;
      while (i < len && isXmlWhitespaceChar(src[i])) {
        i++;
      }
      const quote = src[i];
      if (quote !== '"' && quote !== "'") return null;
      i++;
      const valParts: string[] = [];
      while (i < len && src[i] !== quote) {
        const c = src[i]!;
        if (c === '<') return null;
        if (c === '&') {
          const ref = decodeXml10ReferenceAt(src, i);
          if (!ref) return null;
          valParts.push(ref.char);
          i = ref.nextIdx;
        } else if (c === '\t' || c === '\n') {
          // XML 1.0 §3.3.3 attribute-value whitespace normalization (literal whitespace only, not char refs!)
          valParts.push(' ');
          i++;
        } else {
          valParts.push(c);
          i++;
        }
      }
      if (src[i] !== quote) return null;
      i++;
      rawAttrs.set(attrName, valParts.join(''));
    }

    const parentScope = stack.length > 0 ? stack[stack.length - 1]!.scope : rootBaseScope;
    const elemScope = resolveNamespaceScopeFromDecodedAttrs(rawAttrs, parentScope);
    if (!elemScope) return null;

    const expandedElem = expandElementQName(openName, elemScope);
    if (!expandedElem) return null;

    const expandedAttrs = expandAndValidateElementAttributes(rawAttrs, elemScope);
    if (!expandedAttrs) return null;

    const elemNode: StrictXmlElementNode = {
      qname: openName,
      ns: expandedElem.ns,
      local: expandedElem.local,
      attrs: expandedAttrs,
      children: [],
    };

    if (stack.length === 0) {
      rootElement = elemNode;
    } else {
      stack[stack.length - 1]!.node.children.push(elemNode);
    }

    if (!selfClosing) {
      stack.push({ node: elemNode, scope: elemScope });
    }
  }

  if (stack.length !== 0 || rootElement === null) {
    return null;
  }

  return rootElement;
}

/**
 * Enforces complete XML 1.0 + Namespaces in XML 1.0 document well-formedness:
 * single root element, prolog/epilog `Misc*` boundaries, single-pass character-reference
 * resolution, declared element/attribute namespace prefixes, reserved `xml`/`xmlns` rules,
 * and expanded `{namespaceURI, localName}` attribute uniqueness.
 */
export function verifyStrictXml10SingleRoot(rawXml: string): boolean {
  return parseXml10SingleRootDocument(rawXml) !== null;
}

function readStrictElementText(node: StrictXmlElementNode): string {
  const parts: string[] = [];
  for (const child of node.children) {
    if (typeof child === 'string') {
      parts.push(child);
    } else {
      parts.push(readStrictElementText(child));
    }
  }
  return parts.join('');
}

function getUnprefixedAttr(node: StrictXmlElementNode, localName: string): string | null {
  for (const attr of node.attrs) {
    if (attr.ns === null && attr.local === localName) {
      return attr.value;
    }
  }
  return null;
}

function extractAtomTextConstruct(fieldNode: StrictXmlElementNode): string {
  const rawType = (getUnprefixedAttr(fieldNode, 'type') ?? 'text').trim().toLowerCase();
  const xmlDecoded = readStrictElementText(fieldNode);
  if (
    rawType === 'html' ||
    rawType === 'text/html' ||
    rawType.startsWith('text/html;')
  ) {
    return stripHtmlToPlainText(xmlDecoded).replace(/\s+/g, ' ').trim();
  }
  // Omitted `type`, `type="text"`, `type="text/plain"`, `type="xhtml"`, etc.:
  // preserve single-pass XML-decoded text directly with zero HTML re-decoding!
  return xmlDecoded.replace(/\s+/g, ' ').trim();
}

export function parseValidatedAtomFeedDocument(
  rawXml: string
): { valid: true; entries: ParsedAtomEntryRecord[] } | { valid: false; entries: [] } {
  const root = parseXml10SingleRootDocument(rawXml);
  if (!root || root.local !== 'feed' || root.ns !== ATOM_NAMESPACE_URI) {
    return { valid: false, entries: [] };
  }

  const entries: ParsedAtomEntryRecord[] = [];
  for (const child of root.children) {
    if (typeof child === 'string') continue;
    if (child.ns !== ATOM_NAMESPACE_URI || child.local !== 'entry') continue;

    let id = '';
    let title = '';
    let summaryField = '';
    let contentFallback = '';
    let published = '';
    let updated = '';
    const authors: string[] = [];
    const categories: string[] = [];

    for (const fieldNode of child.children) {
      if (typeof fieldNode === 'string') continue;
      if (fieldNode.ns !== ATOM_NAMESPACE_URI) continue;

      if (fieldNode.local === 'id' && !id) {
        id = readStrictElementText(fieldNode).trim();
      } else if (fieldNode.local === 'title' && !title) {
        title = extractAtomTextConstruct(fieldNode);
      } else if (fieldNode.local === 'summary' && !summaryField) {
        summaryField = extractAtomTextConstruct(fieldNode);
      } else if (fieldNode.local === 'content' && !contentFallback) {
        contentFallback = extractAtomTextConstruct(fieldNode);
      } else if (fieldNode.local === 'published' && !published) {
        published = readStrictElementText(fieldNode).trim();
      } else if (fieldNode.local === 'updated' && !updated) {
        updated = readStrictElementText(fieldNode).trim();
      } else if (fieldNode.local === 'category') {
        const term = (getUnprefixedAttr(fieldNode, 'term') ?? '').trim();
        if (term) categories.push(term);
      } else if (fieldNode.local === 'author') {
        for (const ak of fieldNode.children) {
          if (typeof ak === 'string') continue;
          if (ak.ns === ATOM_NAMESPACE_URI && ak.local === 'name') {
            const nameVal = readStrictElementText(ak).trim();
            if (nameVal) authors.push(nameVal);
          }
        }
      }
    }

    entries.push({
      id,
      title,
      summary: summaryField || contentFallback,
      published,
      updated,
      authors,
      categories,
    });
  }

  return { valid: true, entries };
}

export function isStructurallyValidAtomFeedXml(rawXml: string): boolean {
  return parseValidatedAtomFeedDocument(rawXml).valid;
}

export function parseStrictCalendarIsoTimestamp(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. Year-only `YYYY`
  const yearOnly = trimmed.match(/^(\d{4})$/);
  if (yearOnly) {
    const y = Number(yearOnly[1]);
    return y >= 1990 && y <= 2100 ? `${y}-01-01T00:00:00.000Z` : null;
  }

  // 2. Fixed-width year-month `YYYY-MM` (literal hyphen + 2-digit month only)
  const yearMonth = trimmed.match(/^(\d{4})-(\d{2})$/);
  if (yearMonth) {
    const y = Number(yearMonth[1]);
    const m = Number(yearMonth[2]);
    return isValidUtcCalendarDate(y, m, 1)
      ? `${y}-${String(m).padStart(2, '0')}-01T00:00:00.000Z`
      : null;
  }

  // 3. Strict fixed-width ISO-8601 / RFC-3339 `YYYY-MM-DD` with optional `[Tt ]HH:MM(:SS(.sss))?(Z|[+-]HH:?MM)`
  //    (literal hyphens only, fixed 2-digit month/day, literal `T`/`t`/` ` separator — rejects `/`, single-digit components, and `\t`)
  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:?\d{2})?)?$/
  );
  if (!isoMatch) {
    return null;
  }

  const y = Number(isoMatch[1]);
  const m = Number(isoMatch[2]);
  const d = Number(isoMatch[3]);
  if (!isValidUtcCalendarDate(y, m, d)) {
    return null;
  }

  if (isoMatch[4] === undefined) {
    return new Date(Date.UTC(y, m - 1, d)).toISOString();
  }

  const hh = Number(isoMatch[4]);
  const mm = Number(isoMatch[5]);
  const ss = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
  const ms =
    isoMatch[7] !== undefined ? Number(isoMatch[7].padEnd(3, '0').slice(0, 3)) : 0;
  if (hh > 23 || mm > 59 || ss > 59) {
    return null;
  }

  let offsetMinutes = 0;
  const rawTz = isoMatch[8];
  if (rawTz && rawTz.toUpperCase() !== 'Z') {
    const sign = rawTz.startsWith('-') ? -1 : 1;
    const digits = rawTz.slice(1).replace(':', '');
    const offH = Number(digits.slice(0, 2));
    const offM = Number(digits.slice(2, 4));
    if (offH > 23 || offM > 59) {
      return null;
    }
    offsetMinutes = sign * (offH * 60 + offM);
  }

  const utcMs =
    Date.UTC(y, m - 1, d, hh, mm, ss, ms) - offsetMinutes * 60_000;
  return new Date(utcMs).toISOString();
}

function parseCrossrefIssuedIso(item: Record<string, unknown>): {
  iso: string;
  year: string;
  precision: 'exact' | 'month' | 'year';
} | null {
  for (const field of ['published-print', 'published-online', 'issued', 'published']) {
    const node = item[field] as { 'date-parts'?: unknown[][] } | undefined;
    const parts = node?.['date-parts']?.[0];
    if (!Array.isArray(parts) || parts.length === 0) {
      continue;
    }
    const yearNum = parseStrictIntegerComponent(parts[0]);
    if (yearNum === null || yearNum < 1990 || yearNum > 2100) continue;

    let monthNum = 1;
    if (parts.length >= 2) {
      const m = parseStrictIntegerComponent(parts[1]);
      if (m === null || m < 1 || m > 12) continue;
      monthNum = m;
    }

    let dayNum = 1;
    if (parts.length >= 3) {
      const d = parseStrictIntegerComponent(parts[2]);
      if (d === null) continue;
      dayNum = d;
    }

    if (!isValidUtcCalendarDate(yearNum, monthNum, dayNum)) {
      continue;
    }

    const precision = parts.length >= 3 ? 'exact' : parts.length === 2 ? 'month' : 'year';
    const iso = `${String(yearNum)}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(
      2,
      '0'
    )}T00:00:00.000Z`;
    return { iso, year: String(yearNum), precision };
  }
  return null;
}

export async function fetchUsenixVenuePapers(
  venueShort: 'OSDI' | 'NSDI',
  sourceId: string | null,
  fetchOpts: SafeFetchOptions = {}
): Promise<UpsertItemInput[]> {
  const prefix = venueShort.toLowerCase();
  // Chronological newest-first across 26 -> 25 -> 24, collecting a balanced slice per edition
  const editionSlugs = [`${prefix}26`, `${prefix}25`, `${prefix}24`];
  const discovered: Array<{ url: string; slug: string; year: string; title: string }> = [];
  const seenUrls = new Set<string>();

  for (const slug of editionSlugs) {
    try {
      const sessionsUrl = `https://www.usenix.org/conference/${slug}/technical-sessions`;
      const res = await safeFetchText(sessionsUrl, { ...fetchOpts, timeoutMs: 9000 });
      const { document } = parseHTML(res.text);
      const year = `20${slug.slice(-2)}`;
      let addedForEdition = 0;

      for (const a of document.querySelectorAll('a')) {
        const href = (a.getAttribute('href') ?? '').trim();
        if (!href.startsWith(`/conference/${slug}/presentation/`)) continue;
        if (/keynote|opening|panel|awards/i.test(href)) continue;
        const fullUrl = `https://www.usenix.org${href}`;
        if (seenUrls.has(fullUrl)) continue;
        const title = (a.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (title.length < 12) continue;
        seenUrls.add(fullUrl);
        discovered.push({ url: fullUrl, slug, year, title });
        addedForEdition++;
        if (addedForEdition >= 4) break;
      }
    } catch {
      // Edition unavailable; continue
    }
  }

  const enriched: UpsertItemInput[] = await Promise.all(
    discovered.slice(0, 10).map(async (entry): Promise<UpsertItemInput> => {
      const yearOnlyIso = `${entry.year}-01-01T00:00:00.000Z`;
      let publishedAt = yearOnlyIso;
      let datePrecision: 'exact' | 'year' = 'year';
      let authors = `USENIX ${venueShort} '${entry.year.slice(-2)}`;
      let abstractText = '';
      let pdfUrl: string | null = null;

      try {
        const detail = await safeFetchText(entry.url, { ...fetchOpts, timeoutMs: 8000 });
        const { document } = parseHTML(detail.text);

        const metaDate =
          document
            .querySelector(
              'meta[name="citation_publication_date"], meta[name="citation_date"], meta[property="article:published_time"]'
            )
            ?.getAttribute('content')
            ?.trim() ?? '';
        const strictMetaIso = metaDate ? parseStrictCalendarIsoTimestamp(metaDate) : null;
        if (strictMetaIso) {
          publishedAt = strictMetaIso;
          datePrecision = 'exact';
        }

        const peopleEl = document.querySelector(
          '.field-name-field-paper-people-text, .field--name-field-paper-people-text'
        );
        if (peopleEl?.textContent) {
          authors = peopleEl.textContent
            .replace(/^Authors?:\s*/i, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 220);
        }

        const descEl = document.querySelector(
          '.field-name-field-paper-description, .field--name-field-paper-description'
        );
        if (descEl?.textContent) {
          abstractText = descEl.textContent
            .replace(/^Abstract:\s*/i, '')
            .replace(/\s+/g, ' ')
            .trim();
        }

        for (const a of document.querySelectorAll('a')) {
          const href = (a.getAttribute('href') ?? '').trim();
          if (href.endsWith('.pdf')) {
            const resolved = new URL(href, 'https://www.usenix.org').toString();
            if (resolved.startsWith('https://www.usenix.org/system/files/')) {
              pdfUrl = resolved;
              break;
            }
          }
        }
      } catch {
        // Keep proceedings metadata if detail fetch times out
      }

      const canonicalSlug = entry.url.replace(/^https?:\/\/www\.usenix\.org\/conference\//, '');
      return {
        sourceId,
        platform: 'usenix',
        canonicalExternalId: `usenix:${canonicalSlug}`,
        partition: 'paper',
        venue: venueShort,
        title: entry.title,
        author: authors,
        url: entry.url,
        pdfUrl,
        publishedAt,
        summaryText:
          abstractText.slice(0, 520) ||
          `USENIX ${venueShort} ${entry.year} Technical Session Paper — ${authors}`,
        contentMd: abstractText
          ? `### Abstract (USENIX ${venueShort} ${entry.year})\n\n${abstractText}\n\n---\n- **Authors**: ${authors}\n- **USENIX Proceedings**: [${entry.url}](${entry.url})${
              pdfUrl ? `\n- **Open-Access PDF**: [${pdfUrl}](${pdfUrl})` : ''
            }`
          : `### ${entry.title}\n\n- **Conference**: USENIX ${venueShort} ${entry.year}\n- **Authors**: ${authors}\n- **Proceedings Page**: [${entry.url}](${entry.url})`,
        fulltextStatus: 'abstract_only',
        tags: [venueShort, `USENIX '${entry.year.slice(-2)}`, 'Systems'],
        metrics: { year: entry.year, venue: `USENIX ${venueShort}`, datePrecision },
      };
    })
  );

  const venueFullName =
    venueShort === 'OSDI'
      ? 'Operating Systems Design and Implementation'
      : 'Networked Systems Design and Implementation';

  // Supplement with OpenAlex (strictly verifying venue membership!) if direct USENIX returned < 4 records
  if (enriched.length < 4) {
    try {
      const oaUrl = `https://api.openalex.org/works?search=${encodeURIComponent(
        `USENIX ${venueShort} ${venueFullName}`
      )}&filter=from_publication_date:2023-01-01&sort=cited_by_count:desc&per-page=8`;
      const oa = await safeFetchJson<{ results?: Array<Record<string, unknown>> }>(oaUrl, {
        ...fetchOpts,
        timeoutMs: 8000,
      });
      for (const work of oa.results ?? []) {
        const title = String(work.title ?? '').trim();
        if (!title) continue;

        const primaryLoc = (work.primary_location ?? {}) as Record<string, unknown>;
        const bestOa = (work.best_oa_location ?? primaryLoc) as Record<string, unknown>;
        const hostVenue = (work.host_venue ?? {}) as Record<string, unknown>;
        const venueCandidates = [
          (primaryLoc.source as Record<string, unknown> | undefined)?.display_name,
          (bestOa.source as Record<string, unknown> | undefined)?.display_name,
          hostVenue.display_name,
        ]
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .join(' | ');

        if (!matchesUsenixVenueMembership(venueCandidates, venueShort)) {
          continue;
        }

        const rawPubDate =
          typeof work.publication_date === 'string' ? work.publication_date.trim() : '';
        const strictOaDate = rawPubDate ? parseStrictCalendarIsoTimestamp(rawPubDate) : null;
        const rawPubYear = parseStrictIntegerComponent(work.publication_year);
        let publishedAt: string | null = null;
        let datePrecision: 'exact' | 'year' = 'exact';
        if (strictOaDate) {
          publishedAt = strictOaDate;
        } else if (rawPubYear !== null && rawPubYear >= 1990 && rawPubYear <= 2100) {
          publishedAt = `${rawPubYear}-01-01T00:00:00.000Z`;
          datePrecision = 'year';
        }
        if (!publishedAt) continue;

        const abstractText = reconstructOpenAlexAbstract(
          work.abstract_inverted_index as Record<string, number[]> | null
        );
        const landingUrl =
          (typeof bestOa.landing_page_url === 'string' && bestOa.landing_page_url) ||
          (typeof work.doi === 'string' && work.doi) ||
          String(work.id ?? '');
        if (!landingUrl.startsWith('http')) continue;
        const pdfUrl =
          typeof bestOa.pdf_url === 'string' && bestOa.pdf_url.startsWith('https://')
            ? bestOa.pdf_url
            : null;
        const authors = asArray(
          work.authorships as Array<{ author?: { display_name?: string } }>
        )
          .map((a) => a.author?.display_name)
          .filter(Boolean)
          .slice(0, 6)
          .join(', ');
        const year = publishedAt.slice(0, 4);
        enriched.push({
          sourceId,
          platform: 'usenix',
          canonicalExternalId: String(work.doi || work.id)
            .toLowerCase()
            .replace(/^https?:\/\/doi\.org\//, 'doi:'),
          partition: 'paper',
          venue: venueShort,
          title,
          author: authors || `USENIX ${venueShort}`,
          url: landingUrl,
          pdfUrl,
          publishedAt,
          summaryText: abstractText.slice(0, 500) || title,
          contentMd: abstractText ? `### Abstract\n\n${abstractText}` : `### ${title}`,
          fulltextStatus: 'abstract_only',
          tags: [venueShort, 'OpenAlex', year],
          metrics: { citations: Number(work.cited_by_count ?? 0), year, datePrecision },
        });
      }
    } catch {
      // Proceed to Crossref fallback below
    }
  }

  // Cascade to Crossref whenever enriched < 4 (including when OpenAlex returned empty or non-venue results!)
  if (enriched.length < 4) {
    try {
      const crUrl = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(
        `USENIX ${venueShort} ${venueFullName}`
      )}&rows=8`;
      const cr = await safeFetchJson<{
        message?: { items?: Array<Record<string, unknown>> };
      }>(crUrl, { ...fetchOpts, timeoutMs: 8000 });
      for (const item of cr.message?.items ?? []) {
        const title = asArray(item.title as string[])[0]?.trim() ?? '';
        const url = String(item.URL ?? '');
        if (!title || !url.startsWith('http')) continue;

        const eventObj = (item.event ?? {}) as Record<string, unknown>;
        const containerText = [
          ...asArray(item['container-title'] as string[]),
          ...asArray(item['short-container-title'] as string[]),
          typeof eventObj.name === 'string' ? eventObj.name : '',
          typeof eventObj.acronym === 'string' ? eventObj.acronym : '',
        ]
          .filter(Boolean)
          .join(' | ');

        if (!matchesUsenixVenueMembership(containerText, venueShort)) {
          continue;
        }

        const issued = parseCrossrefIssuedIso(item);
        if (!issued) continue;

        const doi = String(item.DOI ?? title).toLowerCase();
        const authors = asArray(
          item.author as Array<{ given?: string; family?: string }>
        )
          .map((a) => `${a.given ?? ''} ${a.family ?? ''}`.trim())
          .filter(Boolean)
          .slice(0, 6)
          .join(', ');
        enriched.push({
          sourceId,
          platform: 'usenix',
          canonicalExternalId: `doi:${doi}`,
          partition: 'paper',
          venue: venueShort,
          title,
          author: authors || `USENIX ${venueShort}`,
          url,
          pdfUrl: null,
          publishedAt: issued.iso,
          summaryText: `${venueShort} bibliographic record — ${authors || containerText}`,
          contentMd: `### ${title}\n\n- **Proceedings**: ${containerText}\n- **Authors**: ${authors}\n- **DOI / URL**: [${url}](${url})`,
          fulltextStatus: 'abstract_only',
          tags: [venueShort, 'Crossref', issued.year],
          metrics: { year: issued.year, venue: `USENIX ${venueShort}`, datePrecision: issued.precision },
        });
      }
    } catch {
      // Handled by caller Promise.allSettled
    }
  }

  return enriched;
}

function extractAuthoritativeArxivIdFromAtomEntryId(rawId: string): string | null {
  const trimmed = rawId.trim();
  const urlMatch = trimmed.match(
    /^https?:\/\/(?:export\.)?arxiv\.org\/abs\/([A-Za-z\-]+(?:\.[A-Za-z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i
  );
  if (urlMatch?.[1]) {
    return urlMatch[1];
  }
  const oaiMatch = trimmed.match(
    /^oai:arXiv\.org:([A-Za-z\-]+(?:\.[A-Za-z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i
  );
  return oaiMatch?.[1] ?? null;
}

export function parseArxivAtomXml(
  xml: string,
  sourceId: string | null,
  venueLabel = 'arXiv'
): UpsertItemInput[] {
  const parsedFeed = parseValidatedAtomFeedDocument(xml);
  if (!parsedFeed.valid) {
    return [];
  }
  const out: UpsertItemInput[] = [];

  for (const entry of parsedFeed.entries.slice(0, 15)) {
    const rawId = entry.id;
    const title = entry.title;
    const summary = entry.summary;
    if (!rawId || !title) continue;

    const arxivId = extractAuthoritativeArxivIdFromAtomEntryId(rawId);
    if (!arxivId) continue;
    const absUrl = `https://arxiv.org/abs/${arxivId}`;
    const pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;

    const authors = entry.authors.slice(0, 6).join(', ');
    const categories = entry.categories;
    const primaryCat = categories[0] ?? 'cs.OS';

    out.push({
      sourceId,
      platform: 'arxiv',
      canonicalExternalId: `arxiv:${arxivId.toLowerCase()}`,
      partition: 'paper',
      venue:
        primaryCat.startsWith('cs.AI') || primaryCat.startsWith('cs.LG')
          ? 'arXiv AI'
          : venueLabel,
      title,
      author: authors || 'arXiv Authors',
      url: absUrl,
      pdfUrl,
      publishedAt: normalizeIsoDate(entry.published || entry.updated),
      summaryText: summary.slice(0, 480),
      contentMd: `### Abstract (${primaryCat})\n\n${summary}\n\n---\n- **arXiv ID**: \`${arxivId}\`\n- **Categories**: ${categories.join(
        ', '
      )}\n- **PDF**: [${pdfUrl}](${pdfUrl})`,
      fulltextStatus: 'abstract_only',
      tags: ['arXiv', ...categories.slice(0, 3)],
      metrics: { category: primaryCat },
    });
  }
  return out;
}

export function parsePaperRssOrAtomFeedXml(
  xml: string,
  source: SourceRecord
): UpsertItemInput[] {
  // 1. Dispatch to dedicated arXiv Atom parser ONLY when Atom entry `<id>` values are authoritative arXiv identifiers (`P1-14`)
  const atomCheck = parseValidatedAtomFeedDocument(xml);
  if (
    atomCheck.valid &&
    atomCheck.entries.length > 0 &&
    atomCheck.entries.every((e) => !e.id || extractAuthoritativeArxivIdFromAtomEntryId(e.id) !== null) &&
    atomCheck.entries.some((e) => extractAuthoritativeArxivIdFromAtomEntryId(e.id) !== null)
  ) {
    const arxivParsed = parseArxivAtomXml(xml, source.id, 'arXiv Systems');
    if (arxivParsed.length > 0) {
      return arxivParsed;
    }
  }

  // 2. Generic academic RSS 2.0 / Atom paper feed (e.g., `rss.arxiv.org/rss/cs.OS`, conference/journal RSS)
  const genericEntries = parseNewsletterFeedXml(xml, source);
  return genericEntries.map((entry) => {
    const arxivAbs = entry.url.match(/^https?:\/\/(?:export\.)?arxiv\.org\/abs\/([^\s/?#]+)/i);
    const derivedPdfUrl = arxivAbs?.[1]
      ? `https://arxiv.org/pdf/${arxivAbs[1].replace(/v\d+$/i, '')}.pdf`
      : /^https:\/\/[^\s?#]+\.pdf(?:[?#]|$)/i.test(entry.url)
        ? entry.url
        : null;
    const derivedVenue = arxivAbs
      ? /cs\.AI|cs\.LG/i.test(`${source.feedUrl ?? ''} ${entry.contentMd ?? ''}`)
        ? 'arXiv AI'
        : 'arXiv Systems'
      : source.title;
    return {
      ...entry,
      partition: 'paper',
      venue: derivedVenue,
      pdfUrl: derivedPdfUrl,
      fulltextStatus: 'abstract_only',
      tags: ['Paper', derivedVenue],
    };
  });
}

// ── 5. Spotify → Open Podcast RSS Resolver & OPML / Takeout Importers ───────

function normalizeCompareText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .trim();
}

export function scorePodcastSimilarity(
  targetTitle: string,
  targetPublisher: string,
  candidateTitle: string,
  candidateAuthor: string
): number {
  const t1 = normalizeCompareText(targetTitle);
  const c1 = normalizeCompareText(candidateTitle);
  if (!t1 || !c1) return 0;

  let titleScore = 0;
  if (t1 === c1) {
    titleScore = 1.0;
  } else if (c1.startsWith(t1) || t1.startsWith(c1)) {
    titleScore = 0.86;
  } else {
    const setA = new Set(t1.split(' ').filter(Boolean));
    const setB = new Set(c1.split(' ').filter(Boolean));
    const inter = [...setA].filter((w) => setB.has(w)).length;
    const union = new Set([...setA, ...setB]).size;
    titleScore = union > 0 ? inter / union : 0;
  }

  const p1 = normalizeCompareText(targetPublisher);
  const p2 = normalizeCompareText(candidateAuthor);
  let pubBonus = 0;
  if (p1 && p2) {
    if (p1 === p2 || p2.includes(p1) || p1.includes(p2)) {
      pubBonus = 0.14;
    } else {
      pubBonus = -0.08;
    }
  }

  return Math.max(0, Math.min(1, Math.round((titleScore + pubBonus) * 100) / 100));
}

export async function resolveSpotifyShowToPodcastRss(
  spotifyTitle: string,
  spotifyPublisher: string,
  fetchOpts: SafeFetchOptions & { spotifyShowId?: string } = {}
): Promise<
  | { status: 'matched'; source: UpsertSourceInput }
  | { status: 'ambiguous'; candidate: AmbiguousPodcastCandidate }
  | { status: 'not_found' }
> {
  const query = `${spotifyTitle} ${spotifyPublisher}`.trim();
  const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=5&term=${encodeURIComponent(
    query
  )}`;
  const json = await safeFetchJson<{
    results?: Array<Record<string, unknown>>;
  }>(url, { ...fetchOpts, timeoutMs: 8000 });

  // Deduplicate identical feedUrls and discard low-similarity noise (< 0.50) per ARCHITECTURE.md §5.1
  const seenFeeds = new Set<string>();
  const qualified = (json.results ?? [])
    .filter((r) => typeof r.feedUrl === 'string' && String(r.feedUrl).startsWith('http'))
    .map((r) => {
      const title = String(r.collectionName ?? r.trackName ?? '').trim();
      const author = String(r.artistName ?? '').trim();
      const feedUrl = String(r.feedUrl);
      const siteUrl = String(r.collectionViewUrl ?? feedUrl);
      const artworkUrl =
        typeof r.artworkUrl600 === 'string' ? r.artworkUrl600 : null;
      const confidence = scorePodcastSimilarity(
        spotifyTitle,
        spotifyPublisher,
        title,
        author
      );
      return { title, author, feedUrl, siteUrl, artworkUrl, confidence };
    })
    .filter((c) => {
      const key = canonicalizeFeedHandleUrl(c.feedUrl);
      if (c.confidence < 0.5 || seenFeeds.has(key)) return false;
      seenFeeds.add(key);
      return true;
    })
    .sort((a, b) => b.confidence - a.confidence);

  if (qualified.length === 0) {
    return { status: 'not_found' };
  }

  const best = qualified[0]!;
  // Auto-import ONLY when there is a single unambiguous qualified candidate scoring >= 0.85;
  // when multiple candidates score >= 0.50 (including feeds differing by case-sensitive path!) or best is 0.50..0.84, queue for confirmation!
  if (qualified.length === 1 && best.confidence >= 0.85) {
    return {
      status: 'matched',
      source: {
        kind: 'podcast',
        platform: 'podcast',
        canonicalHandle: `rss:${canonicalizeFeedHandleUrl(best.feedUrl)}`,
        title: best.title,
        feedUrl: best.feedUrl,
        siteUrl: best.siteUrl,
        avatarUrl: best.artworkUrl,
        meta: { resolvedFromSpotify: spotifyTitle, confidence: best.confidence },
      },
    };
  }

  const showIdClean = fetchOpts.spotifyShowId?.trim() || undefined;
  const candidateId = showIdClean
    ? `spotify:${showIdClean}`
    : `spotify:${normalizeCompareText(spotifyTitle)}::${normalizeCompareText(spotifyPublisher)}`;

  return {
    status: 'ambiguous',
    candidate: {
      candidateId,
      spotifyShowId: showIdClean,
      spotifyTitle,
      spotifyPublisher,
      options: qualified.slice(0, 4),
    },
  };
}

function isLikelyPodcastOpmlOutline(
  node: Record<string, unknown>,
  parentHint: string,
  xmlUrl: string,
  htmlUrl: string
): boolean {
  const typeAttr = String(node['@_type'] ?? '').toLowerCase();
  const catAttr = String(node['@_category'] ?? '').toLowerCase();
  const combinedHint = `${parentHint} ${catAttr} ${typeAttr}`;
  if (/\bpodcasts?\b|\baudio\b/i.test(combinedHint)) {
    return true;
  }
  try {
    const u = new URL(xmlUrl);
    const host = u.hostname.toLowerCase();
    if (
      /(?:^|\.)(?:anchor\.fm|megaphone\.fm|libsyn\.com|podbean\.com|simplecast\.com|transistor\.fm|art19\.com|omnycontent\.com|buzzsprout\.com|acast\.com|fireside\.fm|captivate\.fm|spreaker\.com|audioboom\.com|castos\.com|blubrry\.com)$/i.test(
        host
      )
    ) {
      return true;
    }
    if (/\/podcasts?(?:\/|\.xml|\.rss|$)|podcast[-_]?rss/i.test(`${u.pathname} ${htmlUrl}`)) {
      return true;
    }
  } catch {
    // ignore URL parse error
  }
  return false;
}

export function parseOpmlSubscriptionsWithStats(opmlXml: string): {
  sources: UpsertSourceInput[];
  skipped: number;
} {
  const doc = xmlParser.parse(opmlXml) as Record<string, unknown>;
  const opml = (doc.opml ?? {}) as Record<string, unknown>;
  const body = (opml.body ?? {}) as Record<string, unknown>;
  const sources: UpsertSourceInput[] = [];
  let skipped = 0;

  const visit = (nodes: unknown, parentHint = '') => {
    for (const node of asArray(nodes as Record<string, unknown>[])) {
      if (!node || typeof node !== 'object') continue;
      const rawXmlUrl = node['@_xmlUrl'];
      const xmlUrl = typeof rawXmlUrl === 'string' ? rawXmlUrl.trim() : '';
      const htmlUrl = String(node['@_htmlUrl'] ?? xmlUrl).trim();
      const title = String(node['@_title'] ?? node['@_text'] ?? xmlUrl).trim();
      const hasChildren = Boolean(node.outline);

      if (rawXmlUrl !== undefined) {
        if (/^https?:\/\//i.test(xmlUrl)) {
          const yt =
            canonicalizeYouTubeFeedOrChannelUrl(xmlUrl) ??
            canonicalizeYouTubeFeedOrChannelUrl(htmlUrl);
          if (yt) {
            sources.push({
              kind: 'video',
              platform: 'youtube',
              canonicalHandle: `channel:${yt.channelId}`,
              title: title || yt.channelId,
              feedUrl: yt.feedUrl,
              siteUrl: yt.siteUrl,
            });
          } else if (isLikelyPodcastOpmlOutline(node, parentHint, xmlUrl, htmlUrl)) {
            sources.push({
              kind: 'podcast',
              platform: 'podcast',
              canonicalHandle: `rss:${canonicalizeFeedHandleUrl(xmlUrl)}`,
              title: title || xmlUrl,
              feedUrl: xmlUrl,
              siteUrl: /^https?:\/\//i.test(htmlUrl) ? htmlUrl : xmlUrl,
            });
          } else {
            sources.push({
              kind: 'newsletter',
              platform: 'rss',
              canonicalHandle: `rss:${canonicalizeFeedHandleUrl(xmlUrl)}`,
              title: title || xmlUrl,
              feedUrl: xmlUrl,
              siteUrl: /^https?:\/\//i.test(htmlUrl) ? htmlUrl : xmlUrl,
            });
          }
        } else {
          skipped++;
        }
      } else if (!hasChildren && (title || htmlUrl)) {
        skipped++;
      }

      if (hasChildren) {
        const nextHint = `${parentHint} ${title} ${String(node['@_category'] ?? '')}`.trim();
        visit(node.outline, nextHint);
      }
    }
  };

  visit(body.outline);
  return { sources, skipped };
}

export function parseOpmlSubscriptions(opmlXml: string): UpsertSourceInput[] {
  return parseOpmlSubscriptionsWithStats(opmlXml).sources;
}

export function parseCsvDocument(csvText: string): string[][] {
  const normalized = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cur);
      cur = '';
    } else if (ch === '\n') {
      row.push(cur);
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur);
  if (row.some((c) => c.trim().length > 0)) {
    rows.push(row);
  }
  return rows;
}

export function parseCsvRow(line: string): string[] {
  return parseCsvDocument(line)[0] ?? [];
}

function isYouTubeTakeoutHeaderRow(cols: string[]): boolean {
  const c0 = (cols[0] ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_\s-]+/g, ' ');
  const c1 = (cols[1] ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_\s-]+/g, ' ');
  if (/^uc[a-z0-9_-]{20,28}$/i.test(cols[0]?.trim() ?? '')) {
    return false;
  }
  return (
    c0 === 'channel id' ||
    c0 === '频道 id' ||
    c0 === '订阅频道 id' ||
    c1 === 'channel url' ||
    c1 === '频道网址'
  );
}

export function parseYouTubeTakeoutCsvWithStats(csvText: string): {
  sources: UpsertSourceInput[];
  skipped: number;
} {
  const rows = parseCsvDocument(csvText);
  const sources: UpsertSourceInput[] = [];
  let skipped = 0;

  if (rows.length === 0) {
    return { sources, skipped: 0 };
  }

  const startIdx = isYouTubeTakeoutHeaderRow(rows[0]!) ? 1 : 0;

  for (const cols of rows.slice(startIdx)) {
    const channelId = cols[0]?.trim() ?? '';
    const channelUrl = cols[1]?.trim() ?? '';
    const channelTitle = cols.slice(2).join(',').trim();
    if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(channelId)) {
      sources.push({
        kind: 'video',
        platform: 'youtube',
        canonicalHandle: `channel:${channelId}`,
        title: channelTitle || channelId,
        feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
        siteUrl: /^https?:\/\//i.test(channelUrl)
          ? channelUrl
          : `https://www.youtube.com/channel/${channelId}`,
      });
    } else {
      skipped++;
    }
  }
  const unique = new Map(sources.map((source) => [source.canonicalHandle, source]));
  return { sources: [...unique.values()], skipped: skipped + sources.length - unique.size };
}

export function parseYouTubeTakeoutCsv(csvText: string): UpsertSourceInput[] {
  return parseYouTubeTakeoutCsvWithStats(csvText).sources;
}
