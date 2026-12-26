import { buildBilibiliFeedUrl } from './bilibili.js';
import { mediumPartition } from '../../shared/reading.js';
import { feedFailure, type SyncFailure, MediumSchema } from '../../shared/types.js';
import type { SeedSyncReport, SourceRecord } from '../../shared/types.js';
import type { MeridianDatabase, UpsertItemInput, UpsertSourceInput } from '../database.js';
import type { SafeFetchOptions } from '../ssrf-fetcher.js';
import { fetchPreview, fetchSource } from './registry.js';
import { runDiscoveryRefresh } from './discovery.js';
import { hydrateSourceArticles } from './full-webpage.js';

type SeedSource = UpsertSourceInput & { starterHubs?: ('research' | 'frontier')[] };

export const DEFAULT_SEED_SOURCES: SeedSource[] = [
  // 1. Videos: Bilibili & YouTube
  {
    kind: 'video',
    platform: 'bilibili',
    canonicalHandle: 'uid:946974',
    title: '影视飓风 · MediaStorm',
    feedUrl: buildBilibiliFeedUrl('946974'),
    siteUrl: 'https://space.bilibili.com/946974/video',
    meta: { vipPlayback: true },
  },
  {
    kind: 'video',
    platform: 'bilibili',
    canonicalHandle: 'uid:25876945',
    starterHubs: ['research', 'frontier'],
    title: '极客湾 Geekerwan · 芯片与系统架构 (B站)',
    feedUrl: buildBilibiliFeedUrl('25876945'),
    siteUrl: 'https://space.bilibili.com/25876945/video',
    meta: { vipPlayback: true },
  },
  {
    kind: 'video',
    platform: 'youtube',
    canonicalHandle: 'channel:UCbfYPyITQ-7l4upoX8nvctg',
    starterHubs: ['research'],
    title: 'Two Minute Papers (YouTube)',
    feedUrl: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCbfYPyITQ-7l4upoX8nvctg',
    siteUrl: 'https://www.youtube.com/channel/UCbfYPyITQ-7l4upoX8nvctg',
  },
  {
    kind: 'video',
    platform: 'youtube',
    canonicalHandle: 'channel:UCsBjURrPoezykLs9EqgamOA',
    starterHubs: ['frontier'],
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
    starterHubs: ['frontier'],
    title: 'ByteByteGo System Design Newsletter',
    feedUrl: 'https://blog.bytebytego.com/feed',
    siteUrl: 'https://blog.bytebytego.com',
  },
  {
    kind: 'newsletter',
    platform: 'rss',
    canonicalHandle: 'rss:https://simonwillison.net/atom/everything/',
    starterHubs: ['research', 'frontier'],
    title: "Simon Willison's Weblog (AI & Harnesses)",
    feedUrl: 'https://simonwillison.net/atom/everything/',
    siteUrl: 'https://simonwillison.net',
  },
  {
    kind: 'newsletter',
    platform: 'rss',
    canonicalHandle: 'rss:https://blog.cloudflare.com/rss/',
    starterHubs: ['research', 'frontier'],
    title: 'Cloudflare Systems & Networking Blog',
    feedUrl: 'https://blog.cloudflare.com/rss/',
    siteUrl: 'https://blog.cloudflare.com',
  },
  // 4. Academic Frontier Papers: USENIX OSDI, USENIX NSDI, arXiv (cs.OS, cs.NI, cs.DC, cs.AI)
  {
    kind: 'paper',
    platform: 'usenix',
    canonicalHandle: 'venue:osdi',
    starterHubs: ['research'],
    title: 'USENIX OSDI (Operating Systems Design & Implementation)',
    feedUrl: null,
    siteUrl: 'https://www.usenix.org/conferences/byname/190',
    meta: { venueShort: 'OSDI' },
  },
  {
    kind: 'paper',
    platform: 'usenix',
    canonicalHandle: 'venue:nsdi',
    starterHubs: ['research'],
    title: 'USENIX NSDI (Networked Systems Design & Implementation)',
    feedUrl: null,
    siteUrl: 'https://www.usenix.org/conferences/byname/150',
    meta: { venueShort: 'NSDI' },
  },
  {
    kind: 'paper',
    platform: 'arxiv',
    canonicalHandle: 'query:cs.os+cs.ni+cs.dc+cs.ai',
    starterHubs: ['research'],
    title: 'arXiv Systems, Networking & AI (cs.OS · cs.NI · cs.DC · cs.AI)',
    feedUrl:
      'https://export.arxiv.org/api/query?search_query=cat:cs.OS+OR+cat:cs.NI+OR+cat:cs.DC+OR+cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results=14',
    siteUrl: 'https://arxiv.org/list/cs.OS/recent',
  },
];

function saveRefresh(db: MeridianDatabase, source: SourceRecord, items: UpsertItemInput[]) {
  const override = MediumSchema.safeParse(source.config?.medium);
  for (const item of items) {
    db.upsertItem(
      {
        ...item,
        sourceId: source.id,
        ...(override.success
          ? { medium: override.data, partition: mediumPartition[override.data] }
          : {}),
      },
      false
    );
  }
  db.markSourceSynced(source.id, null);
  return { sourceId: source.id, count: items.length, error: null };
}

