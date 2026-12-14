import type { SeedSyncReport, SourceRecord } from '../../shared/types.js';
import type { MeridianDatabase, UpsertItemInput, UpsertSourceInput } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import {
  fetchUsenixVenuePapers,
  parseArxivAtomXml,
  parseNewsletterFeedXml,
  parsePaperRssOrAtomFeedXml,
  parsePodcastRssXml,
  parseYouTubeAtomXml,
} from './connectors.js';
import { runDiscoveryRefresh } from './discovery.js';

export const DEFAULT_SEED_SOURCES: UpsertSourceInput[] = [
  // 1. Videos: Bilibili & YouTube
  {
    kind: 'video',
    platform: 'bilibili',
    canonicalHandle: 'uid:946974',
    title: '影视飓风 · MediaStorm (B站大会员原画测试源)',
    feedUrl: 'https://rsshub.app/bilibili/user/video/946974',
    siteUrl: 'https://space.bilibili.com/946974/video',
    meta: { vipPlayback: true },
  },
  {
    kind: 'video',
    platform: 'bilibili',
    canonicalHandle: 'uid:25876945',
    title: '极客湾 Geekerwan · 芯片与系统架构 (B站)',
    feedUrl: 'https://rsshub.app/bilibili/user/video/25876945',
    siteUrl: 'https://space.bilibili.com/25876945/video',
    meta: { vipPlayback: true },
  },
  {
    kind: 'video',
    platform: 'youtube',
    canonicalHandle: 'channel:UCbfYPyITQ-7l4upoX8nvctg',
    title: 'Two Minute Papers (YouTube)',
    feedUrl: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCbfYPyITQ-7l4upoX8nvctg',
    siteUrl: 'https://www.youtube.com/channel/UCbfYPyITQ-7l4upoX8nvctg',
  },
  {
    kind: 'video',
    platform: 'youtube',
    canonicalHandle: 'channel:UCsBjURrPoezykLs9EqgamOA',
    title: 'Fireship · Systems & Dev Report (YouTube)',
    feedUrl: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCsBjURrPoezykLs9EqgamOA',
    siteUrl: 'https://www.youtube.com/channel/UCsBjURrPoezykLs9EqgamOA',
  },
  // 2. Podcasts: Wall Street Journal (The Journal. & What's News)
  {
    kind: 'podcast',
    platform: 'podcast',
    canonicalHandle: 'rss:https://video-api.wsj.com/podcast/rss/wsj/the-journal',
    title: 'The Journal. — The Wall Street Journal',
    feedUrl: 'https://video-api.wsj.com/podcast/rss/wsj/the-journal',
    siteUrl: 'https://www.wsj.com/podcasts/the-journal',
  },
  {
    kind: 'podcast',
    platform: 'podcast',
    canonicalHandle: 'rss:https://video-api.wsj.com/podcast/rss/wsj/whats-news',
    title: "WSJ What's News — Wall Street Journal",
    feedUrl: 'https://video-api.wsj.com/podcast/rss/wsj/whats-news',
    siteUrl: 'https://www.wsj.com/podcasts/whats-news',
  },
  // 3. Newsletters & Engineering Blogs
  {
    kind: 'newsletter',
    platform: 'substack',
    canonicalHandle: 'rss:https://blog.bytebytego.com/feed',
    title: 'ByteByteGo System Design Newsletter',
    feedUrl: 'https://blog.bytebytego.com/feed',
    siteUrl: 'https://blog.bytebytego.com',
  },
  {
    kind: 'newsletter',
    platform: 'rss',
    canonicalHandle: 'rss:https://simonwillison.net/atom/everything/',
    title: "Simon Willison's Weblog (AI & Harnesses)",
    feedUrl: 'https://simonwillison.net/atom/everything/',
    siteUrl: 'https://simonwillison.net',
  },
  {
    kind: 'newsletter',
    platform: 'rss',
    canonicalHandle: 'rss:https://blog.cloudflare.com/rss/',
    title: 'Cloudflare Systems & Networking Blog',
    feedUrl: 'https://blog.cloudflare.com/rss/',
    siteUrl: 'https://blog.cloudflare.com',
  },
  // 4. Academic Frontier Papers: USENIX OSDI, USENIX NSDI, arXiv (cs.OS, cs.NI, cs.DC, cs.AI)
  {
    kind: 'paper',
    platform: 'usenix',
    canonicalHandle: 'venue:osdi',
    title: 'USENIX OSDI (Operating Systems Design & Implementation)',
    feedUrl: null,
    siteUrl: 'https://www.usenix.org/conferences/byname/190',
    meta: { venueShort: 'OSDI' },
  },
  {
    kind: 'paper',
    platform: 'usenix',
    canonicalHandle: 'venue:nsdi',
    title: 'USENIX NSDI (Networked Systems Design & Implementation)',
    feedUrl: null,
    siteUrl: 'https://www.usenix.org/conferences/byname/150',
    meta: { venueShort: 'NSDI' },
  },
  {
    kind: 'paper',
    platform: 'arxiv',
    canonicalHandle: 'query:cs.os+cs.ni+cs.dc+cs.ai',
    title: 'arXiv Systems, Networking & AI (cs.OS · cs.NI · cs.DC · cs.AI)',
    feedUrl:
      'https://export.arxiv.org/api/query?search_query=cat:cs.OS+OR+cat:cs.NI+OR+cat:cs.DC+OR+cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results=14',
    siteUrl: 'https://arxiv.org/list/cs.OS/recent',
  },
];

