import { parseStrictPublicHttpsUrl } from '../../../src/shared/url-policy';
import { assertPublicUrl as publicUrl } from '../net/publicUrl';
import { request } from './request';
import { XMLParser } from 'fast-xml-parser';
import { canonicalUrl, extract, fingerprint, type Source, type Item } from '../model';
import type { Store } from '../db/store';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  processEntities: false,
});
const array = <T>(value: T | T[] | undefined): T[] =>
  !value ? [] : Array.isArray(value) ? value : [value];
const clean = (s: any) =>
  String(s?.['#text'] ?? s ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
export { publicUrl };
// Standalone mobile feeds have no DOM. Keep image positions when stripping
// HTML, without ever passing publisher markup to the reader WebView.
function articleText(value: unknown, base: string) {
  const raw = String((value as { '#text'?: string })?.['#text'] ?? value ?? '');
  const parts = raw.split(/(<img\b[^<>]*>)/i);
  return parts
    .map((part, i) => {
      if (i % 2 === 0) return clean(part);
      const attrs = new Map<string, string>();
      for (const m of part.matchAll(/\s([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
        attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4]);
      if (['width', 'height'].some((k) => /^[012](px)?$/.test(attrs.get(k) ?? ''))) return '';
      for (const key of ['data-src', 'data-original', 'data-lazy-src', 'src']) {
        const src = attrs.get(key)?.replace(/&amp;/g, '&');
        if (!src || /(?:pixel|beacon|1x1|spacer\.gif)/i.test(src)) continue;
        try {
          const url = publicUrl(src, base).replaceAll('(', '%28').replaceAll(')', '%29');
          const alt = (attrs.get('alt') ?? '').replace(/[\[\]\\\r\n]/g, '');
          return '![' + alt + '](' + url + ')';
        } catch {
          // A lazy-loaded image may still have a usable fallback.
        }
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 120000);
}
const redirectStatuses = [301, 302, 303, 307, 308];

async function mediaHeaders(url: string, method: 'HEAD' | 'GET') {
  const controller = new AbortController();
  try {
    const response = await request(url, {
      method,
      redirect: 'manual',
      credentials: 'omit',
      signal: controller.signal,
      ...(method === 'GET' ? { headers: { Range: 'bytes=0-0' } } : {}),
    });
    return { status: response.status, location: response.headers.get('location') };
  } finally {
    // Stop the native transfer even when the server ignores Range.
    controller.abort();
  }
}

export async function resolveSafeMediaUrl(rawUrl: string): Promise<string> {
  let url = publicUrl(rawUrl);
  for (let hop = 0; hop <= 5; hop++) {
    const head = await mediaHeaders(url, 'HEAD');
    const { status, location } = head.status === 405 ? await mediaHeaders(url, 'GET') : head;
    if (status >= 200 && status < 300) return url;
    if (!redirectStatuses.includes(status) || !location) throw Error('媒体不可用 ' + status);
    url = publicUrl(location, url);
  }
  throw Error('媒体重定向次数过多');
}

export async function publicGet(raw: string, signal?: AbortSignal) {
  let url = publicUrl(raw);
  for (let hop = 0; hop <= 5; hop++) {
    const response = await request(url, { signal, credentials: 'omit', redirect: 'manual' });
    if (!redirectStatuses.includes(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) throw Error('源不可用 ' + response.status);
    url = publicUrl(location, url);
  }
  throw Error('源不可用');
}
export function feedCandidate(raw: string) {
  const s = raw.trim();
  const id = s.match(/(?:youtube\.com\/channel\/|^)(UC[\w-]{22})/);
  if (id) return 'https://www.youtube.com/feeds/videos.xml?channel_id=' + id[1];
  if (/^uid:\d+$/.test(s)) return 'https://rsshub.app/bilibili/user/video/' + s.slice(4);
  if (/^[@][\w.-]+$/.test(s)) return 'https://www.youtube.com/' + s;
  const repo = s.match(/^(?:https:\/\/github.com\/)?([\w.-]+\/[\w.-]+)\/?$/);
  return repo ? 'https://github.com/' + repo[1] + '/releases.atom' : s;
}
export function imports(text: string): string[] {
  if (/<opml/i.test(text)) {
    const visit = (o: any): string[] =>
      array(o).flatMap((n: any) => (n['@xmlUrl'] ? [n['@xmlUrl']] : visit(n.outline)));
    return visit(parser.parse(text)?.opml?.body?.outline);
  }
  return text
    .split(/\r?\n/)
    .map((s) => feedCandidate(s.split(',')[0].replace(/"/g, '')))
    .filter((s) => s.startsWith('https://'));
}
export function parseFeed(text: string, source: Source): Item[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error('不支持此 XML');
  const base = source.feedUrl ? publicUrl(source.feedUrl) : undefined;
  const json = text.trim().startsWith('{');
  const parsed = json ? JSON.parse(text) : parser.parse(text);
  const feed = parsed.feed || parsed.rss?.channel || parsed;
  const rows = array<any>(feed.items || feed.item || feed.entry);
  if (!rows.length) throw Error('未发现可读取的公开条目');
  return rows.slice(0, 80).flatMap((row: any) => {
    try {
      const links = array<any>(row.link);
      const href = links.find((l) => l?.['@rel'] === 'alternate') ?? links[0];
      const raw = row.url || href?.['@href'] || href || row.id;
      const link = String(raw?.['#text'] ?? raw ?? '').replace(/&amp;/g, '&');
      const url = canonicalUrl(base ? publicUrl(link, base) : publicUrl(link));
      const enclosure =
        row.enclosure?.['@url'] ??
        row.attachments?.[0]?.url ??
        links.find((l) => l?.['@rel'] === 'enclosure')?.['@href'];
      const audio = parseStrictPublicHttpsUrl(enclosure)?.href;
      const thumbnail = row['media:group']?.['media:thumbnail'] ?? row['media:thumbnail'];
      const thumbnailUrl = parseStrictPublicHttpsUrl(
        array<any>(thumbnail)[0]?.['@url'] ??
          row['itunes:image']?.['@href'] ??
          row.image ??
          row.banner_image,
      )?.href;
      const duration = String(
        row['itunes:duration'] ?? row.attachments?.[0]?.duration_in_seconds ?? '',
      );
      const durationSec = /^\d{1,6}(:[0-5]?\d){0,2}$/.test(duration)
        ? duration.split(':').reduce((seconds, n) => seconds * 60 + Number(n), 0)
        : undefined;
      const rawBody =
        row.content_html ||
        row['content:encoded'] ||
        row.content ||
        row.content_text ||
        row.description ||
        row.summary;
      const body = articleText(rawBody, url);
      const time = Date.parse(row.date_published || row.pubDate || row.published || row.updated);
      const arxiv = /^https:\/\/(?:www\.)?arxiv\.org\/abs\//i.test(url);
      const pdf = arxiv ? url.replace('/abs/', '/pdf/') : /\.pdf$/.test(url) ? url : row.pdfUrl;
      const pdfUrl = parseStrictPublicHttpsUrl(pdf)?.href;
      const medium = pdfUrl
        ? 'paper'
        : /youtube\.com|bilibili\.com|\.mp4$/.test(audio || url)
          ? 'video'
          : audio
            ? 'audio'
            : 'article';
      const title = clean(row.title) || url;
      return [
        {
          id: 'feed-' + fingerprint(url),
          sourceId: source.id,
          sourceTitle: source.title,
          url,
          title,
          revision: 1,
          contentMd: body,
          medium,
          summaryText: extract(clean(rawBody).slice(0, 120000), 1),
          publishedAt: new Date(Number.isFinite(time) ? time : Date.now()).toISOString(),
          author: clean(array<any>(row.author)[0]?.name || row['dc:creator']),
          mediaUrl: audio,
          thumbnailUrl,
          durationSec,
          venue: arxiv ? 'arXiv' : undefined,
          pdfUrl,
          platform: source.platform,
        } as Item,
      ];
    } catch {
      return [];
    }
  });
}
export async function loadSource(s: Source) {
  const read = async (url: string) => {
    const r = await publicGet(url, AbortSignal.timeout(16000));
    if (!r.ok || Number(r.headers.get('content-length')) > 5000000)
      throw Error('源不可用 ' + r.status);
    const body = await r.text();
    if (body.length > 5000000) throw Error('源过大');
    return body;
  };
  let data = await read(s.feedUrl!);
  if (/<html/i.test(data.slice(0, 1000))) {
    const id = data.match(/"channelId":"(UC[\w-]{22})"/)?.[1];
    const rss = data
      .match(/<link[^>]+(?:rss|atom)\+xml[^>]*>/i)?.[0]
      .match(/href=["']([^"']+)/i)?.[1];
    if (!id && !rss) throw Error('没有发现 RSS');
    s.feedUrl = id ? feedCandidate(id) : publicUrl(rss!, s.feedUrl!);
    data = await read(s.feedUrl);
  }
  return parseFeed(data, s);
}
export function importRows(store: Store, s: Source, rows: Item[], subscribe = false) {
  store.db.withTransactionSync(() => {
    store.put('sources', { ...s, error: undefined });
    if (subscribe)
      store.enqueue('subscribeSource', { sourceId: s.id, url: s.feedUrl, title: s.title });
    for (const row of rows) {
      const old = store.get(row.id) ?? store.by('url', canonicalUrl(row.url));
      if (old?.remoteId) continue;
      store.putItem(
        old
          ? {
              ...old,
              ...row,
              id: old.id,
              revision: old.revision + Number(old.contentMd !== row.contentMd),
            }
          : row,
      );
    }
  });
}
