import { z } from 'zod';
import type { LedgerWorkerClient } from '../core/ledger-client.js';
import type { SessionSyncReport } from '../shared/types.js';
import type { MediaViewsManager } from './media-views.js';
import { isAllowedMediaUrl } from './security-policy.js';

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const BiliNavResponseSchema = z.object({
  code: z.number(),
  message: z.string().optional(),
  data: z
    .object({
      isLogin: z.boolean().optional(),
      mid: z.union([z.number(), z.string()]).optional(),
      uname: z.string().optional(),
    })
    .optional(),
});

const BiliFollowingsResponseSchema = z.object({
  code: z.number(),
  message: z.string().optional(),
  data: z
    .object({
      total: z.number().optional(),
      list: z
        .array(
          z.object({
            mid: z.union([z.number(), z.string()]),
            uname: z.string(),
          })
        )
        .optional(),
    })
    .optional(),
});

const ExtractedYouTubeEntrySchema = z
  .array(
    z
      .object({
        channelId: z.string().regex(/^UC[a-zA-Z0-9_-]{20,28}$/),
        title: z.string().min(1).max(200),
      })
      .strict()
  )
  .max(500);

const ExtractedSpotifyEntrySchema = z
  .array(
    z
      .object({
        title: z.string().min(1).max(240),
        publisher: z.string().max(240),
      })
      .strict()
  )
  .max(300);

function extractBalancedJsonObject(source: string, openBraceIndex: number, maxLen = 24_000): string | null {
  if (source[openBraceIndex] !== '{') {
    return null;
  }
  const limit = Math.min(source.length, openBraceIndex + maxLen);
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openBraceIndex; i < limit; i++) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBraceIndex, i + 1);
      }
    }
  }
  return null;
}

