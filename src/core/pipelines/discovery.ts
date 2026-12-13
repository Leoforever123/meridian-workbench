import type { DiscoveryMeta, DiscoverySettings } from '../../shared/types.js';
import {
  extractItemCanonicalFingerprints,
  type MeridianDatabase,
  type UpsertItemInput,
} from '../database.js';
import { safeFetchJson, safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import {
  isStructurallyValidAtomFeedXml,
  parseArxivAtomXml,
  parseStrictCalendarIsoTimestamp,
  reconstructOpenAlexAbstract,
} from './connectors.js';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under',
  'using', 'based', 'via', 'towards', 'system', 'systems', 'paper', 'new', 'how',
  'are', 'was', 'were', 'can', 'our', 'their', 'about', 'more',
]);

export function tokenizeForNovelty(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words.slice(0, 64));
}

export function normalizeSimplexWeights(
  depthSlider: number,
  recencySlider: number,
  noveltySlider: number
): { depth: number; recency: number; novelty: number } {
  const d = Math.max(0, Math.round(depthSlider));
  const r = Math.max(0, Math.round(recencySlider));
  const n = Math.max(0, Math.round(noveltySlider));
  const sum = d + r + n;
  if (sum === 0) {
    return { depth: 1 / 3, recency: 1 / 3, novelty: 1 / 3 };
  }
  return {
    depth: d / sum,
    recency: r / sum,
    novelty: n / sum,
  };
}

/**
 * Exact ARCHITECTURE.md §6 depth formula:
 * Peer-reviewed/preprint prior (0.55 with substantial abstract, 0.42 without; 0.35 for technical essay)
 * + min(0.45, 0.15 * ln(1 + citations_or_points)).
 */
export function computeDepthScore(params: {
  isPeerReviewedOrPreprint: boolean;
  hasSubstantialAbstract: boolean;
  citationsOrPoints: number;
}): number {
  const basePrior = params.isPeerReviewedOrPreprint
    ? params.hasSubstantialAbstract
      ? 0.55
      : 0.42
    : 0.35;
  const signal = Math.min(0.45, 0.15 * Math.log(1 + Math.max(0, params.citationsOrPoints)));
  return Math.max(0, Math.min(1, basePrior + signal));
}

export function computeRecencyScore(publishedAtIso: string, nowMs = Date.now()): number {
  const pubMs = Date.parse(publishedAtIso);
  if (Number.isNaN(pubMs)) return 0.5;
  const deltaDays = Math.max(0, (nowMs - pubMs) / 86_400_000);
  return Math.max(0, Math.min(1, Math.exp(-deltaDays / 45)));
}

export function computeJaccardNoveltyScore(
  candidateTokens: Set<string>,
  historyTokenSets: Set<string>[]
): number {
  if (historyTokenSets.length === 0 || candidateTokens.size === 0) {
    return 1.0;
  }
  let maxSim = 0;
  for (const hist of historyTokenSets) {
    if (hist.size === 0) continue;
    let intersection = 0;
    for (const tok of candidateTokens) {
      if (hist.has(tok)) intersection++;
    }
    if (intersection === 0) continue;
    const union = candidateTokens.size + hist.size - intersection;
    const sim = union > 0 ? intersection / union : 0;
    if (sim > maxSim) maxSim = sim;
  }
  return Math.max(0, Math.min(1, 1 - maxSim));
}

export interface RawDiscoveryCandidate {
  platform: string;
  canonicalExternalId: string;
  venue: string | null;
  title: string;
  author: string;
  url: string;
  pdfUrl?: string | null;
  publishedAt: string;
  summaryText: string;
  contentMd: string;
  isPeerReviewedOrPreprint: boolean;
  citationsOrPoints: number;
  matchedTopics: string[];
  tags: string[];
}

export function normalizeUrlKey(rawUrl: string): string {
  return rawUrl
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(www\.)?/, '')
    .replace(/#.*$/, '')
    .replace(/\/$/, '');
}

/**
 * Retains full IEEE-754 double precision through feature calculation, persistence, and sorting
 * so close candidates never collapse into false ties (round only in UI presentation).
 */
