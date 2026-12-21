import type { SourceRecord } from '../../shared/types.js';
import type { UpsertItemInput, UpsertSourceInput } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import {
  canonicalizeYouTubeFeedOrChannelUrl,
  parseYouTubeHandleCandidate,
  resolveYouTubeHandleToSource,
  fetchUsenixVenuePapers,
  parseArxivAtomXml,
  parseNewsletterFeedXml,
  parsePaperRssOrAtomFeedXml,
  parsePodcastRssXml,
  parseYouTubeAtomXml,
} from './connectors.js';
import { fetchGitHub, githubSource, type GitHubMode } from './github.js';
import { discoverUniversalFeed, parseUniversalFeed } from './universal-feed.js';

type Connector = (source: SourceRecord, opts: SafeFetchOptions) => Promise<UpsertItemInput[]>;
async function read(source: SourceRecord, opts: SafeFetchOptions) {
  if (!source.feedUrl) throw new Error('不支持的订阅源类型或缺少订阅地址');
  return (await safeFetchText(source.feedUrl, opts)).text;
}

export const connectors: Record<string, Connector> = {
  github: fetchGitHub,
  youtube: async (s, o) => parseYouTubeAtomXml(await read(s, o), s.id),
  bilibili: async (s, o) =>
    parseNewsletterFeedXml(await read(s, { ...o, timeoutMs: 8000 }), s).map((p) => ({
      ...p,
      platform: 'bilibili',
      partition: 'video',
      mediaUrl: p.url,
    })),
  arxiv: async (s, o) => parseArxivAtomXml(await read(s, o), s.id, 'arXiv Systems'),
  usenix: (s, o) => fetchUsenixVenuePapers(s.meta.venueShort === 'NSDI' ? 'NSDI' : 'OSDI', s.id, o),
  podcast: async (s, o) => {
    const raw = await read(s, o);
    return /<rss\b/i.test(raw) ? parsePodcastRssXml(raw, s, o) : parseUniversalFeed(raw, s).items;
  },
  universal: async (s, o) => {
    const raw = await read(s, o);
    if (s.kind === 'paper') return parsePaperRssOrAtomFeedXml(raw, s);
    if (s.kind === 'podcast' && /<rss\b/i.test(raw)) return parsePodcastRssXml(raw, s, o);
    return parseUniversalFeed(raw, s).items;
  },
};

export function fetchSource(s: SourceRecord, opts: SafeFetchOptions) {
  const key = s.connectorId ?? (Object.hasOwn(connectors, s.platform) ? s.platform : 'universal');
  if (!Object.hasOwn(connectors, key)) throw new Error('Unknown connector');
  return connectors[key](s, opts);
}

export function fetchPreview(input: UpsertSourceInput, opts: SafeFetchOptions) {
  return fetchSource(
    {
      id: 'preview',
      feedUrl: null,
      avatarUrl: null,
      meta: {},
      createdAt: '',
      lastSyncedAt: null,
      lastError: null,
      subscribed: false,
      enabled: false,
      ...input,
    },
    opts
  );
}

export async function previewSource(
  input: { urlOrHandle: string; title?: string; githubMode?: GitHubMode },
  opts: SafeFetchOptions = {},
  onPreview?: (items: UpsertItemInput[]) => void
): Promise<UpsertSourceInput> {
  const value = input.urlOrHandle.trim();
  const youtube = canonicalizeYouTubeFeedOrChannelUrl(value);
  if (youtube)
    return {
      kind: 'video',
      platform: 'youtube',
      connectorId: 'youtube',
      canonicalHandle: `channel:${youtube.channelId}`,
      title: input.title ?? youtube.channelId,
      siteUrl: youtube.siteUrl,
      feedUrl: youtube.feedUrl,
    };
  if (!value.startsWith('@') && parseYouTubeHandleCandidate(value))
    return resolveYouTubeHandleToSource(value, input.title, opts);
  const uid = /^(?:uid:|https:\/\/space\.bilibili\.com\/)(\d{3,16})(?:[/?#].*)?$/.exec(value)?.[1];
  if (uid)
    return {
      kind: 'video',
      platform: 'bilibili',
      connectorId: 'bilibili',
      canonicalHandle: `uid:${uid}`,
      title: input.title ?? `Bilibili ${uid}`,
      siteUrl: `https://space.bilibili.com/${uid}`,
      feedUrl: `https://rsshub.app/bilibili/user/video/${uid}`,
    };
  const source =
    input.githubMode || /^(@|https:\/\/github\.com\/|[\w-]+\/[\w.-]+$)/i.test(value)
      ? githubSource(value, input.githubMode)
      : await discoverUniversalFeed(value, opts, onPreview);
  return { ...source, title: input.title?.trim() || source.title };
}
