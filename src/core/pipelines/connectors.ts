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
  if (!raw) return fallbackIso ?? new Date().toISOString();
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed)
    ? fallbackIso ?? new Date().toISOString()
    : new Date(parsed).toISOString();
}

function parseItunesDuration(raw: unknown): number | null {
  const str = readXmlText(raw).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) return Number(str);
  const sec = parseTimestampToSeconds(str);
  return sec !== null ? Math.round(sec) : null;
}

export function canonicalizeYouTubeFeedOrChannelUrl(
  rawUrl: string
): { channelId: string; feedUrl: string; siteUrl: string } | null {
  try {
    const u = new URL(rawUrl);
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

  // Scope feed-local GUIDs by feed canonicalHandle/id so two shows using `<guid>1</guid>` never collide!
  const feedScope = (source.canonicalHandle || source.id || source.siteUrl).toLowerCase();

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

export function parseNewsletterFeedXml(
  xml: string,
  source: Pick<SourceRecord, 'id' | 'title' | 'platform' | 'siteUrl'> & {
    canonicalHandle?: string;
  }
): UpsertItemInput[] {
  const doc = xmlParser.parse(xml) as Record<string, unknown>;
  const feedScope = (source.canonicalHandle || source.id || source.siteUrl).toLowerCase();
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
      const { markdown, plainSummary } = purifyHtmlToMarkdown(rawHtml, link);

      out.push({
        sourceId: source.id,
        platform: source.platform,
        canonicalExternalId: `rss:${feedScope}::${guid}`,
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
      canonicalExternalId: `atom:${feedScope}::${id}`,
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

// ── 4. Academic Frontier Papers: USENIX OSDI / NSDI + OpenAlex/Crossref + arXiv ─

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
      const defaultMonth = venueShort === 'OSDI' ? '07' : '04';
      const defaultDateIso = `${entry.year}-${defaultMonth}-10T00:00:00.000Z`;
      let publishedAt = defaultDateIso;
      let authors = `USENIX ${venueShort} '${entry.year.slice(-2)}`;
      let abstractText = '';
      let pdfUrl: string | null = null;

      try {
        const detail = await safeFetchText(entry.url, { ...fetchOpts, timeoutMs: 8000 });
        const { document } = parseHTML(detail.text);

        const metaDate =
          document
            .querySelector('meta[name="citation_publication_date"], meta[property="article:published_time"]')
            ?.getAttribute('content') ?? '';
        if (metaDate) {
          publishedAt = normalizeIsoDate(metaDate, defaultDateIso);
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
        // Keepproceedings metadata if detail fetch times out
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
        metrics: { year: entry.year, venue: `USENIX ${venueShort}` },
      };
    })
  );

  // Prefer entries with published open-access PDFs/abstracts when sorting within equal timestamps,
  // and supplement with OpenAlex / Crossref venue API if direct USENIX returned fewer than 4 records.
  if (enriched.length < 4) {
    const venueFullName =
      venueShort === 'OSDI'
        ? 'Operating Systems Design and Implementation'
        : 'Networked Systems Design and Implementation';
    try {
      const oaUrl = `https://api.openalex.org/works?search=${encodeURIComponent(
        `USENIX ${venueShort} ${venueFullName}`
      )}&filter=from_publication_date:2023-01-01&sort=cited_by_count:desc&per-page=5`;
      const oa = await safeFetchJson<{ results?: Array<Record<string, unknown>> }>(oaUrl, {
        ...fetchOpts,
        timeoutMs: 8000,
      });
      for (const work of oa.results ?? []) {
        const title = String(work.title ?? '').trim();
        if (!title) continue;
        const abstractText = reconstructOpenAlexAbstract(
          work.abstract_inverted_index as Record<string, number[]> | null
        );
        const bestOa = (work.best_oa_location ?? work.primary_location ?? {}) as Record<
          string,
          unknown
        >;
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
        const year = String(work.publication_year ?? '2025');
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
          publishedAt: normalizeIsoDate(
            String(work.publication_date ?? ''),
            `${year}-07-01T00:00:00.000Z`
          ),
          summaryText: abstractText.slice(0, 500) || title,
          contentMd: abstractText ? `### Abstract\n\n${abstractText}` : `### ${title}`,
          fulltextStatus: 'abstract_only',
          tags: [venueShort, 'OpenAlex', year],
          metrics: { citations: Number(work.cited_by_count ?? 0), year },
        });
      }
    } catch {
      // Crossref open bibliographic fallback (no PoW gate)
      try {
        const crUrl = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(
          `USENIX ${venueShort}`
        )}&rows=5`;
        const cr = await safeFetchJson<{
          message?: { items?: Array<Record<string, unknown>> };
        }>(crUrl, { ...fetchOpts, timeoutMs: 8000 });
        for (const item of cr.message?.items ?? []) {
          const title = asArray(item.title as string[])[0]?.trim() ?? '';
          const url = String(item.URL ?? '');
          if (!title || !url.startsWith('http')) continue;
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
            publishedAt: normalizeIsoDate(
              (item.created as { 'date-time'?: string } | undefined)?.['date-time']
            ),
            summaryText: `${venueShort} bibliographic record — ${authors}`,
            contentMd: `### ${title}\n\n- **Authors**: ${authors}\n- **DOI / URL**: [${url}](${url})`,
            fulltextStatus: 'abstract_only',
            tags: [venueShort, 'Crossref'],
          });
        }
      } catch {
        // Handled by caller Promise.allSettled
      }
    }
  }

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
      venue:
        primaryCat.startsWith('cs.AI') || primaryCat.startsWith('cs.LG')
          ? 'arXiv AI'
          : venueLabel,
      title,
      author: authors || 'arXiv Authors',
      url: absUrl,
      pdfUrl,
      publishedAt: normalizeIsoDate(readXmlText(entry.published || entry.updated)),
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
      const key = c.feedUrl.toLowerCase();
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
  // when multiple candidates score >= 0.50 or best is 0.50..0.84, queue for explicit user confirmation!
  if (qualified.length === 1 && best.confidence >= 0.85) {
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
      options: qualified.slice(0, 4),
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
        // Canonicalize YouTube channel feeds identically to Takeout CSV & Session Sync (`channel:UC...`)!
        const yt = canonicalizeYouTubeFeedOrChannelUrl(xmlUrl) ?? canonicalizeYouTubeFeedOrChannelUrl(htmlUrl);
        if (yt) {
          results.push({
            kind: 'video',
            platform: 'youtube',
            canonicalHandle: `channel:${yt.channelId}`,
            title: title || yt.channelId,
            feedUrl: yt.feedUrl,
            siteUrl: yt.siteUrl,
          });
        } else {
          results.push({
            kind: 'newsletter',
            platform: 'rss',
            canonicalHandle: `rss:${xmlUrl.toLowerCase()}`,
            title: title || xmlUrl,
            feedUrl: xmlUrl,
            siteUrl: htmlUrl || xmlUrl,
          });
        }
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
    const channelTitle = cols
      .slice(2)
      .join(',')
      .replace(/^"|"$/g, '')
      .trim();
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