export function scoreAndRankDiscoveryCandidates(
  rawCandidates: RawDiscoveryCandidate[],
  settings: DiscoverySettings,
  recentLedgerItems: Array<{ title: string; summaryText: string; tags: string[] }>,
  existingSubscribedChecker?: (
    platform: string,
    canonicalExternalId: string,
    candidate?: RawDiscoveryCandidate
  ) => boolean,
  nowMs = Date.now()
): UpsertItemInput[] {
  const weights = normalizeSimplexWeights(
    settings.depthSlider,
    settings.recencySlider,
    settings.noveltySlider
  );
  const historySets = recentLedgerItems.map((item) =>
    tokenizeForNovelty(`${item.title} ${item.summaryText} ${item.tags.join(' ')}`)
  );

  const seenFingerprints = new Set<string>();
  const scored: Array<{ item: UpsertItemInput; composite: number }> = [];

  for (const cand of rawCandidates) {
    const rawExtId = cand.canonicalExternalId.replace(/^disc:/, '');
    if (
      existingSubscribedChecker &&
      existingSubscribedChecker(cand.platform, rawExtId, cand)
    ) {
      continue;
    }
    const candFingerprints = extractItemCanonicalFingerprints({
      canonicalExternalId: rawExtId,
      url: cand.url,
      pdfUrl: cand.pdfUrl,
      title: cand.title,
    });
    if (candFingerprints.some((fp) => seenFingerprints.has(fp))) {
      continue;
    }
    for (const fp of candFingerprints) {
      seenFingerprints.add(fp);
    }

    const candTokens = tokenizeForNovelty(
      `${cand.title} ${cand.summaryText} ${cand.tags.join(' ')}`
    );
    const depth = computeDepthScore({
      isPeerReviewedOrPreprint: cand.isPeerReviewedOrPreprint,
      hasSubstantialAbstract: cand.summaryText.length > 140,
      citationsOrPoints: cand.citationsOrPoints,
    });
    const recency = computeRecencyScore(cand.publishedAt, nowMs);
    const novelty = computeJaccardNoveltyScore(candTokens, historySets);
    const composite =
      weights.depth * depth + weights.recency * recency + weights.novelty * novelty;

    const defaultRationale =
      settings.mode === 'zero_topic_serendipity'
        ? `无预设破圈发现：跨出已订阅源（新颖度 ${Math.round(novelty * 100)}% · 深度 ${Math.round(
            depth * 100
          )}%）。`
        : `命中探索话题 [${cand.matchedTopics.join(', ') || 'Frontier'}]，综合得分 ${composite.toFixed(
            3
          )}。`;

    const discoveryMeta: DiscoveryMeta = {
      mode: settings.mode,
      matchedTopics: cand.matchedTopics,
      scores: {
        depth,
        recency,
        novelty,
        composite,
      },
      weights: {
        depth: weights.depth,
        recency: weights.recency,
        novelty: weights.novelty,
      },
      dshVerdict: 'not_run',
      dshRationale: defaultRationale,
    };

    scored.push({
      composite,
      item: {
        sourceId: null,
        platform: cand.platform,
        canonicalExternalId: `disc:${rawExtId}`,
        partition: 'discovery',
        venue: cand.venue,
        title: cand.title,
        author: cand.author,
        url: cand.url,
        pdfUrl: cand.pdfUrl ?? null,
        publishedAt: cand.publishedAt,
        summaryText: cand.summaryText,
        contentMd: cand.contentMd,
        fulltextStatus: 'abstract_only',
        tags: cand.tags,
        metrics: { signal: cand.citationsOrPoints },
        discovery: discoveryMeta,
      },
    });
  }

  scored.sort((a, b) => {
    if (b.composite !== a.composite) return b.composite - a.composite;
    if (b.item.publishedAt !== a.item.publishedAt) {
      return Buffer.compare(
        Buffer.from(b.item.publishedAt, 'utf8'),
        Buffer.from(a.item.publishedAt, 'utf8')
      );
    }
    // Exact UTF-8 byte order matching SQLite's default BINARY collation across all Unicode planes!
    return Buffer.compare(
      Buffer.from(a.item.canonicalExternalId, 'utf8'),
      Buffer.from(b.item.canonicalExternalId, 'utf8')
    );
  });

  return scored.slice(0, 24).map((s) => s.item);
}

