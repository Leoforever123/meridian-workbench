import crypto from 'node:crypto';
import { z } from 'zod';
import type { LedgerWorkerClient } from '../core/ledger-client.js';
import type { SessionSyncReport } from '../shared/types.js';
import type { MediaViewsManager } from './media-views.js';
import { isAllowedMediaUrl, isGoogleAuthFlowUrl } from './security-policy.js';

const MAX_SESSION_JSON_BYTES = 1024 * 1024;
const MAX_SESSION_HTML_BYTES = 3 * 1024 * 1024;
const SESSION_FETCH_TIMEOUT_MS = 12_000;
const SESSION_DOM_TIMEOUT_MS = 12_000;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBoundedDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface SessionFetchLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  cookies?: {
    get(filter: { url: string }): Promise<Array<{ name: string; value: string }>>;
  };
}

/**
 * Bounded session fetcher enforcing explicit request deadline (`AbortController`) and streaming byte limit (`P1-13`).
 */
export async function fetchSessionBoundedText(
  mediaSession: SessionFetchLike,
  targetUrl: string,
  options: {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    redirect?: 'error' | 'follow' | 'manual';
    timeoutMs?: number;
    maxBytes?: number;
  } = {}
): Promise<{ status: number; ok: boolean; headers: Headers; text: string }> {
  const timeoutMs = options.timeoutMs ?? SESSION_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_SESSION_JSON_BYTES;
  const deadlineAt = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadlineAt - Date.now());
  const aborter = new AbortController();
  const timer = setTimeout(() => aborter.abort(), timeoutMs);
  let readerRef: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const res = await withBoundedDeadline(
      mediaSession.fetch(targetUrl, {
        method: options.method ?? 'GET',
        credentials: 'include',
        redirect: options.redirect ?? 'error',
        headers: options.headers,
        body: options.body,
        signal: aborter.signal,
      }),
      remainingMs(),
      `会话网络请求 (${new URL(targetUrl).hostname})`
    );

    if (res.status >= 300 && res.status < 400) {
      return { status: res.status, ok: false, headers: res.headers, text: '' };
    }

    const contentLength = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`响应体积超出安全上限 (${contentLength} > ${maxBytes} bytes)`);
    }

    if (!res.body) {
      const fallbackText = await withBoundedDeadline(res.text(), remainingMs(), '读取响应正文');
      if (Buffer.byteLength(fallbackText, 'utf8') > maxBytes) {
        throw new Error(`响应体积超出安全上限 (>${maxBytes} bytes)`);
      }
      return { status: res.status, ok: res.ok, headers: res.headers, text: fallbackText };
    }

    readerRef = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await withBoundedDeadline(
        readerRef.read(),
        remainingMs(),
        `读取会话响应流 (${new URL(targetUrl).hostname})`
      );
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          // Never await a hanging stream `.cancel()` past the safety deadline (`P1-13`)
          const doomedReader = readerRef;
          readerRef = null;
          aborter.abort();
          void Promise.race([doomedReader.cancel(), sleepMs(50)]).catch(() => undefined);
          throw new Error(`响应流超出安全字节上限 (>${maxBytes} bytes)`);
        }
        chunks.push(value);
      }
    }

    const combined = Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
    );
    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      text: combined.toString('utf8'),
    };
  } catch (err) {
    aborter.abort();
    if (readerRef) {
      void readerRef.cancel().catch(() => undefined);
    }
    if (err instanceof Error && err.message.includes('超时')) {
      throw err;
    }
    if (aborter.signal.aborted && Date.now() >= deadlineAt) {
      throw new Error(`会话网络请求超时 (${timeoutMs}ms): ${new URL(targetUrl).hostname}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Status-first Bilibili envelope schema allowing `data: null` on rate-limit / error payloads (`P1-12`)
const BiliEnvelopeSchema = z.object({
  code: z.number(),
  message: z.string().nullable().optional(),
  data: z.unknown().nullable().optional(),
});

const BiliNavDataSchema = z
  .object({
    isLogin: z.boolean().nullable().optional(),
    mid: z.union([z.number(), z.string()]).nullable().optional(),
    uname: z.string().nullable().optional(),
  })
  .nullable()
  .optional();

const BiliFollowingsDataSchema = z
  .object({
    total: z.number().nullable().optional(),
    list: z
      .array(
        z.object({
          mid: z.union([z.number(), z.string()]),
          uname: z.string(),
        })
      )
      .nullable()
      .optional(),
  })
  .nullable()
  .optional();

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
        showId: z.string().regex(/^[A-Za-z0-9]{12,40}$/),
        title: z.string().min(1).max(240),
        publisher: z.string().max(240),
      })
      .strict()
  )
  .max(300);

function extractBalancedJsonObject(
  source: string,
  openBraceIndex: number,
  maxLen = 512_000
): string | null {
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

export interface ParsedYouTubeSubscriptionsPayload {
  signedOut: boolean;
  entries: Array<{ channelId: string; title: string }>;
  continuationTokens: string[];
  innertubeApiKey: string | null;
  innertubeClientVersion: string | null;
}

const POSITIVE_YT_SUBSCRIPTIONS_HEADING_RE =
  /^(all\s+subscriptions|subscriptions|channels|subscribed|your\s+subscriptions|全部订阅|订阅频道|已订阅|所有订阅)$/i;

function extractYouTubeHeadingText(titleOrHeader: unknown): string {
  if (!titleOrHeader) return '';
  if (typeof titleOrHeader === 'string') return titleOrHeader.trim();
  if (typeof titleOrHeader !== 'object') return '';
  const obj = titleOrHeader as {
    simpleText?: unknown;
    runs?: Array<{ text?: unknown }>;
    shelfHeaderRenderer?: { title?: unknown };
    itemSectionHeaderRenderer?: { title?: unknown };
  };
  if (typeof obj.simpleText === 'string') return obj.simpleText.trim();
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((r) => (typeof r?.text === 'string' ? r.text : ''))
      .join('')
      .trim();
  }
  if (obj.shelfHeaderRenderer?.title) {
    return extractYouTubeHeadingText(obj.shelfHeaderRenderer.title);
  }
  if (obj.itemSectionHeaderRenderer?.title) {
    return extractYouTubeHeadingText(obj.itemSectionHeaderRenderer.title);
  }
  return '';
}

function collectChannelsAndContinuationsFromRendererTree(
  node: unknown,
  seen: Map<string, string>,
  continuations: Set<string>,
  depth = 0
): void {
  if (depth > 32 || !node || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      collectChannelsAndContinuationsFromRendererTree(child, seen, continuations, depth + 1);
      if (seen.size >= 500) break;
    }
    return;
  }

  const record = node as Record<string, unknown>;
  // Never descend into left-rail guide recommendations, watch sidebars, unselected tabs, or non-subscription shelves (`P1-10`)
  for (const [key, value] of Object.entries(record)) {
    if (
      key === 'guideRenderer' ||
      key === 'miniGuideRenderer' ||
      key === 'topbar' ||
      key === 'masthead' ||
      key === 'compactPromotedItemRenderer' ||
      key === 'secondaryResults' ||
      key === 'twoColumnWatchNextResults' ||
      key === 'watchNextSecondaryResultsRenderer' ||
      key === 'reelShelfRenderer' ||
      key === 'horizontalCardListRenderer'
    ) {
      continue;
    }

    if (key === 'tabRenderer' && value && typeof value === 'object') {
      const tabObj = value as {
        selected?: unknown;
        endpoint?: { browseEndpoint?: { browseId?: unknown } };
      };
      if (tabObj.selected !== true) {
        continue;
      }
      const browseId = tabObj.endpoint?.browseEndpoint?.browseId;
      if (browseId !== 'FEchannels') {
        continue;
      }
    }

    if (
      (key === 'shelfRenderer' ||
        key === 'richShelfRenderer' ||
        key === 'itemSectionRenderer') &&
      value &&
      typeof value === 'object'
    ) {
      const valObj = value as { title?: unknown; header?: unknown };
      const heading =
        extractYouTubeHeadingText(valObj.title) || extractYouTubeHeadingText(valObj.header);
      // Allow ONLY untitled main subscription lists or explicitly titled subscription shelves;
      // reject ALL titled promotional shelves (e.g. "You might enjoy", "Channels for you", etc.) (`P1-10`)
      if (heading.length > 0 && !POSITIVE_YT_SUBSCRIPTIONS_HEADING_RE.test(heading)) {
        continue;
      }
    }

    if (
      (key === 'channelRenderer' ||
        key === 'gridChannelRenderer' ||
        key === 'channelListItemRenderer') &&
      value &&
      typeof value === 'object'
    ) {
      const ch = value as {
        channelId?: unknown;
        title?: { simpleText?: unknown; runs?: Array<{ text?: unknown }> };
        subscriptionButton?: { subscribed?: unknown };
        subscribeButton?: {
          subscribeButtonRenderer?: { subscribed?: unknown };
          subscribed?: unknown;
        };
      };
      // Reject any renderer explicitly marked unsubscribed (`P1-10`)
      if (
        ch.subscriptionButton?.subscribed === false ||
        ch.subscribeButton?.subscribed === false ||
        ch.subscribeButton?.subscribeButtonRenderer?.subscribed === false
      ) {
        continue;
      }
      const cid = typeof ch.channelId === 'string' ? ch.channelId.trim() : '';
      if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(cid) && !seen.has(cid) && seen.size < 500) {
        const simple = typeof ch.title?.simpleText === 'string' ? ch.title.simpleText : '';
        const runs = Array.isArray(ch.title?.runs)
          ? ch.title!.runs.map((r) => (typeof r?.text === 'string' ? r.text : '')).join('')
          : '';
        const cleanTitle = (simple || runs || cid).trim().slice(0, 200);
        seen.set(cid, cleanTitle || cid);
      }
      continue;
    }

    if (key === 'continuationCommand' && value && typeof value === 'object') {
      const tok = (value as { token?: unknown }).token;
      if (typeof tok === 'string' && tok.trim().length > 0 && continuations.size < 16) {
        continuations.add(tok.trim());
      }
      continue;
    }

    collectChannelsAndContinuationsFromRendererTree(value, seen, continuations, depth + 1);
  }
}

export function extractYouTubeChannelsFromBrowseJson(
  payload: unknown
): {
  entries: Array<{ channelId: string; title: string }>;
  continuationTokens: string[];
} {
  const seen = new Map<string, string>();
  const continuations = new Set<string>();

  if (payload && typeof payload === 'object') {
    const root = payload as Record<string, unknown>;
    const headerObj =
      root.header && typeof root.header === 'object'
        ? (root.header as Record<string, unknown>)
        : undefined;
    const metadataObj =
      root.metadata && typeof root.metadata === 'object'
        ? (root.metadata as Record<string, unknown>)
        : undefined;
    // Never harvest a single channel profile page as the user's subscriptions list (`P1-10`)
    const c4Header = headerObj?.c4TabbedHeaderRenderer as { channelId?: unknown } | undefined;
    const channelMeta = metadataObj?.channelMetadataRenderer as
      | { externalId?: unknown }
      | undefined;
    if (
      (typeof c4Header?.channelId === 'string' && c4Header.channelId.startsWith('UC')) ||
      headerObj?.pageHeaderRenderer !== undefined ||
      (typeof channelMeta?.externalId === 'string' && channelMeta.externalId.startsWith('UC'))
    ) {
      return { entries: [], continuationTokens: [] };
    }

    const contentsObj =
      root.contents && typeof root.contents === 'object'
        ? (root.contents as Record<string, unknown>)
        : undefined;
    const browseRenderer = contentsObj?.twoColumnBrowseResultsRenderer as
      | { tabs?: Array<Record<string, unknown>> }
      | undefined;

    if (browseRenderer && Array.isArray(browseRenderer.tabs)) {
      // Require affirmative `selected: true` AND `browseId === 'FEchannels'` ownership (`P1-10`)
      const eligibleTabs = browseRenderer.tabs.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const tr = entry.tabRenderer as Record<string, unknown> | undefined;
        if (!tr || typeof tr !== 'object') return false;
        if (tr.selected !== true) return false;
        const browseId = (
          tr.endpoint as { browseEndpoint?: { browseId?: unknown } } | undefined
        )?.browseEndpoint?.browseId;
        return browseId === 'FEchannels';
      });
      for (const tab of eligibleTabs) {
        collectChannelsAndContinuationsFromRendererTree(tab, seen, continuations, 0);
      }
    } else {
      // Strictly accept continuation payloads ONLY; never harvest unscoped pages (`P1-10`)
      const continuationRoot =
        root.onResponseReceivedActions ??
        root.onResponseReceivedEndpoints ??
        root.continuationContents;
      if (continuationRoot) {
        collectChannelsAndContinuationsFromRendererTree(
          continuationRoot,
          seen,
          continuations,
          0
        );
      }
    }
  }

  return {
    entries: [...seen.entries()].map(([channelId, title]) => ({ channelId, title })),
    continuationTokens: [...continuations],
  };
}

/**
 * Positively verifies YouTube signed-in state and scopes extraction strictly to the browse results tree,
 * rejecting signed-out pages even when suggested channels appear elsewhere in the HTML (`P1-09`, `P1-10`).
 */
export function extractYouTubeChannelsFromHtml(html: string): ParsedYouTubeSubscriptionsPayload {
  const explicitLoggedOut = /"LOGGED_IN"\s*:\s*false\b/.test(html);
  const explicitLoggedIn = /"LOGGED_IN"\s*:\s*true\b/.test(html);
  const hasSignInGate =
    /"signInEndpoint"\s*:|accounts\.google\.com\/ServiceLogin|"iconType"\s*:\s*"ACCOUNT_BOX"/i.test(
      html
    );

  // Require positive authentication evidence (`"LOGGED_IN": true`) before accepting any parsed channel (`P1-10`)
  if (explicitLoggedOut || !explicitLoggedIn || (hasSignInGate && !explicitLoggedIn)) {
    return {
      signedOut: true,
      entries: [],
      continuationTokens: [],
      innertubeApiKey: null,
      innertubeClientVersion: null,
    };
  }

  const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([A-Za-z0-9_-]{20,80})"/);
  const clientVerMatch = html.match(
    /"INNERTUBE_CLIENT_VERSION"\s*:\s*"([0-9A-Za-z._-]{4,40})"/
  );

  // Extract `ytInitialData` JSON object in O(n). Never fall back to unscoped HTML regex scraping (`P1-10`).
  const initMarker = html.match(/(?:var\s+ytInitialData|window\["ytInitialData"\])\s*=\s*\{/);
  if (initMarker && initMarker.index !== undefined) {
    const braceIdx = initMarker.index + initMarker[0].length - 1;
    const rawInitJson = extractBalancedJsonObject(html, braceIdx, 2_500_000);
    if (rawInitJson) {
      try {
        const parsedInit = JSON.parse(rawInitJson) as Record<string, unknown>;
        const res = extractYouTubeChannelsFromBrowseJson(parsedInit);
        return {
          signedOut: false,
          entries: res.entries,
          continuationTokens: res.continuationTokens,
          innertubeApiKey: apiKeyMatch?.[1] ?? null,
          innertubeClientVersion: clientVerMatch?.[1] ?? null,
        };
      } catch {
        // Malformed ytInitialData: return empty entries rather than unscoped scraping
      }
    }
  }

  return {
    signedOut: !/ytInitialData/.test(html),
    entries: [],
    continuationTokens: [],
    innertubeApiKey: apiKeyMatch?.[1] ?? null,
    innertubeClientVersion: clientVerMatch?.[1] ?? null,
  };
}

function buildYouTubeSapisidHash(sapisidValue: string, origin = 'https://www.youtube.com'): string {
  const ts = Math.floor(Date.now() / 1000);
  const digest = crypto
    .createHash('sha1')
    .update(`${ts} ${sapisidValue} ${origin}`)
    .digest('hex');
  return `SAPISIDHASH ${ts}_${digest}`;
}

// Static, zero-interpolation reader script executed strictly on `https://open.spotify.com/collection/podcasts` (`P1-11`)
export const STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS = `
(async () => {
  if (location.origin !== 'https://open.spotify.com' || !/^\\/collection\\/podcasts\\/?$/.test(location.pathname)) {
    return { signedOut: false, invalidDocument: true, entries: [] };
  }
  const loginLink = document.querySelector('a[href*="accounts.spotify.com"], button[data-testid="login-button"]');
  if (loginLink) {
    return { signedOut: true, invalidDocument: false, entries: [] };
  }
  const POSITIVE_SAVED_LIBRARY_RE =
    /^(your\\s+(shows|podcasts|library|episodes)|podcasts|shows|saved\\s+(shows|podcasts)|library|你的播客|你的节目|播客|已收藏|我的播客|收藏的播客)$/i;
  const POSITIVE_LIBRARY_TESTIDS = new Set([
    'podcasts-grid',
    'shows-grid',
    'library-grid',
    'collection-podcasts-grid',
    'rootlist',
  ]);
  const NEGATIVE_RECOMMEND_RE =
    /recommend|featured|popular|trending|suggested|discover|browse|now-playing|also\\s+like|might\\s+(also\\s+)?like|you\\s+might\\s+enjoy|made\\s+for\\s+you|similar|more\\s+like|editors?\\s*'?\\s*picks?|fresh\\s+finds|推荐|热门|为你|猜你喜欢|你可能也喜欢|相似|精选/i;

  const findDirectContainerHeadingText = (containerEl) => {
    if (!containerEl || !containerEl.children) return '';
    for (const child of Array.from(containerEl.children)) {
      const tag = child.tagName;
      if (tag === 'H1' || tag === 'H2' || tag === 'H3') {
        return (child.textContent || '').trim();
      }
      if (tag === 'HEADER' || (tag === 'DIV' && !child.querySelector('a[href*="/show/"]'))) {
        const h = child.querySelector && child.querySelector('h1, h2, h3');
        if (h) return (h.textContent || '').trim();
      }
    }
    return '';
  };

  const isUnrelatedRecommendationNode = (node) => {
    let cur = node;
    while (cur && cur !== document.body && cur.tagName !== 'MAIN') {
      const tid = (cur.getAttribute && (cur.getAttribute('data-testid') || '')) || '';
      const aria = (cur.getAttribute && (cur.getAttribute('aria-label') || '')) || '';
      if (NEGATIVE_RECOMMEND_RE.test(tid + ' ' + aria)) {
        return true;
      }
      if (cur.tagName === 'ASIDE' || cur.tagName === 'NAV' || cur.tagName === 'FOOTER') {
        return true;
      }
      if (cur.tagName === 'SECTION' || cur.tagName === 'DIV' || cur.tagName === 'ARTICLE') {
        const hText = findDirectContainerHeadingText(cur);
        if (hText && NEGATIVE_RECOMMEND_RE.test(hText)) {
          return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const isPositivelyIdentifiedSavedLibraryContainer = (el) => {
    let cur = el;
    // Establish positive ownership strictly on the container or its enclosing non-MAIN wrapper;
    // NEVER allow a page-wide main > h1 heading to bless unidentified sibling grids (P1-11).
    while (cur && cur !== document.body && cur.tagName !== 'MAIN') {
      const tid = ((cur.getAttribute && (cur.getAttribute('data-testid') || '')) || '').trim().toLowerCase();
      const aria = ((cur.getAttribute && (cur.getAttribute('aria-label') || '')) || '').trim();
      if (
        POSITIVE_LIBRARY_TESTIDS.has(tid) ||
        (aria && POSITIVE_SAVED_LIBRARY_RE.test(aria) && !NEGATIVE_RECOMMEND_RE.test(aria))
      ) {
        return true;
      }
      if (cur.tagName === 'SECTION' || cur.tagName === 'DIV' || cur.tagName === 'ARTICLE') {
        const hText = findDirectContainerHeadingText(cur);
        if (hText) {
          return POSITIVE_SAVED_LIBRARY_RE.test(hText) && !NEGATIVE_RECOMMEND_RE.test(hText);
        }
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const collectionContainers = Array.from(
    document.querySelectorAll(
      'main [data-testid="grid-container"], main [data-testid="rootlist"], main [role="grid"], main [data-testid="infinite-scroll-list"], main [data-testid="podcasts-grid"], main [data-testid="shows-grid"], main [data-testid="library-grid"], main [data-testid="collection-podcasts-grid"]'
    )
  ).filter(
    (el) => !isUnrelatedRecommendationNode(el) && isPositivelyIdentifiedSavedLibraryContainer(el)
  );
  if (collectionContainers.length === 0) {
    return { signedOut: false, invalidDocument: true, entries: [] };
  }
  const collected = new Map();
  const collectNow = () => {
    for (const root of collectionContainers) {
      const showAnchors = Array.from(root.querySelectorAll('a[href*="/show/"]'));
      for (const anchor of showAnchors) {
        if (isUnrelatedRecommendationNode(anchor)) {
          continue;
        }
        const href = anchor.getAttribute('href') || '';
        const idMatch = href.match(/\\/show\\/([A-Za-z0-9]{12,40})(?:[/?#]|$)/);
        if (!idMatch) continue;
        const showId = idMatch[1];
        const card = anchor.closest('[data-encore-id="card"], [role="row"], [role="gridcell"], li, article') || anchor.parentElement;
        const rawTitle = (anchor.textContent || '').trim();
        const subtitleNode = card ? card.querySelector('p:nth-of-type(2), span[data-encore-id="text"]:nth-of-type(2), [data-testid*="subtitle"]') : null;
        const publisher = subtitleNode ? (subtitleNode.textContent || '').trim() : '';
        if (rawTitle && rawTitle.length <= 240 && !collected.has(showId)) {
          collected.set(showId, {
            showId,
            title: rawTitle,
            publisher: publisher !== rawTitle ? publisher.slice(0, 240) : '',
          });
        }
        if (collected.size >= 250) break;
      }
    }
  };
  collectNow();
  const scroller =
    document.querySelector('[data-overlayscrollbars-viewport]') ||
    collectionContainers[0].closest('[style*="overflow"]') ||
    document.scrollingElement;
  for (let step = 0; step < 8; step++) {
    if (!scroller || collected.size >= 250) break;
    const prevTop = scroller.scrollTop;
    scroller.scrollTop = prevTop + 720;
    await new Promise((r) => setTimeout(r, 180));
    collectNow();
    if (scroller.scrollTop === prevTop) break;
  }
  return { signedOut: false, invalidDocument: false, entries: Array.from(collected.values()) };
})();
`;

const STATIC_YOUTUBE_CHANNELS_DOM_READER_JS = `
(async () => {
  if (location.origin !== 'https://www.youtube.com' || !location.pathname.startsWith('/feed/channels')) {
    return { signedOut: true, entries: [] };
  }
  if (document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')) {
    return { signedOut: true, entries: [] };
  }
  const hasPositiveLogin = Boolean(
    (window.ytcfg && typeof window.ytcfg.get === 'function' && window.ytcfg.get('LOGGED_IN') === true) ||
    /"LOGGED_IN"\\s*:\\s*true\\b/.test(document.documentElement ? document.documentElement.innerHTML : '')
  );
  if (!hasPositiveLogin) {
    return { signedOut: true, entries: [] };
  }
  const mainContainer = document.querySelector('ytd-browse[page-subtype="channels"], ytd-two-column-browse-results-renderer[page-subtype="channels"]');
  if (!mainContainer) {
    return { signedOut: false, entries: [] };
  }
  const found = new Map();
  const POSITIVE_SUBS_HEADING_RE = /^(all\\s+subscriptions|subscriptions|channels|subscribed|your\\s+subscriptions|全部订阅|订阅频道|已订阅|所有订阅)$/i;
  const harvest = () => {
    const renderers = Array.from(mainContainer.querySelectorAll('ytd-channel-renderer, ytd-grid-channel-renderer'));
    for (const node of renderers) {
      if (node.closest && node.closest('ytd-guide-renderer, ytd-mini-guide-renderer, [hidden], [aria-hidden="true"]')) {
        continue;
      }
      const shelf = node.closest ? node.closest('ytd-shelf-renderer, ytd-rich-shelf-renderer, ytd-item-section-renderer') : null;
      if (shelf) {
        const shelfHeading = shelf.querySelector('#title, h2, [id="title-text"]');
        const headingText = shelfHeading ? (shelfHeading.textContent || '').trim() : '';
        if (headingText && !POSITIVE_SUBS_HEADING_RE.test(headingText)) {
          continue;
        }
      }
      const link = node.querySelector && node.querySelector('a[href*="/channel/UC"]');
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

async function tryOpenForegroundLoginStage(
  mediaViews: Pick<MediaViewsManager, 'safeLoadMediaURL'>,
  loginUrl: string,
  label: string
): Promise<{ opened: boolean; failureKind: 'unauthenticated' | 'blocked'; errorNote?: string }> {
  try {
    const snap = await withBoundedDeadline(
      mediaViews.safeLoadMediaURL(loginUrl, {
        timeoutMs: SESSION_DOM_TIMEOUT_MS,
      }),
      SESSION_DOM_TIMEOUT_MS + 500,
      label
    );
    const committed =
      snap?.committed !== undefined
        ? snap.committed === true
        : snap?.activeTarget === 'media' || snap?.activeTarget === undefined;
    if (!committed) {
      // Superseded by a newer user stage navigation (`P1-06`)
      return { opened: false, failureKind: 'unauthenticated' };
    }
    return { opened: true, failureKind: 'unauthenticated' };
  } catch (err) {
    return {
      opened: false,
      failureKind: 'blocked',
      errorNote: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function syncBilibiliFollowings(
  mediaViews: Pick<MediaViewsManager, 'mediaSession' | 'safeLoadMediaURL'>,
  ledger: Pick<LedgerWorkerClient, 'call'>
): Promise<SessionSyncReport> {
  const navRes = await fetchSessionBoundedText(
    mediaViews.mediaSession,
    'https://api.bilibili.com/x/web-interface/nav',
    {
      method: 'GET',
      redirect: 'error',
      maxBytes: MAX_SESSION_JSON_BYTES,
      headers: {
        Accept: 'application/json',
        Referer: 'https://www.bilibili.com/',
      },
    }
  );

  if (!navRes.ok) {
    throw new Error(`Bilibili 登录态检查返回 HTTP ${navRes.status}`);
  }

  let navRaw: unknown;
  try {
    navRaw = JSON.parse(navRes.text);
  } catch {
    throw new Error('Bilibili 登录态检查返回了非 JSON 响应（可能受网络代理或风控页拦截）');
  }

  const navEnv = BiliEnvelopeSchema.parse(navRaw);
  // Classify rate-limit / risk-control / server status codes BEFORE deciding login state (`P1-12`)
  if (navEnv.code !== 0 && navEnv.code !== -101) {
    throw new Error(
      `Bilibili 登录态接口返回风控或服务异常 (code=${navEnv.code}${
        navEnv.message ? `: ${navEnv.message}` : ''
      })`
    );
  }

  const navData = BiliNavDataSchema.parse(navEnv.data);
  const midStr =
    navData?.mid !== undefined && navData?.mid !== null ? String(navData.mid).trim() : '';

  if (navEnv.code === -101 || navData?.isLogin !== true || !/^\d+$/.test(midStr)) {
    const loginAttempt = await tryOpenForegroundLoginStage(
      mediaViews,
      'https://passport.bilibili.com/login',
      '打开 Bilibili 登录视图'
    );
    return {
      platform: 'bilibili',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`打开 B 站登录页失败 (${loginAttempt.errorNote})，请检查网络连接后重试。`]
        : [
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
    try {
      const followUrl = `https://api.bilibili.com/x/relation/followings?vmid=${encodeURIComponent(
        midStr
      )}&pn=${pn}&ps=50`;
      const pageRes = await fetchSessionBoundedText(mediaViews.mediaSession, followUrl, {
        method: 'GET',
        redirect: 'error',
        maxBytes: MAX_SESSION_JSON_BYTES,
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
        warnings.push(`B 站关注接口第 ${pn} 页返回 HTTP ${pageRes.status}，已保留前 ${entries.length} 位关注。`);
        break;
      }

      const pageEnv = BiliEnvelopeSchema.parse(JSON.parse(pageRes.text));
      // Handle provider error codes BEFORE validating `data` payload (`P1-12`)
      if (pageEnv.code === -352 || pageEnv.code === -412) {
        warnings.push(
          `B 站风控校验拦截了第 ${pn} 页分页请求 (code=${pageEnv.code})，已导入前 ${entries.length} 位关注 UP 主。`
        );
        break;
      }
      if (pageEnv.code !== 0) {
        warnings.push(
          `B 站关注列表返回 code=${pageEnv.code} (${pageEnv.message ?? '权限或隐私限制'})。`
        );
        break;
      }

      const pageData = BiliFollowingsDataSchema.parse(pageEnv.data);
      const list = pageData?.list ?? [];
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
    } catch (pageErr) {
      warnings.push(
        `B 站第 ${pn} 页解析中断 (${pageErr instanceof Error ? pageErr.message : String(pageErr)})，已保留前 ${entries.length} 位 UP 主。`
      );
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

export async function syncYouTubeSubscriptions(
  mediaViews: Pick<MediaViewsManager, 'mediaSession' | 'mediaView' | 'safeLoadMediaURL'>,
  ledger: Pick<LedgerWorkerClient, 'call'>
): Promise<SessionSyncReport> {
  const feedChannelsUrl = 'https://www.youtube.com/feed/channels';
  const htmlRes = await fetchSessionBoundedText(mediaViews.mediaSession, feedChannelsUrl, {
    method: 'GET',
    redirect: 'manual',
    maxBytes: MAX_SESSION_HTML_BYTES,
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });

  if (htmlRes.status >= 300 && htmlRes.status < 400) {
    const loc = htmlRes.headers.get('location') ?? '';
    const allowGoogleAuth = isGoogleAuthFlowUrl(loc);
    const targetAuthUrl =
      loc && isAllowedMediaUrl(loc, { allowGoogleAuth }) ? loc : feedChannelsUrl;
    await withBoundedDeadline(
      mediaViews.safeLoadMediaURL(
        targetAuthUrl,
        targetAuthUrl === loc
          ? { allowGoogleAuth, timeoutMs: SESSION_DOM_TIMEOUT_MS }
          : { timeoutMs: SESSION_DOM_TIMEOUT_MS }
      ),
      SESSION_DOM_TIMEOUT_MS + 500,
      '打开 YouTube 登录重定向视图'
    );
    return {
      platform: 'youtube',
      authenticated: false,
      loginStageOpened: true,
      failureKind: 'unauthenticated',
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        '尚未在媒体视图登录 YouTube。已打开登录入口；若 Google 账号限制内嵌浏览器登录，可直接使用「导入 OPML / YouTube Takeout CSV」或粘贴频道 @Handle 一键接入。',
      ],
    };
  }

  // Distinguish HTTP 5xx / 429 provider errors from signed-out responses (`P1-10`)
  if (htmlRes.status >= 400 && htmlRes.status !== 401 && htmlRes.status !== 403) {
    throw new Error(`YouTube 订阅页请求异常 (HTTP ${htmlRes.status})，请稍后重试或使用 OPML/Takeout 导入`);
  }
  if (htmlRes.status === 401 || htmlRes.status === 403) {
    await withBoundedDeadline(
      mediaViews.safeLoadMediaURL(feedChannelsUrl, { timeoutMs: SESSION_DOM_TIMEOUT_MS }),
      SESSION_DOM_TIMEOUT_MS + 500,
      '打开 YouTube 未授权登录视图'
    );
    return {
      platform: 'youtube',
      authenticated: false,
      loginStageOpened: true,
      failureKind: 'unauthenticated',
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: ['YouTube 会话未授权 (HTTP 401/403)，请在右侧媒体视图登录或导入 Takeout CSV。'],
    };
  }

  let parsed = extractYouTubeChannelsFromHtml(htmlRes.text);
  const warnings: string[] = [];

  if (!parsed.signedOut && parsed.entries.length === 0) {
    const inspectDom = async (wc: {
      getURL(): string;
      executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
    }) => {
      await sleepMs(600);
      const activeUrl = wc.getURL();
      if (
        isAllowedMediaUrl(activeUrl) &&
        new URL(activeUrl).origin === 'https://www.youtube.com' &&
        new URL(activeUrl).pathname.startsWith('/feed/channels')
      ) {
        const domRes = (await withBoundedDeadline(
          wc.executeJavaScript(STATIC_YOUTUBE_CHANNELS_DOM_READER_JS, false),
          SESSION_DOM_TIMEOUT_MS,
          'YouTube 订阅 DOM 读取'
        )) as { signedOut?: boolean; entries?: unknown };
        if (domRes?.signedOut) {
          parsed = { ...parsed, signedOut: true, entries: [] };
        } else {
          const validated = ExtractedYouTubeEntrySchema.safeParse(domRes?.entries ?? []);
          if (validated.success) {
            parsed = { ...parsed, signedOut: false, entries: validated.data };
          }
        }
      }
    };

    const maybeBgViews = mediaViews as Partial<Pick<MediaViewsManager, 'withBackgroundMediaDocument'>>;
    if (typeof maybeBgViews.withBackgroundMediaDocument === 'function') {
      await withBoundedDeadline(
        maybeBgViews.withBackgroundMediaDocument(feedChannelsUrl, inspectDom),
        SESSION_DOM_TIMEOUT_MS * 2,
        'YouTube 后台订阅读取'
      );
    } else {
      await withBoundedDeadline(
        mediaViews.safeLoadMediaURL(feedChannelsUrl),
        SESSION_DOM_TIMEOUT_MS,
        '打开 YouTube 频道列表视图'
      );
      await inspectDom(mediaViews.mediaView.webContents);
    }
  }

  if (parsed.signedOut) {
    const loginAttempt = await tryOpenForegroundLoginStage(
      mediaViews,
      feedChannelsUrl,
      '打开 YouTube 登录引导视图'
    );
    return {
      platform: 'youtube',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`打开 YouTube 登录页失败 (${loginAttempt.errorNote})，也可通过 Takeout CSV 导入订阅。`]
        : [
            '尚未检测到 YouTube 登录会话。已在内嵌视图打开 YouTube；也可随时通过「导入 OPML / YouTube Takeout subscriptions.csv」批量导入全部订阅。',
          ],
    };
  }

  // Consume bounded YouTube Innertube continuation pages (`P1-09`)
  const mergedMap = new Map<string, string>();
  for (const entry of parsed.entries) {
    mergedMap.set(entry.channelId, entry.title);
  }

  const visitedTokens = new Set<string>();
  const tokenQueue = [...parsed.continuationTokens];
  let sapisidHeader: string | undefined;

  if (tokenQueue.length > 0 && mediaViews.mediaSession.cookies) {
    try {
      const cookies = await mediaViews.mediaSession.cookies.get({
        url: 'https://www.youtube.com',
      });
      const sapisid =
        cookies.find((c) => c.name === 'SAPISID')?.value ??
        cookies.find((c) => c.name === '__Secure-3PAPISID')?.value;
      if (sapisid) {
        sapisidHeader = buildYouTubeSapisidHash(sapisid);
      }
    } catch {
      // Proceed with session cookies
    }
  }

  const maxContinuations = 8;
  let pagesFollowed = 0;

  while (tokenQueue.length > 0 && pagesFollowed < maxContinuations && mergedMap.size < 500) {
    const token = tokenQueue.shift()!;
    if (visitedTokens.has(token)) continue;
    visitedTokens.add(token);
    pagesFollowed += 1;

    if (pagesFollowed > 1) {
      await sleepMs(250);
    }

    const browseUrl = parsed.innertubeApiKey
      ? `https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(
          parsed.innertubeApiKey
        )}&prettyPrint=false`
      : 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false';

    try {
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: 'https://www.youtube.com',
        Referer: feedChannelsUrl,
        'X-Origin': 'https://www.youtube.com',
      };
      if (sapisidHeader) {
        reqHeaders.Authorization = sapisidHeader;
      }

      const contRes = await fetchSessionBoundedText(mediaViews.mediaSession, browseUrl, {
        method: 'POST',
        redirect: 'error',
        maxBytes: MAX_SESSION_HTML_BYTES,
        headers: reqHeaders,
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: parsed.innertubeClientVersion ?? '2.20260101.00.00',
            },
          },
          continuation: token,
        }),
      });

      if (!contRes.ok) {
        warnings.push(
          `YouTube 订阅续页请求提前结束 (HTTP ${contRes.status})，已保留前 ${mergedMap.size} 个频道；如订阅较多可搭配 Takeout CSV 补全。`
        );
        break;
      }

      const contJson = JSON.parse(contRes.text) as unknown;
      const contExtracted = extractYouTubeChannelsFromBrowseJson(contJson);
      for (const ch of contExtracted.entries) {
        if (!mergedMap.has(ch.channelId) && mergedMap.size < 500) {
          mergedMap.set(ch.channelId, ch.title);
        }
      }
      for (const nextTok of contExtracted.continuationTokens) {
        if (!visitedTokens.has(nextTok) && tokenQueue.length < 16) {
          tokenQueue.push(nextTok);
        }
      }
    } catch (contErr) {
      warnings.push(
        `YouTube 续页加载中断 (${contErr instanceof Error ? contErr.message : String(contErr)})，已导入前 ${mergedMap.size} 个频道。`
      );
      break;
    }
  }

  if (tokenQueue.length > 0 || mergedMap.size >= 500) {
    warnings.push(
      `已按安全上限导入前 ${mergedMap.size} 个 YouTube 频道；超出部分可通过 Takeout subscriptions.csv 导入。`
    );
  }

  const finalEntries = [...mergedMap.entries()].map(([channelId, title]) => ({
    channelId,
    title,
  }));
  const report = await ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'youtube',
    entries: finalEntries,
  });
  return {
    ...report,
    warnings: [...warnings, ...report.warnings],
  };
}

export async function syncSpotifySavedPodcasts(
  mediaViews: Pick<MediaViewsManager, 'mediaView' | 'safeLoadMediaURL'> &
    Partial<Pick<MediaViewsManager, 'withBackgroundMediaDocument'>>,
  ledger: Pick<LedgerWorkerClient, 'call'>
): Promise<SessionSyncReport> {
  const collectionUrl = 'https://open.spotify.com/collection/podcasts';

  const readCollectionFromWebContents = async (wc: {
    getURL(): string;
    executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  }): Promise<
    | { outcome: 'blocked' }
    | { outcome: 'login_redirect' }
    | { outcome: 'wrong_surface' }
    | { outcome: 'signed_out_or_invalid'; signedOut: boolean }
    | { outcome: 'ok'; entries: Array<{ showId?: string; title: string; publisher?: string }> }
  > => {
    const currentUrl = wc.getURL();
    if (!isAllowedMediaUrl(currentUrl)) {
      return { outcome: 'blocked' };
    }
    const parsedCurrent = new URL(currentUrl);
    if (parsedCurrent.hostname.toLowerCase() === 'accounts.spotify.com') {
      return { outcome: 'login_redirect' };
    }
    if (
      parsedCurrent.origin !== 'https://open.spotify.com' ||
      !/^\/collection\/podcasts\/?$/.test(parsedCurrent.pathname)
    ) {
      return { outcome: 'wrong_surface' };
    }
    const domPayload = (await withBoundedDeadline(
      wc.executeJavaScript(STATIC_SPOTIFY_PODCAST_COLLECTION_READER_JS, false),
      SESSION_DOM_TIMEOUT_MS,
      'Spotify 收藏列表读取'
    )) as { signedOut?: boolean; invalidDocument?: boolean; entries?: unknown };

    if (domPayload?.signedOut || domPayload?.invalidDocument) {
      return { outcome: 'signed_out_or_invalid', signedOut: Boolean(domPayload?.signedOut) };
    }
    const validatedEntries = ExtractedSpotifyEntrySchema.parse(domPayload?.entries ?? []);
    return { outcome: 'ok', entries: validatedEntries };
  };

  let inspectRes: Awaited<ReturnType<typeof readCollectionFromWebContents>>;
  const usedBackgroundView = typeof mediaViews.withBackgroundMediaDocument === 'function';

  if (usedBackgroundView) {
    // Use an independent hidden background WebContentsView so an open PDF or reader stage is NEVER hijacked (`P1-05`)
    inspectRes = await withBoundedDeadline(
      mediaViews.withBackgroundMediaDocument!(collectionUrl, async (bgWc) => {
        await sleepMs(1000);
        return readCollectionFromWebContents(bgWc);
      }),
      SESSION_DOM_TIMEOUT_MS * 2,
      'Spotify 后台收藏同步'
    );
  } else {
    await withBoundedDeadline(
      mediaViews.safeLoadMediaURL(collectionUrl),
      SESSION_DOM_TIMEOUT_MS,
      '打开 Spotify 收藏视图'
    );
    await sleepMs(1000);
    inspectRes = await readCollectionFromWebContents(mediaViews.mediaView.webContents);
  }

  if (inspectRes.outcome === 'blocked') {
    return {
      platform: 'spotify',
      authenticated: false,
      loginStageOpened: false,
      failureKind: 'blocked',
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: ['Spotify 页面导航受限，请重试或直接粘贴播客 RSS 链接导入。'],
    };
  }

  if (inspectRes.outcome === 'login_redirect') {
    const loginAttempt = usedBackgroundView
      ? await tryOpenForegroundLoginStage(mediaViews, collectionUrl, '打开 Spotify 登录视图')
      : { opened: true, failureKind: 'unauthenticated' as const };
    return {
      platform: 'spotify',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`Spotify 登录页导航失败 (${loginAttempt.errorNote})，原阅读舞台已为您保留，请重试或粘贴 RSS 导入。`]
        : [
            '尚未在媒体视图登录 Spotify。已在内嵌视图打开 Spotify 登录页，登录后点击「同步已登录订阅」即可自动解析播客公开 RSS。',
          ],
    };
  }

  if (inspectRes.outcome === 'wrong_surface') {
    // Do NOT clobber an unrelated foreground stage (such as an open PDF) when collection surface failed to mount (`P1-05`)
    return {
      platform: 'spotify',
      authenticated: false,
      loginStageOpened: false,
      failureKind: 'invalid_surface',
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        'Spotify 播客收藏页 (/collection/podcasts) 尚未就绪或已跳转至非收藏页面，请确认登录后重试。',
      ],
    };
  }

  if (inspectRes.outcome === 'signed_out_or_invalid') {
    if (inspectRes.signedOut) {
      const loginAttempt = usedBackgroundView
        ? await tryOpenForegroundLoginStage(mediaViews, collectionUrl, '打开 Spotify 登录引导页')
        : { opened: true, failureKind: 'unauthenticated' as const };
      return {
        platform: 'spotify',
        authenticated: false,
        loginStageOpened: loginAttempt.opened,
        failureKind: loginAttempt.failureKind,
        imported: 0,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: loginAttempt.errorNote
          ? [`Spotify 登录页导航失败 (${loginAttempt.errorNote})，原阅读舞台已为您保留，请重试或粘贴 RSS 导入。`]
          : [
              '检测到 Spotify 当前处于未登录状态。已在右侧内嵌媒体视图打开 Spotify，完成登录后再次点击同步即可解析播客公开 RSS。',
            ],
      };
    }
    // Missing/unmounted collection grid while NOT positively signed out: preserve current stage without exposing stale media (`P1-05`)
    return {
      platform: 'spotify',
      authenticated: false,
      loginStageOpened: false,
      failureKind: 'invalid_surface',
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: [
        'Spotify 播客收藏网格尚未挂载或暂无已收藏播客节目，请确认账号已收藏播客后重试，或直接通过 OPML / RSS URL 添加播客。',
      ],
    };
  }

  return ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'spotify',
    entries: inspectRes.entries,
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
