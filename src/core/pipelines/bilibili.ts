import { aidToBv, bvToAid } from '../bilibili-identity.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { SourceRecord } from '../../shared/types.js';
import type { UpsertItemInput } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import { parseNewsletterFeedXml } from './connectors.js';

const api = 'https://api.bilibili.com';
const archives = api + '/x/series/recArchivesByKeywords';
const throttle = 'Bilibili 频控限流，请稍后重试';

export function extractBilibiliUid(
  source: Pick<SourceRecord, 'canonicalHandle' | 'siteUrl' | 'feedUrl'> | string
): string | null {
  if (typeof source !== 'string')
    return (
      extractBilibiliUid(source.canonicalHandle) ??
      extractBilibiliUid(source.siteUrl) ??
      extractBilibiliUid(source.feedUrl ?? '')
    );
  const value = source.trim();
  const uid =
    /^(?:uid:|https:\/\/(?:space\.bilibili\.com\/|rsshub\.app\/bilibili\/user\/video\/))(\d+)(?:[/?#].*)?$/i.exec(
      value
    )?.[1];
  if (uid) return uid;
  if (!value.startsWith(archives + '?')) return null;
  const mid = new URL(value).searchParams.get('mid');
  return mid && /^\d+$/.test(mid) ? mid : null;
}

export function buildBilibiliFeedUrl(uid: string): string {
  if (!/^\d+$/.test(uid)) throw Error('无效的 Bilibili UID');
  return `${archives}?mid=${uid}&keywords=&ps=15&pn=1&orderby=pubdate`;
}

type Options = SafeFetchOptions & { paceMs?: number; retryDelayMs?: number };
const headers = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  Accept: 'application/json',
  Referer: 'https://space.bilibili.com/',
};

// One lane per ledger worker, including previews, SPI and retries. Never forward
// anonymous device cookies to redirects, user feeds, the renderer or SQLite.
let queue = Promise.resolve();
let lastStart = -Infinity;
let cookie: string | undefined;
let cookieRetryAt = 0;
async function load(uid: string, { paceMs = 1100, retryDelayMs = 1500, ...opts }: Options) {
  async function request(url: string) {
    const earliest = lastStart + paceMs;
    while (performance.now() < earliest) await delay(Math.ceil(earliest - performance.now()));
    lastStart = performance.now();
    return safeFetchText(url, {
      timeoutMs: 8000,
      ...opts,
      maxRedirects: 0,
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
    });
  }
  if (!cookie && Date.now() >= cookieRetryAt) {
    try {
      const { code, data } = JSON.parse((await request(api + '/x/frontend/finger/spi')).text);
      const pair = [data?.b_3, data?.b_4];
      if (
        (code === undefined || code === 0) &&
        pair.every((value) => typeof value === 'string' && /^[a-zA-Z0-9._-]{1,256}$/.test(value))
      ) {
        cookie = 'buvid3=' + pair[0] + '; buvid4=' + pair[1];
      }
    } catch {
      /* SPI is optional. Public archives may work without cookies. */
    }
    if (!cookie) cookieRetryAt = Date.now() + 30_000;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt && retryDelayMs > 0) await delay(retryDelayMs * attempt);
    let body;
    try {
      body = await request(buildBilibiliFeedUrl(uid));
    } catch (error) {
      if (error instanceof Error && /HTTP (412|429)\b/.test(error.message)) continue;
      throw error;
    }
    if (body.status === 412 || body.status === 429) continue;
    let result;
    try {
      result = JSON.parse(body.text);
    } catch {
      continue;
    }
    if (result?.code === -799 || result?.code === -412) continue;
    if (result?.code !== 0 || !Array.isArray(result.data?.archives))
      throw Error('Bilibili 视频列表读取失败 (' + (result?.code ?? 'invalid response') + ')');
    return result.data.archives as Archive[];
  }
  throw Error(throttle);
}

interface Archive {
  bvid?: string;
  aid?: number | string;
  title: string;
  desc?: string;
  pubdate: number;
  pic?: string;
  duration?: number;
  stat?: { view?: number };
}

export async function fetchBilibiliCreatorVideos(
  source: SourceRecord,
  opts: Options = {}
): Promise<UpsertItemInput[]> {
  if (
    source.feedUrl &&
    !extractBilibiliUid(source.feedUrl) &&
    !/^https?:\/\/rsshub\.app\//i.test(source.feedUrl)
  ) {
    const { text } = await safeFetchText(source.feedUrl, opts);
    return parseNewsletterFeedXml(text, source).map((item) => ({
      ...item,
      platform: 'bilibili',
      partition: 'video',
      medium: 'video',
      mediaUrl: item.url,
    }));
  }
  const uid = extractBilibiliUid(source);
  if (!uid) throw Error('缺少 Bilibili UID');
  const pending = queue.then(() => load(uid, opts));
  queue = pending.then(
    () => {},
    () => {}
  );
  const entries = await pending;
  const validItems = entries.flatMap<UpsertItemInput>((item) => {
    const bvid = typeof item?.bvid === 'string' && bvToAid(item.bvid) ? item.bvid : '';
    const aid =
      typeof item?.aid === 'number' || typeof item?.aid === 'string' ? String(item.aid) : '';
    const validAid = !!aidToBv(aid);
    if (
      (!bvid && !validAid) ||
      typeof item?.pubdate !== 'number' ||
      !Number.isFinite(item.pubdate) ||
      item.pubdate <= 0 ||
      !Number.isFinite(new Date(item.pubdate * 1000).getTime()) ||
      typeof item.title !== 'string' ||
      !item.title.trim()
    )
      return [];
    const url = 'https://www.bilibili.com/video/' + (bvid || 'av' + item.aid);
    const title = item.title.trim();
    const summaryText = (typeof item.desc === 'string' && item.desc.trim()) || title;
    const coverUrl = typeof item.pic === 'string' ? item.pic.replace(/^http:/, 'https:') : '';
    const metrics: Record<string, number | string> = {};
    if (bvid) metrics.bvid = bvid;
    if (validAid) metrics.aid = Number(aid);
    if (coverUrl) metrics.coverUrl = coverUrl;
    if (typeof item.stat?.view === 'number') metrics.views = item.stat.view;
    if (typeof item.duration === 'number') metrics.durationSec = item.duration;
    return [
      {
        sourceId: source.id,
        platform: 'bilibili',
        partition: 'video',
        medium: 'video',
        canonicalExternalId: bvid ? 'bvid:' + bvid : 'aid:' + item.aid,
        title,
        url,
        mediaUrl: url,
        author: source.title,
        publishedAt: new Date(item.pubdate * 1000).toISOString(),
        summaryText,
        contentMd: summaryText,
        metrics,
        thumbnailUrl: coverUrl || null,
        durationSec: typeof item.duration === 'number' ? item.duration : null,
      },
    ];
  });
  if (entries.length && !validItems.length)
    throw Error('Bilibili returned invalid archive entries');
  return validItems;
}