const SERENDIPITY_FRONTIER_QUERIES = [
  'Computer Architecture CXL Memory Pooling Disaggregated Systems',
  'Programming Languages Formal Verification Distributed Consensus',
  'Database Storage Engines NVMe io_uring',
  'Cryptography Zero-Knowledge Hardware Acceleration',
];

const CJK_ARXIV_TOPIC_HINTS: Array<[RegExp, string]> = [
  [/操作系统|内核/, 'operating system kernel'],
  [/调度/, 'scheduling'],
  [/网络|数据中心/, 'datacenter networking'],
  [/分布式|共识/, 'distributed systems consensus'],
  [/大模型|语言模型|推理/, 'LLM inference'],
  [/存储|文件系统/, 'storage file system'],
  [/数据库/, 'database'],
  [/虚拟化|容器/, 'virtualization'],
  [/编译器/, 'compiler'],
  [/安全|隐私|密码/, 'systems security cryptography'],
  [/机器学习|深度学习|人工智能/, 'machine learning'],
];

export function buildArxivTopicSearchExpr(topic: string): string | null {
  const asciiWords = topic.match(/[A-Za-z0-9][A-Za-z0-9_+-]*/g) ?? [];
  const mappedCjk: string[] = [];
  for (const [rx, en] of CJK_ARXIV_TOPIC_HINTS) {
    if (rx.test(topic)) {
      mappedCjk.push(en);
    }
  }
  const combined = [...asciiWords, ...mappedCjk].join(' ').trim();
  if (!combined) {
    return null;
  }
  return `all:${encodeURIComponent(combined)}`;
}

function parseStrictOpenAlexDateIso(work: Record<string, unknown>): string | null {
  const rawDate = typeof work.publication_date === 'string' ? work.publication_date.trim() : '';
  if (rawDate) {
    const strictIso = parseStrictCalendarIsoTimestamp(rawDate);
    if (strictIso) return strictIso;
  }
  const rawYear = work.publication_year;
  const yearNum =
    typeof rawYear === 'number' && Number.isInteger(rawYear)
      ? rawYear
      : typeof rawYear === 'string' && /^\d{4}$/.test(rawYear.trim())
        ? Number(rawYear.trim())
        : null;
  if (yearNum !== null && yearNum >= 1990 && yearNum <= 2100) {
    return `${yearNum}-01-01T00:00:00.000Z`;
  }
  return null;
}