export function extractYouTubeChannelsFromHtml(
  html: string
): { signedOut: boolean; entries: Array<{ channelId: string; title: string }> } {
  const seen = new Map<string, string>();
  const markerRe = /"(?:gridChannelRenderer|channelRenderer)"\s*:\s*\{/g;
  let match: RegExpExecArray | null;

  while ((match = markerRe.exec(html)) !== null) {
    const braceStart = match.index + match[0].length - 1;
    const rawJson = extractBalancedJsonObject(html, braceStart);
    if (!rawJson) {
      continue;
    }
    try {
      const obj = JSON.parse(rawJson) as {
        channelId?: unknown;
        title?: {
          simpleText?: unknown;
          runs?: Array<{ text?: unknown }>;
        };
      };
      const channelId = typeof obj.channelId === 'string' ? obj.channelId.trim() : '';
      if (!/^UC[a-zA-Z0-9_-]{20,28}$/.test(channelId) || seen.has(channelId)) {
        continue;
      }
      const simple = typeof obj.title?.simpleText === 'string' ? obj.title.simpleText : '';
      const runsText = Array.isArray(obj.title?.runs)
        ? obj.title!.runs.map((r) => (typeof r?.text === 'string' ? r.text : '')).join('')
        : '';
      const cleanTitle = (simple || runsText || channelId).trim().slice(0, 200);
      seen.set(channelId, cleanTitle || channelId);
      if (seen.size >= 500) {
        break;
      }
    } catch {
      // skip malformed renderer block
    }
  }

  const signedOut =
    seen.size === 0 &&
    (/"SIGN_IN"|ServiceLogin|accounts\.google\.com\/ServiceLogin/i.test(html) ||
      !/ytInitialData/.test(html));

  return {
    signedOut,
    entries: [...seen.entries()].map(([channelId, title]) => ({ channelId, title })),
  };
}

// Static, zero-interpolation reader script executed strictly on `https://open.spotify.com/collection/podcasts`
const STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS = `
(async () => {
  if (location.origin !== 'https://open.spotify.com') {
    return { signedOut: true, entries: [] };
  }
  const loginLink = document.querySelector('a[href*="accounts.spotify.com"], button[data-testid="login-button"]');
  if (loginLink) {
    return { signedOut: true, entries: [] };
  }
  const collected = new Map();
  const collectNow = () => {
    const showAnchors = Array.from(document.querySelectorAll('a[href*="/show/"]'));
    for (const anchor of showAnchors) {
      const card = anchor.closest('[data-encore-id="card"], [role="row"], li, article') || anchor.parentElement;
      const rawTitle = (anchor.textContent || '').trim();
      const subtitleNode = card ? card.querySelector('p:nth-of-type(2), span[data-encore-id="text"]:nth-of-type(2), [data-testid*="subtitle"]') : null;
      const publisher = subtitleNode ? (subtitleNode.textContent || '').trim() : '';
      if (rawTitle && rawTitle.length <= 240 && !collected.has(rawTitle.toLowerCase())) {
        collected.set(rawTitle.toLowerCase(), {
          title: rawTitle,
          publisher: publisher !== rawTitle ? publisher.slice(0, 240) : '',
        });
      }
      if (collected.size >= 250) break;
    }
  };
  collectNow();
  const scroller =
    document.querySelector('[data-overlayscrollbars-viewport]') ||
    document.querySelector('main [style*="overflow"]') ||
    document.scrollingElement;
  for (let step = 0; step < 8; step++) {
    if (!scroller || collected.size >= 250) break;
    const prevTop = scroller.scrollTop;
    scroller.scrollTop = prevTop + 720;
    await new Promise((r) => setTimeout(r, 180));
    collectNow();
    if (scroller.scrollTop === prevTop) break;
  }
  return { signedOut: false, entries: Array.from(collected.values()) };
})();
`;

// Static, zero-interpolation reader script executed strictly on `https://www.youtube.com/feed/channels`
const STATIC_YOUTUBE_CHANNELS_DOM_READER_JS = `
(async () => {
  if (location.origin !== 'https://www.youtube.com') {
    return { signedOut: true, entries: [] };
  }
  if (document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')) {
    return { signedOut: true, entries: [] };
  }
  const found = new Map();
  const harvest = () => {
    const renderers = Array.from(document.querySelectorAll('ytd-channel-renderer, a[href*="/channel/UC"]'));
    for (const node of renderers) {
      const link = node.matches && node.matches('a[href*="/channel/UC"]')
        ? node
        : node.querySelector && node.querySelector('a[href*="/channel/UC"]');
      const href = link ? link.getAttribute('href') || '' : '';
      const m = href.match(/\\/channel\\/(UC[a-zA-Z0-9_-]{20,28})/);
      if (!m) continue;
      const cid = m[1];
      const titleNode = node.querySelector ? node.querySelector('#text, yt-formatted-string#text') : null;
      const title = ((titleNode && titleNode.textContent) || (link && link.textContent) || cid).trim().slice(0, 200);
      if (cid && !found.has(cid)) {
        found.set(cid, { channelId: cid, title: title || cid });
      }
      if (found.size >= 400) break;
    }
  };
  harvest();
  const scroller = document.scrollingElement || document.documentElement;
  for (let step = 0; step < 6; step++) {
    if (!scroller || found.size >= 400) break;
    const prev = scroller.scrollTop;
    scroller.scrollTop = prev + 900;
    await new Promise((r) => setTimeout(r, 200));
    harvest();
    if (scroller.scrollTop === prev) break;
  }
  return { signedOut: false, entries: Array.from(found.values()) };
})();
`;

async function syncBilibiliFollowings(
  mediaViews: MediaViewsManager,
  ledger: LedgerWorkerClient
): Promise<SessionSyncReport> {
  const navRes = await mediaViews.mediaSession.fetch(
    'https://api.bilibili.com/x/web-interface/nav',
    {
      method: 'GET',
      credentials: 'include',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Referer: 'https://www.bilibili.com/',
      },
    }
  );

  if (!navRes.ok) {
    throw new Error(`Bilibili 登录态检查返回 HTTP ${navRes.status}`);
  }
  let navPayload: unknown;
  try {
    navPayload = await navRes.json();
  } catch {
    throw new Error('Bilibili 登录态检查返回了非 JSON 响应（可能受网络代理或风控页拦截）');
  }
  const navJson = BiliNavResponseSchema.parse(navPayload);
  const midStr = navJson.data?.mid !== undefined ? String(navJson.data.mid).trim() : '';
  if (navJson.code !== 0 || navJson.data?.isLogin !== true || !/^\d+$/.test(midStr)) {
    await mediaViews.safeLoadMediaURL('https://passport.bilibili.com/login');
    return {
      platform: 'bilibili',
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        '尚未在持久化媒体会话中登录 B 站。已在工作台内嵌视图打开 B 站登录页，扫码或登录后再次点击「同步已登录订阅」即可自动抓取关注 UP 主。',
      ],
    };
  }

  const entries: Array<{ uid: string; title: string }> = [];
  const warnings: string[] = [];
  const seenUids = new Set<string>();

  for (let pn = 1; pn <= 10; pn++) {
    if (pn > 1) {
      await sleepMs(250);
    }
    const followUrl = `https://api.bilibili.com/x/relation/followings?vmid=${encodeURIComponent(
      midStr
    )}&pn=${pn}&ps=50`;
    const pageRes = await mediaViews.mediaSession.fetch(followUrl, {
      method: 'GET',
      credentials: 'include',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Referer: `https://space.bilibili.com/${midStr}/fans/follow`,
      },
    });

    if (pageRes.status === 412 || pageRes.status === 429) {
      warnings.push(
        `B 站关注列表在第 ${pn} 页触发频控 (HTTP ${pageRes.status})，已保留前 ${entries.length} 位 UP 主；其余可通过手动 UID 补充。`
      );
      break;
    }
    if (!pageRes.ok) {
      warnings.push(`B 站关注接口第 ${pn} 页返回 HTTP ${pageRes.status}，已提前结束分页。`);
      break;
    }

    const pageJson = BiliFollowingsResponseSchema.parse(await pageRes.json());
    if (pageJson.code === -352 || pageJson.code === -412) {
      warnings.push(
        `B 站风控校验拦截了第 ${pn} 页分页请求 (code=${pageJson.code})，已导入前 ${entries.length} 位关注 UP 主。`
      );
      break;
    }
    if (pageJson.code !== 0) {
      warnings.push(
        `B 站关注列表返回 code=${pageJson.code} (${pageJson.message ?? '权限或隐私限制'})。`
      );
      break;
    }

    const list = pageJson.data?.list ?? [];
    if (list.length === 0) {
      break;
    }
    for (const item of list) {
      const uid = String(item.mid).trim();
      const title = item.uname.trim();
      if (/^\d+$/.test(uid) && title && !seenUids.has(uid)) {
        seenUids.add(uid);
        entries.push({ uid, title });
      }
    }
    if (list.length < 50) {
      break;
    }
  }

  const report = await ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'bilibili',
    entries,
  });
  return {
    ...report,
    warnings: [...warnings, ...report.warnings],
  };
}

