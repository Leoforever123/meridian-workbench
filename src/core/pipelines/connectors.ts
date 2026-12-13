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
  parseTimestampToSeconds,
  parseTimedTranscriptPayload,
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

function normalizeIsoDate(raw: string | undefined | null): string {
  if (!raw) return new Date().toISOString();
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function parseItunesDuration(raw: unknown): number | null {
  const str = readXmlText(raw).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) return Number(str);
  const sec = parseTimestampToSeconds(str);
  return sec !== null ? Math.round(sec) : null;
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
  source: Pick<SourceRecord, 'id' | 'title' | 'siteUrl'>,
  fetchOpts: SafeFetchOptions = {}
): Promise<UpsertItemInput[]> {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const rss = (doc.rss ?? {}) as Record<string, unknown>;
  const channel = (rss.channel ?? {}) as Record<string, unknown>;
  const channelTitle = readXmlText(channel.title) || source.title;
  const channelImage =
    (channel['itunes:image'] as Record<string, unknown> | undefined)?.['@_href'] ??
    readXmlText((channel.image as Record<string, unknown> | undefined)?.url);

  const items = asArray(channel.item as Record<string, unknown> | Record<string, unknown>[]);
  const out: UpsertItemInput[] = [];

  for (const item of items.slice(0, 12)) {
    const title = readXmlText(item.title).trim();
    if (!title) continue;

    const enclosure = (item.enclosure ?? {}) as Record<string, unknown>;
    const audioUrl = typeof enclosure['@_url'] === 'string' ? enclosure['@_url'] : null;
    const link = readXmlText(item.link) || audioUrl || source.siteUrl;
    const guid = readXmlText(item.guid) || audioUrl || `${source.id}:${title}`;
    const rawHtml =
      readXmlText(item['content:encoded']) ||
      readXmlText(item.description) ||
      readXmlText(item['itunes:summary']);
    const { markdown, plainSummary } = purifyHtmlToMarkdown(rawHtml, link);

    const epImg =
      (item['itunes:image'] as Record<string, unknown> | undefined)?.['@_href'] ??
      channelImage ??
      null;

    // Check Podcasting 2.0 <podcast:transcript> tag for authoritative timed transcript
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
        const parsed = parseTimedTranscriptPayload(fetched.text, tType || fetched.contentType);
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
      canonicalExternalId: `pod:${guid}`,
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

export function parseNewsletterFeedXml(
  xml: string,
  source: Pick<SourceRecord, 'id' | 'title' | 'platform' | 'siteUrl'>
): UpsertItemInput[] {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const out: UpsertItemInput[] = [];

  // RSS 2.0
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
      const { markdown, plainSummary } = purifyHtmlToMarkdown(rawHtml, link);

      out.push({
        sourceId: source.id,
        platform: source.platform,
        canonicalExternalId: `rss:${guid}`,
        partition: 'newsletter',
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

  // Atom 1.0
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
    const { markdown, plainSummary } = purifyHtmlToMarkdown(rawHtml, href);

    out.push({
      sourceId: source.id,
      platform: source.platform,
      canonicalExternalId: `atom:${id}`,
      partition: 'newsletter',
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

// ── 4. Academic Frontier Papers: Authoritative USENIX OSDI / NSDI & arXiv ────

export async function fetchUsenixVenuePapers(
  venueShort: 'OSDI' | 'NSDI',
  sourceId: string | null,
  fetchOpts: SafeFetchOptions = {}
): Promise<UpsertItemInput[]> {
  const prefix = venueShort.toLowerCase();
  // Prioritize published proceedings editions (25, 24) with open-access PDFs before upcoming (26)
  const editionSlugs = [`${prefix}25`, `${prefix}24`, `${prefix}26`];
  const discovered: Array<{ url: string; slug: string; year: string; title: string }> = [];
  const seenUrls = new Set<string>();

  for (const slug of editionSlugs) {
    if (discovered.length >= 10) break;
    try {
      const sessionsUrl = `https://www.usenix.org/conference/${slug}/technical-sessions`;
      const res = await safeFetchText(sessionsUrl, { ...fetchOpts, timeoutMs: 9000 });
      const { document } = parseHTML(res.text);
      const year = `20${slug.slice(-2)}`;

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
        if (discovered.length >= 10) break;
      }
    } catch {
      // Fall through to next edition
    }
  }

  // Enrich top presentations concurrently from USENIX presentation pages for full abstract, authors & direct PDF!
  const enriched = await Promise.all(
    discovered.slice(0, 8).map(async (entry, index): Promise<UpsertItemInput> => {
      let authors = `USENIX ${venueShort} '${entry.year.slice(-2)}`;
      let abstractText = '';
      let pdfUrl: string | null = null;

      try {
        const detail = await safeFetchText(entry.url, { ...fetchOpts, timeoutMs: 8000 });
        const { document } = parseHTML(detail.text);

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
        // Keep clean title + proceedings URL even if one presentation detail page times out
      }

      const month = venueShort === 'OSDI' ? '07' : '04';
      const day = String(Math.max(1, 20 - index)).padStart(2, '0');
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
        publishedAt: `${entry.year}-${month}-${day}T12:00:00.000Z`,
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
        metrics: { year: entry.year, venue: `USENIX ${venueShort}` },
      };
    })
  );

  return enriched;
}

export function parseArxivAtomXml(
  xml: string,
  sourceId: string | null,
  venueLabel = 'arXiv'
): UpsertItemInput[] {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const feed = (doc.feed ?? {}) as Record<string, unknown>;
  const entries = asArray(feed.entry as Record<string, unknown>[]);
  const out: UpsertItemInput[] = [];

  for (const entry of entries.slice(0, 15)) {
    const rawId = readXmlText(entry.id).trim();
    const title = readXmlText(entry.title).replace(/\s+/g, ' ').trim();
    const summary = readXmlText(entry.summary).replace(/\s+/g, ' ').trim();
    if (!rawId || !title) continue;

    const arxivMatch = rawId.match(/arxiv\.org\/abs\/([^\s?#]+)/i);
    const arxivId = (arxivMatch ? arxivMatch[1]! : rawId).replace(/v\d+$/i, '');
    const absUrl = `https://arxiv.org/abs/${arxivId}`;
    const pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;

    const authors = asArray(entry.author as Array<{ name?: string }>)
      .map((a) => readXmlText(a?.name))
      .filter(Boolean)
      .slice(0, 6)
      .join(', ');

    const categories = asArray(entry.category as Array<Record<string, unknown>>)
      .map((c) => String(c?.['@_term'] ?? ''))
      .filter(Boolean);
    const primaryCat = categories[0] ?? 'cs.OS';

    out.push({
      sourceId,
      platform: 'arxiv',
      canonicalExternalId: `arxiv:${arxivId.toLowerCase()}`,
      partition: 'paper',
      venue: primaryCat.startsWith('cs.AI') || primaryCat.startsWith('cs.LG') ? 'arXiv AI' : venueLabel,
      title,
      author: authors || 'arXiv Authors',
      url: absUrl,
      pdfUrl,
      publishedAt: normalizeIsoDate(readXmlText(entry.published || entry.updated)),
      summaryText: summary.slice(0, 480),
      contentMd: `### Abstract (${primaryCat})\n\n${summary}\n\n---\n- **arXiv ID**: \`${arxivId}\`\n- **Categories**: ${categories.join(', ')}\n- **PDF**: [${pdfUrl}](${pdfUrl})`,
      fulltextStatus: 'abstract_only',
      tags: ['arXiv', ...categories.slice(0, 3)],
      metrics: { category: primaryCat },
    });
  }
  return out;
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
  fetchOpts: SafeFetchOptions = {}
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

  const candidates = (json.results ?? [])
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
    .sort((a, b) => b.confidence - a.confidence);

  if (candidates.length === 0) {
    return { status: 'not_found' };
  }

  const best = candidates[0]!;
  const second = candidates[1];
  const isUnambiguous =
    best.confidence >= 0.85 && (!second || best.confidence - second.confidence >= 0.12);

  if (isUnambiguous) {
    return {
      status: 'matched',
      source: {
        kind: 'podcast',
        platform: 'podcast',
        canonicalHandle: `rss:${best.feedUrl.toLowerCase()}`,
        title: best.title,
        feedUrl: best.feedUrl,
        siteUrl: best.siteUrl,
        avatarUrl: best.artworkUrl,
        meta: { resolvedFromSpotify: spotifyTitle, confidence: best.confidence },
      },
    };
  }

  return {
    status: 'ambiguous',
    candidate: {
      spotifyTitle,
      spotifyPublisher,
      options: candidates.slice(0, 3),
    },
  };
}

export function parseOpmlSubscriptions(opmlXml: string): UpsertSourceInput[] {
  const doc = xmlParser.parse(opmlXml) as Record<string, unknown>;
  const opml = (doc.opml ?? {}) as Record<string, unknown>;
  const body = (opml.body ?? {}) as Record<string, unknown>;
  const results: UpsertSourceInput[] = [];

  const visit = (nodes: unknown) => {
    for (const node of asArray(nodes as Record<string, unknown>[])) {
      if (!node || typeof node !== 'object') continue;
      const xmlUrl = String(node['@_xmlUrl'] ?? '').trim();
      const htmlUrl = String(node['@_htmlUrl'] ?? xmlUrl).trim();
      const title = String(node['@_title'] ?? node['@_text'] ?? xmlUrl).trim();
      if (xmlUrl.startsWith('http')) {
        const isYt = xmlUrl.includes('youtube.com/feeds/videos.xml');
        results.push({
          kind: isYt ? 'video' : 'newsletter',
          platform: isYt ? 'youtube' : 'rss',
          canonicalHandle: `rss:${xmlUrl.toLowerCase()}`,
          title: title || xmlUrl,
          feedUrl: xmlUrl,
          siteUrl: htmlUrl || xmlUrl,
        });
      }
      if (node.outline) {
        visit(node.outline);
      }
    }
  };

  visit(body.outline);
  return results;
}

export function parseYouTubeTakeoutCsv(csvText: string): UpsertSourceInput[] {
  const lines = csvText.replace(/\r\n/g, '\n').split('\n').filter(Boolean);
  const out: UpsertSourceInput[] = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(',');
    const channelId = cols[0]?.trim() ?? '';
    const channelUrl = cols[1]?.trim() ?? '';
    const channelTitle = cols.slice(2).join(',').replace(/^"|"$/g, '').trim();
    if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(channelId)) {
      out.push({
        kind: 'video',
        platform: 'youtube',
        canonicalHandle: `channel:${channelId}`,
        title: channelTitle || channelId,
        feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
        siteUrl: channelUrl.startsWith('http')
          ? channelUrl
          : `https://www.youtube.com/channel/${channelId}`,
      });
    }
  }
  return out;
}