export async function fetchLiveDiscoveryCandidatesWithStats(
  settings: DiscoverySettings,
  fetchOpts: SafeFetchOptions = {}
): Promise<{ candidates: RawDiscoveryCandidate[]; succeededQueries: number }> {
  const cleanedTopics = settings.topics.map((t) => t.trim()).filter(Boolean);
  // Explicit mode contract: never implicitly flip empty topic_guided into zero_topic_serendipity!
  if (settings.mode === 'topic_guided' && cleanedTopics.length === 0) {
    return { candidates: [], succeededQueries: 0 };
  }

  const queries =
    settings.mode === 'zero_topic_serendipity'
      ? SERENDIPITY_FRONTIER_QUERIES
      : cleanedTopics.slice(0, 16);

  const candidates: RawDiscoveryCandidate[] = [];
  let succeededQueries = 0;

  for (let offset = 0; offset < queries.length; offset += 4) {
    const batch = queries.slice(offset, offset + 4);
    await Promise.allSettled(
      batch.map(async (topic) => {
        // 1. OpenAlex recent high-impact papers (supports multilingual/CJK & English queries)
        try {
          const oaUrl = `https://api.openalex.org/works?search=${encodeURIComponent(
            topic
          )}&filter=from_publication_date:2024-01-01&sort=cited_by_count:desc&per-page=4`;
          const oa = await safeFetchJson<{ results?: Array<Record<string, unknown>> }>(oaUrl, {
            ...fetchOpts,
            timeoutMs: 9000,
          });
          if (!oa || typeof oa !== 'object' || !Array.isArray(oa.results)) {
            throw new Error('Malformed OpenAlex payload');
          }
          succeededQueries++;
          for (const work of oa.results ?? []) {
            const title = String(work.title ?? '').trim();
            if (!title) continue;
            const publishedIso = parseStrictOpenAlexDateIso(work);
            if (!publishedIso) continue;

            const abstract = reconstructOpenAlexAbstract(
              work.abstract_inverted_index as Record<string, number[]> | null
            );
            const bestOa = (work.best_oa_location ?? work.primary_location ?? {}) as Record<
              string,
              unknown
            >;
            const url =
              (typeof bestOa.landing_page_url === 'string' && bestOa.landing_page_url) ||
              (typeof work.doi === 'string' && work.doi) ||
              String(work.id ?? '');
            if (!url.startsWith('http')) continue;
            const pdfUrl =
              typeof bestOa.pdf_url === 'string' && bestOa.pdf_url.startsWith('https://')
                ? bestOa.pdf_url
                : null;
            const authors = (
              (work.authorships as Array<{ author?: { display_name?: string } }>) ?? []
            )
              .map((a) => a.author?.display_name)
              .filter(Boolean)
              .slice(0, 5)
              .join(', ');
            const sourceDisplay = String(
              ((bestOa.source as Record<string, unknown> | undefined)?.display_name as string) ??
                'OpenAlex Frontier'
            );
            const doiText = typeof work.doi === 'string' ? work.doi : '';

            candidates.push({
              platform: 'openalex',
              canonicalExternalId: String(work.doi || work.id)
                .toLowerCase()
                .replace(/^https?:\/\/doi\.org\//, 'doi:'),
              venue: sourceDisplay.slice(0, 28),
              title,
              author: authors || 'Research Authors',
              url,
              pdfUrl,
              publishedAt: publishedIso,
              summaryText:
                abstract || `Frontier research paper related to ${topic} (${sourceDisplay}).`,
              contentMd: abstract
                ? `### Abstract\n\n${abstract}\n\n---\n- **Source**: ${sourceDisplay}\n- **Link**: [${url}](${url})${
                    doiText ? `\n- **DOI**: ${doiText}` : ''
                  }`
                : `### ${title}\n\n- **Source**: ${sourceDisplay}\n- **Link**: [${url}](${url})${
                    doiText ? `\n- **DOI**: ${doiText}` : ''
                  }`,
              isPeerReviewedOrPreprint: true,
              citationsOrPoints: Number(work.cited_by_count ?? 0),
              matchedTopics:
                settings.mode === 'topic_guided' ? [topic] : ['Serendipity Frontier'],
              tags: [topic, 'Paper'],
            });
          }
        } catch {
          // Fault-isolated
        }

        // 2. Topic-aligned arXiv preprints (never emit an empty `all:` query for non-Latin topics!)
        try {
          const arxivQuery =
            settings.mode === 'zero_topic_serendipity'
              ? 'cat:cs.AR+OR+cat:cs.PL+OR+cat:cs.DB'
              : buildArxivTopicSearchExpr(topic);
          if (arxivQuery) {
            const arxivXml = await safeFetchText(
              `https://export.arxiv.org/api/query?search_query=${arxivQuery}&sortBy=submittedDate&sortOrder=descending&max_results=3`,
              { ...fetchOpts, timeoutMs: 9000 }
            );
            if (!isStructurallyValidAtomFeedXml(arxivXml.text)) {
              throw new Error('Non-Atom error response from arXiv');
            }
            const parsed = parseArxivAtomXml(arxivXml.text, null, 'arXiv Discovery');
            succeededQueries++;
            for (const p of parsed) {
              candidates.push({
                platform: 'arxiv',
                canonicalExternalId: p.canonicalExternalId,
                venue: p.venue ?? 'arXiv Discovery',
                title: p.title,
                author: p.author ?? 'arXiv',
                url: p.url,
                pdfUrl: p.pdfUrl,
                publishedAt: p.publishedAt,
                summaryText: p.summaryText ?? '',
                contentMd: p.contentMd ?? '',
                isPeerReviewedOrPreprint: true,
                citationsOrPoints: 0,
                matchedTopics:
                  settings.mode === 'zero_topic_serendipity'
                    ? ['Cross-Domain Preprint']
                    : [topic],
                tags: [...(p.tags ?? ['arXiv']), topic],
              });
            }
          }
        } catch {
          // Fault-isolated
        }

        // 3. Hacker News Algolia high-signal technical essays
        try {
          const hnUrl = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
            topic
          )}&tags=story&numericFilters=points>80&hitsPerPage=3`;
          const hn = await safeFetchJson<{ hits?: Array<Record<string, unknown>> }>(hnUrl, {
            ...fetchOpts,
            timeoutMs: 8000,
          });
          if (!hn || typeof hn !== 'object' || !Array.isArray(hn.hits)) {
            throw new Error('Malformed Hacker News payload');
          }
          succeededQueries++;
          for (const hit of hn.hits ?? []) {
            const title = String(hit.title ?? '').trim();
            const url = String(hit.url ?? '').trim();
            const rawCreated = typeof hit.created_at === 'string' ? hit.created_at.trim() : '';
            const strictCreatedIso = rawCreated
              ? parseStrictCalendarIsoTimestamp(rawCreated)
              : null;
            if (!title || !url.startsWith('http') || !strictCreatedIso) {
              continue;
            }
            const points = Number(hit.points ?? 0);
            const comments = Number(hit.num_comments ?? 0);
            const objectId = String(hit.objectID ?? url);

            candidates.push({
              platform: 'hackernews',
              canonicalExternalId: `hn:${objectId}`,
              venue: 'HN Technical Essay',
              title,
              author: String(hit.author ?? 'HN Author'),
              url,
              publishedAt: strictCreatedIso,
              summaryText: `High-signal engineering discussion (${points} pts · ${comments} comments on Hacker News) — ${url}`,
              contentMd: `### ${title}\n\n- **Original Article**: [${url}](${url})\n- **Community Signal**: ${points} points · [HN Discussion (${comments} comments)](https://news.ycombinator.com/item?id=${objectId})`,
              isPeerReviewedOrPreprint: false,
              citationsOrPoints: points,
              matchedTopics:
                settings.mode === 'topic_guided' ? [topic] : ['Serendipity Essay'],
              tags: [topic, 'Engineering Essay'],
            });
          }
        } catch {
          // Fault-isolated
        }
      })
    );
  }

  return { candidates, succeededQueries };
}