async function syncYouTubeSubscriptions(
  mediaViews: MediaViewsManager,
  ledger: LedgerWorkerClient
): Promise<SessionSyncReport> {
  const feedChannelsUrl = 'https://www.youtube.com/feed/channels';
  const htmlRes = await mediaViews.mediaSession.fetch(feedChannelsUrl, {
    method: 'GET',
    credentials: 'include',
    redirect: 'manual',
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });

  if (htmlRes.status >= 300 && htmlRes.status < 400) {
    const loc = htmlRes.headers.get('location') ?? '';
    if (loc && isAllowedMediaUrl(loc)) {
      await mediaViews.safeLoadMediaURL(loc);
    } else {
      await mediaViews.safeLoadMediaURL(feedChannelsUrl);
    }
    return {
      platform: 'youtube',
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        '尚未在媒体视图登录 YouTube。已打开登录入口；若 Google 账号限制内嵌浏览器登录，可直接使用「导入 OPML / YouTube Takeout CSV」或粘贴频道链接一键接入。',
      ],
    };
  }

  const html = await htmlRes.text();
  let parsed = extractYouTubeChannelsFromHtml(html);

  if (!parsed.signedOut && parsed.entries.length === 0) {
    // Fallback to live rendered DOM harvest on `https://www.youtube.com/feed/channels`
    await mediaViews.safeLoadMediaURL(feedChannelsUrl);
    await sleepMs(1200);
    const activeUrl = mediaViews.mediaView.webContents.getURL();
    if (isAllowedMediaUrl(activeUrl) && new URL(activeUrl).origin === 'https://www.youtube.com') {
      const domRes = (await mediaViews.mediaView.webContents.executeJavaScript(
        STATIC_YOUTUBE_CHANNELS_DOM_READER_JS,
        false
      )) as { signedOut?: boolean; entries?: unknown };
      if (domRes?.signedOut) {
        parsed = { signedOut: true, entries: [] };
      } else {
        const validated = ExtractedYouTubeEntrySchema.safeParse(domRes?.entries ?? []);
        if (validated.success) {
          parsed = { signedOut: false, entries: validated.data };
        }
      }
    }
  }

  if (parsed.signedOut) {
    await mediaViews.safeLoadMediaURL(feedChannelsUrl);
    return {
      platform: 'youtube',
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        '尚未检测到 YouTube 登录会话。已在内嵌视图打开 YouTube；也可随时通过「导入 OPML / YouTube Takeout subscriptions.csv」批量导入全部订阅。',
      ],
    };
  }

  const report = await ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'youtube',
    entries: parsed.entries,
  });
  return report;
}