export function linkSourceToHubs(db: MeridianDatabase, sourceId: string, hubIds: string[] = []) {
  if (!hubIds.length) return;
  const insert = db.db.prepare(
    'INSERT OR IGNORE INTO hub_sources(hub_id,source_id) SELECT id, ? FROM interest_hubs WHERE id=?'
  );
  for (const id of hubIds) insert.run(sourceId, id);
}

export async function confirmSpotifyCandidate(
  db: MeridianDatabase,
  input: UpsertSourceInput,
  fetchOpts: SafeFetchOptions = {},
  hubIds?: string[]
) {
  // Keep all network I/O outside the write transaction. A failed choice must
  // leave even a previously muted or unsubscribed copy of this feed untouched.
  const items = await fetchPreview(input, fetchOpts);
  if (!items.length) throw new Error('No episodes found in podcast feed');
  return db.transaction(() => {
    const { record: source } = db.upsertSource({ ...input, subscribed: true, enabled: true });
    linkSourceToHubs(db, source.id, hubIds);
    const syncRes = saveRefresh(db, source, items);
    return { source, syncRes, unreadCounts: db.getUnreadCounts() };
  });
}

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
    if (db.isShuttingDown) throw new Error('Ledger worker is shutting down');
    const items = await fetchSource(source, fetchOpts);
    if (db.isShuttingDown) throw new Error('Ledger worker is shutting down');
    const report = db.transaction(() => saveRefresh(db, source, items));
    await hydrateSourceArticles(db, source.id, fetchOpts);
    return report;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!db.isShuttingDown) db.markSourceSynced(source.id, msg);
    return { sourceId: source.id, count: 0, error: msg };
  }
}

// Preserve input order for source-specific diagnostics. Service other feeds
// before filling the pool with jobs waiting for the same Bilibili lane.
export async function refreshSources(
  db: MeridianDatabase,
  sources: SourceRecord[],
  opts?: SafeFetchOptions
) {
  const results: PromiseSettledResult<Awaited<ReturnType<typeof syncSingleSource>>>[] = [];
  const work = sources
    .map((source, index) => ({ source, index }))
    .sort(
      (a, b) => Number(a.source.platform === 'bilibili') - Number(b.source.platform === 'bilibili')
    );
  let cursor = 0;
  async function run() {
    while (cursor < work.length) {
      const { source, index } = work[cursor++];
      try {
        results[index] = { status: 'fulfilled', value: await syncSingleSource(db, source, opts) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, work.length) }, run));
  return results;
}

export async function ensureSeedSourcesAndSync(
  db: MeridianDatabase,
  options: { forceSync?: boolean; fetchOpts?: SafeFetchOptions } = {}
): Promise<SeedSyncReport> {
  const seededSources = ensureLocalSeeds(db);
  const activeSources = db.listSources(false).filter((s) => s.enabled);
  const existingItemCount = db.listItems({ partition: 'all', limit: 10 }).length;

  const errors: string[] = [];
  const failures: SyncFailure[] = [];
  const succeededSourceIds: string[] = [];
  let syncedSources = 0;
  let upsertedItems = 0;

  if (options.forceSync || existingItemCount === 0) {
    const settled = await refreshSources(db, activeSources, options.fetchOpts);
    for (const [index, res] of settled.entries()) {
      if (res.status === 'fulfilled') {
        if (res.value.error) {
          errors.push(`${res.value.sourceId}: ${res.value.error}`);
          failures.push(feedFailure(activeSources[index], res.value.error));
        } else {
          syncedSources++;
          succeededSourceIds.push(activeSources[index].id);
          upsertedItems += res.value.count;
        }
      } else {
        errors.push(String(res.reason));
        failures.push(feedFailure(activeSources[index], String(res.reason)));
      }
    }

    try {
      const discItems = db.isShuttingDown ? [] : await runDiscoveryRefresh(db, options.fetchOpts);
      upsertedItems += discItems.length;
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      errors.push('discovery: ' + cause);
      failures.push({ label: 'discovery', provider: '', cause, raw: 'discovery: ' + cause });
    }
  }

  const totalItems = db.db.isOpen ? db.countVisibleLedgerItems() : 0;
  return { seededSources, syncedSources, totalItems, upsertedItems, errors, failures, succeededSourceIds };
}

export function ensureLocalSeeds(db: MeridianDatabase) {
  if (db.listSources(true).length) return 0;
  return db.transaction(() => {
    const link = db.db.prepare(
      'INSERT INTO hub_sources(hub_id,source_id) SELECT id,? FROM interest_hubs WHERE id=?'
    );
    for (const { starterHubs, ...seed } of DEFAULT_SEED_SOURCES) {
      const { record } = db.upsertSource(seed);
      for (const hub of starterHubs ?? []) link.run(record.id, hub);
    }
    return DEFAULT_SEED_SOURCES.length;
  });
}
