import { parseStrictPublicHttpsUrl } from './url-policy.js';

export type InlineVideo = { url: string; platform: 'youtube' | 'bilibili'; title?: string };
export type ArticleVideo = (
  | InlineVideo
  | {
      url: string;
      platform: 'vimeo' | 'loom' | 'video';
    }
) & { poster?: string };

export function youtubePoster(id: string) {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

export function articleVideo(url: string): ArticleVideo | null {
  const parsed = parseStrictPublicHttpsUrl(url);
  if (!parsed) return null;
  const { hostname, pathname, searchParams } = parsed;
  const host = hostname.replace(/^(www|m)\./, '');
  const id =
    hostname === 'youtu.be'
      ? pathname.match(/^\/([\w-]+)\/?$/)?.[1]
      : host === 'youtube.com' && pathname === '/watch'
        ? searchParams.get('v')
        : null;
  if (id && /^[\w-]{6,20}$/.test(id))
    return { url, platform: 'youtube', poster: youtubePoster(id) };
  if (host === 'bilibili.com' && /^\/video\/(BV\w+|av\d+)\/?$/.test(pathname))
    return { url, platform: 'bilibili' };
  if (host === 'vimeo.com' && /^\/[\w-]+\/?$/.test(pathname)) return { url, platform: 'vimeo' };
  if (host === 'loom.com' && /^\/share\/[\w-]+\/?$/.test(pathname))
    return { url, platform: 'loom' };
  return /\.(mp4|webm)$/i.test(pathname) ? { url, platform: 'video' } : null;
}

export function stageVideo(url?: string | null): InlineVideo | null {
  const video = url && articleVideo(url);
  return video && (video.platform === 'youtube' || video.platform === 'bilibili') ? video : null;
}

// Compare destinations so a new image in an already illustrated post counts.
function mediaLinks(markdown: string) {
  const urls = new Set<string>();
  for (const match of markdown.matchAll(/(!\[[^\]\n]*\]|\])\((https?:\/\/[^\s)]+)/g)) {
    if (match[1].startsWith('!') || articleVideo(match[2])) urls.add(match[2]);
  }
  return urls;
}

export function addsArticleMedia(incoming: string, saved: string): boolean {
  const previous = mediaLinks(saved);
  return [...mediaLinks(incoming)].some((url) => !previous.has(url));
}