export async function fetchLiveDiscoveryCandidates(
  settings: DiscoverySettings,
  fetchOpts: SafeFetchOptions = {}
): Promise<RawDiscoveryCandidate[]> {
  const { candidates } = await fetchLiveDiscoveryCandidatesWithStats(settings, fetchOpts);
  return candidates;
}

export async function runDiscoveryRefresh(
  db: MeridianDatabase,
  fetchOpts: SafeFetchOptions = {}
): Promise<UpsertItemInput[]> {
  const settings = db.getDiscoverySettings();
  const cleanedTopics = settings.topics.map((t) => t.trim()).filter(Boolean);

  if (settings.mode === 'topic_guided' && cleanedTopics.length === 0) {
    db.clearUnstarredDiscoveryItems();
    return [];
  }

  const recent = db.getRecentSubscribedItemsForNovelty(200);
  const subscribedFingerprints = db.buildSubscribedFingerprintSet();
  const { candidates: raw, succeededQueries } = await fetchLiveDiscoveryCandidatesWithStats(
    settings,
    fetchOpts
  );

  // Offline resilience: if every upstream query failed, preserve existing discovery cache untouched!
  if (succeededQueries === 0 && raw.length === 0) {
    return [];
  }

  const ranked = scoreAndRankDiscoveryCandidates(
    raw,
    settings,
    recent,
    (platform, extId, cand) => {
      if (db.hasSubscribedCanonicalItem(platform, extId)) return true;
      if (!cand) return false;
      const fps = extractItemCanonicalFingerprints({
        canonicalExternalId: extId,
        url: cand.url,
        pdfUrl: cand.pdfUrl,
        title: cand.title,
      });
      return fps.some((fp) => subscribedFingerprints.has(fp));
    }
  );

  // Upsert FIRST so identical candidates preserve their existing `is_read`, `is_starred`, and `ai_digest_md`!
  for (const item of ranked) {
    db.upsertItem(item);
  }
  db.pruneUnstarredDiscoveryItemsExcept(ranked.map((r) => r.canonicalExternalId));
  return ranked;
}