async function syncSpotifySavedPodcasts(
  mediaViews: MediaViewsManager,
  ledger: LedgerWorkerClient
): Promise<SessionSyncReport> {
  const collectionUrl = 'https://open.spotify.com/collection/podcasts';
  await mediaViews.safeLoadMediaURL(collectionUrl);
  await sleepMs(1400);

  const currentUrl = mediaViews.mediaView.webContents.getURL();
  if (
    !isAllowedMediaUrl(currentUrl) ||
    new URL(currentUrl).hostname.toLowerCase() === 'accounts.spotify.com'
  ) {
    return {
      platform: 'spotify',
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        '尚未在媒体视图登录 Spotify。已在内嵌视图打开 Spotify 登录页，登录后点击「同步已登录订阅」即可自动解析播客公开 RSS。',
      ],
    };
  }

  if (new URL(currentUrl).origin !== 'https://open.spotify.com') {
    return {
      platform: 'spotify',
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: ['Spotify 播客收藏页尚未就绪，请确认已登录后重试，或直接粘贴播客 RSS 链接导入。'],
    };
  }

  const domPayload = (await mediaViews.mediaView.webContents.executeJavaScript(
    STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS,
    false
  )) as { signedOut?: boolean; entries?: unknown };

  if (domPayload?.signedOut) {
    return {
      platform: 'spotify',
      authenticated: false,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        '检测到 Spotify 当前处于未登录状态。请在右侧内嵌媒体视图完成登录后再次点击同步，或直接通过 OPML / RSS URL 添加播客。',
      ],
    };
  }

  const validatedEntries = ExtractedSpotifyEntrySchema.parse(domPayload?.entries ?? []);
  return ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'spotify',
    entries: validatedEntries,
  });
}

export async function runAuthenticatedSessionSync(
  platform: 'bilibili' | 'youtube' | 'spotify',
  mediaViews: MediaViewsManager,
  ledger: LedgerWorkerClient
): Promise<SessionSyncReport> {
  if (platform === 'bilibili') {
    return syncBilibiliFollowings(mediaViews, ledger);
  }
  if (platform === 'youtube') {
    return syncYouTubeSubscriptions(mediaViews, ledger);
  }
  return syncSpotifySavedPodcasts(mediaViews, ledger);
}