/**
 * Synchronizes a single subscribed source into the ledger.
 * Never fabricates synthetic items on failure: preserves existing ledger records untouched
 * and records the exact error on `sources.last_error`.
 */
export async function syncSingleSource(
  db: MeridianDatabase,
  source: SourceRecord,
  fetchOpts: SafeFetchOptions = {}
): Promise<{ sourceId: string; count: number; error: string | null }> {
  try {
    let items: UpsertItemInput[] = [];

    if (source.platform === 'youtube' && source.feedUrl) {
      const res = await safeFetchText(source.feedUrl, fetchOpts);
      items = parseYouTubeAtomXml(res.text, source.id);
    } else if (source.platform === 'bilibili') {
      if (!source.feedUrl) {
        throw new Error('Bilibili source requires an RSSHub feedUrl or authenticated session sync');
      }
      const res = await safeFetchText(source.feedUrl, { ...fetchOpts, timeoutMs: 8000 });
      const parsed = parseNewsletterFeedXml(res.text, source);
      items = parsed.map((p) => ({
        ...p,
        platform: 'bilibili',
        partition: 'video',
        mediaUrl: p.url,
      }));
    } else if (source.kind === 'podcast' && source.feedUrl) {
      const res = await safeFetchText(source.feedUrl, fetchOpts);
      items = await parsePodcastRssXml(res.text, source, fetchOpts);
    } else if (source.kind === 'newsletter' && source.feedUrl) {
      const res = await safeFetchText(source.feedUrl, fetchOpts);
      items = parseNewsletterFeedXml(res.text, source);
    } else if (source.platform === 'usenix') {
      const venueShort = (source.meta.venueShort === 'NSDI' ? 'NSDI' : 'OSDI') as
        | 'OSDI'
        | 'NSDI';
      items = await fetchUsenixVenuePapers(venueShort, source.id, fetchOpts);
    } else if (source.platform === 'arxiv' && source.feedUrl) {
      const res = await safeFetchText(source.feedUrl, fetchOpts);
      items = parseArxivAtomXml(res.text, source.id, 'arXiv Systems');
    } else if (source.kind === 'paper' && source.feedUrl) {
      const res = await safeFetchText(source.feedUrl, fetchOpts);
      items = parsePaperRssOrAtomFeedXml(res.text, source);
    } else if (source.kind === 'video' && source.feedUrl) {
      const res = await safeFetchText(source.feedUrl, fetchOpts);
      const parsed = parseNewsletterFeedXml(res.text, source);
      items = parsed.map((p) => ({
        ...p,
        partition: 'video',
        mediaUrl: p.url,
      }));
    } else {
      throw new Error(
        `不支持的订阅源类型或缺少订阅地址 (${source.kind}/${source.platform})`
      );
    }

    for (const item of items) {
      db.upsertItem(item);
    }
    db.markSourceSynced(source.id, null);
    return { sourceId: source.id, count: items.length, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.markSourceSynced(source.id, msg);
    return { sourceId: source.id, count: 0, error: msg };
  }
}

export async function ensureSeedSourcesAndSync(
  db: MeridianDatabase,
  options: { forceSync?: boolean; fetchOpts?: SafeFetchOptions } = {}
): Promise<SeedSyncReport> {
  const existingSources = db.listSources(true);
  let seededSources = 0;
  if (existingSources.length === 0) {
    for (const seed of DEFAULT_SEED_SOURCES) {
      const res = db.upsertSource(seed);
      if (res.created) seededSources++;
    }
  }

  const activeSources = db.listSources(false).filter((s) => s.enabled);
  const existingItemCount = db.listItems({ partition: 'all', limit: 10 }).length;

  const errors: string[] = [];
  let syncedSources = 0;
  let upsertedItems = 0;

  if (options.forceSync || existingItemCount === 0) {
    const settled = await Promise.allSettled(
      activeSources.map((src) => syncSingleSource(db, src, options.fetchOpts))
    );
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        if (res.value.error) {
          errors.push(`${res.value.sourceId}: ${res.value.error}`);
        } else {
          syncedSources++;
          upsertedItems += res.value.count;
        }
      } else {
        errors.push(String(res.reason));
      }
    }

    try {
      const discItems = await runDiscoveryRefresh(db, options.fetchOpts);
      upsertedItems += discItems.length;
    } catch (err) {
      errors.push(`discovery: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const totalItems =
    db.listItems({ partition: 'all', limit: 500 }).length +
    db.listItems({ partition: 'discovery', limit: 100 }).length;
  return { seededSources, syncedSources, totalItems, upsertedItems, errors };
}
