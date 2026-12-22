import type { Provider, SessionStatus } from '../shared/ipc-contract.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { LedgerWorkerClient } from '../core/ledger-client.js';
import type {
  SessionSyncReport,
  SessionDiscoveryReport,
  SessionSelection,
  DiscoveredSubscriptionCandidate,
  SourceRecord,
} from '../shared/types.js';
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
    referrerPolicy?: RequestInit['referrerPolicy'];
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
    const headers = options.headers && { ...options.headers };
    if (headers && options.referrerPolicy !== 'unsafe-url') {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() !== 'referer') continue;
        const ref = new URL(headers[key]);
        if (ref.origin !== new URL(targetUrl).origin) headers[key] = ref.origin + '/';
      }
    }
    const res = await withBoundedDeadline(
      mediaSession.fetch(targetUrl, {
        method: options.method ?? 'GET',
        credentials: 'include',
        redirect: options.redirect ?? 'error',
        headers,
        referrerPolicy: options.referrerPolicy,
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
    wbi_img: z.object({
      img_url: z.string().optional(),
      sub_url: z.string().optional(),
    }).nullable().optional(),
  })
  .nullable()
  .optional();

const BiliFollowingsDataSchema = z.object({
  total: z.number().nullable().optional(),
  list: z.array(z.unknown()),
});
const BiliFollowingSchema = z.object({
  mid: z.union([z.number().int().positive().safe(), z.string().trim().regex(/^[1-9]\d*$/)]),
  uname: z.string().trim(),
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
  excludedChannelIds?: string[];
  overflowChannelIds?: string[];
  exclusionBudgetExhausted?: boolean;
  invalidSurface?: boolean;
  continuationTokens: string[];
  continuationTargetByToken?: Record<string, string | null>;
  innertubeApiKey: string | null;
  innertubeClientVersion: string | null;
}

const POSITIVE_YT_SUBSCRIPTIONS_HEADING_RE =
  /^(all\s+subscriptions|subscriptions|channels|subscribed|your\s+subscriptions|全部订阅|订阅频道|已订阅|所有订阅)$/i;
const NEGATIVE_YT_CONTINUATION_TARGET_RE =
  /recommend|suggest|featured|promo|related|watch|guide|sidebar|explore|trending|merch|ad|shorts/i;
const POSITIVE_YT_CONTINUATION_TARGET_RE =
  /^(?:channels?|subscriptions?|sub|fechannels|section-list|item-section|grid|rich-grid)(?:[-_:][a-z0-9_-]+)?$/i;

// Closed whitelist of recognized structural keys inside YouTube's subscriptions browse & continuation trees (`P1-10`).
// Unknown promotional renderers (`recognitionShelfRenderer`, `statementBannerRenderer`, `feedNudgeRenderer`, etc.)
// are excluded fail-closed.
const ALLOWED_YT_SUBSCRIPTION_TREE_KEYS = new Set([
  'tabRenderer',
  'content',
  'contents',
  'items',
  'continuations',
  'sectionListRenderer',
  'itemSectionRenderer',
  'shelfRenderer',
  'richShelfRenderer',
  'expandedShelfContentsRenderer',
  'gridRenderer',
  'richGridRenderer',
  'richItemRenderer',
  'verticalListRenderer',
  'continuationItemRenderer',
  'continuationEndpoint',
  'continuationCommand',
  'nextContinuationData',
  'reloadContinuationData',
]);

function extractYouTubeHeadingText(titleOrHeader: unknown, depth = 0): string {
  if (depth > 8 || !titleOrHeader) return '';
  if (typeof titleOrHeader === 'string') return titleOrHeader.trim();
  if (typeof titleOrHeader !== 'object') return '';
  const obj = titleOrHeader as {
    simpleText?: unknown;
    content?: unknown;
    text?: unknown;
    headline?: unknown;
    runs?: Array<{ text?: unknown }>;
    dynamicTextViewModel?: { text?: unknown };
    sectionHeaderViewModel?: { headline?: unknown; title?: unknown };
    shelfHeaderRenderer?: { title?: unknown };
    itemSectionHeaderRenderer?: { title?: unknown };
  };
  if (typeof obj.simpleText === 'string') return obj.simpleText.trim();
  if (typeof obj.content === 'string') return obj.content.trim();
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((r) => (typeof r?.text === 'string' ? r.text : ''))
      .join('')
      .trim();
  }
  for (const nested of [
    obj.content,
    obj.text,
    obj.headline,
    obj.dynamicTextViewModel?.text,
    obj.sectionHeaderViewModel?.headline,
    obj.sectionHeaderViewModel?.title,
    obj.shelfHeaderRenderer?.title,
    obj.itemSectionHeaderRenderer?.title,
  ]) {
    if (nested) {
      const extracted = extractYouTubeHeadingText(nested, depth + 1);
      if (extracted) return extracted;
    }
  }
  return '';
}

/**
 * Iterative graph scan checking `channelRenderer` (including top-level
 * `channelRenderer.subscribed === false` and arbitrarily deep button/viewmodel subtrees)
 * for any explicit unsubscribed indicator (`P1-10-A`).
 * Fails closed (`returns true`) if the inspection budget is exhausted before exhausting the graph.
 */
function hasAnyUnsubscribedIndicator(rootNode: unknown): boolean {
  if (!rootNode || typeof rootNode !== 'object') {
    return false;
  }
  const visited = new Set<object>();
  const stack: object[] = [rootNode as object];
  let inspected = 0;
  const MAX_INSPECTED_NODES = 25_000;

  while (stack.length > 0 && inspected < MAX_INSPECTED_NODES) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    inspected += 1;

    if (Array.isArray(current)) {
      for (const child of current) {
        if (child && typeof child === 'object' && !visited.has(child)) {
          stack.push(child);
        }
      }
      continue;
    }

    const obj = current as Record<string, unknown>;
    if (
      obj.subscribed === false ||
      obj.isSubscribed === false ||
      obj.subscribedState === false ||
      obj.subscribed === 'SUBSCRIBED_NONE' ||
      obj.subscribeState === 'UNSUBSCRIBED'
    ) {
      return true;
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object' && !visited.has(val)) {
        stack.push(val);
      }
    }
  }
  // Fail closed whenever unvisited nodes remain after exhausting inspection budget (`P1-10-A`)
  if (stack.length > 0) {
    return true;
  }
  return false;
}

function isAllowedInnerYouTubeTargetId(
  rawTarget: unknown,
  requiredTargetId: string | null
): boolean {
  if (rawTarget === undefined || rawTarget === null || rawTarget === '') {
    return true;
  }
  if (typeof rawTarget !== 'string') {
    return false;
  }
  const tid = rawTarget.trim();
  if (!tid) return true;
  if (NEGATIVE_YT_CONTINUATION_TARGET_RE.test(tid)) {
    return false;
  }
  if (requiredTargetId !== null) {
    return tid === requiredTargetId;
  }
  return POSITIVE_YT_CONTINUATION_TARGET_RE.test(tid);
}

function hasConflictingYouTubeContainerHeadings(record: Record<string, unknown>): boolean {
  const hasExplicitTitle =
    record.title !== undefined && record.title !== null && record.title !== '';
  const hasExplicitHeader =
    record.header !== undefined && record.header !== null && record.header !== '';
  if (hasExplicitTitle) {
    const titleHeading = extractYouTubeHeadingText(record.title);
    if (!titleHeading || !POSITIVE_YT_SUBSCRIPTIONS_HEADING_RE.test(titleHeading)) {
      return true;
    }
  }
  if (hasExplicitHeader) {
    const headerHeading = extractYouTubeHeadingText(record.header);
    if (!headerHeading || !POSITIVE_YT_SUBSCRIPTIONS_HEADING_RE.test(headerHeading)) {
      return true;
    }
  }
  return false;
}

function collectExcludedChannelIdsFromSubtree(
  root: unknown,
  seen: Map<string, string>,
  excluded: Set<string>,
  budgetState: { exhausted: boolean; overflowIds?: Set<string> }
): void {
  if (!root || typeof root !== 'object') return;
  const stack: unknown[] = [root];
  const visited = new Set<object>();
  let steps = 0;
  while (stack.length > 0 && steps < 50_000) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (visited.has(cur)) continue;
    visited.add(cur);
    steps += 1;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    const cid = typeof obj.channelId === 'string' ? obj.channelId.trim() : '';
    if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(cid)) {
      seen.delete(cid);
      budgetState.overflowIds?.delete(cid);
      excluded.add(cid);
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') stack.push(v);
    }
  }
  if (stack.length > 0) {
    budgetState.exhausted = true;
  }
}

function collectExplicitlyUnsubscribedChannelIdsFromRoot(
  root: unknown,
  seen: Map<string, string>,
  excluded: Set<string>,
  budgetState: { exhausted: boolean; overflowIds?: Set<string> }
): void {
  if (!root || typeof root !== 'object') return;
  const stack: unknown[] = [root];
  const visited = new Set<object>();
  let steps = 0;
  while (stack.length > 0 && steps < 50_000) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (visited.has(cur)) continue;
    visited.add(cur);
    steps += 1;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (
        (k === 'recognitionShelfRenderer' ||
          k === 'statementBannerRenderer' ||
          k === 'feedNudgeRenderer' ||
          k === 'reelShelfRenderer' ||
          k === 'horizontalCardListRenderer' ||
          k === 'compactPromotedItemRenderer' ||
          k === 'brandFeaturedSubscribeRenderer') &&
        v &&
        typeof v === 'object'
      ) {
        collectExcludedChannelIdsFromSubtree(v, seen, excluded, budgetState);
        continue;
      }
      if (
        (k === 'channelRenderer' ||
          k === 'gridChannelRenderer' ||
          k === 'channelListItemRenderer' ||
          k === 'compactChannelRenderer') &&
        v &&
        typeof v === 'object'
      ) {
        const ch = v as Record<string, unknown>;
        const cid = typeof ch.channelId === 'string' ? ch.channelId.trim() : '';
        if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(cid) && hasAnyUnsubscribedIndicator(ch)) {
          seen.delete(cid);
          budgetState.overflowIds?.delete(cid);
          excluded.add(cid);
        }
      }
      if (v && typeof v === 'object') {
        stack.push(v);
      }
    }
  }
  if (stack.length > 0) {
    budgetState.exhausted = true;
  }
}

function collectChannelsAndContinuationsFromRendererTree(
  node: unknown,
  seen: Map<string, string>,
  continuations: Map<string, string | null>,
  excluded: Set<string>,
  budgetState: { exhausted: boolean; overflowIds?: Set<string> },
  enclosingTargetId: string | null = null,
  requiredContinuationTargetId: string | null = null,
  isTabRoot = false,
  depth = 0
): void {
  if (!node || typeof node !== 'object') {
    return;
  }
  if (depth > 48) {
    budgetState.exhausted = true;
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      collectChannelsAndContinuationsFromRendererTree(
        child,
        seen,
        continuations,
        excluded,
        budgetState,
        enclosingTargetId,
        requiredContinuationTargetId,
        false,
        depth + 1
      );
      if (budgetState.exhausted) return;
    }
    return;
  }

  const record = node as Record<string, unknown>;
  if (
    !isAllowedInnerYouTubeTargetId(record.targetId, requiredContinuationTargetId) ||
    !isAllowedInnerYouTubeTargetId(record.sectionIdentifier, requiredContinuationTargetId)
  ) {
    collectExcludedChannelIdsFromSubtree(record, seen, excluded, budgetState);
    return;
  }

  const rawObjTarget =
    typeof record.targetId === 'string' && record.targetId.trim().length > 0
      ? record.targetId.trim()
      : null;
  const rawObjSection =
    typeof record.sectionIdentifier === 'string' && record.sectionIdentifier.trim().length > 0
      ? record.sectionIdentifier.trim()
      : null;
  // Reject conflicting `targetId` vs `sectionIdentifier` on the same container (`P1-10-B`)
  if (rawObjTarget && rawObjSection && rawObjTarget !== rawObjSection) {
    collectExcludedChannelIdsFromSubtree(record, seen, excluded, budgetState);
    return;
  }

  const declaredTargetId = rawObjTarget ?? rawObjSection ?? enclosingTargetId;

  // Fail closed on ANY structural container carrying a `title` or `header` property (other than the already-verified
  // `FEchannels` `tabRenderer` root): validate `title` AND `header` INDEPENDENTLY so a contradictory pair
  // (`title: "Subscriptions"`, `header: "You might enjoy"`) is rejected (`P1-10-B`).
  if (!isTabRoot && hasConflictingYouTubeContainerHeadings(record)) {
    collectExcludedChannelIdsFromSubtree(record, seen, excluded, budgetState);
    return;
  }

  for (const [key, value] of Object.entries(record)) {
    if (
      (key === 'channelRenderer' ||
        key === 'gridChannelRenderer' ||
        key === 'channelListItemRenderer') &&
      value &&
      typeof value === 'object'
    ) {
      const ch = value as Record<string, unknown>;
      const cid = typeof ch.channelId === 'string' ? ch.channelId.trim() : '';
      const chTarget =
        typeof ch.targetId === 'string' && ch.targetId.trim().length > 0
          ? ch.targetId.trim()
          : null;
      const chSection =
        typeof ch.sectionIdentifier === 'string' && ch.sectionIdentifier.trim().length > 0
          ? ch.sectionIdentifier.trim()
          : null;
      // Validate renderer-level targetId/sectionIdentifier, attribute consistency, AND full-depth subscription state (`P1-10`)
      if (
        !isAllowedInnerYouTubeTargetId(ch.targetId, requiredContinuationTargetId) ||
        !isAllowedInnerYouTubeTargetId(ch.sectionIdentifier, requiredContinuationTargetId) ||
        (chTarget !== null && chSection !== null && chTarget !== chSection) ||
        hasAnyUnsubscribedIndicator(ch)
      ) {
        if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(cid)) {
          seen.delete(cid);
          budgetState.overflowIds?.delete(cid);
          excluded.add(cid);
        }
        continue;
      }
      if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(cid) && !excluded.has(cid) && !seen.has(cid)) {
        if (seen.size < 500) {
          const cleanTitle = (extractYouTubeHeadingText(ch.title) || cid).trim().slice(0, 200);
          seen.set(cid, cleanTitle || cid);
        } else {
          budgetState.overflowIds?.add(cid);
        }
      }
      continue;
    }

    if (
      (key === 'continuationCommand' ||
        key === 'nextContinuationData' ||
        key === 'reloadContinuationData') &&
      value &&
      typeof value === 'object'
    ) {
      const cmdObj = value as {
        token?: unknown;
        continuation?: unknown;
        targetId?: unknown;
        sectionIdentifier?: unknown;
      };
      // Validate explicit `targetId` / `sectionIdentifier` on the continuation command object itself (`P1-10-B`)
      if (
        !isAllowedInnerYouTubeTargetId(cmdObj.targetId, requiredContinuationTargetId) ||
        !isAllowedInnerYouTubeTargetId(cmdObj.sectionIdentifier, requiredContinuationTargetId)
      ) {
        continue;
      }
      const cmdTarget =
        typeof cmdObj.targetId === 'string' && cmdObj.targetId.trim().length > 0
          ? cmdObj.targetId.trim()
          : typeof cmdObj.sectionIdentifier === 'string' &&
              cmdObj.sectionIdentifier.trim().length > 0
            ? cmdObj.sectionIdentifier.trim()
            : null;
      if (
        typeof cmdObj.targetId === 'string' &&
        cmdObj.targetId.trim().length > 0 &&
        typeof cmdObj.sectionIdentifier === 'string' &&
        cmdObj.sectionIdentifier.trim().length > 0 &&
        cmdObj.targetId.trim() !== cmdObj.sectionIdentifier.trim()
      ) {
        continue;
      }
      const tok = cmdObj.token ?? cmdObj.continuation;
      if (typeof tok === 'string' && tok.trim().length > 0 && continuations.size < 16) {
        const trimmedTok = tok.trim();
        if (!continuations.has(trimmedTok)) {
          continuations.set(trimmedTok, cmdTarget ?? declaredTargetId);
        }
      }
      continue;
    }

    // Traverse ONLY recognized subscription-result structural keys; record all channels inside
    // unrecognized promotional/nudge renderers (`recognitionShelfRenderer`, etc.) into `excluded` (`P1-10`)
    if (!ALLOWED_YT_SUBSCRIPTION_TREE_KEYS.has(key)) {
      if (value && typeof value === 'object') {
        collectExcludedChannelIdsFromSubtree(value, seen, excluded, budgetState);
      }
      continue;
    }

    if (key === 'tabRenderer' && value && typeof value === 'object') {
      const tabObj = value as {
        selected?: unknown;
        endpoint?: { browseEndpoint?: { browseId?: unknown } };
      };
      if (
        tabObj.selected !== true ||
        tabObj.endpoint?.browseEndpoint?.browseId !== 'FEchannels'
      ) {
        collectExcludedChannelIdsFromSubtree(value, seen, excluded, budgetState);
        continue;
      }
      collectChannelsAndContinuationsFromRendererTree(
        value,
        seen,
        continuations,
        excluded,
        budgetState,
        declaredTargetId,
        requiredContinuationTargetId,
        true,
        depth + 1
      );
      continue;
    }

    collectChannelsAndContinuationsFromRendererTree(
      value,
      seen,
      continuations,
      excluded,
      budgetState,
      declaredTargetId,
      requiredContinuationTargetId,
      false,
      depth + 1
    );
  }
}

export function extractYouTubeChannelsFromBrowseJson(
  payload: unknown,
  options: {
    mode?: 'initial_browse' | 'owned_continuation';
    expectedTargetId?: string | null;
  } = {}
): {
  entries: Array<{ channelId: string; title: string }>;
  excludedChannelIds: string[];
  overflowChannelIds?: string[];
  exclusionBudgetExhausted: boolean;
  invalidSurface?: boolean;
  continuationTokens: string[];
  continuationTargetByToken: Record<string, string | null>;
} {
  const mode = options.mode ?? 'initial_browse';
  const expectedTargetId = options.expectedTargetId ?? null;
  const seen = new Map<string, string>();
  const continuations = new Map<string, string | null>();
  const excluded = new Set<string>();
  const budgetState = { exhausted: false, overflowIds: new Set<string>() };

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      entries: [],
      excludedChannelIds: [],
      exclusionBudgetExhausted: true,
      continuationTokens: [],
      continuationTargetByToken: {},
    };
  }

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
      // Preserve full exclusion traversal and budget tracking across profile/page-header rejections (`P1-10-A`)
      collectExcludedChannelIdsFromSubtree(root, seen, excluded, budgetState);
      return {
        entries: [],
        excludedChannelIds: [...excluded],
        exclusionBudgetExhausted: budgetState.exhausted,
        invalidSurface: true,
        continuationTokens: [],
        continuationTargetByToken: {},
      };
    }

    if (mode === 'initial_browse') {
      const contentsObj =
        root.contents && typeof root.contents === 'object'
          ? (root.contents as Record<string, unknown>)
          : undefined;
      if (contentsObj) {
        for (const [cKey, cVal] of Object.entries(contentsObj)) {
          if (cKey !== 'twoColumnBrowseResultsRenderer' && cVal && typeof cVal === 'object') {
            collectExcludedChannelIdsFromSubtree(cVal, seen, excluded, budgetState);
          }
        }
      }
      const browseRenderer = contentsObj?.twoColumnBrowseResultsRenderer as
        | Record<string, unknown>
        | undefined;
      if (browseRenderer && typeof browseRenderer === 'object') {
        for (const [bKey, bVal] of Object.entries(browseRenderer)) {
          if (bKey !== 'tabs' && bVal && typeof bVal === 'object') {
            // Exclude all channels in `secondaryContents`, banners, etc. (`P1-10`)
            collectExcludedChannelIdsFromSubtree(bVal, seen, excluded, budgetState);
          }
        }
      }

      // Initial browse / ytInitialData MUST own an affirmative `selected: true` + `browseId === 'FEchannels'` tab;
      // NEVER fall back to unowned `onResponseReceivedActions` on initial payloads (`P1-10`).
      const tabsList = Array.isArray(browseRenderer?.tabs)
        ? (browseRenderer.tabs as Array<Record<string, unknown>>)
        : null;
      if (tabsList) {
        for (const entry of tabsList) {
          if (!entry || typeof entry !== 'object') continue;
          const tr = entry.tabRenderer as Record<string, unknown> | undefined;
          const browseId = (
            tr?.endpoint as { browseEndpoint?: { browseId?: unknown } } | undefined
          )?.browseEndpoint?.browseId;
          if (tr && typeof tr === 'object' && tr.selected === true && browseId === 'FEchannels') {
            collectChannelsAndContinuationsFromRendererTree(
              entry,
              seen,
              continuations,
              excluded,
              budgetState,
              null,
              null,
              false,
              0
            );
          } else {
            collectExcludedChannelIdsFromSubtree(entry, seen, excluded, budgetState);
          }
        }
      }
      collectExplicitlyUnsubscribedChannelIdsFromRoot(root, seen, excluded, budgetState);
    } else {
      // Owned continuation response (`mode === 'owned_continuation'`): verify targetId, sectionIdentifier, AND headings on every action & subtree (`P1-10`)
      const isAllowedActionTarget = (rawTargetId: unknown): boolean => {
        const tid = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
        if (!tid) {
          return expectedTargetId === null;
        }
        if (NEGATIVE_YT_CONTINUATION_TARGET_RE.test(tid)) {
          return false;
        }
        if (expectedTargetId !== null) {
          return tid === expectedTargetId;
        }
        return POSITIVE_YT_CONTINUATION_TARGET_RE.test(tid);
      };

      const actionLists = [root.onResponseReceivedActions, root.onResponseReceivedEndpoints];
      for (const actionList of actionLists) {
        if (!Array.isArray(actionList)) continue;
        for (const actionEntry of actionList) {
          if (!actionEntry || typeof actionEntry !== 'object') continue;
          const entryObj = actionEntry as {
            appendContinuationItemsAction?: Record<string, unknown>;
            reloadContinuationItemsCommand?: Record<string, unknown>;
          };
          const cmd =
            entryObj.appendContinuationItemsAction ?? entryObj.reloadContinuationItemsCommand;
          if (!cmd || !Array.isArray(cmd.continuationItems)) continue;
          if (!isAllowedActionTarget(cmd.targetId)) {
            collectExcludedChannelIdsFromSubtree(cmd, seen, excluded, budgetState);
            continue;
          }
          const actionTarget =
            typeof cmd.targetId === 'string' && cmd.targetId.trim().length > 0
              ? cmd.targetId.trim()
              : expectedTargetId;
          // Reject continuation actions carrying a contradictory `sectionIdentifier` OR non-subscription `title` / `header` (`P1-10-B`)
          if (
            !isAllowedInnerYouTubeTargetId(cmd.sectionIdentifier, actionTarget) ||
            hasConflictingYouTubeContainerHeadings(cmd)
          ) {
            collectExcludedChannelIdsFromSubtree(cmd, seen, excluded, budgetState);
            continue;
          }
          collectChannelsAndContinuationsFromRendererTree(
            cmd.continuationItems,
            seen,
            continuations,
            excluded,
            budgetState,
            actionTarget,
            actionTarget,
            false,
            0
          );
        }
      }

      if (root.continuationContents && typeof root.continuationContents === 'object') {
        const cc = root.continuationContents as Record<string, unknown>;
        for (const [contKey, contNode] of Object.entries(cc)) {
          if (
            contKey !== 'sectionListContinuation' &&
            contKey !== 'itemSectionContinuation' &&
            contKey !== 'gridContinuation' &&
            contKey !== 'richGridContinuation'
          ) {
            if (contNode && typeof contNode === 'object') {
              collectExcludedChannelIdsFromSubtree(contNode, seen, excluded, budgetState);
            }
            continue;
          }
          if (contNode && typeof contNode === 'object') {
            const nodeObj = contNode as Record<string, unknown>;
            const nodeTarget = nodeObj.targetId;
            if (!isAllowedActionTarget(nodeTarget)) {
              collectExcludedChannelIdsFromSubtree(contNode, seen, excluded, budgetState);
              continue;
            }
            const effectiveTarget =
              typeof nodeTarget === 'string' && nodeTarget.trim().length > 0
                ? nodeTarget.trim()
                : expectedTargetId;
            if (
              !isAllowedInnerYouTubeTargetId(nodeObj.sectionIdentifier, effectiveTarget) ||
              hasConflictingYouTubeContainerHeadings(nodeObj)
            ) {
              collectExcludedChannelIdsFromSubtree(contNode, seen, excluded, budgetState);
              continue;
            }
            collectChannelsAndContinuationsFromRendererTree(
              contNode,
              seen,
              continuations,
              excluded,
              budgetState,
              effectiveTarget,
              effectiveTarget,
              false,
              0
            );
          }
        }
      }
      collectExplicitlyUnsubscribedChannelIdsFromRoot(root, seen, excluded, budgetState);
    }
  }

  // Fail closed whenever any exclusion scan hits its traversal budget (`P1-10`)
  if (budgetState.exhausted) {
    return {
      entries: [],
      excludedChannelIds: [...excluded],
      exclusionBudgetExhausted: true,
      continuationTokens: [],
      continuationTargetByToken: {},
    };
  }

  return {
    entries: [...seen.entries()].map(([channelId, title]) => ({ channelId, title })),
    excludedChannelIds: [...excluded],
    overflowChannelIds: [...budgetState.overflowIds].filter(
      (cid) => !excluded.has(cid) && !seen.has(cid)
    ),
    exclusionBudgetExhausted: false,
    continuationTokens: [...continuations.keys()],
    continuationTargetByToken: Object.fromEntries(continuations.entries()),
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

  // Extract `ytInitialData` JSON object across all assignment forms (`var`/`let`/`const`, `window.ytInitialData`, `window["ytInitialData"]`).
  // Treat any present-but-unreadable `ytInitialData` (e.g. `var ytInitialData = null;`) as an explicit exclusion failure (`P1-10`).
  const hasAnyYtInitialDataRef = /\bytInitialData\b/.test(html);
  const initMarker = html.match(
    /(?:(?:var|let|const)\s+ytInitialData|(?:window|globalThis)(?:\.ytInitialData|\[\s*["']ytInitialData["']\s*\]))\s*=\s*\{/
  );
  if (initMarker && initMarker.index !== undefined) {
    const braceIdx = initMarker.index + initMarker[0].length - 1;
    const rawInitJson = extractBalancedJsonObject(html, braceIdx, 2_500_000);
    if (rawInitJson) {
      try {
        const parsedInit = JSON.parse(rawInitJson) as unknown;
        if (!parsedInit || typeof parsedInit !== 'object' || Array.isArray(parsedInit)) {
          return {
            signedOut: false,
            entries: [],
            excludedChannelIds: [],
            exclusionBudgetExhausted: true,
            continuationTokens: [],
            innertubeApiKey: apiKeyMatch?.[1] ?? null,
            innertubeClientVersion: clientVerMatch?.[1] ?? null,
          };
        }
        const res = extractYouTubeChannelsFromBrowseJson(parsedInit, { mode: 'initial_browse' });
        return {
          signedOut: false,
          entries: res.entries,
          excludedChannelIds: res.excludedChannelIds,
          overflowChannelIds: res.overflowChannelIds,
          exclusionBudgetExhausted: res.exclusionBudgetExhausted,
          invalidSurface: res.invalidSurface,
          continuationTokens: res.continuationTokens,
          continuationTargetByToken: res.continuationTargetByToken,
          innertubeApiKey: apiKeyMatch?.[1] ?? null,
          innertubeClientVersion: clientVerMatch?.[1] ?? null,
        };
      } catch {
        return {
          signedOut: false,
          entries: [],
          excludedChannelIds: [],
          exclusionBudgetExhausted: true,
          continuationTokens: [],
          innertubeApiKey: apiKeyMatch?.[1] ?? null,
          innertubeClientVersion: clientVerMatch?.[1] ?? null,
        };
      }
    }
    return {
      signedOut: false,
      entries: [],
      excludedChannelIds: [],
      exclusionBudgetExhausted: true,
      continuationTokens: [],
      innertubeApiKey: apiKeyMatch?.[1] ?? null,
      innertubeClientVersion: clientVerMatch?.[1] ?? null,
    };
  }

  return {
    signedOut: false,
    entries: [],
    excludedChannelIds: [],
    exclusionBudgetExhausted: hasAnyYtInitialDataRef,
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
  const POSITIVE_SAVED_LIBRARY_RE =
    /^(your\\s+(shows|podcasts|library|episodes)|podcasts|shows|saved\\s+(shows|podcasts)|library|你的播客|你的节目|播客|已收藏|我的播客|收藏的播客)$/i;
  const NORMALIZED_POSITIVE_LIBRARY_TESTIDS = new Set([
    'podcasts grid',
    'shows grid',
    'library grid',
    'collection podcasts grid',
    'rootlist',
  ]);
  const NORMALIZED_GRID_TESTIDS = new Set([
    'grid container',
    'rootlist',
    'infinite scroll list',
    'podcasts grid',
    'shows grid',
    'library grid',
    'collection podcasts grid',
  ]);
  const NEGATIVE_RECOMMEND_RE =
    /recommend|featured|popular|trending|suggested|discover|browse|now\\s+playing|new\\s+releases?|recently\\s+played|up\\s+next|top\\s+(shows|podcasts|episodes)|\\bcharts?\\b|latest\\s+episodes|also\\s+like|might\\s+(also\\s+)?like|you\\s+might\\s+enjoy|made\\s+for\\s+you|similar|more\\s+like|editors?\\s*'?\\s*picks?|staff\\s+picks?|handpicked|curated|spotlight|sponsored|fresh\\s+finds|推荐|热门|为你|猜你喜欢|你可能也喜欢|相似|精选|最新发布|最近播放|排行榜/i;
  const CARD_ITEM_SEL =
    '[data-encore-id="card"], [role="gridcell"], [role="row"], [role="listitem"], li, article';
  const HEADING_SEL = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
  const INLINE_HIDDEN_STYLE_RE = /\\b(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden)\\b/i;

  let spLabelInfoCache = new Map();
  const getSpotifyLabelInfo = (raw) => {
    const key = String(raw || '');
    const cached = spLabelInfoCache.get(key);
    if (cached !== undefined) return cached;
    if (spLabelInfoCache.size > 8192) {
      spLabelInfoCache.clear();
    }
    const norm = key
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[-_./:]+/g, ' ')
      .replace(/\\s+/g, ' ')
      .trim();
    const normLower = norm.toLowerCase();
    const matchesNeg = Boolean(
      norm && (NEGATIVE_RECOMMEND_RE.test(key) || NEGATIVE_RECOMMEND_RE.test(norm))
    );
    const matchesPos = Boolean(norm && POSITIVE_SAVED_LIBRARY_RE.test(norm));
    const info = {
      norm,
      normLower,
      isPosLabel: matchesPos && !matchesNeg,
      isNonLibLabel: Boolean(norm && (!matchesPos || matchesNeg)),
      isNegTid: matchesNeg,
      isPosLibTid: Boolean(normLower && NORMALIZED_POSITIVE_LIBRARY_TESTIDS.has(normLower)),
      isGridTid: Boolean(normLower && NORMALIZED_GRID_TESTIDS.has(normLower)),
    };
    spLabelInfoCache.set(key, info);
    return info;
  };

  const isPositiveLibraryTestId = (rawTid) =>
    Boolean(rawTid && getSpotifyLabelInfo(rawTid).isPosLibTid);

  const isGridLikeNode = (node) => {
    if (!node || !node.getAttribute) return false;
    const role = (node.getAttribute('role') || '').trim().toLowerCase();
    if (role === 'grid') return true;
    const rawTid = (node.getAttribute('data-testid') || '').trim();
    if (!rawTid) return false;
    return getSpotifyLabelInfo(rawTid).isGridTid;
  };

  const isNegativeTestId = (tid) => Boolean(tid && getSpotifyLabelInfo(tid).isNegTid);
  const isExplicitNegativeLabel = (lbl) => Boolean(lbl && getSpotifyLabelInfo(lbl).isNegTid);
  const isPositiveLibraryLabel = (lbl) => Boolean(lbl && getSpotifyLabelInfo(lbl).isPosLabel);
  const isNonLibraryLabel = (lbl) => Boolean(lbl && getSpotifyLabelInfo(lbl).isNonLibLabel);

  let spHiddenOrInertCache = new WeakMap();
  let spOwnHiddenCache = new WeakMap();
  const getSpotifyComputedStyleView = () =>
    typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function'
      ? window
      : document.defaultView && typeof document.defaultView.getComputedStyle === 'function'
        ? document.defaultView
        : null;
  const isOwnSpotifyNodeHiddenOrInert = (el) => {
    if (!el || el === document.documentElement) return false;
    const hit = spOwnHiddenCache.get(el);
    if (hit !== undefined) return hit;
    let hidden = Boolean(
      (el.hasAttribute && (el.hasAttribute('hidden') || el.hasAttribute('inert'))) ||
        (el.getAttribute && el.getAttribute('aria-hidden') === 'true') ||
        (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) ||
        (el.getAttribute && INLINE_HIDDEN_STYLE_RE.test(el.getAttribute('style') || ''))
    );
    if (!hidden && el.nodeType === 1) {
      const view = getSpotifyComputedStyleView();
      if (view) {
        try {
          const cs = view.getComputedStyle(el);
          if (cs) {
            const disp = cs.display ? String(cs.display).trim().toLowerCase() : '';
            const vis = cs.visibility ? String(cs.visibility).trim().toLowerCase() : '';
            if (disp === 'none' || vis === 'hidden' || vis === 'collapse') {
              hidden = true;
            }
          }
        } catch {
          // ignore computedStyle error in synthetic hosts
        }
      }
    }
    spOwnHiddenCache.set(el, hidden);
    return hidden;
  };
  // O(1) amortized top-down/parent-memoized visibility check (P2-01: <= 1 hasAttribute('inert') read per element per harvest!)
  const isSpotifyElementHiddenOrInert = (el) => {
    if (!el || el === document.documentElement || el.nodeType !== 1) return false;
    const hit = spHiddenOrInertCache.get(el);
    if (hit !== undefined) return hit;
    const res =
      isOwnSpotifyNodeHiddenOrInert(el) ||
      Boolean(el.parentElement && isSpotifyElementHiddenOrInert(el.parentElement));
    spHiddenOrInertCache.set(el, res);
    return res;
  };
  let spVisibleSubtreeTextCache = new WeakMap();
  const extractVisibleSpotifySubtreeText = (el) => {
    if (!el) return '';
    if (el.nodeType === 3) return el.nodeValue || '';
    if (el.nodeType !== 1) return '';
    const cached = spVisibleSubtreeTextCache.get(el);
    if (cached !== undefined) return cached;
    if (isOwnSpotifyNodeHiddenOrInert(el)) {
      spVisibleSubtreeTextCache.set(el, '');
      return '';
    }
    let out = '';
    const cNodes = el.childNodes;
    if (cNodes) {
      for (let i = 0; i < cNodes.length; i++) {
        out += extractVisibleSpotifySubtreeText(cNodes[i]);
      }
    }
    spVisibleSubtreeTextCache.set(el, out);
    return out;
  };

  let pinnedCollectionMain = null;
  const resolveActiveVisibleSpotifyMain = () => {
    const mains = Array.from(document.querySelectorAll('main')).filter(
      (m) => !isSpotifyElementHiddenOrInert(m)
    );
    if (mains.length !== 1) return null;
    return mains[0];
  };

  const verifySpotifySurfaceState = () => {
    // Reset per-harvest visibility cache BEFORE any login-control or <main> authorization check
    // so transient login-denial controls are never masked by a previous harvest's cached visibility (P1-10/11-C)!
    spHiddenOrInertCache = new WeakMap();
    spOwnHiddenCache = new WeakMap();
    if (location.origin !== 'https://open.spotify.com' || !/^\\/collection\\/podcasts\\/?$/.test(location.pathname)) {
      return { ok: false, signedOut: false, activeMain: null };
    }
    const hasVisibleLoginControl = Array.from(
      document.querySelectorAll('a[href*="accounts.spotify.com"], button[data-testid="login-button"]')
    ).some((el) => !isSpotifyElementHiddenOrInert(el));
    if (hasVisibleLoginControl) {
      return { ok: false, signedOut: true, activeMain: null };
    }
    const activeMain = resolveActiveVisibleSpotifyMain();
    if (!activeMain) {
      return { ok: false, signedOut: false, activeMain: null };
    }
    if (pinnedCollectionMain && activeMain !== pinnedCollectionMain) {
      return { ok: false, signedOut: false, activeMain: null };
    }
    const mainTid = ((activeMain.getAttribute && activeMain.getAttribute('data-testid')) || '').trim();
    if (isNegativeTestId(mainTid)) {
      return { ok: false, signedOut: false, activeMain: null };
    }
    return { ok: true, signedOut: false, activeMain };
  };

  const initialSurface = verifySpotifySurfaceState();
  if (!initialSurface.ok) {
    return {
      signedOut: initialSurface.signedOut,
      invalidDocument: !initialSurface.signedOut,
      entries: [],
      truncatedCount: 0,
    };
  }
  pinnedCollectionMain = initialSurface.activeMain;

  let spAccessibleLabelsCache = new WeakMap();
  let spHeadingTextsCache = new WeakMap();
  let spHeadingMetaCache = new WeakMap();
  let spWrapperSubtreeCache = new WeakMap();
  let spWrapperHeadingClassCache = new WeakMap();
  let spLeadingHeadingsCache = new WeakMap();
  let spDomMetaMap = new WeakMap();
  let spVerifiedCardTitleHeadings = new WeakSet();
  let liveGridsInCurMain = [];
  let liveVerticalScrollersInCurMain = [];
  let hasNewlyMountedNonLibEvidence = false;
  let lastLiveLibraryVisibleSigByEl = new WeakMap();

  const AUX_SPOTIFY_HEADING_ACTION_RE = /^(?:more|manage|see\\s+all|view\\s+all|show\\s+all|edit|settings|filter|sort|更多|管理|查看全部|全部|设置|编辑)$/i;

  const computeSpotifyHeadingTextMeta = (node) => {
    const emptyMeta = {
      visAll: '',
      visSkipAux: '',
      accVisAll: '',
      accVisSkipAux: '',
      hiddenAll: '',
      hiddenSkipAux: '',
      refRootText: '',
      hiddenRefRootText: '',
      visText: '',
    };
    if (!node) return emptyMeta;
    if (node.nodeType === 3) {
      const v = node.nodeValue || '';
      const vt = v.trim();
      return {
        visAll: v,
        visSkipAux: v,
        accVisAll: v,
        accVisSkipAux: v,
        hiddenAll: v,
        hiddenSkipAux: v,
        refRootText: vt,
        hiddenRefRootText: vt,
        visText: vt,
      };
    }
    if (node.nodeType !== 1) return emptyMeta;
    const cached = spHeadingMetaCache.get(node);
    if (cached !== undefined) return cached;

    const nt = node.tagName;
    const nRole = ((node.getAttribute && node.getAttribute('role')) || '').trim().toLowerCase();
    const isNonLinkCtrl =
      nt === 'BUTTON' || nt === 'INPUT' || nt === 'SELECT' || nt === 'TEXTAREA' || nRole === 'button';

    let ownAll = '';
    let ownSkipAux = '';
    let ownAccVisAll = '';
    let ownAccVisSkipAux = '';
    let ownHiddenAll = '';
    let ownHiddenSkipAux = '';
    const cNodes = node.childNodes;
    if (cNodes) {
      for (let i = 0; i < cNodes.length; i++) {
        const cn = cNodes[i];
        if (!cn) continue;
        if (cn.nodeType === 3) {
          const tv = cn.nodeValue || '';
          if (!isNonLinkCtrl) {
            ownAll += tv;
            ownSkipAux += tv;
          }
          ownAccVisAll += tv;
          ownAccVisSkipAux += tv;
          ownHiddenAll += tv;
          ownHiddenSkipAux += tv;
        } else if (cn.nodeType === 1) {
          const cm = computeSpotifyHeadingTextMeta(cn);
          if (!isNonLinkCtrl) {
            ownAll += cm.visAll;
            ownSkipAux += cm.visSkipAux;
          }
          // Auxiliary child buttons never leak into parent wrappers, while a directly referenced button keeps its own text!
          ownAccVisAll += cm.accVisAll;
          ownAccVisSkipAux += cm.accVisSkipAux;
          ownHiddenAll += cm.hiddenAll;
          ownHiddenSkipAux += cm.hiddenSkipAux;
        }
      }
    }
    if ((nt === 'IMG' || nt === 'AREA' || nRole === 'img') && node.getAttribute) {
      const imgAlt = (
        node.getAttribute('aria-label') ||
        node.getAttribute('alt') ||
        node.getAttribute('title') ||
        ''
      ).trim();
      if (imgAlt) {
        if (!ownAll.trim()) {
          ownAll = imgAlt;
          ownSkipAux = imgAlt;
        }
        // W3C AccName 1.2 Step 2C/2D: accessible name on an image or role="img" element overrides inner fallback text!
        ownAccVisAll = imgAlt;
        ownAccVisSkipAux = imgAlt;
        ownHiddenAll = imgAlt;
        ownHiddenSkipAux = imgAlt;
      }
    } else if (!isNonLinkCtrl && node.getAttribute) {
      const selfAria = (node.getAttribute('aria-label') || '').trim();
      if (selfAria) {
        // W3C AccName 1.2 Step 2C: aria-label on a descendant overrides its accumulated subtree text in AccName computation!
        ownAccVisAll = selfAria;
        ownAccVisSkipAux = selfAria;
        ownHiddenAll = selfAria;
        ownHiddenSkipAux = selfAria;
      }
    }
    if (nt === 'A' && AUX_SPOTIFY_HEADING_ACTION_RE.test(ownAll.trim())) {
      ownSkipAux = '';
    }
    if (nt === 'A' && AUX_SPOTIFY_HEADING_ACTION_RE.test(ownAccVisAll.trim())) {
      ownAccVisSkipAux = '';
    }
    if (nt === 'A' && AUX_SPOTIFY_HEADING_ACTION_RE.test(ownHiddenAll.trim())) {
      ownHiddenSkipAux = '';
    }
    const visHeadingTrimmed = ownSkipAux.trim() || ownAll.trim();
    const refRootText = ownAccVisSkipAux.trim() || ownAccVisAll.trim();
    const hiddenRefRootText = ownHiddenSkipAux.trim() || ownHiddenAll.trim();
    const isHidden = isOwnSpotifyNodeHiddenOrInert(node);
    const meta = {
      visAll: isHidden || isNonLinkCtrl ? '' : ownAll,
      visSkipAux: isHidden || isNonLinkCtrl ? '' : ownSkipAux,
      accVisAll: isHidden || isNonLinkCtrl ? '' : ownAccVisAll,
      accVisSkipAux: isHidden || isNonLinkCtrl ? '' : ownAccVisSkipAux,
      hiddenAll: isNonLinkCtrl ? '' : ownHiddenAll,
      hiddenSkipAux: isNonLinkCtrl ? '' : ownHiddenSkipAux,
      refRootText,
      hiddenRefRootText,
      visText: isHidden || isNonLinkCtrl ? '' : visHeadingTrimmed,
    };
    spHeadingMetaCache.set(node, meta);
    return meta;
  };

  const extractCleanSpotifyNodeHeadingText = (root, allowHiddenRoot = false) => {
    if (!root) return '';
    const meta = computeSpotifyHeadingTextMeta(root);
    if (!allowHiddenRoot) return meta.visText;
    // W3C accname-1.2 Step 2A: when the referenced aria-labelledby target itself is hidden, traverse its hidden subtree;
    // when the referenced target is visible, exclude hidden decorative descendants.
    return isSpotifyElementHiddenOrInert(root) ? meta.hiddenRefRootText : meta.refRootText;
  };

  const resolveAriaLabelledByTexts = (el) => {
    const out = [];
    if (!el || !el.getAttribute) return out;
    const rawIds = (el.getAttribute('aria-labelledby') || '').trim();
    if (!rawIds) return out;
    for (const id of rawIds.split(/\\s+/)) {
      if (!id) continue;
      const refEl = document.getElementById(id);
      if (refEl) {
        const refAria = ((refEl.getAttribute && refEl.getAttribute('aria-label')) || '').trim();
        const refTxt = extractCleanSpotifyNodeHeadingText(refEl, true);
        const refTitle = ((refEl.getAttribute && refEl.getAttribute('title')) || '').trim();
        // W3C AccName 1.2 single name per referenced target: Step 2C aria-label > Step 2F subtree text/alt > Step 2I title
        const resolved = refAria || refTxt || refTitle;
        if (resolved && !out.includes(resolved)) out.push(resolved);
      }
    }
    return out;
  };

  const extractElementAccessibleLabels = (el) => {
    if (!el || !el.getAttribute) return [];
    const cached = spAccessibleLabelsCache.get(el);
    if (cached) return cached;
    const out = [];
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) out.push(aria);
    for (const lbl of resolveAriaLabelledByTexts(el)) {
      if (!out.includes(lbl)) out.push(lbl);
    }
    spAccessibleLabelsCache.set(el, out);
    return out;
  };

  const extractHeadingTexts = (h) => {
    if (!h) return [];
    const cached = spHeadingTextsCache.get(h);
    if (cached) return cached;
    const out = extractElementAccessibleLabels(h).slice();
    const txt = extractCleanSpotifyNodeHeadingText(h);
    if (txt && !out.includes(txt)) out.push(txt);
    spHeadingTextsCache.set(h, out);
    return out;
  };

  const VERTICAL_OVERFLOW_PROP_RE = /(?:^|;|\\s)overflow-y\\s*:\\s*([a-z-]+)/i;
  const SHORTHAND_OVERFLOW_PROP_RE = /(?:^|;|\\s)overflow\\s*:\\s*([a-z-]+)(?:\\s+([a-z-]+))?/i;
  const SCROLLABLE_VALUE_RE = /^(?:auto|scroll|overlay)$/i;
  const isSpotifyScrollViewportElement = (el) => {
    if (!el || !el.getAttribute) return false;
    if (el.hasAttribute && el.hasAttribute('data-overlayscrollbars-viewport')) return true;
    // Prefer effective computed overflow over inline declarations when computed style is available (P2-05).
    const view =
      typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function'
        ? window
        : document.defaultView && typeof document.defaultView.getComputedStyle === 'function'
          ? document.defaultView
          : null;
    if (view) {
      try {
        const cs = view.getComputedStyle(el);
        if (cs) {
          const csOy = cs.overflowY ? String(cs.overflowY).trim() : '';
          if (csOy) {
            return SCROLLABLE_VALUE_RE.test(csOy);
          }
          const csO = cs.overflow ? String(cs.overflow).trim() : '';
          if (csO) {
            const parts = csO.split(/\\s+/);
            const yVal = parts.length > 1 ? parts[1] : parts[0];
            return SCROLLABLE_VALUE_RE.test(yVal);
          }
        }
      } catch {
        // ignore computedStyle error in synthetic hosts
      }
    }
    const styleObjOy = (el.style && el.style.overflowY) ? String(el.style.overflowY).trim() : '';
    if (styleObjOy) {
      return SCROLLABLE_VALUE_RE.test(styleObjOy);
    }
    const styleObjO = (el.style && el.style.overflow) ? String(el.style.overflow).trim() : '';
    if (styleObjO) {
      const parts = styleObjO.split(/\\s+/);
      const yVal = parts.length > 1 ? parts[1] : parts[0];
      return SCROLLABLE_VALUE_RE.test(yVal);
    }
    const rawStyle = el.getAttribute('style') || '';
    if (rawStyle) {
      const oyMatch = rawStyle.match(VERTICAL_OVERFLOW_PROP_RE);
      if (oyMatch) {
        return SCROLLABLE_VALUE_RE.test(oyMatch[1]);
      }
      const oMatch = rawStyle.match(SHORTHAND_OVERFLOW_PROP_RE);
      if (oMatch) {
        return SCROLLABLE_VALUE_RE.test(oMatch[2] || oMatch[1]);
      }
    }
    return false;
  };

  // Single bottom-up O(N) DOM metadata pass per harvest (P2-01: 0 descendant querySelectorAll scans across nested wrappers!).
  const EMPTY_SP_DOM_META = Object.freeze({
    children: [],
    isHidden: true,
    isGrid: false,
    hasDescendantGrid: false,
    ownShowId: '',
    firstShowAnchor: null,
    distinctShowIdsUpTo2: [],
    hasShowLink: false,
    hasGridOrShowLink: false,
    isSingleCard: false,
    hasDescendantShowCard: false,
    ownSingleAnchorTitle: '',
    headingCandsForCard: [],
    semanticSig: '',
  });

  const precomputeSpotifyDomMeta = (node, rootMain, trackBaselineDrift) => {
    if (!node || node.nodeType !== 1) return EMPTY_SP_DOM_META;
    const cached = spDomMetaMap.get(node);
    if (cached !== undefined) return cached;

    const isHidden = isSpotifyElementHiddenOrInert(node);
    const rawChildren = node.children;
    const childrenArr = rawChildren ? Array.from(rawChildren) : [];
    if (isHidden) {
      const hiddenMeta = {
        children: childrenArr,
        isHidden: true,
        isGrid: false,
        hasDescendantGrid: false,
        ownShowId: '',
        firstShowAnchor: null,
        distinctShowIdsUpTo2: [],
        hasShowLink: false,
        hasGridOrShowLink: false,
        isSingleCard: false,
        hasDescendantShowCard: false,
        ownSingleAnchorTitle: '',
        headingCandsForCard: [],
        semanticSig: '',
      };
      spDomMetaMap.set(node, hiddenMeta);
      return hiddenMeta;
    }

    const isGrid = isGridLikeNode(node);
    if (isGrid && rootMain) {
      liveGridsInCurMain.push(node);
    }
    if (rootMain && node !== rootMain && isSpotifyScrollViewportElement(node)) {
      liveVerticalScrollersInCurMain.push(node);
    }

    let ownShowId = '';
    if (node.tagName === 'A' && node.getAttribute) {
      const href = node.getAttribute('href') || '';
      const m = href.match(/\\/show\\/([A-Za-z0-9]{12,40})(?:[/?#]|$)/);
      if (m) ownShowId = m[1];
    }

    let hasDescendantGrid = false;
    let firstShowAnchor = ownShowId ? node : null;
    const distinctShowIdsUpTo2 = ownShowId ? [ownShowId] : [];
    let hasDescendantShowCard = false;
    const childHeadingCands = [];

    for (let i = 0; i < childrenArr.length; i++) {
      const cm = precomputeSpotifyDomMeta(childrenArr[i], rootMain, trackBaselineDrift);
      if (cm.isHidden) continue;
      if (cm.isGrid || cm.hasDescendantGrid) {
        hasDescendantGrid = true;
      }
      if (cm.firstShowAnchor) {
        if (
          !firstShowAnchor ||
          (!extractVisibleSpotifySubtreeText(firstShowAnchor).trim() &&
            Boolean(extractVisibleSpotifySubtreeText(cm.firstShowAnchor).trim()))
        ) {
          firstShowAnchor = cm.firstShowAnchor;
        }
      }
      if (distinctShowIdsUpTo2.length < 2) {
        for (let j = 0; j < cm.distinctShowIdsUpTo2.length; j++) {
          const sid = cm.distinctShowIdsUpTo2[j];
          if (!distinctShowIdsUpTo2.includes(sid)) {
            distinctShowIdsUpTo2.push(sid);
            if (distinctShowIdsUpTo2.length >= 2) break;
          }
        }
      }
      if (cm.isSingleCard || cm.hasDescendantShowCard) {
        hasDescendantShowCard = true;
      }
      if (!isGrid && distinctShowIdsUpTo2.length <= 1 && cm.headingCandsForCard.length > 0) {
        for (let k = 0; k < cm.headingCandsForCard.length; k++) {
          childHeadingCands.push(cm.headingCandsForCard[k]);
        }
      } else if (distinctShowIdsUpTo2.length > 1 && childHeadingCands.length > 0) {
        childHeadingCands.length = 0;
      }
    }

    const selfMatchesHeading = Boolean(node.matches && node.matches(HEADING_SEL));
    if (selfMatchesHeading && distinctShowIdsUpTo2.length === 1 && firstShowAnchor) {
      const innerTitle = (
        extractVisibleSpotifySubtreeText(firstShowAnchor).trim() ||
        ((firstShowAnchor.getAttribute && firstShowAnchor.getAttribute('aria-label')) || '').trim()
      );
      const selfHLabels = extractHeadingTexts(node);
      if (innerTitle && selfHLabels.length > 0 && selfHLabels.every((l) => l === innerTitle)) {
        spVerifiedCardTitleHeadings.add(node);
      }
    }
    if (ownShowId && childHeadingCands.length > 0) {
      const outerTitle = (
        extractVisibleSpotifySubtreeText(node).trim() ||
        ((node.getAttribute && node.getAttribute('aria-label')) || '').trim()
      );
      if (outerTitle) {
        for (let k = 0; k < childHeadingCands.length; k++) {
          const hCand = childHeadingCands[k];
          const hLabels = extractHeadingTexts(hCand);
          if (hLabels.length > 0 && hLabels.every((l) => l === outerTitle)) {
            spVerifiedCardTitleHeadings.add(hCand);
          }
        }
      }
    }

    const headingCandsForCard =
      !isGrid && distinctShowIdsUpTo2.length <= 1
        ? selfMatchesHeading
          ? [node, ...childHeadingCands]
          : childHeadingCands
        : [];

    let isSingleCard = false;
    if (
      !isGrid &&
      node.matches &&
      node.matches(CARD_ITEM_SEL) &&
      distinctShowIdsUpTo2.length === 1 &&
      firstShowAnchor
    ) {
      const anchorLabel = (
        extractVisibleSpotifySubtreeText(firstShowAnchor).trim() ||
        ((firstShowAnchor.getAttribute && firstShowAnchor.getAttribute('aria-label')) || '').trim()
      );
      let allCardHeadingsMatch = true;
      for (let k = 0; k < headingCandsForCard.length; k++) {
        const hCand = headingCandsForCard[k];
        if (spVerifiedCardTitleHeadings.has(hCand)) continue;
        const hLabels = extractHeadingTexts(hCand);
        if (anchorLabel && hLabels.length > 0 && hLabels.every((l) => l === anchorLabel)) {
          spVerifiedCardTitleHeadings.add(hCand);
        } else {
          allCardHeadingsMatch = false;
        }
      }
      if (allCardHeadingsMatch) {
        isSingleCard = true;
      }
    }

    const hasShowLink = distinctShowIdsUpTo2.length > 0;
    const hasGridOrShowLink = isGrid || hasDescendantGrid || hasShowLink;

    const ownTid = ((node.getAttribute && node.getAttribute('data-testid')) || '').trim();
    const ownRole = ((node.getAttribute && node.getAttribute('role')) || '').trim().toLowerCase();
    const ownTitleAttr = ((node.getAttribute && node.getAttribute('title')) || '').trim();
    const ownHrefAttr = ((node.getAttribute && node.getAttribute('href')) || '').trim();
    const selfIsRegionHeading = selfMatchesHeading && !spVerifiedCardTitleHeadings.has(node);
    const isExplicitNonCardBoundary =
      !isSingleCard &&
      (node.tagName === 'HEADER' ||
        node.tagName === 'SECTION' ||
        node.tagName === 'ASIDE' ||
        node.tagName === 'NAV' ||
        node.tagName === 'FOOTER' ||
        node.tagName === 'SEARCH' ||
        node.tagName === 'FORM' ||
        node.tagName === 'DIALOG' ||
        ownRole === 'region');
    const ownSingleAnchorTitle =
      !isGrid &&
      !hasDescendantGrid &&
      !selfIsRegionHeading &&
      !isExplicitNonCardBoundary &&
      distinctShowIdsUpTo2.length === 1 &&
      firstShowAnchor
        ? extractVisibleSpotifySubtreeText(firstShowAnchor).trim()
        : '';
    const semanticLabelsKey = selfIsRegionHeading
      ? extractHeadingTexts(node).join('|')
      : extractElementAccessibleLabels(node).join('|');
    const semanticSig = [
      node.tagName,
      ownRole,
      ownTid,
      ownTitleAttr,
      ownHrefAttr,
      semanticLabelsKey,
    ].join('\\x1f');

    if (trackBaselineDrift && rootMain && node !== rootMain) {
      const prevSig = lastLiveLibraryVisibleSigByEl.get(node);
      if (prevSig === undefined || prevSig !== semanticSig) {
        const nonTitleLabels = ownSingleAnchorTitle
          ? extractElementAccessibleLabels(node).filter((l) => l !== ownSingleAnchorTitle)
          : extractElementAccessibleLabels(node);
        const nonTitleAttr =
          ownSingleAnchorTitle && ownTitleAttr === ownSingleAnchorTitle ? '' : ownTitleAttr;
        if (
          isGrid ||
          selfIsRegionHeading ||
          isNegativeTestId(ownTid) ||
          node.tagName === 'SECTION' ||
          node.tagName === 'ARTICLE' ||
          node.tagName === 'A' ||
          ownRole === 'region' ||
          (!isSingleCard &&
            (nonTitleLabels.some(isNonLibraryLabel) ||
              Boolean(nonTitleAttr && isNonLibraryLabel(nonTitleAttr))))
        ) {
          hasNewlyMountedNonLibEvidence = true;
        }
      }
    }

    const meta = {
      children: childrenArr,
      isHidden: false,
      isGrid,
      hasDescendantGrid,
      ownShowId,
      firstShowAnchor,
      distinctShowIdsUpTo2,
      hasShowLink,
      hasGridOrShowLink,
      isSingleCard,
      hasDescendantShowCard,
      ownSingleAnchorTitle,
      headingCandsForCard,
      semanticSig,
    };
    spDomMetaMap.set(node, meta);
    return meta;
  };

  const getSpMeta = (el) => {
    if (!el || el.nodeType !== 1) return EMPTY_SP_DOM_META;
    const hit = spDomMetaMap.get(el);
    if (hit !== undefined) return hit;
    return precomputeSpotifyDomMeta(el, null, false);
  };

  // Record ONLY visibly active elements and their current semantic signatures in the live-library baseline (P1-10/11-C):
  // pre-existing hidden Browse/Recommended sections becoming visible or existing visible wrappers changing labels are detected immediately.
  const recordBaselineLiveLibrarySubtree = (rootEl) => {
    if (!rootEl || rootEl.nodeType !== 1) return;
    const rm = getSpMeta(rootEl);
    if (rm.isHidden) return;
    lastLiveLibraryVisibleSigByEl.set(rootEl, rm.semanticSig);
    const ch = rm.children;
    for (let i = 0; i < ch.length; i++) {
      recordBaselineLiveLibrarySubtree(ch[i]);
    }
  };

  const isCardTitleHeading = (h) => Boolean(h && spVerifiedCardTitleHeadings.has(h));

  const isRegionHeadingElement = (h) => {
    if (!h || !h.matches) return false;
    if (!h.matches(HEADING_SEL)) return false;
    if (isCardTitleHeading(h)) return false;
    return true;
  };

  // Constant-size immutable heading classification singletons (P2-01: 0 array copies across arbitrary consecutive headings!)
  const SP_H_NONE = Object.freeze({ hasAny: false, allPos: false, hasNonLib: false });
  const SP_H_POS = Object.freeze({ hasAny: true, allPos: true, hasNonLib: false });
  const SP_H_NONLIB = Object.freeze({ hasAny: true, allPos: false, hasNonLib: true });
  const mergeSpHeadingClass = (a, b) => {
    if (!a || !a.hasAny) return b || SP_H_NONE;
    if (!b || !b.hasAny) return a;
    if (a.hasNonLib || b.hasNonLib) return SP_H_NONLIB;
    return SP_H_POS;
  };
  const classifyLabelsIntoSpHeadingClass = (labels) => {
    let cls = SP_H_NONE;
    for (let i = 0; i < labels.length; i++) {
      const s = (labels[i] || '').trim();
      if (!s) continue;
      cls = mergeSpHeadingClass(cls, isNonLibraryLabel(s) ? SP_H_NONLIB : SP_H_POS);
      if (cls === SP_H_NONLIB) return SP_H_NONLIB;
    }
    return cls;
  };

  const getEffectiveNonShowLabels = (el) => {
    const raw = extractElementAccessibleLabels(el);
    const singleTitle = getSpMeta(el).ownSingleAnchorTitle;
    return singleTitle ? raw.filter((l) => l !== singleTitle) : raw;
  };

  const getEffectiveNonShowTitleAttr = (el) => {
    const raw = ((el && el.getAttribute && el.getAttribute('title')) || '').trim();
    if (!raw) return '';
    const singleTitle = getSpMeta(el).ownSingleAnchorTitle;
    return singleTitle && raw === singleTitle ? '' : raw;
  };

  const hasExplicitBannerOwnMetadata = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'HEADER' || isRegionHeadingElement(el)) return true;
    const ownTid = ((el.getAttribute && el.getAttribute('data-testid')) || '').trim();
    if (isNegativeTestId(ownTid) || isPositiveLibraryTestId(ownTid)) return true;
    if (getEffectiveNonShowLabels(el).length > 0) return true;
    if (getEffectiveNonShowTitleAttr(el)) return true;
    return false;
  };

  const hasAnyRegionHeadingInSubtree = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const em = getSpMeta(el);
    if (em.isHidden || em.isGrid || em.isSingleCard) return false;
    if (hasExplicitBannerOwnMetadata(el)) return true;
    const ch = em.children;
    for (let i = 0; i < ch.length; i++) {
      if (hasAnyRegionHeadingInSubtree(ch[i])) return true;
    }
    return false;
  };

  const hasNoHeadingsAfterFirstShowLink = (el) => {
    const em = getSpMeta(el);
    let seenShowLink = false;
    const ch = em.children;
    for (let i = 0; i < ch.length; i++) {
      const c = ch[i];
      const cm = getSpMeta(c);
      if (cm.isHidden) continue;
      if (seenShowLink && hasAnyRegionHeadingInSubtree(c)) {
        return false;
      }
      if (cm.hasShowLink) {
        if (!hasNoHeadingsAfterFirstShowLink(c)) {
          return false;
        }
        seenShowLink = true;
      }
    }
    return true;
  };

  const canClassifyShowLinkWrapperAsBanner = (el) => {
    if (!el) return false;
    if (hasExplicitBannerOwnMetadata(el)) return true;
    return findLeadingDirectHeadingClass(el).hasAny && hasNoHeadingsAfterFirstShowLink(el);
  };

  // Aggregates heading text and intermediate wrapper accessible/title/testid labels across card-free heading/banner subtrees
  // in O(1) memoized space per element while stopping at grids, single-show cards, and closed section boundaries (P1-11-B, P2-01)!
  const evalSpotifyHeadingSubtreeNode = (node) => {
    const emptyRes = { foundTarget: false, cls: SP_H_NONE };
    if (!node || node.nodeType !== 1) return emptyRes;
    const cached = spWrapperSubtreeCache.get(node);
    if (cached !== undefined) return cached;
    const nm = getSpMeta(node);
    if (
      nm.isHidden ||
      nm.isGrid ||
      nm.hasDescendantGrid ||
      nm.isSingleCard ||
      nm.hasDescendantShowCard ||
      (nm.distinctShowIdsUpTo2.length > 1 && !canClassifyShowLinkWrapperAsBanner(node))
    ) {
      spWrapperSubtreeCache.set(node, emptyRes);
      return emptyRes;
    }
    const nTag = node.tagName;
    const nRole = ((node.getAttribute && node.getAttribute('role')) || '').trim().toLowerCase();
    const selfIsHeading = isRegionHeadingElement(node);
    if (
      nTag === 'BUTTON' ||
      nTag === 'INPUT' ||
      nTag === 'SELECT' ||
      nTag === 'TEXTAREA' ||
      (nTag === 'A' && Boolean(nm.ownShowId)) ||
      nRole === 'button' ||
      isDisallowedLandmarkNode(node) ||
      isSectionBoundaryTag(node) ||
      nRole === 'region'
    ) {
      spWrapperSubtreeCache.set(node, emptyRes);
      return emptyRes;
    }

    const selfIsSectionHeader = nTag === 'HEADER' && !isDisallowedLandmarkNode(node);
    const ownTid = ((node.getAttribute && node.getAttribute('data-testid')) || '').trim();
    const selfHasNegTid = isNegativeTestId(ownTid);
    const selfHasPosTid = isPositiveLibraryTestId(ownTid);
    const ownLabels = selfIsHeading ? [] : getEffectiveNonShowLabels(node);
    const ownTitle = selfIsHeading ? '' : getEffectiveNonShowTitleAttr(node);
    const selfHasBannerLabelsOrTitle =
      ownLabels.length > 0 || Boolean(ownTitle) || selfHasPosTid;

    let combinedCls = selfHasNegTid ? SP_H_NONLIB : SP_H_NONE;
    let anyTargetInChildren = false;

    const chArr = nm.children;
    for (let i = 0; i < chArr.length; i++) {
      const childRes = evalSpotifyHeadingSubtreeNode(chArr[i]);
      if (childRes.foundTarget) {
        anyTargetInChildren = true;
        combinedCls = mergeSpHeadingClass(combinedCls, childRes.cls);
      }
    }

    if (
      !selfIsHeading &&
      !selfIsSectionHeader &&
      !anyTargetInChildren &&
      !selfHasNegTid &&
      !selfHasBannerLabelsOrTitle
    ) {
      spWrapperSubtreeCache.set(node, emptyRes);
      return emptyRes;
    }

    if (selfIsHeading) {
      combinedCls = mergeSpHeadingClass(
        combinedCls,
        classifyLabelsIntoSpHeadingClass(extractHeadingTexts(node))
      );
    } else if (ownLabels.length > 0) {
      combinedCls = mergeSpHeadingClass(
        combinedCls,
        classifyLabelsIntoSpHeadingClass(ownLabels)
      );
    }
    if (ownTitle) {
      combinedCls = mergeSpHeadingClass(
        combinedCls,
        isNonLibraryLabel(ownTitle) ? SP_H_NONLIB : SP_H_POS
      );
    }
    if (selfHasPosTid && !selfHasNegTid) {
      combinedCls = mergeSpHeadingClass(combinedCls, SP_H_POS);
    }
    const res = {
      foundTarget: combinedCls.hasAny || selfIsHeading || selfIsSectionHeader,
      cls: combinedCls,
    };
    spWrapperSubtreeCache.set(node, res);
    return res;
  };

  const classifyWrapperOrRegionHeading = (el) => {
    if (!el) return SP_H_NONE;
    const hit = spWrapperHeadingClassCache.get(el);
    if (hit !== undefined) return hit;
    const em = getSpMeta(el);
    if (
      em.isHidden ||
      em.isGrid ||
      em.hasDescendantGrid ||
      em.isSingleCard ||
      em.hasDescendantShowCard ||
      (em.hasShowLink && !canClassifyShowLinkWrapperAsBanner(el))
    ) {
      spWrapperHeadingClassCache.set(el, SP_H_NONE);
      return SP_H_NONE;
    }
    const res = evalSpotifyHeadingSubtreeNode(el).cls;
    spWrapperHeadingClassCache.set(el, res);
    return res;
  };

  const classifyInlineOrLeadingHeadingNode = (el) => {
    if (!el) return SP_H_NONE;
    const em = getSpMeta(el);
    if (
      em.isHidden ||
      em.isGrid ||
      em.hasDescendantGrid ||
      em.isSingleCard ||
      em.hasDescendantShowCard ||
      (em.hasShowLink && !canClassifyShowLinkWrapperAsBanner(el))
    ) {
      return SP_H_NONE;
    }
    return evalSpotifyHeadingSubtreeNode(el).cls;
  };

  const isSingleShowCardNode = (el) => Boolean(el && getSpMeta(el).isSingleCard);

  const isDisallowedLandmarkNode = (el) => {
    if (!el) return false;
    const tag = el.tagName;
    const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    // Section-local <header> inside <main> (without role="banner") wraps section headings; only page-level or banner headers are landmarks (P1-11-B)!
    if (tag === 'HEADER') {
      const insideMain = Boolean(el.closest && el.closest('main'));
      return !insideMain || role === 'banner';
    }
    if (
      tag === 'ASIDE' ||
      tag === 'NAV' ||
      tag === 'FOOTER' ||
      tag === 'SEARCH' ||
      tag === 'FORM' ||
      tag === 'DIALOG'
    ) {
      return true;
    }
    return (
      role === 'complementary' ||
      role === 'navigation' ||
      role === 'banner' ||
      role === 'contentinfo' ||
      role === 'search' ||
      role === 'form' ||
      role === 'dialog' ||
      role === 'alertdialog'
    );
  };

  const isSectionBoundaryTag = (el) => {
    if (!el || isSingleShowCardNode(el)) return false;
    const t = el.tagName;
    if (t === 'HEADER') {
      const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
      const insideMain = Boolean(el.closest && el.closest('main'));
      return !insideMain || role === 'banner';
    }
    return (
      t === 'SECTION' ||
      t === 'ARTICLE' ||
      t === 'ASIDE' ||
      t === 'NAV' ||
      t === 'FOOTER' ||
      t === 'SEARCH' ||
      t === 'FORM' ||
      t === 'DIALOG'
    );
  };

  const isInteractiveOrHiddenSpotifyControl = (el) => {
    if (!el) return false;
    const t = el.tagName;
    if (t === 'BUTTON' || t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA' || t === 'A') {
      return true;
    }
    return isSpotifyElementHiddenOrInert(el);
  };

  const isNonGridClosedSectionElement = (el) => {
    if (!el || isGridLikeNode(el) || isSingleShowCardNode(el) || isRegionHeadingElement(el)) {
      return false;
    }
    // Section-local <header> inside <main> (even with aria-label) is a header for the enclosing section, NEVER a closed section (P1-11-B)!
    if (el.tagName === 'HEADER' && !isDisallowedLandmarkNode(el)) {
      return false;
    }
    if (isInteractiveOrHiddenSpotifyControl(el)) {
      return false;
    }
    if (isSectionBoundaryTag(el) || isDisallowedLandmarkNode(el)) {
      return true;
    }
    const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    if (role === 'region') {
      return true;
    }
    const rawTid = ((el.getAttribute && el.getAttribute('data-testid')) || '').trim();
    if (isNegativeTestId(rawTid) || isPositiveLibraryTestId(rawTid)) {
      return true;
    }
    const ownTitle = getEffectiveNonShowTitleAttr(el);
    if (ownTitle) {
      return true;
    }
    return getEffectiveNonShowLabels(el).length > 0;
  };

  const isNeutralSpotifyWrapper = (el) => {
    if (!el) return false;
    if (
      isGridLikeNode(el) ||
      isSingleShowCardNode(el) ||
      isRegionHeadingElement(el) ||
      isInteractiveOrHiddenSpotifyControl(el) ||
      isNonGridClosedSectionElement(el)
    ) {
      return false;
    }
    return true;
  };

  // Per-harvest top-down streaming section-heading state machine (P1-11-B):
  // - Evaluates direct & neutral-wrapped headings (including card-free heading banners with featured links) in document order;
  // - Applies identical closed-boundary rules (including negative data-testid and title) to direct siblings and wrapper children;
  // - Stops outer structural classification cleanly at descendant grid boundaries and individual show cards;
  // - Streams shared section headings across neutral wrappers while closing self-contained wrapper pairs (heading + grid).
  let spNodeGovMap = new WeakMap();
  const cloneSpGovState = (st) => ({
    headingCls: st.headingCls,
    crossedGrid: st.crossedGrid,
    crossedClosedSection: st.crossedClosedSection,
    fromPopulatedCardBanner: Boolean(st.fromPopulatedCardBanner),
  });

  const walkSpotifyScopeChildren = (containerEl, initialState) => {
    let state = {
      headingCls: initialState.headingCls,
      lastWasHeading: initialState.lastWasHeading,
      crossedGrid: initialState.crossedGrid,
      crossedClosedSection: initialState.crossedClosedSection,
      fromPopulatedCardBanner: Boolean(initialState.fromPopulatedCardBanner),
    };
    let sawHeading = false;
    let sawGrid = false;
    let sawClosedBoundary = false;

    const cmRoot = getSpMeta(containerEl);
    if (!containerEl || cmRoot.isHidden) {
      return { state, sawHeading, sawGrid, sawClosedBoundary };
    }

    const chList = cmRoot.children;
    for (let i = 0; i < chList.length; i++) {
      const child = chList[i];
      const childMeta = getSpMeta(child);
      if (childMeta.isHidden) {
        continue;
      }
      if (isDisallowedLandmarkNode(child)) {
        spNodeGovMap.set(child, cloneSpGovState(state));
        continue;
      }
      const childRole = ((child.getAttribute && child.getAttribute('role')) || '').trim().toLowerCase();
      const isExplicitSectionOrRegion =
        isSectionBoundaryTag(child) || childRole === 'region';
      // Evaluate non-section card-free & grid-free heading subtrees (including <div title="Recommended"><h2>Podcasts</h2><a href="/show/...">Featured</a></div>)
      // BEFORE interactive-control or closed-container branches so featured links never suppress negative wrapper attributes (P1-11-B)!
      if (
        !childMeta.isGrid &&
        !isExplicitSectionOrRegion &&
        !childMeta.hasDescendantGrid &&
        !childMeta.isSingleCard &&
        !childMeta.hasDescendantShowCard
      ) {
        const hdrCls = classifyWrapperOrRegionHeading(child);
        if (hdrCls.hasAny) {
          // A populated non-heading banner containing featured show links still governs an immediately following
          // unheaded grid while allowing a subsequent grid with its own explicit positive heading or positive
          // accessible label (P1-11-B)!
          const isPopulatedLinkBanner =
            Boolean(childMeta.hasShowLink) &&
            child.tagName !== 'A' &&
            !/^H[1-6]$/i.test(child.tagName || '') &&
            childRole !== 'heading';
          const effectiveHeadingCls = state.lastWasHeading
            ? mergeSpHeadingClass(state.headingCls, hdrCls)
            : hdrCls;
          const treatAsPopulatedNegBanner = Boolean(
            isPopulatedLinkBanner && effectiveHeadingCls.hasNonLib
          );
          state = {
            headingCls: effectiveHeadingCls,
            lastWasHeading: !childMeta.hasShowLink,
            crossedGrid: treatAsPopulatedNegBanner,
            crossedClosedSection: treatAsPopulatedNegBanner ? true : state.crossedClosedSection,
            fromPopulatedCardBanner: treatAsPopulatedNegBanner,
          };
          sawHeading = true;
          if (treatAsPopulatedNegBanner) {
            sawClosedBoundary = true;
          }
          continue;
        }
        if (child.tagName === 'HEADER') {
          continue;
        }
      }
      // Grid-free non-section banners containing featured show cards (e.g. <div title="Recommended"><article>Feat 1</article><article>Feat 2</article></div>
      // or <header><h2>Recommended</h2><article>Feat 1</article></header>) directly preceding a sibling grid propagate negative
      // ownership to that unheaded grid unless superseded by an explicit positive heading or enclosing positive section (P1-11-B)!
      if (
        !childMeta.isGrid &&
        !isExplicitSectionOrRegion &&
        !childMeta.hasDescendantGrid &&
        !childMeta.isSingleCard &&
        childMeta.hasDescendantShowCard
      ) {
        const cTid = ((child.getAttribute && child.getAttribute('data-testid')) || '').trim();
        const cLabels = getEffectiveNonShowLabels(child);
        const cTitle = getEffectiveNonShowTitleAttr(child);
        const cLead = findLeadingDirectHeadingClass(child);
        const isNegCardBanner =
          isNegativeTestId(cTid) ||
          cLabels.some(isNonLibraryLabel) ||
          Boolean(cTitle && isNonLibraryLabel(cTitle)) ||
          cLead.hasNonLib;
        if (isNegCardBanner) {
          spNodeGovMap.set(child, cloneSpGovState(state));
          populateSpotifyScope(child);
          state = {
            headingCls: SP_H_NONLIB,
            lastWasHeading: false,
            crossedGrid: true,
            crossedClosedSection: true,
            fromPopulatedCardBanner: true,
          };
          sawHeading = true;
          sawClosedBoundary = true;
          continue;
        }
      }
      if (isInteractiveOrHiddenSpotifyControl(child) && !childMeta.isGrid) {
        continue;
      }
      if (childMeta.isGrid) {
        spNodeGovMap.set(child, cloneSpGovState(state));
        // Independently establish heading ownership for any nested sub-grids inside this grid container (P1-11-B)
        populateSpotifyScope(child);
        sawGrid = true;
        state.lastWasHeading = false;
        if (state.headingCls.hasAny) {
          state.crossedGrid = true;
        }
        continue;
      }
      if (childMeta.isSingleCard) {
        sawGrid = true;
        state.lastWasHeading = false;
        if (state.headingCls.hasAny) {
          state.crossedGrid = true;
        }
        continue;
      }
      if (isNonGridClosedSectionElement(child)) {
        spNodeGovMap.set(child, cloneSpGovState(state));
        populateSpotifyScope(child);
        state = {
          headingCls: SP_H_NONE,
          lastWasHeading: false,
          crossedGrid: false,
          crossedClosedSection: true,
          fromPopulatedCardBanner: false,
        };
        sawClosedBoundary = true;
        continue;
      }
      if (isNeutralSpotifyWrapper(child)) {
        const sub = walkSpotifyScopeChildren(child, state);
        sawHeading = sawHeading || sub.sawHeading;
        sawGrid = sawGrid || sub.sawGrid;
        sawClosedBoundary = sawClosedBoundary || sub.sawClosedBoundary;
        const hasTrailingUnconsumedHeading =
          sub.state.headingCls.hasAny && !sub.state.crossedGrid;
        if (sub.sawHeading && sub.sawGrid && !hasTrailingUnconsumedHeading) {
          const endedWithNonLib = Boolean(sub.state.headingCls.hasNonLib);
          state = {
            headingCls: endedWithNonLib ? SP_H_NONLIB : SP_H_NONE,
            lastWasHeading: false,
            crossedGrid: endedWithNonLib,
            crossedClosedSection: true,
            fromPopulatedCardBanner: endedWithNonLib,
          };
          sawClosedBoundary = true;
        } else {
          state = sub.state;
        }
        continue;
      }
    }
    return { state, sawHeading, sawGrid, sawClosedBoundary };
  };

  const populateSpotifyScope = (scopeRoot) => {
    walkSpotifyScopeChildren(scopeRoot, {
      headingCls: SP_H_NONE,
      lastWasHeading: false,
      crossedGrid: false,
      crossedClosedSection: false,
    });
  };

  // Reads all leading region header children of containerEl strictly BEFORE any grid, show-card, or closed section child,
  // peeling into leading neutral wrappers so inner leading headings (e.g. <div><h2>Browse</h2><article>...</article></div>)
  // are never hidden from enclosing grid qualification (P1-11-B, P1-10/11-C & P2-01).
  const findLeadingDirectHeadingClass = (containerEl) => {
    if (!containerEl) return SP_H_NONE;
    const cached = spLeadingHeadingsCache.get(containerEl);
    if (cached !== undefined) return cached;
    const cmRoot = getSpMeta(containerEl);
    if (cmRoot.isHidden || cmRoot.isSingleCard) {
      spLeadingHeadingsCache.set(containerEl, SP_H_NONE);
      return SP_H_NONE;
    }
    // Seed cache with SP_H_NONE before recursion to guarantee termination on any synthetic cycle.
    spLeadingHeadingsCache.set(containerEl, SP_H_NONE);
    let outCls = SP_H_NONE;
    const chList = cmRoot.children;
    for (let i = 0; i < chList.length; i++) {
      const child = chList[i];
      const childMeta = getSpMeta(child);
      if (childMeta.isHidden) continue;
      const childRole = ((child.getAttribute && child.getAttribute('role')) || '').trim().toLowerCase();
      const isExplicitSec = isSectionBoundaryTag(child) || childRole === 'region';
      if (isExplicitSec || childMeta.isGrid || childMeta.isSingleCard) {
        break;
      }
      if (
        childMeta.hasDescendantGrid ||
        childMeta.hasDescendantShowCard ||
        childMeta.distinctShowIdsUpTo2.length > 1
      ) {
        if (!isDisallowedLandmarkNode(child)) {
          const childTid = ((child.getAttribute && child.getAttribute('data-testid')) || '').trim();
          const childLabels = extractElementAccessibleLabels(child);
          const childTitle = ((child.getAttribute && child.getAttribute('title')) || '').trim();
          const isClosedChild =
            isNegativeTestId(childTid) ||
            isPositiveLibraryTestId(childTid) ||
            childLabels.length > 0 ||
            Boolean(childTitle);
          if (!isClosedChild) {
            outCls = mergeSpHeadingClass(outCls, findLeadingDirectHeadingClass(child));
          }
        }
        break;
      }
      const childCls = classifyInlineOrLeadingHeadingNode(child);
      if (childCls.hasAny) {
        outCls = mergeSpHeadingClass(outCls, childCls);
        continue;
      }
      if (childMeta.hasShowLink) {
        break;
      }
    }
    spLeadingHeadingsCache.set(containerEl, outCls);
    return outCls;
  };

  const isPositivelyIdentifiedSavedLibraryContainer = (el) => {
    let cur = el;
    let foundPositiveEvidence = false;
    let establishedIndependentSection = false;
    let crossedAnyClosedSection = false;
    let reachedMain = false;

    while (cur && cur !== document.body) {
      if (cur.tagName === 'HEADER' || isDisallowedLandmarkNode(cur)) {
        return false;
      }
      const isMainRoot = cur.tagName === 'MAIN';
      if (isMainRoot) {
        reachedMain = true;
      }
      const rawTid = ((cur.getAttribute && (cur.getAttribute('data-testid') || '')) || '').trim();
      if (isNegativeTestId(rawTid)) {
        return false;
      }
      const regionLabels = extractElementAccessibleLabels(cur);
      if (regionLabels.some(isNonLibraryLabel)) {
        return false;
      }
      const ownTitleAttr = ((cur.getAttribute && cur.getAttribute('title')) || '').trim();
      if (ownTitleAttr && isNonLibraryLabel(ownTitleAttr)) {
        return false;
      }
      const hasAllPositiveOwnLabels =
        (regionLabels.length > 0 && regionLabels.every(isPositiveLibraryLabel)) ||
        (regionLabels.length === 0 && Boolean(ownTitleAttr && isPositiveLibraryLabel(ownTitleAttr)));

      let ownGridHasExplicitPosHeadingOrLabel = false;
      if (cur === el) {
        const ownGridHeadingCls = findLeadingDirectHeadingClass(el);
        if (!ownGridHeadingCls.hasNonLib && ownGridHeadingCls.hasAny && ownGridHeadingCls.allPos) {
          foundPositiveEvidence = true;
          ownGridHasExplicitPosHeadingOrLabel = true;
        }
        if (isPositiveLibraryTestId(rawTid)) {
          foundPositiveEvidence = true;
        }
        if (hasAllPositiveOwnLabels) {
          foundPositiveEvidence = true;
          ownGridHasExplicitPosHeadingOrLabel = true;
        }
      } else if (!isMainRoot && !isGridLikeNode(cur)) {
        if (hasAllPositiveOwnLabels || isPositiveLibraryTestId(rawTid)) {
          if (!crossedAnyClosedSection) {
            foundPositiveEvidence = true;
            establishedIndependentSection = true;
          }
        }
      } else if (isMainRoot && !crossedAnyClosedSection && hasAllPositiveOwnLabels) {
        foundPositiveEvidence = true;
      }

      if (!isMainRoot) {
        const gov = spNodeGovMap.get(cur);
        if (gov) {
          if (!gov.crossedGrid) {
            if (gov.headingCls.hasNonLib) {
              return false;
            }
            if (!crossedAnyClosedSection && gov.headingCls.hasAny && gov.headingCls.allPos) {
              foundPositiveEvidence = true;
              establishedIndependentSection = true;
            }
          } else if (
            !establishedIndependentSection &&
            !(gov.fromPopulatedCardBanner && ownGridHasExplicitPosHeadingOrLabel)
          ) {
            if (gov.headingCls.hasNonLib) {
              return false;
            }
            if (!crossedAnyClosedSection && gov.headingCls.hasAny && gov.headingCls.allPos) {
              foundPositiveEvidence = true;
              establishedIndependentSection = true;
            }
          }
          if (gov.crossedClosedSection) {
            crossedAnyClosedSection = true;
          }
        }
      }

      if (isMainRoot) {
        break;
      }
      cur = cur.parentElement;
    }
    return reachedMain && foundPositiveEvidence;
  };

  const contributionsByContainer = new Map();
  const containerOverflowIdsByContainer = new Map();
  const validAnchorsByContainer = new Map();
  const ancestorsByContainer = new Map();
  const verifiedHostsByContainer = new Map();
  const knownContainers = new Set();
  const unrevokedContainers = new Set();
  let latestValidContainers = [];
  let abortedBySurfaceDrift = null;

  const isPositiveSpotifyLibraryContextNode = (anc, activeMain) => {
    if (!anc || anc === activeMain || isGridLikeNode(anc) || isDisallowedLandmarkNode(anc)) {
      return false;
    }
    const tid = ((anc.getAttribute && anc.getAttribute('data-testid')) || '').trim();
    if (isNegativeTestId(tid)) return false;
    const labels = extractElementAccessibleLabels(anc);
    if (labels.some(isNonLibraryLabel)) return false;
    const ownTitleAttr = ((anc.getAttribute && anc.getAttribute('title')) || '').trim();
    if (ownTitleAttr && isNonLibraryLabel(ownTitleAttr)) return false;
    const leadCls = findLeadingDirectHeadingClass(anc);
    if (leadCls.hasNonLib) return false;
    const gov = spNodeGovMap.get(anc);
    if (gov && gov.headingCls.hasNonLib) return false;
    return (
      isPositiveLibraryTestId(tid) ||
      (labels.length > 0 && labels.every(isPositiveLibraryLabel)) ||
      (labels.length === 0 && Boolean(ownTitleAttr && isPositiveLibraryLabel(ownTitleAttr))) ||
      (leadCls.hasAny && leadCls.allPos) ||
      Boolean(gov && gov.headingCls.hasAny && gov.headingCls.allPos)
    );
  };

  const captureAncestorsToMain = (el) => {
    const chain = [];
    let cur = el ? el.parentElement : null;
    while (cur && cur !== document.body) {
      chain.push(cur);
      if (cur.tagName === 'MAIN') break;
      cur = cur.parentElement;
    }
    return chain;
  };

  const captureVerifiedCollectionHosts = (el, activeMain) => {
    const hosts = [];
    let cur = el ? el.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const insideMain = Boolean(activeMain.contains(cur) && cur !== activeMain);
      const relatedToMain = insideMain || cur === activeMain || Boolean(cur.contains && cur.contains(activeMain));
      if (relatedToMain) {
        // Record EVERY independent material qualification on each host so combined viewport + positive-library
        // elements never lose their positive-label requirement (P1-10/11-C Part B)!
        const requiresViewport = isSpotifyScrollViewportElement(cur);
        const requiresPositiveContext = insideMain && isPositiveSpotifyLibraryContextNode(cur, activeMain);
        if (requiresViewport || requiresPositiveContext) {
          hosts.push({
            el: cur,
            requiresViewport,
            requiresPositiveContext,
            insideMain,
          });
        }
      }
      cur = cur.parentElement;
    }
    return hosts;
  };

  const hasDisconnectedContainerContextInvalidated = (cand, activeMain, liveAcceptedCount) => {
    if (!activeMain || activeMain !== pinnedCollectionMain || isSpotifyElementHiddenOrInert(activeMain)) {
      return true;
    }
    // When zero live saved-library containers remain mounted and newly mounted non-library content (e.g. Browse
    // section/grid/heading) replaced the collection inside <main>, fail closed immediately (P1-10/11-C Part B)!
    if (liveAcceptedCount === 0 && hasNewlyMountedNonLibEvidence) {
      return true;
    }
    const verifiedHosts = verifiedHostsByContainer.get(cand) || [];
    if (verifiedHosts.length === 0) {
      return true;
    }
    let survivingQualifiedHosts = 0;
    let hasSurvivingPositiveHost = false;
    for (const vh of verifiedHosts) {
      const hostEl = vh.el;
      const isConnected = Boolean(document.documentElement && document.documentElement.contains(hostEl));
      if (!isConnected) {
        // An inner wrapper unmounted together with a remounted grid is tolerated ONLY when a qualifying outer host
        // survives AND live saved-library remount succeeded (checked below).
        if (liveAcceptedCount === 0) {
          return true;
        }
        continue;
      }
      const related = Boolean(activeMain.contains(hostEl) || (hostEl.contains && hostEl.contains(activeMain)));
      if (!related || isSpotifyElementHiddenOrInert(hostEl)) {
        return true;
      }
      if (vh.requiresViewport && !isSpotifyScrollViewportElement(hostEl)) {
        return true;
      }
      if (
        vh.requiresPositiveContext &&
        (!activeMain.contains(hostEl) || !isPositiveSpotifyLibraryContextNode(hostEl, activeMain))
      ) {
        return true;
      }
      survivingQualifiedHosts += 1;
      if (vh.requiresPositiveContext) {
        hasSurvivingPositiveHost = true;
      }
    }
    if (survivingQualifiedHosts === 0) {
      return true;
    }
    const chain = ancestorsByContainer.get(cand) || [];
    const innerChain = chain.filter((a) => a && a !== activeMain);
    let connectedInnerAncestors = 0;
    for (const anc of chain) {
      const ancConnected = Boolean(activeMain.contains(anc) || anc === activeMain);
      if (!ancConnected) continue;
      if (anc !== activeMain) {
        connectedInnerAncestors += 1;
      }
      if (isSpotifyElementHiddenOrInert(anc)) return true;
      if (isDisallowedLandmarkNode(anc)) return true;
      const ancTid = ((anc.getAttribute && anc.getAttribute('data-testid')) || '').trim();
      if (isNegativeTestId(ancTid)) return true;
      if (extractElementAccessibleLabels(anc).some(isNonLibraryLabel)) return true;
      const ancTitle = ((anc.getAttribute && anc.getAttribute('title')) || '').trim();
      if (ancTitle && isNonLibraryLabel(ancTitle)) return true;
      if (anc !== activeMain) {
        if (findLeadingDirectHeadingClass(anc).hasNonLib) return true;
        const gov = spNodeGovMap.get(anc);
        if (gov && gov.headingCls.hasNonLib) return true;
      }
    }
    if (!hasSurvivingPositiveHost && liveAcceptedCount === 0) {
      if (innerChain.length === 0 || connectedInnerAncestors === 0) {
        return true;
      }
    }
    return false;
  };

  const buildDeduplicatedEntries = () => {
    const merged = new Map();
    const overflowIds = new Set();
    for (const cMap of contributionsByContainer.values()) {
      for (const [sid, entry] of cMap.entries()) {
        if (!merged.has(sid)) {
          if (merged.size < 250) {
            merged.set(sid, entry);
          } else {
            overflowIds.add(sid);
          }
        }
      }
    }
    for (const cOverflowSet of containerOverflowIdsByContainer.values()) {
      for (const sid of cOverflowSet) {
        if (!merged.has(sid)) {
          overflowIds.add(sid);
        }
      }
    }
    return {
      entries: Array.from(merged.values()),
      truncatedCount: overflowIds.size,
    };
  };

  const collectNow = () => {
    const surfaceCheck = verifySpotifySurfaceState();
    const abortCollection = (signedOut) => {
      abortedBySurfaceDrift = { ok: false, signedOut: Boolean(signedOut) };
      contributionsByContainer.clear();
      containerOverflowIdsByContainer.clear();
      validAnchorsByContainer.clear();
      unrevokedContainers.clear();
    };
    if (!surfaceCheck.ok) {
      abortCollection(surfaceCheck.signedOut);
      return;
    }
    spNodeGovMap = new WeakMap();
    spAccessibleLabelsCache = new WeakMap();
    spHeadingTextsCache = new WeakMap();
    spHeadingMetaCache = new WeakMap();
    spWrapperSubtreeCache = new WeakMap();
    spWrapperHeadingClassCache = new WeakMap();
    spLabelInfoCache = new Map();
    spLeadingHeadingsCache = new WeakMap();
    spDomMetaMap = new WeakMap();
    spVisibleSubtreeTextCache = new WeakMap();
    spVerifiedCardTitleHeadings = new WeakSet();
    liveGridsInCurMain = [];
    liveVerticalScrollersInCurMain = [];
    hasNewlyMountedNonLibEvidence = false;

    const curMain = surfaceCheck.activeMain;
    const mainTitleAttr = ((curMain.getAttribute && curMain.getAttribute('title')) || '').trim();
    if (
      extractElementAccessibleLabels(curMain).some(isNonLibraryLabel) ||
      (mainTitleAttr && isNonLibraryLabel(mainTitleAttr))
    ) {
      abortCollection(false);
      return;
    }

    const hadValidatedContainersBefore =
      unrevokedContainers.size > 0 || contributionsByContainer.size > 0;
    precomputeSpotifyDomMeta(curMain, curMain, hadValidatedContainersBefore);
    populateSpotifyScope(curMain);

    const liveGrids = liveGridsInCurMain;
    for (const g of liveGrids) {
      knownContainers.add(g);
    }

    const acceptedNow = [];
    const disconnectedRetainedCandidates = [];
    for (const cand of Array.from(knownContainers)) {
      const stillConnectedInMain = Boolean(curMain.contains(cand));
      if (stillConnectedInMain && !isSpotifyElementHiddenOrInert(cand)) {
        if (isGridLikeNode(cand) && isPositivelyIdentifiedSavedLibraryContainer(cand)) {
          acceptedNow.push(cand);
          unrevokedContainers.add(cand);
          ancestorsByContainer.set(cand, captureAncestorsToMain(cand));
          verifiedHostsByContainer.set(cand, captureVerifiedCollectionHosts(cand, curMain));
        } else {
          contributionsByContainer.delete(cand);
          containerOverflowIdsByContainer.delete(cand);
          validAnchorsByContainer.delete(cand);
          unrevokedContainers.delete(cand);
        }
      } else if (stillConnectedInMain && isSpotifyElementHiddenOrInert(cand)) {
        contributionsByContainer.delete(cand);
        containerOverflowIdsByContainer.delete(cand);
        validAnchorsByContainer.delete(cand);
        unrevokedContainers.delete(cand);
      } else if (unrevokedContainers.has(cand)) {
        disconnectedRetainedCandidates.push(cand);
      }
    }

    const getDepthInMain = (el) => {
      let d = 0;
      let p = el;
      while (p && p !== curMain && p !== document.body) {
        d += 1;
        p = p.parentElement;
      }
      return d;
    };
    const acceptedBottomUp = acceptedNow
      .slice()
      .sort((a, b) => getDepthInMain(b) - getDepthInMain(a));
    const verifiedAnchorsByContainer = new Map();

    for (const root of acceptedBottomUp) {
      let containerMap = contributionsByContainer.get(root);
      if (!containerMap) {
        containerMap = new Map();
        contributionsByContainer.set(root, containerMap);
      }
      let containerOverflowSet = containerOverflowIdsByContainer.get(root);
      if (!containerOverflowSet) {
        containerOverflowSet = new Set();
        containerOverflowIdsByContainer.set(root, containerOverflowSet);
      }
      let anchorMap = validAnchorsByContainer.get(root);
      if (!anchorMap) {
        anchorMap = new Map();
        validAnchorsByContainer.set(root, anchorMap);
      }
      let sawNonLibInsideAcceptedRoot = false;
      const verifiedInCurrentHarvest = new Set();
      verifiedAnchorsByContainer.set(root, verifiedInCurrentHarvest);

      const recordVerifiedShowAnchor = (anchor, showId, cardEl) => {
        if (!anchor || !showId || getSpMeta(anchor).isHidden) return;
        const rawTitle = extractVisibleSpotifySubtreeText(anchor).trim();
        const subtitleNode =
          cardEl && cardEl.querySelector
            ? cardEl.querySelector(
                'p:nth-of-type(2), span[data-encore-id="text"]:nth-of-type(2), [data-testid*="subtitle"]'
              )
            : null;
        const publisher =
          subtitleNode && !isSpotifyElementHiddenOrInert(subtitleNode)
            ? extractVisibleSpotifySubtreeText(subtitleNode).trim()
            : '';
        if (rawTitle && rawTitle.length <= 240) {
          verifiedInCurrentHarvest.add(anchor);
          let validSet = anchorMap.get(showId);
          if (!validSet) {
            validSet = new Set();
            anchorMap.set(showId, validSet);
          }
          validSet.add(anchor);
          if (!containerMap.has(showId)) {
            if (containerMap.size < 2000) {
              containerMap.set(showId, {
                showId,
                title: rawTitle,
                publisher: publisher !== rawTitle ? publisher.slice(0, 240) : '',
              });
            } else {
              containerOverflowSet.add(showId);
            }
          }
        }
      };

      // Separate show-title metadata from section-ownership metadata (P1-11-B):
      // data-testid is always structural; aria-label / aria-labelledby / title matching the card's own
      // visible show title (e.g. "Popular Front", "Uncharted") is show-title metadata, NOT promotional ownership!
      const hasNegativeWrapperOrAnchorEvidence = (el, allowedShowTitle) => {
        if (!el || !el.getAttribute) return false;
        const tid = (el.getAttribute('data-testid') || '').trim();
        if (isNegativeTestId(tid)) return true;
        const labels = extractElementAccessibleLabels(el);
        for (let i = 0; i < labels.length; i++) {
          const lbl = labels[i];
          if ((!allowedShowTitle || lbl !== allowedShowTitle) && isNonLibraryLabel(lbl)) {
            return true;
          }
        }
        const ownTitle = (el.getAttribute('title') || '').trim();
        if (
          ownTitle &&
          (!allowedShowTitle || ownTitle !== allowedShowTitle) &&
          isNonLibraryLabel(ownTitle)
        ) {
          return true;
        }
        return false;
      };

      const harvestAnchorsInsideApprovedCard = (subNode, cardEl, cardShowTitle) => {
        const sm = getSpMeta(subNode);
        if (!subNode || sm.isHidden || !sm.hasShowLink) return;
        if (subNode !== cardEl && (sm.isGrid || isDisallowedLandmarkNode(subNode))) return;
        if (subNode.tagName === 'A' && sm.ownShowId) {
          const visibleAnchorTitle = extractVisibleSpotifySubtreeText(subNode).trim();
          if (!visibleAnchorTitle) return;
          if (hasNegativeWrapperOrAnchorEvidence(subNode, visibleAnchorTitle)) {
            sawNonLibInsideAcceptedRoot = true;
            return;
          }
          recordVerifiedShowAnchor(subNode, sm.ownShowId, cardEl);
          return;
        }
        if (subNode !== cardEl && hasNegativeWrapperOrAnchorEvidence(subNode, cardShowTitle)) {
          sawNonLibInsideAcceptedRoot = true;
          return;
        }
        const ch = sm.children;
        for (let i = 0; i < ch.length; i++) {
          harvestAnchorsInsideApprovedCard(ch[i], cardEl, cardShowTitle);
        }
      };

      // Streaming document-order card & inline-heading walk inside each accepted grid (P1-11-B, P1-10/11-C & P2-01):
      const walkAcceptedGridNode = (node, scopeDisallowed, stream) => {
        const nm = getSpMeta(node);
        if (!node || nm.isHidden) {
          return { state: stream, sawHeading: false, sawCard: false };
        }
        if (node !== root && nm.isGrid) {
          if (
            !unrevokedContainers.has(node) ||
            scopeDisallowed ||
            stream.headingCls.hasNonLib
          ) {
            sawNonLibInsideAcceptedRoot = true;
          }
          return {
            state: { headingCls: SP_H_NONE, lastWasHeading: false },
            sawHeading: false,
            sawCard: true,
          };
        }
        if (node !== root && isDisallowedLandmarkNode(node)) {
          return { state: stream, sawHeading: false, sawCard: false };
        }
        const nRole = ((node.getAttribute && node.getAttribute('role')) || '').trim().toLowerCase();
        const isExplicitSectionOrRegion =
          node !== root && (isSectionBoundaryTag(node) || nRole === 'region');

        if (
          node !== root &&
          !isExplicitSectionOrRegion &&
          (node.tagName === 'HEADER' ||
            (!nm.isSingleCard &&
              !nm.hasDescendantShowCard &&
              !nm.hasDescendantGrid &&
              (!nm.hasShowLink || canClassifyShowLinkWrapperAsBanner(node))))
        ) {
          const hCls = classifyInlineOrLeadingHeadingNode(node);
          if (hCls.hasAny) {
            if (hCls.hasNonLib) {
              sawNonLibInsideAcceptedRoot = true;
            }
            const nextHeading = stream.lastWasHeading
              ? mergeSpHeadingClass(stream.headingCls, hCls)
              : hCls;
            const bannerHasOwnItems = nm.hasShowLink;
            return {
              state: { headingCls: nextHeading, lastWasHeading: !bannerHasOwnItems },
              sawHeading: true,
              sawCard: bannerHasOwnItems,
            };
          }
          if (node.tagName === 'HEADER' && !nm.hasShowLink) {
            return { state: stream, sawHeading: false, sawCard: false };
          }
        }

        if (node !== root && nm.isSingleCard) {
          const cardAnchor = nm.firstShowAnchor;
          const cardShowTitle = cardAnchor
            ? extractVisibleSpotifySubtreeText(cardAnchor).trim()
            : '';
          const ownCardDisallowed = hasNegativeWrapperOrAnchorEvidence(node, cardShowTitle);
          if (ownCardDisallowed || scopeDisallowed || stream.headingCls.hasNonLib) {
            sawNonLibInsideAcceptedRoot = true;
          } else {
            harvestAnchorsInsideApprovedCard(node, node, cardShowTitle);
          }
          return {
            state: { headingCls: stream.headingCls, lastWasHeading: false },
            sawHeading: false,
            sawCard: true,
          };
        }

        if (node.tagName === 'A' && nm.ownShowId) {
          const rawShowName = extractVisibleSpotifySubtreeText(node).trim();
          const ownAnchorDisallowed =
            !rawShowName || hasNegativeWrapperOrAnchorEvidence(node, rawShowName);
          if (scopeDisallowed || ownAnchorDisallowed || stream.headingCls.hasNonLib) {
            if (rawShowName) {
              sawNonLibInsideAcceptedRoot = true;
            }
          } else {
            recordVerifiedShowAnchor(node, nm.ownShowId, node.parentElement);
          }
          return {
            state: { headingCls: stream.headingCls, lastWasHeading: false },
            sawHeading: false,
            sawCard: true,
          };
        }

        if (
          node !== root &&
          (node.tagName === 'BUTTON' ||
            node.tagName === 'INPUT' ||
            node.tagName === 'SELECT' ||
            node.tagName === 'TEXTAREA' ||
            node.tagName === 'A')
        ) {
          return { state: stream, sawHeading: false, sawCard: false };
        }

        const ownTid = node !== root ? ((node.getAttribute && node.getAttribute('data-testid')) || '').trim() : '';
        const ownLabels = node !== root ? getEffectiveNonShowLabels(node) : [];
        const ownTitleAttr = node !== root ? getEffectiveNonShowTitleAttr(node) : '';
        const isSectionLocalHeaderWithItems =
          node !== root && node.tagName === 'HEADER' && nm.hasShowLink;
        const isClosedSubContainer =
          node !== root &&
          (isExplicitSectionOrRegion ||
            isSectionLocalHeaderWithItems ||
            isNegativeTestId(ownTid) ||
            isPositiveLibraryTestId(ownTid) ||
            ownLabels.length > 0 ||
            Boolean(ownTitleAttr));

        if (isClosedSubContainer) {
          const leadSubCls = !isExplicitSectionOrRegion
            ? findLeadingDirectHeadingClass(node)
            : SP_H_NONE;
          const ownNeg =
            isNegativeTestId(ownTid) ||
            ownLabels.some(isNonLibraryLabel) ||
            Boolean(ownTitleAttr && isNonLibraryLabel(ownTitleAttr)) ||
            leadSubCls.hasNonLib;
          if (ownNeg) {
            sawNonLibInsideAcceptedRoot = true;
          }
          const ownPos =
            !ownNeg &&
            (isPositiveLibraryTestId(ownTid) ||
              (ownLabels.length > 0 && ownLabels.every(isPositiveLibraryLabel)) ||
              (ownLabels.length === 0 && Boolean(ownTitleAttr && isPositiveLibraryLabel(ownTitleAttr))));
          const childDisallowed =
            scopeDisallowed || ownNeg || (!ownPos && stream.headingCls.hasNonLib);
          let innerStream = { headingCls: SP_H_NONE, lastWasHeading: false };
          const ch = nm.children;
          for (let i = 0; i < ch.length; i++) {
            const sub = walkAcceptedGridNode(ch[i], childDisallowed, innerStream);
            innerStream = sub.state;
          }
          const nextOuterHeadingCls =
            !isExplicitSectionOrRegion && ownNeg ? SP_H_NONLIB : SP_H_NONE;
          return {
            state: { headingCls: nextOuterHeadingCls, lastWasHeading: false },
            sawHeading: Boolean(!isExplicitSectionOrRegion && ownNeg),
            sawCard: true,
          };
        }

        let curStream = stream;
        let subSawHeading = false;
        let subSawCard = false;
        let sawCardBeforeFirstNegHeading = false;
        let sawLeadingNegHeading = false;
        let trailingUnconsumedHeading = false;
        const ch = nm.children;
        for (let i = 0; i < ch.length; i++) {
          const sub = walkAcceptedGridNode(ch[i], scopeDisallowed, curStream);
          curStream = sub.state;
          if (!sawCardBeforeFirstNegHeading && !sawLeadingNegHeading) {
            if (sub.sawHeading && sub.state.headingCls.hasNonLib) {
              sawLeadingNegHeading = true;
            } else if (sub.sawCard) {
              sawCardBeforeFirstNegHeading = true;
            }
          }
          if (sub.sawHeading && !sub.sawCard) {
            subSawHeading = true;
            trailingUnconsumedHeading = true;
          } else if (sub.sawCard) {
            subSawCard = true;
            if (sub.sawHeading) {
              subSawHeading = true;
            }
            trailingUnconsumedHeading = Boolean(sub.state.lastWasHeading);
          }
        }
        if (
          node !== root &&
          subSawHeading &&
          subSawCard &&
          !trailingUnconsumedHeading &&
          !(sawLeadingNegHeading && curStream.headingCls.hasNonLib)
        ) {
          return {
            state: { headingCls: SP_H_NONE, lastWasHeading: false },
            sawHeading: true,
            sawCard: true,
          };
        }
        return { state: curStream, sawHeading: subSawHeading, sawCard: subSawCard };
      };

      walkAcceptedGridNode(root, false, { headingCls: SP_H_NONE, lastWasHeading: false });

      // If a grid (initial or surviving) mounts zero verified saved items while displaying non-library/Browse/nested-promo content,
      // revoke its collection ownership immediately so stale observations and pure-Browse grids never survive (P1-11-B, P1-10/11-C)!
      if (verifiedInCurrentHarvest.size === 0 && sawNonLibInsideAcceptedRoot) {
        contributionsByContainer.delete(root);
        containerOverflowIdsByContainer.delete(root);
        validAnchorsByContainer.delete(root);
        unrevokedContainers.delete(root);
        verifiedAnchorsByContainer.delete(root);
      }
    }

    latestValidContainers = acceptedNow.filter((c) => unrevokedContainers.has(c));

    for (const cand of disconnectedRetainedCandidates) {
      if (hasDisconnectedContainerContextInvalidated(cand, curMain, latestValidContainers.length)) {
        contributionsByContainer.delete(cand);
        containerOverflowIdsByContainer.delete(cand);
        validAnchorsByContainer.delete(cand);
        unrevokedContainers.delete(cand);
      }
    }

    if (hadValidatedContainersBefore && latestValidContainers.length === 0 && unrevokedContainers.size === 0) {
      abortCollection(false);
      return;
    }

    // Refresh consecutive visible DOM baseline AFTER disconnected-container validation whenever any live or retained
    // library container survives: if a grid unmounts simultaneously with a Browse section hiding, this harvest drops
    // Browse from the visible snapshot so Browse reappearing in the next harvest is detected immediately (P1-10/11-C)!
    if (latestValidContainers.length > 0 || unrevokedContainers.size > 0) {
      lastLiveLibraryVisibleSigByEl = new WeakMap();
      recordBaselineLiveLibrarySubtree(curMain);
    }

    // Revalidate previously recorded anchors across EVERY retained container (both mounted and virtualized/disconnected!):
    // - Genuinely disconnected anchors (!document.documentElement.contains(prevAnchor)) remain preserved;
    // - Any anchor still connected in the live DOM that was not verified inside its originating container in this harvest
    //   (including cards reparented out of an unmounted saved grid into a mounted promotional grid!) is revoked immediately (P1-11-B).
    for (const [containerEl, anchorMap] of Array.from(validAnchorsByContainer.entries())) {
      const containerMap = contributionsByContainer.get(containerEl);
      const containerOverflowSet = containerOverflowIdsByContainer.get(containerEl);
      const verifiedForThisContainer = verifiedAnchorsByContainer.get(containerEl);
      for (const [recordedShowId, prevValidSet] of Array.from(anchorMap.entries())) {
        for (const prevAnchor of Array.from(prevValidSet)) {
          const anchorStillConnected = Boolean(
            document.documentElement && document.documentElement.contains(prevAnchor)
          );
          if (
            anchorStillConnected &&
            (!verifiedForThisContainer || !verifiedForThisContainer.has(prevAnchor))
          ) {
            prevValidSet.delete(prevAnchor);
          }
        }
        if (prevValidSet.size === 0) {
          anchorMap.delete(recordedShowId);
          if (containerMap) {
            containerMap.delete(recordedShowId);
          }
          if (containerOverflowSet) {
            containerOverflowSet.delete(recordedShowId);
          }
        }
      }
    }
  };
  collectNow();
  if (abortedBySurfaceDrift) {
    return {
      signedOut: abortedBySurfaceDrift.signedOut,
      invalidDocument: !abortedBySurfaceDrift.signedOut,
      entries: [],
      truncatedCount: 0,
    };
  }
  const resolveSpotifyScrollerCandidates = (activeMain) => {
    if (!activeMain || isSpotifyElementHiddenOrInert(activeMain)) return [];
    const seen = new Set();
    const rawList = [];
    const pushIfUsable = (cand) => {
      if (!cand || seen.has(cand)) return;
      if (typeof cand.scrollTop !== 'number' || Number.isNaN(cand.scrollTop)) return;
      if (cand === document.scrollingElement) {
        seen.add(cand);
        rawList.push(cand);
        return;
      }
      if (!document.documentElement || !document.documentElement.contains(cand)) return;
      if (isSpotifyElementHiddenOrInert(cand)) return;
      if (!isSpotifyScrollViewportElement(cand)) return;
      if (!activeMain.contains(cand) && !(cand.contains && cand.contains(activeMain))) return;
      seen.add(cand);
      rawList.push(cand);
    };
    const collectAncestorScrollers = (startNode) => {
      let cur = startNode;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        pushIfUsable(cur);
        cur = cur.parentElement;
      }
    };

    for (let gi = 0; gi < latestValidContainers.length; gi++) {
      collectAncestorScrollers(latestValidContainers[gi]);
    }
    for (let i = 0; i < liveVerticalScrollersInCurMain.length; i++) {
      pushIfUsable(liveVerticalScrollersInCurMain[i]);
    }
    collectAncestorScrollers(activeMain);
    if (document.scrollingElement) {
      pushIfUsable(document.scrollingElement);
    }

    // Prioritize confirmed positive vertical scroll range with remaining room ahead of completed positive-range scrollers,
    // unmeasured synthetic nodes (0/0), and measured zero-range overflow wrappers (scrollHeight <= clientHeight) (P2-05)!
    const getRangeTier = (el) => {
      const sh = typeof el.scrollHeight === 'number' && Number.isFinite(el.scrollHeight) ? el.scrollHeight : 0;
      const ch = typeof el.clientHeight === 'number' && Number.isFinite(el.clientHeight) ? el.clientHeight : 0;
      const st = typeof el.scrollTop === 'number' && Number.isFinite(el.scrollTop) ? el.scrollTop : 0;
      if (sh > ch && sh > 0) {
        return st + ch < sh - 1 ? 0 : 3;
      }
      if (sh === 0 && ch === 0) return 1;
      return 2;
    };
    return rawList
      .map((el, idx) => ({ el, idx, tier: getRangeTier(el) }))
      .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
      .map((item) => item.el);
  };

  if (!pinnedCollectionMain || isSpotifyElementHiddenOrInert(pinnedCollectionMain)) {
    return {
      signedOut: false,
      invalidDocument: true,
      entries: [],
      truncatedCount: 0,
      incompleteScroll: false,
    };
  }
  const countRecordedDistinctShows = () => {
    const ids = new Set();
    for (const [containerEl, cmap] of contributionsByContainer.entries()) {
      if (!unrevokedContainers.has(containerEl)) continue;
      for (const sid of cmap.keys()) ids.add(sid);
    }
    return ids.size;
  };
  const isScrollerRelevantToCollection = (sc, activeMain) => {
    if (!sc) return false;
    if (sc === document.scrollingElement || (sc.contains && sc.contains(activeMain))) {
      return true;
    }
    for (const uCont of unrevokedContainers) {
      if (
        sc === uCont ||
        (sc.contains && sc.contains(uCont)) ||
        (uCont.contains && uCont.contains(sc))
      ) {
        return true;
      }
      const savedAncs = ancestorsByContainer.get(uCont);
      if (savedAncs && savedAncs.includes(sc)) {
        return true;
      }
    }
    return false;
  };
  const gcdPositiveInts = (a, b) => {
    let x = Math.abs(Math.trunc(a || 0));
    let y = Math.abs(Math.trunc(b || 0));
    while (y) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x;
  };
  const smallestDivisorAtLeast = (g, minVal) => {
    if (g <= 0 || minVal > g) return minVal;
    for (let d = minVal; d <= g; d++) {
      if (g % d === 0) return d;
    }
    return minVal;
  };
  const minObservedTopByScroller = new Map();
  const maxCardHeightByScroller = new Map();
  const minColsByScroller = new Map();
  const colGcdByScroller = new Map();
  const seenShowIdsBeforeWinByScroller = new Map();
  const minEndByGroupKeyByScroller = new Map();
  const maxKnownMinEndYByScroller = new Map();
  const firstNonEmptyWindowByScroller = new Map();
  const lastNonEmptyWindowByScroller = new Map();
  const latestGeomByScroller = new Map();
  const inspectedRangesByScroller = new Map();
  const exactDocBoundsByScroller = new Map();
  const emptyBoundaryFlagsByScroller = new Map();
  const unverifiedCoverageScrollers = new Set();

  const resetTopDownScrollerCoverageState = (scroller) => {
    firstNonEmptyWindowByScroller.delete(scroller);
    lastNonEmptyWindowByScroller.delete(scroller);
    seenShowIdsBeforeWinByScroller.delete(scroller);
    minEndByGroupKeyByScroller.delete(scroller);
    maxKnownMinEndYByScroller.delete(scroller);
    latestGeomByScroller.delete(scroller);
    inspectedRangesByScroller.delete(scroller);
    exactDocBoundsByScroller.delete(scroller);
    emptyBoundaryFlagsByScroller.delete(scroller);
  };

  const isDocIntervalCoveredByInspectedRanges = (ranges, y0, y1) => {
    if (y1 <= y0 + 1e-6) return true;
    if (!ranges || ranges.length === 0) return false;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges[i][0] <= y0 + 1e-6 && y1 - 1e-6 <= ranges[i][1]) {
        return true;
      }
    }
    return false;
  };

  const getEffectiveMinColsForScroller = (scroller) => {
    const mc = minColsByScroller.get(scroller) || 1;
    const cg = colGcdByScroller.get(scroller) || 0;
    return smallestDivisorAtLeast(cg, mc);
  };

  const recomputeLastWindowMaxSpanForScroller = (scroller) => {
    const lw = lastNonEmptyWindowByScroller.get(scroller);
    if (!lw || lw.exactRows || !lw.runs || lw.runs.length === 0) return;
    const effMin = getEffectiveMinColsForScroller(scroller);
    let recomputedMax = 0;
    for (let i = 0; i < lw.runs.length; i++) {
      recomputedMax += Math.ceil(lw.runs[i].count / effMin) * lw.runs[i].h;
    }
    lw.maxSpan = recomputedMax;
  };

  const collectLiveScrollerCards = (scroller) => {
    let currentMaxH = 0;
    let liveAnchorCount = 0;
    const liveShowIds = new Set();
    const cardEntries = [];
    const seenCardKeys = new Set();
    for (const [contEl, anchorMap] of validAnchorsByContainer.entries()) {
      if (!unrevokedContainers.has(contEl) || !anchorMap) continue;
      for (const [sid, anchorSet] of anchorMap.entries()) {
        for (const anc of anchorSet) {
          if (
            !anc ||
            !document.documentElement ||
            !document.documentElement.contains(anc) ||
            (scroller.contains && !scroller.contains(anc))
          ) {
            continue;
          }
          liveAnchorCount += 1;
          liveShowIds.add(sid);
          let bestCardEl = anc;
          let explicitRowEl = null;
          let bestH = 0;
          let bestTop = null;
          let cur = anc;
          while (cur && cur !== scroller && cur !== document.body && cur !== document.documentElement) {
            const curRole = ((cur.getAttribute && cur.getAttribute('role')) || '').trim().toLowerCase();
            const isRowAnc = cur.tagName === 'TR' || curRole === 'row';
            if (isRowAnc && !explicitRowEl) {
              explicitRowEl = cur;
            }
            if (cur === anc || isRowAnc || (cur.matches && cur.matches(CARD_ITEM_SEL))) {
              let rectH = 0;
              let rectTop = null;
              if (typeof cur.getBoundingClientRect === 'function') {
                try {
                  const r = cur.getBoundingClientRect();
                  if (r && typeof r.height === 'number' && Number.isFinite(r.height)) {
                    rectH = r.height;
                  }
                  if (r && typeof r.top === 'number' && Number.isFinite(r.top)) {
                    rectTop = r.top;
                  }
                } catch {
                  // ignore synthetic rect failure
                }
              }
              const offH =
                typeof cur.offsetHeight === 'number' && Number.isFinite(cur.offsetHeight)
                  ? cur.offsetHeight
                  : 0;
              const h = Math.max(rectH, offH);
              if (!isRowAnc && cur !== anc && bestCardEl === anc) {
                bestCardEl = cur;
              }
              if (h >= bestH && h > 0) {
                bestH = h;
                bestTop = rectTop;
              }
            }
            cur = cur.parentElement;
          }
          if (bestH > currentMaxH) currentMaxH = bestH;
          if (!seenCardKeys.has(sid)) {
            seenCardKeys.add(sid);
            cardEntries.push({
              sid,
              cardEl: bestCardEl,
              explicitRowEl,
              h: bestH,
              top: bestTop,
            });
          }
        }
      }
    }
    return { liveAnchorCount, liveShowIds, currentMaxH, cardEntries };
  };

  const recordObservedScrollerTops = (activeMain) => {
    const cands = resolveSpotifyScrollerCandidates(activeMain);
    for (let i = 0; i < cands.length; i++) {
      const sc = cands[i];
      if (!sc || typeof sc.scrollTop !== 'number' || !Number.isFinite(sc.scrollTop)) continue;
      const prev = minObservedTopByScroller.get(sc);
      minObservedTopByScroller.set(
        sc,
        prev === undefined ? sc.scrollTop : Math.min(prev, sc.scrollTop)
      );
      if (isScrollerRelevantToCollection(sc, activeMain)) {
        const sh = typeof sc.scrollHeight === 'number' && Number.isFinite(sc.scrollHeight) ? sc.scrollHeight : 0;
        const ch = typeof sc.clientHeight === 'number' && Number.isFinite(sc.clientHeight) ? sc.clientHeight : 0;
        const st = sc.scrollTop;
        const snap = collectLiveScrollerCards(sc);
        if (snap.currentMaxH > 0) {
          const prevMax = maxCardHeightByScroller.get(sc) || 0;
          if (snap.currentMaxH > prevMax) {
            maxCardHeightByScroller.set(sc, snap.currentMaxH);
          }
        }
        const persistentMaxH = maxCardHeightByScroller.get(sc) || 0;
        if (ch > 0 && persistentMaxH >= ch) {
          unverifiedCoverageScrollers.add(sc);
        }

        const prevWinBefore = lastNonEmptyWindowByScroller.get(sc);
        if (
          prevWinBefore &&
          !prevWinBefore.exactRows &&
          prevWinBefore.runs &&
          prevWinBefore.runs.length > 0 &&
          st > prevWinBefore.top
        ) {
          const r0 = prevWinBefore.runs[0];
          const curMinCols = minColsByScroller.get(sc) || 1;
          if (
            r0 &&
            r0.count > curMinCols &&
            r0.h > 0 &&
            st <= prevWinBefore.top + r0.h &&
            (ch === 0 || r0.h <= ch) &&
            r0.sids.every((s) => !snap.liveShowIds.has(s))
          ) {
            minColsByScroller.set(sc, Math.max(curMinCols, r0.count));
            recomputeLastWindowMaxSpanForScroller(sc);
          }
        }

        let inspectedRanges = inspectedRangesByScroller.get(sc);
        if (!inspectedRanges) {
          inspectedRanges = [];
          inspectedRangesByScroller.set(sc, inspectedRanges);
        }
        if (ch > 0) {
          inspectedRanges.push([st, st + ch]);
        }

        if (snap.liveAnchorCount === 0) {
          if (sh > ch && sh > 0) {
            if (persistentMaxH === 0) {
              unverifiedCoverageScrollers.add(sc);
            } else if (st === 0 || st + ch >= sh - 1) {
              const flags = emptyBoundaryFlagsByScroller.get(sc) || { topEmpty: false, bottomEmpty: false };
              if (st === 0) flags.topEmpty = true;
              if (st + ch >= sh - 1) flags.bottomEmpty = true;
              emptyBoundaryFlagsByScroller.set(sc, flags);
            }
          }
          latestGeomByScroller.set(sc, {
            liveAnchorCount: 0,
            persistentMaxH,
            minSpan: 0,
            maxSpan: 0,
            candidateEnds: [],
          });
          continue;
        }

        let seenBefore = seenShowIdsBeforeWinByScroller.get(sc);
        if (!seenBefore) {
          seenBefore = new Set();
          seenShowIdsBeforeWinByScroller.set(sc, seenBefore);
        }
        let minEndMap = minEndByGroupKeyByScroller.get(sc);
        if (!minEndMap) {
          minEndMap = new Map();
          minEndByGroupKeyByScroller.set(sc, minEndMap);
        }
        let maxKnownMinEndY = maxKnownMinEndYByScroller.get(sc) || 0;

        const allMeasured =
          snap.cardEntries.length > 0 && snap.cardEntries.every((c) => c.h > 0);
        const hasExplicitRowWrappers =
          snap.cardEntries.length > 0 && snap.cardEntries.every((c) => Boolean(c.explicitRowEl));
        const hasFiniteRectTops =
          allMeasured && snap.cardEntries.every((c) => c.top !== null);
        let scrollerRectTop = 0;
        if (hasFiniteRectTops && typeof sc.getBoundingClientRect === 'function') {
          try {
            const sr = sc.getBoundingClientRect();
            if (sr && typeof sr.top === 'number' && Number.isFinite(sr.top)) {
              scrollerRectTop = sr.top;
            }
          } catch {
            // ignore synthetic scroller rect failure
          }
        }
        const scrollerClientTop =
          typeof sc.clientTop === 'number' && Number.isFinite(sc.clientTop) ? sc.clientTop : 0;
        const scrollerContentOriginTop = scrollerRectTop + scrollerClientTop;

        let minSpan = 0;
        let maxSpan = 0;
        let exactRows = false;
        let hasExactDocBounds = false;
        let winDocStart = 0;
        let winDocEnd = 0;
        let recordedRuns = [];
        const candidateEndsSet = new Set();

        if (allMeasured && (hasExplicitRowWrappers || hasFiniteRectTops)) {
          exactRows = true;
          const rowGroups = [];
          if (hasExplicitRowWrappers) {
            const byEl = new Map();
            for (let ci = 0; ci < snap.cardEntries.length; ci++) {
              const ce = snap.cardEntries[ci];
              const keyEl = ce.explicitRowEl || ce.cardEl;
              let grp = byEl.get(keyEl);
              if (!grp) {
                grp = { top: ce.top, h: 0, sids: [] };
                byEl.set(keyEl, grp);
                rowGroups.push(grp);
              }
              if (ce.h > grp.h) {
                grp.h = ce.h;
                if (ce.top !== null) grp.top = ce.top;
              }
              grp.sids.push(ce.sid);
            }
          } else {
            // O(1) per-card 3px vertical bucket map so 1,280+ row grids group in O(N) linear time (P2-01/P2-05)!
            const buckets = new Map();
            for (let ci = 0; ci < snap.cardEntries.length; ci++) {
              const ce = snap.cardEntries[ci];
              const bKey = Math.floor(ce.top / 3);
              let matched = null;
              for (let bk = bKey - 1; bk <= bKey + 1 && !matched; bk++) {
                const list = buckets.get(bk);
                if (!list) continue;
                for (let li = 0; li < list.length; li++) {
                  if (Math.abs(list[li].top - ce.top) <= 2) {
                    matched = list[li];
                    break;
                  }
                }
              }
              if (!matched) {
                matched = { top: ce.top, h: ce.h, sids: [ce.sid] };
                rowGroups.push(matched);
                let list = buckets.get(bKey);
                if (!list) {
                  list = [];
                  buckets.set(bKey, list);
                }
                list.push(matched);
              } else {
                if (ce.h > matched.h) matched.h = ce.h;
                matched.sids.push(ce.sid);
              }
            }
          }

          if (hasFiniteRectTops && rowGroups.every((g) => g.top !== null)) {
            hasExactDocBounds = true;
            winDocStart = Infinity;
            winDocEnd = -Infinity;
            for (let gi = 0; gi < rowGroups.length; gi++) {
              const grp = rowGroups[gi];
              const ds = st + (grp.top - scrollerContentOriginTop);
              const de = ds + grp.h;
              if (ds < winDocStart) winDocStart = ds;
              if (de > winDocEnd) winDocEnd = de;
              const gk = grp.sids.join('|');
              const prevEnd = minEndMap.get(gk) || 0;
              const bestEnd = Math.max(prevEnd, de);
              minEndMap.set(gk, bestEnd);
              if (bestEnd > maxKnownMinEndY) maxKnownMinEndY = bestEnd;
              candidateEndsSet.add(bestEnd);
            }
            const prevBounds = exactDocBoundsByScroller.get(sc);
            exactDocBoundsByScroller.set(sc, {
              minStart: prevBounds ? Math.min(prevBounds.minStart, winDocStart) : winDocStart,
              maxEnd: prevBounds ? Math.max(prevBounds.maxEnd, winDocEnd) : winDocEnd,
            });
            minSpan = Math.max(1, winDocEnd - st);
            maxSpan = Math.max(minSpan, winDocEnd - st);
            candidateEndsSet.add(winDocEnd);
          } else {
            let exactSum = 0;
            let runningEnd = st;
            for (let gi = 0; gi < rowGroups.length; gi++) {
              const grp = rowGroups[gi];
              exactSum += grp.h;
              const gk = grp.sids.join('|');
              const isBrandNew = grp.sids.every((s) => !seenBefore.has(s));
              const prevEnd = minEndMap.get(gk) || 0;
              const baseStart =
                gi === 0 ? (isBrandNew ? Math.max(st, maxKnownMinEndY) : st) : runningEnd;
              runningEnd = Math.max(prevEnd, baseStart + grp.h);
              minEndMap.set(gk, runningEnd);
              if (runningEnd > maxKnownMinEndY) maxKnownMinEndY = runningEnd;
              candidateEndsSet.add(runningEnd);
            }
            minSpan = exactSum;
            maxSpan = exactSum;
            candidateEndsSet.add(st + exactSum);
          }
        } else if (allMeasured) {
          // Conservative heterogeneous coordinate-free bound (P2-01 & P2-05):
          // Without coordinates or row wrappers, m cards of equal or unequal heights could share up to m columns,
          // so the ONLY universally proven lower bound on the mounted physical span is snap.currentMaxH!
          minSpan = snap.currentMaxH;
          maxSpan = snap.currentMaxH;
          const allSids = [];
          let isBrandNew = true;
          for (let ci = 0; ci < snap.cardEntries.length; ci++) {
            const sid = snap.cardEntries[ci].sid;
            allSids.push(sid);
            if (seenBefore.has(sid)) {
              isBrandNew = false;
            }
          }
          const rkAll = allSids.join('|');
          const baseStart = isBrandNew ? Math.max(st, maxKnownMinEndY) : st;
          const provenEnd = Math.max(minEndMap.get(rkAll) || 0, baseStart + minSpan);
          minEndMap.set(rkAll, provenEnd);
          if (provenEnd > maxKnownMinEndY) {
            maxKnownMinEndY = provenEnd;
          }
          candidateEndsSet.add(st + minSpan);
          candidateEndsSet.add(provenEnd);

          // Constant-bounded O(1) candidate tuple alignments for 1..4 columns (at most 4 * 64 = 256 iterations,
          // never scaling quadratically with height-run count on 1,280+ card wide grids!):
          if (snap.cardEntries.length <= 64) {
            for (let cCand = 1; cCand <= 4; cCand++) {
              let sp = 0;
              for (let idx = 0; idx < snap.cardEntries.length; idx += cCand) {
                let tupleMaxH = 0;
                const lim = Math.min(snap.cardEntries.length, idx + cCand);
                for (let j = idx; j < lim; j++) {
                  if (snap.cardEntries[j].h > tupleMaxH) {
                    tupleMaxH = snap.cardEntries[j].h;
                  }
                }
                sp += tupleMaxH;
                candidateEndsSet.add(st + sp);
                if (isBrandNew) {
                  candidateEndsSet.add(baseStart + sp);
                }
              }
            }
          }
        }

        maxKnownMinEndYByScroller.set(sc, maxKnownMinEndY);

        if (allMeasured && minSpan > 0 && !firstNonEmptyWindowByScroller.has(sc)) {
          firstNonEmptyWindowByScroller.set(sc, {
            top: st,
            hasExactDocBounds,
            winDocStart,
            minSpan,
          });
        }

        const prevWin = lastNonEmptyWindowByScroller.get(sc);
        if (prevWin && st > prevWin.top) {
          let sharedAny = false;
          for (const sid of snap.liveShowIds) {
            if (prevWin.showIds.has(sid)) {
              sharedAny = true;
              break;
            }
          }
          if (!sharedAny) {
            if (persistentMaxH === 0 || !allMeasured || ch <= 0) {
              unverifiedCoverageScrollers.add(sc);
            } else {
              // Select each side of the intermediate gap independently according to whether that window
              // carried exact document coordinates (P2-05):
              const gapLo = prevWin.hasExactDocBounds
                ? prevWin.winDocEnd
                : prevWin.top + prevWin.minSpan;
              const gapHi = hasExactDocBounds
                ? winDocStart
                : st + ch - minSpan;
              if (!isDocIntervalCoveredByInspectedRanges(inspectedRanges, gapLo, gapHi)) {
                unverifiedCoverageScrollers.add(sc);
              }
            }
          }
        }

        for (const sid of snap.liveShowIds) {
          seenBefore.add(sid);
        }
        const candidateEnds = Array.from(candidateEndsSet);
        lastNonEmptyWindowByScroller.set(sc, {
          top: st,
          exactRows,
          hasExactDocBounds,
          winDocStart,
          winDocEnd,
          runs: recordedRuns,
          minSpan,
          maxSpan,
          candidateEnds,
          showIds: snap.liveShowIds,
        });
        latestGeomByScroller.set(sc, {
          liveAnchorCount: snap.liveAnchorCount,
          persistentMaxH,
          minSpan,
          maxSpan,
          candidateEnds,
        });
      }
    }
  };
  const computeSafeScrollerStepDelta = (scroller, ch) => {
    if (ch <= 0) return 300;
    const geom = latestGeomByScroller.get(scroller);
    const persistentMaxH =
      (geom ? geom.persistentMaxH : maxCardHeightByScroller.get(scroller)) || 0;
    const st =
      typeof scroller.scrollTop === 'number' && Number.isFinite(scroller.scrollTop)
        ? scroller.scrollTop
        : 0;
    const sh =
      typeof scroller.scrollHeight === 'number' && Number.isFinite(scroller.scrollHeight)
        ? scroller.scrollHeight
        : 0;
    const minRowOverlap = Math.max(
      Math.ceil(ch * 0.5),
      persistentMaxH > 0 && persistentMaxH < ch ? Math.ceil(persistentMaxH) : 0
    );
    const fallbackStep = Math.max(1, Math.min(480, ch - minRowOverlap));
    const maxKnownMinEndY = maxKnownMinEndYByScroller.get(scroller) || 0;
    if (geom && geom.liveAnchorCount > 0 && geom.minSpan > 0) {
      const targetY = Math.max(st + geom.minSpan, maxKnownMinEndY);
      return Math.max(1, Math.min(ch, Math.floor(targetY - st)));
    }
    if (geom && geom.liveAnchorCount === 0) {
      let minPositiveDelta = Infinity;
      if (maxKnownMinEndY > st && (sh === 0 || maxKnownMinEndY < sh)) {
        minPositiveDelta = maxKnownMinEndY - st;
      }
      const prevWin = lastNonEmptyWindowByScroller.get(scroller);
      if (prevWin && prevWin.candidateEnds) {
        for (let i = 0; i < prevWin.candidateEnds.length; i++) {
          const ce = prevWin.candidateEnds[i];
          if (ce > st && (sh === 0 || ce < sh)) {
            const delta = ce - st;
            if (delta < minPositiveDelta) {
              minPositiveDelta = delta;
            }
          }
        }
      }
      if (Number.isFinite(minPositiveDelta)) {
        return Math.max(1, Math.min(ch, Math.ceil(minPositiveDelta)));
      }
    }
    return fallbackStep;
  };
  const hasRemainingPositiveScrollRangeForCollection = (activeMain) => {
    const checkList = resolveSpotifyScrollerCandidates(activeMain);
    for (let i = 0; i < checkList.length; i++) {
      const sc = checkList[i];
      if (!sc || !isScrollerRelevantToCollection(sc, activeMain)) continue;
      if (unverifiedCoverageScrollers.has(sc)) {
        return true;
      }
      const sh = typeof sc.scrollHeight === 'number' && Number.isFinite(sc.scrollHeight) ? sc.scrollHeight : 0;
      const ch = typeof sc.clientHeight === 'number' && Number.isFinite(sc.clientHeight) ? sc.clientHeight : 0;
      const st = typeof sc.scrollTop === 'number' && Number.isFinite(sc.scrollTop) ? sc.scrollTop : 0;
      const minTop = minObservedTopByScroller.has(sc) ? minObservedTopByScroller.get(sc) : st;
      if ((sh > ch && sh > 0 && st + ch < sh - 1) || minTop > 0) {
        return true;
      }
      const bFlags = emptyBoundaryFlagsByScroller.get(sc);
      const ranges = inspectedRangesByScroller.get(sc);
      const docBounds = exactDocBoundsByScroller.get(sc);
      const firstWin = firstNonEmptyWindowByScroller.get(sc);
      const lastWin = lastNonEmptyWindowByScroller.get(sc);
      const pMaxH = maxCardHeightByScroller.get(sc) || 0;
      if (sh > ch && sh > 0 && pMaxH > 0) {
        if (!firstWin || !lastWin) {
          return true;
        }
        const leadingEnd = firstWin.hasExactDocBounds
          ? docBounds
            ? Math.min(firstWin.winDocStart, docBounds.minStart)
            : firstWin.winDocStart
          : firstWin.top + ch - firstWin.minSpan;
        const trailingStart = lastWin.hasExactDocBounds
          ? docBounds
            ? Math.max(lastWin.winDocEnd, docBounds.maxEnd)
            : lastWin.winDocEnd
          : lastWin.top + lastWin.minSpan;
        if (
          (!firstWin.hasExactDocBounds && ch <= 0) ||
          (!lastWin.hasExactDocBounds && ch <= 0) ||
          !isDocIntervalCoveredByInspectedRanges(ranges, 0, leadingEnd) ||
          !isDocIntervalCoveredByInspectedRanges(ranges, trailingStart, sh)
        ) {
          return true;
        }
      } else if (bFlags && sh > ch && sh > 0 && (bFlags.topEmpty || bFlags.bottomEmpty)) {
        return true;
      }
    }
    return false;
  };
  recordObservedScrollerTops(pinnedCollectionMain);
  // If any relevant collection viewport started pre-scrolled (scrollTop > 0), rewind to 0 first so top rows are harvested (P2-05)!
  {
    let rewoundAny = false;
    const initialCands = resolveSpotifyScrollerCandidates(pinnedCollectionMain);
    for (let i = 0; i < initialCands.length; i++) {
      const sc = initialCands[i];
      if (
        !sc ||
        !isScrollerRelevantToCollection(sc, pinnedCollectionMain) ||
        typeof sc.scrollTop !== 'number' ||
        !Number.isFinite(sc.scrollTop) ||
        sc.scrollTop <= 0
      ) {
        continue;
      }
      const prevTop = sc.scrollTop;
      sc.scrollTop = 0;
      if (typeof sc.scrollTop === 'number' && !Number.isNaN(sc.scrollTop) && sc.scrollTop < prevTop) {
        rewoundAny = true;
        if (sc.scrollTop === 0) {
          resetTopDownScrollerCoverageState(sc);
        }
      }
    }
    if (rewoundAny) {
      await new Promise((r) => setTimeout(r, 85));
      collectNow();
      recordObservedScrollerTops(pinnedCollectionMain);
    }
  }
  const MAX_SPOTIFY_SCROLL_STEPS = 24;
  let incompleteScroll = false;
  for (let step = 0; step < MAX_SPOTIFY_SCROLL_STEPS; step++) {
    if (abortedBySurfaceDrift) break;
    const candidates = resolveSpotifyScrollerCandidates(pinnedCollectionMain);
    if (candidates.length === 0) break;
    const recordedBeforeStep = countRecordedDistinctShows();
    let advancedScroller = null;
    let advancedPrevTop = 0;
    let advancedStepDelta = 0;
    let attemptedAnyWrite = false;
    for (let ci = 0; ci < candidates.length; ci++) {
      const scroller = candidates[ci];
      if (!scroller || typeof scroller.scrollTop !== 'number' || Number.isNaN(scroller.scrollTop)) {
        continue;
      }
      const ch =
        typeof scroller.clientHeight === 'number' &&
        Number.isFinite(scroller.clientHeight) &&
        scroller.clientHeight > 0
          ? scroller.clientHeight
          : 0;
      const stepDelta = computeSafeScrollerStepDelta(scroller, ch);
      const prevTop = scroller.scrollTop;
      attemptedAnyWrite = true;
      scroller.scrollTop = prevTop + stepDelta;
      if (
        typeof scroller.scrollTop === 'number' &&
        !Number.isNaN(scroller.scrollTop) &&
        scroller.scrollTop !== prevTop
      ) {
        if (scroller.scrollTop - prevTop > stepDelta) {
          unverifiedCoverageScrollers.add(scroller);
        }
        advancedScroller = scroller;
        advancedPrevTop = prevTop;
        advancedStepDelta = stepDelta;
        break;
      }
    }
    if (!advancedScroller) {
      if (attemptedAnyWrite && step === 0) {
        collectNow();
        recordObservedScrollerTops(pinnedCollectionMain);
      }
      break;
    }
    await new Promise((r) => setTimeout(r, 85));
    // Re-validate actual displacement AFTER asynchronous settling to catch delayed scroll snapping (P2-05)!
    if (
      typeof advancedScroller.scrollTop === 'number' &&
      !Number.isNaN(advancedScroller.scrollTop) &&
      (advancedScroller.scrollTop <= advancedPrevTop ||
        advancedScroller.scrollTop - advancedPrevTop > advancedStepDelta)
    ) {
      unverifiedCoverageScrollers.add(advancedScroller);
    }
    collectNow();
    recordObservedScrollerTops(pinnedCollectionMain);
    if (abortedBySurfaceDrift) break;
    if (step === MAX_SPOTIFY_SCROLL_STEPS - 1 && countRecordedDistinctShows() > recordedBeforeStep) {
      const advSh =
        typeof advancedScroller.scrollHeight === 'number' &&
        Number.isFinite(advancedScroller.scrollHeight)
          ? advancedScroller.scrollHeight
          : 0;
      const advCh =
        typeof advancedScroller.clientHeight === 'number' &&
        Number.isFinite(advancedScroller.clientHeight)
          ? advancedScroller.clientHeight
          : 0;
      if (advSh === 0 && advCh === 0) {
        incompleteScroll = true;
      }
    }
  }
  if (!abortedBySurfaceDrift && hasRemainingPositiveScrollRangeForCollection(pinnedCollectionMain)) {
    incompleteScroll = true;
  }
  const finalSurface = abortedBySurfaceDrift || verifySpotifySurfaceState();
  if (!finalSurface.ok) {
    return {
      signedOut: finalSurface.signedOut,
      invalidDocument: !finalSurface.signedOut,
      entries: [],
      truncatedCount: 0,
      incompleteScroll: false,
    };
  }
  const dedupedResult = buildDeduplicatedEntries();
  if (dedupedResult.entries.length === 0 && unrevokedContainers.size === 0) {
    return {
      signedOut: false,
      invalidDocument: true,
      entries: [],
      truncatedCount: 0,
      incompleteScroll: false,
    };
  }
  return {
    signedOut: false,
    invalidDocument: false,
    entries: dedupedResult.entries,
    truncatedCount: dedupedResult.truncatedCount,
    incompleteScroll,
  };
})();
`;

export const STATIC_YOUTUBE_CHANNELS_DOM_READER_JS = `
(async () => {
  const YT_INLINE_HIDDEN_STYLE_RE = /\\b(?:display\\s*:\\s*none|visibility\\s*:\\s*(?:hidden|collapse))\\b/i;
  let ytOwnHiddenCache = new WeakMap();
  const getYtComputedStyleView = () =>
    typeof window !== 'undefined' && window && typeof window.getComputedStyle === 'function'
      ? window
      : document.defaultView && typeof document.defaultView.getComputedStyle === 'function'
        ? document.defaultView
        : null;
  const isOwnYtNodeHidden = (el) => {
    if (!el || el === document.documentElement) return false;
    const hit = ytOwnHiddenCache.get(el);
    if (hit !== undefined) return hit;
    let hidden = Boolean(
      (el.hasAttribute && (el.hasAttribute('hidden') || el.hasAttribute('inert'))) ||
        (el.getAttribute && el.getAttribute('aria-hidden') === 'true') ||
        (el.style &&
          (el.style.display === 'none' ||
            el.style.visibility === 'hidden' ||
            el.style.visibility === 'collapse')) ||
        (el.getAttribute && YT_INLINE_HIDDEN_STYLE_RE.test(el.getAttribute('style') || ''))
    );
    if (!hidden && el.nodeType === 1) {
      const view = getYtComputedStyleView();
      if (view) {
        try {
          const cs = view.getComputedStyle(el);
          if (cs) {
            const disp = cs.display ? String(cs.display).trim().toLowerCase() : '';
            const vis = cs.visibility ? String(cs.visibility).trim().toLowerCase() : '';
            if (disp === 'none' || vis === 'hidden' || vis === 'collapse') {
              hidden = true;
            }
          }
        } catch {
          // ignore computedStyle error in synthetic hosts
        }
      }
    }
    ytOwnHiddenCache.set(el, hidden);
    return hidden;
  };
  const isYtElementVisiblyActive = (el) => {
    let cur = el;
    while (cur && cur !== document.documentElement) {
      if (isOwnYtNodeHidden(cur)) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  };

  let pinnedYtMainContainer = null;
  const verifyYouTubeChannelsSurface = () => {
    ytOwnHiddenCache = new WeakMap();
    if (location.origin !== 'https://www.youtube.com' || !/^\\/feed\\/channels\\/?$/.test(location.pathname)) {
      return { ok: false, signedOut: false, mainContainer: null };
    }
    const hasVisibleSignInAnchor = Array.from(
      document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')
    ).some(isYtElementVisiblyActive);
    if (hasVisibleSignInAnchor) {
      return { ok: false, signedOut: true, mainContainer: null };
    }
    // Live ytcfg authentication state is authoritative over stale SSR bootstrap HTML (P1-10/11-C)!
    const liveYtcfg = window && window.ytcfg;
    let explicitLiveLoggedIn = null;
    if (liveYtcfg && typeof liveYtcfg.get === 'function') {
      const liveVal = liveYtcfg.get('LOGGED_IN');
      if (typeof liveVal === 'boolean') {
        explicitLiveLoggedIn = liveVal;
      }
    } else if (liveYtcfg && liveYtcfg.data_ && typeof liveYtcfg.data_ === 'object' && 'LOGGED_IN' in liveYtcfg.data_) {
      if (typeof liveYtcfg.data_.LOGGED_IN === 'boolean') {
        explicitLiveLoggedIn = liveYtcfg.data_.LOGGED_IN;
      }
    }
    if (explicitLiveLoggedIn === false) {
      return { ok: false, signedOut: true, mainContainer: null };
    }
    if (explicitLiveLoggedIn !== true) {
      const docHtml = document.documentElement ? document.documentElement.innerHTML : '';
      if (/"LOGGED_IN"\\s*:\\s*false\\b/.test(docHtml) || !/"LOGGED_IN"\\s*:\\s*true\\b/.test(docHtml)) {
        return { ok: false, signedOut: true, mainContainer: null };
      }
    }
    const activeBrowseViews = Array.from(
      document.querySelectorAll('ytd-browse[page-subtype], ytd-two-column-browse-results-renderer[page-subtype]')
    ).filter(isYtElementVisiblyActive);
    for (const bv of activeBrowseViews) {
      const subType = ((bv.getAttribute && bv.getAttribute('page-subtype')) || '').trim().toLowerCase();
      if (subType && subType !== 'channels') {
        return { ok: false, signedOut: false, mainContainer: null };
      }
    }
    const channelsCandidates = Array.from(
      document.querySelectorAll('ytd-browse[page-subtype="channels"], ytd-two-column-browse-results-renderer[page-subtype="channels"]')
    ).filter(isYtElementVisiblyActive);
    const mc = channelsCandidates[0] || null;
    if (!mc) {
      return { ok: false, signedOut: false, mainContainer: null };
    }
    if (pinnedYtMainContainer && mc !== pinnedYtMainContainer) {
      return { ok: false, signedOut: false, mainContainer: null };
    }
    return { ok: true, signedOut: false, mainContainer: mc };
  };
  const initialYtSurface = verifyYouTubeChannelsSurface();
  if (!initialYtSurface.ok) {
    if (initialYtSurface.signedOut) {
      return { signedOut: true, entries: [] };
    }
    return { signedOut: false, invalidDocument: true, entries: [] };
  }
  pinnedYtMainContainer = initialYtSurface.mainContainer;
  let mainContainer = initialYtSurface.mainContainer;
  let abortedYtSurface = null;
  const found = new Map();
  const truncatedIds = new Set();
  const domExcluded = new Set();
  let exclusionBudgetExhausted = false;
  const POSITIVE_SUBS_HEADING_RE = /^(all\\s+subscriptions|subscriptions|channels|subscribed|your\\s+subscriptions|全部订阅|订阅频道|已订阅|所有订阅)$/i;
  const AUX_YT_HEADING_ACTION_RE = /^(?:more|manage|see\\s+all|view\\s+all|show\\s+all|edit|settings|filter|sort|更多|管理|查看全部|全部|设置|编辑)$/i;
  const NEGATIVE_YT_TARGET_RE = /recommend|suggest|featured|promo|related|watch|guide|sidebar|explore|trending|merch|ad|shorts/i;
  const POSITIVE_YT_TARGET_RE = /^(?:channels?|subscriptions?|sub|fechannels|section-list|item-section|grid|rich-grid)(?:[-_:][a-z0-9_-]+)?$/i;
  // Closed whitelist of recognized custom YouTube subscription container tags aligned with ALLOWED_YT_SUBSCRIPTION_TREE_KEYS (P1-10-B).
  const ALLOWED_YT_DOM_CUSTOM_ANCESTOR_TAGS = new Set([
    'ytd-browse',
    'ytd-two-column-browse-results-renderer',
    'ytd-section-list-renderer',
    'ytd-item-section-renderer',
    'ytd-shelf-renderer',
    'ytd-rich-shelf-renderer',
    'ytd-expanded-shelf-contents-renderer',
    'ytd-grid-renderer',
    'ytd-rich-grid-renderer',
    'ytd-rich-grid-row',
    'ytd-rich-item-renderer',
    'ytd-vertical-list-renderer',
    'ytd-channel-renderer',
    'ytd-grid-channel-renderer',
  ]);
  const YT_DISALLOWED_LANDMARK_SEL =
    'ytd-guide-renderer, ytd-mini-guide-renderer, #secondary, [id="secondary"], [id="secondary-inner"], [slot="secondary"], aside, nav, footer, header, form, dialog, search, [role="complementary"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"], [role="form"], [role="dialog"], [role="alertdialog"], [hidden], [aria-hidden="true"]';
  const YT_HEADING_QUERY_SEL = '#title, h1, h2, h3, h4, h5, h6, [id="title-text"], [role="heading"]';

  const isYtDisallowedLandmark = (el, insideMain = false) => {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    // Section-local <header> inside mainContainer (without role="banner") wraps section headings (<h2>Recommended</h2>)
    // rather than page-level mastheads; its heading text must govern the enclosing section while any renderers inside <header> stay disallowed (P1-10-B)!
    if (tag === 'header') {
      return !insideMain || role === 'banner';
    }
    if (
      tag === 'aside' ||
      tag === 'nav' ||
      tag === 'footer' ||
      tag === 'form' ||
      tag === 'dialog' ||
      tag === 'search'
    ) {
      return true;
    }
    return (
      role === 'complementary' ||
      role === 'navigation' ||
      role === 'banner' ||
      role === 'contentinfo' ||
      role === 'search' ||
      role === 'form' ||
      role === 'dialog' ||
      role === 'alertdialog'
    );
  };

  const resolveYtAriaLabelledBy = (el) => {
    const out = [];
    if (!el || !el.getAttribute) return out;
    const rawIds = (el.getAttribute('aria-labelledby') || '').trim();
    if (!rawIds) return out;
    for (const id of rawIds.split(/\\s+/)) {
      if (!id) continue;
      const refEl = ytIdMap.get(id) || document.getElementById(id);
      if (refEl) {
        const refAria = ((refEl.getAttribute && refEl.getAttribute('aria-label')) || '').trim();
        const refMeta = ytNodeMetaMap.get(refEl);
        // W3C accname-1.2 Step 2A..2I: compute ONE accessible name per referenced ID
        // (Step 2C aria-label > Step 2F subtree text / image alt > Step 2I title) (P1-10-B)!
        const refTxt = refMeta
          ? isYtElementVisiblyActive(refEl)
            ? refMeta.referencedRootHeadingText
            : refMeta.hiddenReferencedRootHeadingText
          : '';
        const refTitle = ((refEl.getAttribute && refEl.getAttribute('title')) || '').trim();
        const resolved = refAria || refTxt || refTitle;
        if (resolved && !out.includes(resolved)) out.push(resolved);
      }
    }
    return out;
  };

  const MAX_YT_DOM_TRAVERSAL_OPS = 100000;
  const MAX_DOM_RENDERER_INSPECT_BUDGET = 10000;
  let ytTraversalOps = 0;

  const chargeYtOps = (n = 1) => {
    ytTraversalOps += n;
    if (ytTraversalOps > MAX_YT_DOM_TRAVERSAL_OPS) {
      exclusionBudgetExhausted = true;
      found.clear();
      return false;
    }
    return true;
  };

  // Compact zero-copy immutable heading states (P2: 0 array copies, O(1) transitions)
  const H_NONE = Object.freeze({ hasPositive: false, hasNegative: false });
  const H_POS = Object.freeze({ hasPositive: true, hasNegative: false });
  const H_NEG = Object.freeze({ hasPositive: false, hasNegative: true });
  const H_BOTH = Object.freeze({ hasPositive: true, hasNegative: true });
  const makeYtHeadingState = (hasPos, hasNeg) =>
    hasPos ? (hasNeg ? H_BOTH : H_POS) : hasNeg ? H_NEG : H_NONE;
  const mergeYtHeadingState = (a, b) =>
    makeYtHeadingState(a.hasPositive || b.hasPositive, a.hasNegative || b.hasNegative);

  const isYtHiddenOrDisallowedNode = (el, insideMain = false) => {
    if (!el) return false;
    if (isYtDisallowedLandmark(el, insideMain)) return true;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'ytd-guide-renderer' || tag === 'ytd-mini-guide-renderer') return true;
    if (el.getAttribute) {
      const rawId = (el.getAttribute('id') || '').trim().toLowerCase();
      const rawSlot = (el.getAttribute('slot') || '').trim().toLowerCase();
      if (rawId === 'secondary' || rawId === 'secondary-inner' || rawSlot === 'secondary') {
        return true;
      }
    }
    if (isOwnYtNodeHidden(el)) return true;
    return false;
  };

  const isYtHeadingCandidate = (el) => {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      return true;
    }
    if (el.getAttribute) {
      const id = (el.getAttribute('id') || '').trim();
      if (id === 'title' || id === 'title-text') return true;
      const role = (el.getAttribute('role') || '').trim().toLowerCase();
      if (role === 'heading') return true;
    }
    return false;
  };

  const isYtInteractiveControl = (el) => {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'a') {
      return true;
    }
    const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    return role === 'button';
  };

  const isYtNonLinkControl = (el) => {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') {
      return true;
    }
    const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    return role === 'button';
  };

  // Single-pass bottom-up structural & heading-text cache per harvest (P2-01: <= 1 .children read and 0 repeated textContent walks!).
  let ytNodeMetaMap = new WeakMap();
  let ytIdMap = new Map();
  const precomputeYtSubtree = (root) => {
    const emptyMeta = {
      children: [],
      hasRenderer: false,
      hasOwnScopeRenderer: false,
      hasHeadingCandidate: false,
      hasClosedSectionDescendant: false,
      isSelfClosedSection: false,
      visibleSkippingAux: '',
      visibleWithAll: '',
      visibleHeadingText: '',
      accVisibleSkippingAux: '',
      accVisibleWithAll: '',
      accHiddenSkippingAux: '',
      accHiddenWithAll: '',
      referencedRootHeadingText: '',
      hiddenReferencedRootHeadingText: '',
    };
    if (!root || exclusionBudgetExhausted) return emptyMeta;
    if (!chargeYtOps(1)) return emptyMeta;

    if (root.getAttribute) {
      const elemId = (root.getAttribute('id') || '').trim();
      if (elemId && !ytIdMap.has(elemId)) {
        ytIdMap.set(elemId, root);
      }
    }

    const tag = (root.tagName || '').toLowerCase();
    const role = ((root.getAttribute && root.getAttribute('role')) || '').trim().toLowerCase();
    const isRenderer = tag === 'ytd-channel-renderer' || tag === 'ytd-grid-channel-renderer';
    const isSelfClosedSection =
      !isRenderer &&
      (tag === 'section' ||
        tag === 'article' ||
        role === 'region' ||
        ALLOWED_YT_DOM_CUSTOM_ANCESTOR_TAGS.has(tag));
    const isHidden = isOwnYtNodeHidden(root);
    const isDisallowedSub =
      isYtDisallowedLandmark(root, true) ||
      tag === 'ytd-guide-renderer' ||
      tag === 'ytd-mini-guide-renderer';
    const isNonLinkCtrl = isYtNonLinkControl(root);
    const isAnchor = tag === 'a';
    const selfIsHeadingCand = isYtHeadingCandidate(root);

    const rawChildren = root.children;
    const childrenArr = rawChildren ? Array.from(rawChildren) : [];
    const childMetaByEl = new WeakMap();
    let hasRenderer = isRenderer;
    let hasOwnScopeRenderer = isRenderer;
    let hasHeadingCandidate = selfIsHeadingCand;
    let hasClosedSectionDescendant = false;

    for (let i = 0; i < childrenArr.length; i++) {
      const c = childrenArr[i];
      const cm = precomputeYtSubtree(c);
      childMetaByEl.set(c, cm);
      if (!isHidden && cm.hasRenderer) {
        hasRenderer = true;
      }
      if (!isHidden && !cm.isSelfClosedSection && cm.hasOwnScopeRenderer) {
        hasOwnScopeRenderer = true;
      }
      if (!isHidden && !cm.isSelfClosedSection && cm.hasHeadingCandidate) {
        hasHeadingCandidate = true;
      }
      if (!isHidden && (cm.hasClosedSectionDescendant || cm.isSelfClosedSection)) {
        hasClosedSectionDescendant = true;
      }
    }
    if (isHidden) {
      hasRenderer = false;
      hasOwnScopeRenderer = false;
      hasHeadingCandidate = false;
      hasClosedSectionDescendant = false;
    }

    let ownHeadingWithAll = '';
    let ownHeadingSkippingAux = '';
    let ownAccWithAll = '';
    let ownAccSkippingAux = '';
    let ownAccHiddenWithAll = '';
    let ownAccHiddenSkippingAux = '';
    if (!isRenderer && !isDisallowedSub) {
      const cNodes = root.childNodes;
      if (cNodes) {
        for (let i = 0; i < cNodes.length; i++) {
          const cn = cNodes[i];
          if (!cn) continue;
          if (cn.nodeType === 3) {
            const tv = cn.nodeValue || '';
            if (!isNonLinkCtrl) {
              ownHeadingWithAll += tv;
              ownHeadingSkippingAux += tv;
            }
            ownAccWithAll += tv;
            ownAccSkippingAux += tv;
            ownAccHiddenWithAll += tv;
            ownAccHiddenSkippingAux += tv;
          } else if (cn.nodeType === 1) {
            const cm = childMetaByEl.get(cn);
            if (cm) {
              // Exclude independent closed semantic sections/regions/shelves from enclosing heading candidates
              // so <header id="title"><h2>Subscriptions</h2><section><h2>Recommended</h2></section></header>
              // never absorbs inner closed-section headings (P1-10-B)!
              if (!isNonLinkCtrl && !cm.isSelfClosedSection) {
                ownHeadingWithAll += cm.visibleWithAll;
                ownHeadingSkippingAux += cm.visibleSkippingAux;
              }
              // Auxiliary child controls (isNonLinkCtrl) zero out their accVisible*/accHidden* exports so they never leak
              // into parent headings, while a directly referenced control (<button id="lbl">) retains its own referencedRootHeadingText!
              ownAccWithAll += cm.accVisibleWithAll;
              ownAccSkippingAux += cm.accVisibleSkippingAux;
              ownAccHiddenWithAll += cm.accHiddenWithAll;
              ownAccHiddenSkippingAux += cm.accHiddenSkippingAux;
            }
          }
        }
      }
      if ((tag === 'img' || tag === 'area' || role === 'img') && root.getAttribute) {
        const imgAlt = (
          root.getAttribute('aria-label') ||
          root.getAttribute('alt') ||
          root.getAttribute('title') ||
          ''
        ).trim();
        if (imgAlt) {
          if (!ownHeadingWithAll.trim()) {
            ownHeadingWithAll = imgAlt;
            ownHeadingSkippingAux = imgAlt;
          }
          // W3C AccName 1.2 Step 2C/2D: accessible name on an image or role="img" element overrides inner fallback text!
          ownAccWithAll = imgAlt;
          ownAccSkippingAux = imgAlt;
          ownAccHiddenWithAll = imgAlt;
          ownAccHiddenSkippingAux = imgAlt;
        }
      } else if (!isNonLinkCtrl && root.getAttribute) {
        const selfAria = (root.getAttribute('aria-label') || '').trim();
        if (selfAria) {
          // W3C AccName 1.2 Step 2C: aria-label on a descendant overrides its accumulated subtree text in AccName computation!
          ownAccWithAll = selfAria;
          ownAccSkippingAux = selfAria;
          ownAccHiddenWithAll = selfAria;
          ownAccHiddenSkippingAux = selfAria;
        }
      }
      if (isAnchor && AUX_YT_HEADING_ACTION_RE.test(ownHeadingWithAll.trim())) {
        ownHeadingSkippingAux = '';
      }
      if (isAnchor && AUX_YT_HEADING_ACTION_RE.test(ownAccWithAll.trim())) {
        ownAccSkippingAux = '';
      }
      if (isAnchor && AUX_YT_HEADING_ACTION_RE.test(ownAccHiddenWithAll.trim())) {
        ownAccHiddenSkippingAux = '';
      }
    }

    const ownHeadingTrimmed = ownHeadingSkippingAux.trim() || ownHeadingWithAll.trim();
    const referencedRootHeadingText = ownAccSkippingAux.trim() || ownAccWithAll.trim();
    const hiddenReferencedRootHeadingText =
      ownAccHiddenSkippingAux.trim() || ownAccHiddenWithAll.trim();
    const visibleSkippingAux = isHidden || isNonLinkCtrl ? '' : ownHeadingSkippingAux;
    const visibleWithAll = isHidden || isNonLinkCtrl ? '' : ownHeadingWithAll;
    const visibleHeadingText = isHidden || isNonLinkCtrl ? '' : ownHeadingTrimmed;
    const accVisibleSkippingAux = isHidden || isNonLinkCtrl ? '' : ownAccSkippingAux;
    const accVisibleWithAll = isHidden || isNonLinkCtrl ? '' : ownAccWithAll;
    const accHiddenSkippingAux = isNonLinkCtrl ? '' : ownAccHiddenSkippingAux;
    const accHiddenWithAll = isNonLinkCtrl ? '' : ownAccHiddenWithAll;

    const meta = {
      children: childrenArr,
      hasRenderer,
      hasOwnScopeRenderer,
      hasHeadingCandidate,
      hasClosedSectionDescendant: hasClosedSectionDescendant || isSelfClosedSection,
      isSelfClosedSection,
      visibleSkippingAux,
      visibleWithAll,
      visibleHeadingText,
      accVisibleSkippingAux,
      accVisibleWithAll,
      accHiddenSkippingAux,
      accHiddenWithAll,
      referencedRootHeadingText,
      hiddenReferencedRootHeadingText,
    };
    ytNodeMetaMap.set(root, meta);
    return meta;
  };

  const getYtMeta = (el) =>
    ytNodeMetaMap.get(el) || {
      children: [],
      hasRenderer: false,
      hasOwnScopeRenderer: false,
      hasHeadingCandidate: false,
      hasClosedSectionDescendant: false,
      isSelfClosedSection: false,
      visibleSkippingAux: '',
      visibleWithAll: '',
      visibleHeadingText: '',
      accVisibleSkippingAux: '',
      accVisibleWithAll: '',
      accHiddenSkippingAux: '',
      accHiddenWithAll: '',
      referencedRootHeadingText: '',
      hiddenReferencedRootHeadingText: '',
    };

  const classifyYtHeadingElement = (hEl) => {
    let hasPos = false;
    let hasNeg = false;
    let count = 0;
    const consider = (raw) => {
      const s = (raw || '').trim();
      if (!s) return;
      if (!chargeYtOps(1)) return;
      count += 1;
      if (POSITIVE_SUBS_HEADING_RE.test(s)) {
        hasPos = true;
      } else {
        hasNeg = true;
      }
    };
    if (hEl.getAttribute) {
      consider(hEl.getAttribute('aria-label'));
      for (const ariaRefText of resolveYtAriaLabelledBy(hEl)) {
        consider(ariaRefText);
      }
    }
    consider(getYtMeta(hEl).visibleHeadingText);
    if (count === 0 && hEl.getAttribute) {
      consider(hEl.getAttribute('title'));
    }
    return { count, state: makeYtHeadingState(hasPos, hasNeg) };
  };

  const extractVisibleYtSubtreeText = (el) => {
    if (!el || exclusionBudgetExhausted) return '';
    if (el.nodeType === 3) return el.nodeValue || '';
    if (el.nodeType !== 1) return '';
    if (isOwnYtNodeHidden(el)) return '';
    if (!chargeYtOps(1)) return '';
    let acc = '';
    const cNodes = el.childNodes;
    if (cNodes) {
      for (let i = 0; i < cNodes.length; i++) {
        acc += extractVisibleYtSubtreeText(cNodes[i]);
      }
    }
    return acc;
  };

  const extractYtSubscribeButtonVisibleLabel = (el) => {
    if (!el || exclusionBudgetExhausted) return '';
    if (el.nodeType === 3) return el.nodeValue || '';
    if (el.nodeType !== 1) return '';
    if (isOwnYtNodeHidden(el)) return '';
    if (!chargeYtOps(1)) return '';
    const eTag = (el.tagName || '').toLowerCase();
    const eRole = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
    // Isolate decorative icon subtrees (img alt="Plus", span role="img", svg, yt-icon)
    // from visible subscribe-button text while preserving ordinary channel-title extraction (P1-10-B)!
    if (
      eTag === 'img' ||
      eTag === 'area' ||
      eTag === 'svg' ||
      eTag === 'yt-icon' ||
      eTag === 'iron-icon' ||
      eRole === 'img'
    ) {
      return '';
    }
    let acc = '';
    const cNodes = el.childNodes;
    if (cNodes) {
      for (let i = 0; i < cNodes.length; i++) {
        acc += extractYtSubscribeButtonVisibleLabel(cNodes[i]);
      }
    }
    return acc;
  };
  const inspectYtRendererSubtree = (rendererEl) => {
    let cid = '';
    let linkText = '';
    let titleText = '';
    let explicitAttrUnsub = false;
    let explicitBtnUnsub = false;

    const checkUnsubAttrs = (node) => {
      if (!node || !node.getAttribute) return;
      if (
        node.getAttribute('subscribed') === 'false' ||
        node.getAttribute('data-subscribed') === 'false' ||
        node.getAttribute('is-subscribed') === 'false'
      ) {
        explicitAttrUnsub = true;
      }
    };

    const walkInner = (node, insideSubBtnContainer) => {
      if (!node || exclusionBudgetExhausted) return;
      if (isOwnYtNodeHidden(node)) return;
      if (!chargeYtOps(1)) return;
      checkUnsubAttrs(node);
      const tag = (node.tagName || '').toLowerCase();
      const rawId = ((node.getAttribute && node.getAttribute('id')) || '').trim();
      const nextInsideSubBtn =
        insideSubBtnContainer ||
        rawId === 'subscribe-button' ||
        tag === 'ytd-subscribe-button-renderer';

      if (!cid && tag === 'a' && node.getAttribute) {
        const href = node.getAttribute('href') || '';
        if (href.indexOf('/channel/UC') !== -1) {
          const m = href.match(/\\/channel\\/(UC[a-zA-Z0-9_-]{20,28})/);
          if (m) {
            cid = m[1];
            linkText = extractVisibleYtSubtreeText(node).trim();
          }
        }
      }
      if (!titleText && rawId === 'text') {
        titleText = extractVisibleYtSubtreeText(node).trim();
      }
      if (nextInsideSubBtn && tag === 'button') {
        const btnLabelledBy = resolveYtAriaLabelledBy(node).join(' ').trim();
        const btnAria = ((node.getAttribute && node.getAttribute('aria-label')) || '').trim();
        const btnIconFreeText = extractYtSubscribeButtonVisibleLabel(node)
          .replace(/^[^A-Za-z\\u4e00-\\u9fff]+/, '')
          .trim();
        const btnAccText = (getYtMeta(node).referencedRootHeadingText || '').trim();
        const btnTitle = ((node.getAttribute && node.getAttribute('title')) || '').trim();
        // W3C AccName 1.2 precedence while keeping visible text uncontaminated by leading icon glyphs (P1-10-B):
        const subAria =
          btnLabelledBy || btnAria || btnIconFreeText || btnAccText || btnTitle;
        const pressedFalse = Boolean(
          node.getAttribute && node.getAttribute('aria-pressed') === 'false'
        );
        if (pressedFalse || /^subscribe(\\b|\\s|$)/i.test(subAria) || /^订阅$/.test(subAria)) {
          explicitBtnUnsub = true;
        }
      }
      const ch = getYtMeta(node).children;
      for (let i = 0; i < ch.length; i++) {
        walkInner(ch[i], nextInsideSubBtn);
      }
    };

    walkInner(rendererEl, false);
    const finalTitle = (titleText || linkText || cid).trim().slice(0, 200);
    return { cid, title: finalTitle || cid, explicitAttrUnsub, explicitBtnUnsub };
  };

  // Single-pass top-down O(N) document-order tree walk (P1-10-B & P2):
  // - Accesses el.children at most ONCE per element per harvest;
  // - Decorative [aria-hidden="true"]/[hidden] nodes and interactive <button>/<a> controls never invalidate headings;
  // - Closed <section>/<article>/ARIA/headed ytd-* containers terminate headings regardless of renderer presence while owning their inner renderers.
  const harvest = () => {
    const liveSurface = verifyYouTubeChannelsSurface();
    if (!liveSurface.ok) {
      abortedYtSurface = liveSurface;
      found.clear();
      truncatedIds.clear();
      return;
    }
    mainContainer = liveSurface.mainContainer;
    let seenRenderersInHarvest = 0;

    const walkDisallowedSubtreeForExclusions = (root) => {
      if (!root || exclusionBudgetExhausted) return;
      if (isOwnYtNodeHidden(root)) return;
      if (!chargeYtOps(1)) return;
      const tag = (root.tagName || '').toLowerCase();
      if (tag === 'ytd-channel-renderer' || tag === 'ytd-grid-channel-renderer') {
        seenRenderersInHarvest += 1;
        if (seenRenderersInHarvest > MAX_DOM_RENDERER_INSPECT_BUDGET) {
          exclusionBudgetExhausted = true;
          found.clear();
          return;
        }
        const info = inspectYtRendererSubtree(root);
        if (info.cid) {
          domExcluded.add(info.cid);
          found.delete(info.cid);
          truncatedIds.delete(info.cid);
        }
        return;
      }
      const ch = getYtMeta(root).children;
      for (let i = 0; i < ch.length; i++) {
        walkDisallowedSubtreeForExclusions(ch[i]);
      }
    };

    const walkYtElement = (el, scopeCtx, stream) => {
      const unchanged = {
        nextStream: stream,
        sawRenderer: false,
        sawHeading: false,
        sawClosedBoundary: false,
      };
      if (!el || exclusionBudgetExhausted) return unchanged;
      if (!chargeYtOps(1)) return unchanged;

      const elMeta = getYtMeta(el);
      const isNowInsideMain = scopeCtx.insideMain || el === mainContainer;

      // 1. Hidden nodes are completely unrendered (neither accepted nor added to domExcluded);
      //    visible disallowed landmarks harvest exclusions without perturbing active sibling heading state (P1-10-B)!
      if (isOwnYtNodeHidden(el)) {
        return unchanged;
      }
      if (isYtHiddenOrDisallowedNode(el, isNowInsideMain)) {
        const ch = elMeta.children;
        for (let i = 0; i < ch.length; i++) {
          walkDisallowedSubtreeForExclusions(ch[i]);
        }
        return unchanged;
      }

      const tag = (el.tagName || '').toLowerCase();

      // 2. Channel renderer leaf
      if (tag === 'ytd-channel-renderer' || tag === 'ytd-grid-channel-renderer') {
        seenRenderersInHarvest += 1;
        if (seenRenderersInHarvest > MAX_DOM_RENDERER_INSPECT_BUDGET) {
          exclusionBudgetExhausted = true;
          found.clear();
          return unchanged;
        }
        const rawTid = ((el.getAttribute && el.getAttribute('target-id')) || '').trim();
        const rawSid = ((el.getAttribute && el.getAttribute('section-identifier')) || '').trim();
        const badTarget =
          Boolean(rawTid && (NEGATIVE_YT_TARGET_RE.test(rawTid) || !POSITIVE_YT_TARGET_RE.test(rawTid))) ||
          Boolean(rawSid && (NEGATIVE_YT_TARGET_RE.test(rawSid) || !POSITIVE_YT_TARGET_RE.test(rawSid))) ||
          Boolean(rawTid && rawSid && rawTid !== rawSid);
        const info = inspectYtRendererSubtree(el);
        const clearedSoftNeg = stream.heading.hasPositive && !stream.heading.hasNegative;
        const isDisqualified =
          !scopeCtx.insideMain ||
          scopeCtx.hardDisallowed ||
          badTarget ||
          stream.heading.hasNegative ||
          (scopeCtx.inheritedSoftNeg && !clearedSoftNeg) ||
          info.explicitAttrUnsub ||
          info.explicitBtnUnsub;

        if (isDisqualified) {
          if (info.cid) {
            domExcluded.add(info.cid);
            found.delete(info.cid);
            truncatedIds.delete(info.cid);
          }
        } else if (info.cid && !domExcluded.has(info.cid) && !found.has(info.cid)) {
          if (found.size < 400) {
            found.set(info.cid, { channelId: info.cid, title: info.title });
          } else {
            truncatedIds.add(info.cid);
          }
        }
        return {
          nextStream: {
            heading: stream.heading,
            lastWasHeading: false,
            crossedRenderer: stream.heading !== H_NONE ? true : stream.crossedRenderer,
          },
          sawRenderer: true,
          sawHeading: false,
          sawClosedBoundary: false,
        };
      }

      // 3. Above mainContainer: walk downward cleanly until reaching mainContainer (recording any outside-main renderers in domExcluded)
      if (!scopeCtx.insideMain && el !== mainContainer) {
        const ch = elMeta.children;
        for (let i = 0; i < ch.length; i++) {
          walkYtElement(ch[i], scopeCtx, {
            heading: H_NONE,
            lastWasHeading: false,
            crossedRenderer: false,
          });
        }
        return unchanged;
      }

      const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
      const isExplicitSemanticBoundary =
        tag === 'section' || tag === 'article' || role === 'region';

      // 4. Renderer-free heading & section-header subtrees (including <h2>, <header>, <a role="heading">,
      //    <a aria-label="Recommended"><h2>...</h2></a>, <div aria-label="Recommended"><h2>Channels</h2></div>,
      //    <div title="Recommended"><h2>Channels</h2></div>, and <yt-formatted-string><h2>Recommended</h2></yt-formatted-string>):
      //    aggregate heading text + wrapper aria-label/title/aria-labelledby across the entire non-renderer heading subtree
      //    so contradictory negative evidence never disappears inside nested presentation wrappers (P1-10-B)!
      if (
        el !== mainContainer &&
        !isExplicitSemanticBoundary &&
        !ALLOWED_YT_DOM_CUSTOM_ANCESTOR_TAGS.has(tag) &&
        (tag === 'header' ||
          (!elMeta.hasRenderer &&
            (isYtHeadingCandidate(el) ||
              (elMeta.hasHeadingCandidate && !elMeta.hasClosedSectionDescendant))))
      ) {
        let subPos = false;
        let subNeg = false;
        let subCount = 0;
        const considerSubtreeLabel = (rawLbl) => {
          const s = (rawLbl || '').trim();
          if (!s) return;
          if (!chargeYtOps(1)) return;
          subCount += 1;
          if (POSITIVE_SUBS_HEADING_RE.test(s)) {
            subPos = true;
          } else {
            subNeg = true;
          }
        };
        const walkHeadingSubtree = (hNode) => {
          if (!hNode || exclusionBudgetExhausted) return;
          if (!chargeYtOps(1)) return;
          if (isYtHiddenOrDisallowedNode(hNode, true)) {
            walkDisallowedSubtreeForExclusions(hNode);
            return;
          }
          const hTag = (hNode.tagName || '').toLowerCase();
          if (hTag === 'ytd-channel-renderer' || hTag === 'ytd-grid-channel-renderer') {
            walkDisallowedSubtreeForExclusions(hNode);
            return;
          }
          if (hNode !== el) {
            const hRole = ((hNode.getAttribute && hNode.getAttribute('role')) || '').trim().toLowerCase();
            if (
              hTag === 'section' ||
              hTag === 'article' ||
              hRole === 'region' ||
              ALLOWED_YT_DOM_CUSTOM_ANCESTOR_TAGS.has(hTag)
            ) {
              // Independent closed section/region/shelf inside <header>: exclude any inner renderers
              // without leaking its closed internal heading into the outer <header> (P1-10-B Part B)!
              walkDisallowedSubtreeForExclusions(hNode);
              return;
            }
          }
          const hMeta = getYtMeta(hNode);
          const hSelfCand = isYtHeadingCandidate(hNode);
          if (
            isYtInteractiveControl(hNode) &&
            !(hTag === 'a' && (hSelfCand || hMeta.hasHeadingCandidate))
          ) {
            walkDisallowedSubtreeForExclusions(hNode);
            return;
          }
          if (
            hNode === el ||
            hTag === 'header' ||
            hSelfCand ||
            hMeta.hasHeadingCandidate
          ) {
            if (hNode.getAttribute) {
              considerSubtreeLabel(hNode.getAttribute('aria-label'));
              considerSubtreeLabel(hNode.getAttribute('title'));
              for (const ariaRefText of resolveYtAriaLabelledBy(hNode)) {
                considerSubtreeLabel(ariaRefText);
              }
            }
          }
          if (hSelfCand) {
            considerSubtreeLabel(hMeta.visibleHeadingText);
          }
          const hCh = hMeta.children;
          for (let i = 0; i < hCh.length; i++) {
            walkHeadingSubtree(hCh[i]);
          }
        };
        walkHeadingSubtree(el);
        if (subCount > 0) {
          const subState = makeYtHeadingState(subPos, subNeg);
          const nextHeading = stream.lastWasHeading
            ? mergeYtHeadingState(stream.heading, subState)
            : subState;
          return {
            nextStream: {
              heading: nextHeading,
              lastWasHeading: true,
              crossedRenderer: false,
            },
            sawRenderer: false,
            sawHeading: true,
            sawClosedBoundary: false,
          };
        }
        return unchanged;
      }

      // 5. Interactive controls (<button>, <input>, <a>, etc.): never act as section boundaries or overwrite active headings
      if (el !== mainContainer && isYtInteractiveControl(el)) {
        const ch = elMeta.children;
        for (let i = 0; i < ch.length; i++) {
          walkDisallowedSubtreeForExclusions(ch[i]);
        }
        return unchanged;
      }

      // 6. Inspect container attributes on el
      const rawAria = ((el.getAttribute && el.getAttribute('aria-label')) || '').trim();
      const rawTitleAttr = ((el.getAttribute && el.getAttribute('title')) || '').trim();
      const ariaRefs = resolveYtAriaLabelledBy(el);
      chargeYtOps(ariaRefs.length);
      const hasOwnLabel = Boolean(rawAria || rawTitleAttr || ariaRefs.length > 0);

      const rawTid = ((el.getAttribute && el.getAttribute('target-id')) || '').trim();
      const rawSid = ((el.getAttribute && el.getAttribute('section-identifier')) || '').trim();

      const isUnknownCustomTag = tag.includes('-') && !ALLOWED_YT_DOM_CUSTOM_ANCESTOR_TAGS.has(tag);
      let ownAttrDisallowed = isUnknownCustomTag;
      if (el !== mainContainer) {
        if (rawAria && !POSITIVE_SUBS_HEADING_RE.test(rawAria)) ownAttrDisallowed = true;
        if (rawTitleAttr && !POSITIVE_SUBS_HEADING_RE.test(rawTitleAttr)) ownAttrDisallowed = true;
        for (const r of ariaRefs) {
          if (r && !POSITIVE_SUBS_HEADING_RE.test(r)) {
            ownAttrDisallowed = true;
            break;
          }
        }
      }
      if (rawTid && (NEGATIVE_YT_TARGET_RE.test(rawTid) || !POSITIVE_YT_TARGET_RE.test(rawTid))) {
        ownAttrDisallowed = true;
      }
      if (rawSid && (NEGATIVE_YT_TARGET_RE.test(rawSid) || !POSITIVE_YT_TARGET_RE.test(rawSid))) {
        ownAttrDisallowed = true;
      }
      if (rawTid && rawSid && rawTid !== rawSid) {
        ownAttrDisallowed = true;
      }

      const hasPositiveOwnAria =
        !ownAttrDisallowed &&
        el !== mainContainer &&
        (Boolean(rawAria && POSITIVE_SUBS_HEADING_RE.test(rawAria)) ||
          (ariaRefs.length > 0 && ariaRefs.every((r) => POSITIVE_SUBS_HEADING_RE.test(r))));

      const isScopedContainer =
        el === mainContainer ||
        isExplicitSemanticBoundary ||
        tag.includes('-') ||
        hasOwnLabel ||
        ownAttrDisallowed;

      if (isScopedContainer) {
        const immediatelyNegGoverned =
          el !== mainContainer && !stream.crossedRenderer && stream.heading.hasNegative;
        const clearedSoftNegByPosHeading =
          stream.heading.hasPositive && !stream.heading.hasNegative;
        const childHardDisallowed =
          scopeCtx.hardDisallowed || ownAttrDisallowed || immediatelyNegGoverned;
        const childSoftNeg =
          !childHardDisallowed &&
          !hasPositiveOwnAria &&
          !clearedSoftNegByPosHeading &&
          (scopeCtx.inheritedSoftNeg ||
            (el !== mainContainer && stream.crossedRenderer && stream.heading.hasNegative));

        const childCtx = {
          insideMain: true,
          hardDisallowed: childHardDisallowed,
          inheritedSoftNeg: childSoftNeg,
        };
        let localStream = {
          heading: H_NONE,
          lastWasHeading: false,
          crossedRenderer: false,
        };
        let subSawRenderer = false;
        let subSawHeading = false;
        let subSawClosedBoundary = false;

        const ch = elMeta.children;
        for (let i = 0; i < ch.length; i++) {
          const subRes = walkYtElement(ch[i], childCtx, localStream);
          localStream = subRes.nextStream;
          subSawRenderer = subSawRenderer || subRes.sawRenderer;
          subSawHeading = subSawHeading || subRes.sawHeading;
          subSawClosedBoundary = subSawClosedBoundary || subRes.sawClosedBoundary;
        }

        // Decorative/empty unknown custom elements (such as <yt-icon></yt-icon>) that contain no renderers,
        // headings, or semantic section boundaries MUST NEVER terminate an active preceding sibling heading (P1-10-B)!
        const closesParentHeading =
          isExplicitSemanticBoundary ||
          subSawHeading ||
          subSawClosedBoundary ||
          (subSawRenderer && (hasOwnLabel || ownAttrDisallowed)) ||
          (!isUnknownCustomTag && hasOwnLabel);

        if (closesParentHeading) {
          return {
            nextStream: {
              heading: H_NONE,
              lastWasHeading: false,
              crossedRenderer: false,
            },
            sawRenderer: subSawRenderer,
            sawHeading: false,
            sawClosedBoundary: true,
          };
        }

        return {
          nextStream: {
            heading: stream.heading,
            lastWasHeading: false,
            crossedRenderer:
              subSawRenderer && stream.heading !== H_NONE ? true : stream.crossedRenderer,
          },
          sawRenderer: subSawRenderer,
          sawHeading: false,
          sawClosedBoundary: false,
        };
      }

      // 7. Neutral transparent wrapper (<div>, <main>, <span>, <hgroup>): stream active heading state directly through children!
      let curStream = stream;
      let wrapSawRenderer = false;
      let wrapSawHeading = false;
      let wrapSawClosedBoundary = false;
      const ch = elMeta.children;
      for (let i = 0; i < ch.length; i++) {
        const subRes = walkYtElement(ch[i], scopeCtx, curStream);
        curStream = subRes.nextStream;
        wrapSawRenderer = wrapSawRenderer || subRes.sawRenderer;
        wrapSawHeading = wrapSawHeading || subRes.sawHeading;
        wrapSawClosedBoundary = wrapSawClosedBoundary || subRes.sawClosedBoundary;
      }
      return {
        nextStream: curStream,
        sawRenderer: wrapSawRenderer,
        sawHeading: wrapSawHeading,
        sawClosedBoundary: wrapSawClosedBoundary,
      };
    };

    const rootNode = document.body || document.documentElement;
    if (rootNode) {
      ytNodeMetaMap = new WeakMap();
      ytIdMap = new Map();
      precomputeYtSubtree(rootNode);
      walkYtElement(
        rootNode,
        { insideMain: false, hardDisallowed: false, inheritedSoftNeg: false },
        { heading: H_NONE, lastWasHeading: false, crossedRenderer: false }
      );
    }
  };
  harvest();
  if (abortedYtSurface) {
    return abortedYtSurface.signedOut
      ? { signedOut: true, entries: [] }
      : { signedOut: false, invalidDocument: true, entries: [] };
  }
  const scroller = document.scrollingElement || document.documentElement;
  for (let step = 0; step < 6; step++) {
    if (!scroller || exclusionBudgetExhausted || abortedYtSurface) break;
    const prev = scroller.scrollTop;
    scroller.scrollTop = prev + 900;
    await new Promise((r) => setTimeout(r, 200));
    harvest();
    if (abortedYtSurface || scroller.scrollTop === prev) break;
  }
  const finalYtSurface = abortedYtSurface || verifyYouTubeChannelsSurface();
  if (!finalYtSurface.ok) {
    return finalYtSurface.signedOut
      ? { signedOut: true, entries: [] }
      : { signedOut: false, invalidDocument: true, entries: [] };
  }
  return {
    signedOut: false,
    exclusionBudgetExhausted,
    entries: exclusionBudgetExhausted ? [] : Array.from(found.values()),
    excludedChannelIds: Array.from(domExcluded),
    truncatedChannelIds: exclusionBudgetExhausted ? [] : Array.from(truncatedIds),
    truncatedCount: exclusionBudgetExhausted ? 0 : truncatedIds.size,
  };
})();
`;

async function tryOpenForegroundLoginStage(
  autoLogin: boolean,
  mediaViews: Pick<MediaViewsManager, 'safeLoadMediaURL'>,
  loginUrl: string,
  label: string,
  options: { allowGoogleAuth?: boolean; expectedEpoch?: number } = {}
): Promise<{
  opened: boolean;
  superseded?: boolean;
  stageResetToReader?: boolean;
  failureKind: 'unauthenticated' | 'blocked';
  errorNote?: string;
}> {
  try {
    if (!autoLogin) return { opened: false, failureKind: 'unauthenticated' };
    const snap = await withBoundedDeadline(
      mediaViews.safeLoadMediaURL(loginUrl, {
        allowGoogleAuth: options.allowGoogleAuth,
        expectedEpoch: options.expectedEpoch,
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
      // Superseded by a newer user stage navigation (`P1-04`, `P1-06`)
      return { opened: false, superseded: true, failureKind: 'unauthenticated' };
    }
    return { opened: true, failureKind: 'unauthenticated' };
  } catch (err) {
    const stageResetToReader = Boolean(
      (err as { stageResetToReader?: boolean } | null | undefined)?.stageResetToReader
    );
    return {
      opened: false,
      stageResetToReader,
      failureKind: 'blocked',
      errorNote: err instanceof Error ? err.message : String(err),
    };
  }
}

const WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export function signBilibiliWbiParams(
  params: Record<string, string | number>,
  imgUrl: string,
  subUrl: string,
  wts = Math.floor(Date.now() / 1000)
) {
  const key = (url: string) => new URL(url).pathname.split('/').pop()!.split('.')[0];
  const source = key(imgUrl) + key(subUrl);
  const mixin = WBI_MIXIN.map((index) => source[index]).join('').slice(0, 32);
  const query = Object.entries({ ...params, wts })
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v).replace(/[!'()*]/g, '')))
    .join('&');
  return { wts, w_rid: crypto.createHash('md5').update(query + mixin).digest('hex') };
}

// Serialized into the hidden document. Do not capture Node bindings or return unbounded page data.
async function readBiliPage(url: string, limit: number, timeout: number) {
  const res = await fetch(url, {
    credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(timeout),
  });
  let text = '';
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => undefined);
        throw Error('Bilibili response too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  }
  return { status: res.status, ok: res.ok, text };
}

type SessionEntry = {
  title: string;
  uid?: string;
  channelId?: string;
  showId?: string;
  publisher?: string;
};
type Collect = (entries: SessionEntry[], total?: number | null) => void;
function collected(platform: Provider, warnings: string[]): SessionSyncReport {
  return {
    platform,
    authenticated: true,
    warnings,
    imported: 0,
    updated: 0,
    skipped: 0,
    ambiguous: [],
  };
}

export async function syncBilibiliFollowings(
  mediaViews: Pick<MediaViewsManager, 'mediaSession' | 'safeLoadMediaURL'> &
    Partial<Pick<MediaViewsManager, 'getNavigationEpoch' | 'withBackgroundMediaDocument'>>,
  ledger: Pick<LedgerWorkerClient, 'call'>,
  autoLogin = true,
  onImport?: (count: number) => void,
  onCollected?: Collect
): Promise<SessionSyncReport> {
  const startEpoch =
    typeof mediaViews.getNavigationEpoch === 'function'
      ? mediaViews.getNavigationEpoch()
      : undefined;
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
    const loginAttempt = await tryOpenForegroundLoginStage(autoLogin,
      mediaViews,
      'https://passport.bilibili.com/login',
      '打开 Bilibili 登录视图',
      { expectedEpoch: startEpoch }
    );
    return {
      platform: 'bilibili',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      superseded: loginAttempt.superseded,
      stageResetToReader: loginAttempt.stageResetToReader,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`打开 B 站登录页失败 (${loginAttempt.errorNote})，请检查网络连接后重试。`]
        : loginAttempt.opened
          ? [
              '尚未在持久化媒体会话中登录 B 站。已在工作台内嵌视图打开 B 站登录页，扫码或登录后再次点击「同步已登录订阅」即可自动抓取关注 UP 主。',
            ]
          : [],
    };
  }

  const entries: Array<{ uid: string; title: string }> = [];
  const warnings: string[] = [];
  const seenUids = new Set<string>();
  const overflowBiliUids = new Set<string>();
  const rejectedBiliUids = new Set<string>();
  let malformedBiliCount = 0;
  let maxReportedBiliTotal = 0;
  let sawPositiveReportedBiliTotal = false;
  let reachedNaturalEndOfBiliList = false;
  let terminatedByBiliPageError = false;

  const blocked = (code: number) => code === -352 || code === -412;
  const space = 'https://space.bilibili.com/';
  const readPage = async (url: string, wc?: Electron.WebContents) => {
    if (!wc) return fetchSessionBoundedText(mediaViews.mediaSession, url, {
      headers: { Accept: 'application/json', Referer: space },
    });
    const script = `location.origin === "https://space.bilibili.com" &&
      (${readBiliPage.toString()})(${JSON.stringify(url)}, ${MAX_SESSION_JSON_BYTES}, ${SESSION_FETCH_TIMEOUT_MS})`;
    const response = await withBoundedDeadline(
      wc.executeJavaScript(script), SESSION_DOM_TIMEOUT_MS, 'Bilibili 关注列表'
    );
    return z.object({
      status: z.number().int(), ok: z.boolean(), text: z.string().max(MAX_SESSION_JSON_BYTES),
    }).parse(response);
  };

  // Only switch transports before accepting any page. Both share validation and accounting.
  const collect = async (wc?: Electron.WebContents) => {
    for (let pn = 1; pn <= 10; pn++) {
      if (pn > 1) await sleepMs(250);
      try {
        const params = { vmid: midStr, pn, ps: 50 };
        const followUrl = `https://api.bilibili.com/x/relation/followings?vmid=${midStr}&pn=${pn}&ps=50`;
        let pageRes = await readPage(followUrl, wc);
        let envelope = pageRes.ok ? BiliEnvelopeSchema.parse(JSON.parse(pageRes.text)) : null;
        const keys = navData.wbi_img;
        if (!wc && envelope && blocked(envelope.code) && keys?.img_url && keys.sub_url &&
            URL.canParse(keys.img_url) && URL.canParse(keys.sub_url)) {
          const { wts, w_rid } = signBilibiliWbiParams(params, keys.img_url, keys.sub_url);
          pageRes = await readPage(followUrl + `&wts=${wts}&w_rid=${w_rid}`);
          envelope = pageRes.ok ? BiliEnvelopeSchema.parse(JSON.parse(pageRes.text)) : null;
        }
        if (pageRes.status === 412 || pageRes.status === 429) {
          terminatedByBiliPageError = true;
          warnings.push(
            `B 站关注列表在第 ${pn} 页触发频控 (HTTP ${pageRes.status})，已保留前 ${entries.length} 位 UP 主；其余可通过手动 UID 补充。`
          );
          break;
        }
        if (!pageRes.ok) {
          terminatedByBiliPageError = true;
          warnings.push(`B 站关注接口第 ${pn} 页返回 HTTP ${pageRes.status}，已保留前 ${entries.length} 位关注。`);
          break;
        }

        const pageEnv = envelope!;
        // Handle provider error codes BEFORE validating `data` payload (`P1-12`)
        if (blocked(pageEnv.code)) {
          if (pn === 1 && !wc && mediaViews.withBackgroundMediaDocument) return true;
          terminatedByBiliPageError = true;
          warnings.push(
            `B 站风控校验拦截了第 ${pn} 页分页请求 (code=${pageEnv.code})，已导入前 ${entries.length} 位关注 UP 主。`
          );
          break;
        }
        if (pageEnv.code !== 0) {
          terminatedByBiliPageError = true;
          warnings.push(
            `B 站关注列表返回 code=${pageEnv.code} (${pageEnv.message ?? '权限或隐私限制'})。`
          );
          break;
        }

        const parsed = BiliFollowingsDataSchema.safeParse(pageEnv.data);
        if (!parsed.success) {
          terminatedByBiliPageError = true;
          warnings.push(
            `B 站关注列表第 ${pn} 页数据缺失或格式异常，已保留前 ${entries.length} 位 UP 主，请稍后重试。`
          );
          break;
        }
        const pageData = parsed.data;
        if (
          typeof pageData.total === 'number' &&
          Number.isFinite(pageData.total) &&
          pageData.total > 0
        ) {
          sawPositiveReportedBiliTotal = true;
          maxReportedBiliTotal = Math.max(
            maxReportedBiliTotal,
            Math.min(Math.floor(pageData.total), 1_000_000)
          );
        }
        const list = pageData.list;
        if (list.length === 0) {
          reachedNaturalEndOfBiliList = true;
          break;
        }
        for (const record of list) {
          const entry = BiliFollowingSchema.safeParse(record);
          if (!entry.success) {
            malformedBiliCount++;
            continue;
          }
          const uid = String(entry.data.mid);
          const title = entry.data.uname;
          if (!title) {
            if (!seenUids.has(uid)) {
              rejectedBiliUids.add(uid);
            }
            continue;
          }
          rejectedBiliUids.delete(uid);
          if (!seenUids.has(uid)) {
            seenUids.add(uid);
            if (entries.length < 500) {
              entries.push({ uid, title });
            } else {
              overflowBiliUids.add(uid);
            }
          }
        }
        if (entries.length >= 500) {
          break;
        }
        if (list.length < 50) {
          reachedNaturalEndOfBiliList = true;
          break;
        }
      } catch (pageErr) {
        if (pn === 1 && !wc && mediaViews.withBackgroundMediaDocument &&
            /ERR_BLOCKED_BY_CLIENT/.test(String(pageErr))) return true;
        terminatedByBiliPageError = true;
        warnings.push(
          `B 站第 ${pn} 页解析中断 (${pageErr instanceof Error ? pageErr.message : String(pageErr)})，已保留前 ${entries.length} 位 UP 主。`
        );
        break;
      }
    }

    return false;
  };

  if (await collect()) {
    try {
      await mediaViews.withBackgroundMediaDocument!(space + midStr + '/relation/follow', collect, 35_000);
    } catch (err) {
      terminatedByBiliPageError = true;
      warnings.push('B 站后台关注列表读取失败：' + String(err));
    }
  }

  // Constant-space O(1) reconciliation of observed overflow UIDs, rejected records, and cross-page reported `total` (`P2-03`, `P2-04`):
  // - Preserves known shortfall (`maxReportedBiliTotal - entries.length`) even when pagination stops early on an HTTP/provider error;
  // - Suppresses truncation warnings ONLY when a positive reported `total` confirms 100% clean coverage (`total === 500`, 0 rejected, 0 overflow);
  // - Accounts for rejected blank-title/invalid-UID records and unconfirmed 10-page cap termination even when `entries.length === 0`.
  const rejectedBiliCount = rejectedBiliUids.size + malformedBiliCount;
  const inspectedDistinctBiliTotal = entries.length + overflowBiliUids.size + rejectedBiliCount;
  const inferredShortfallCount =
    maxReportedBiliTotal > inspectedDistinctBiliTotal
      ? maxReportedBiliTotal - inspectedDistinctBiliTotal
      : 0;
  const uninspectedOrOverflowCount = overflowBiliUids.size + inferredShortfallCount;
  const unaccountedBiliCount = rejectedBiliCount + uninspectedOrOverflowCount;
  const confirmedExactCapCompletion =
    sawPositiveReportedBiliTotal &&
    maxReportedBiliTotal === entries.length &&
    overflowBiliUids.size === 0 &&
    rejectedBiliCount === 0;
  const hitUnconfirmedBiliPageCap =
    !terminatedByBiliPageError &&
    !reachedNaturalEndOfBiliList &&
    !confirmedExactCapCompletion;
  const actuallyHitBiliBudgetCap =
    !terminatedByBiliPageError &&
    (entries.length >= 500 || overflowBiliUids.size > 0 || hitUnconfirmedBiliPageCap);

  if (!terminatedByBiliPageError && (unaccountedBiliCount > 0 || hitUnconfirmedBiliPageCap)) {
    if (!actuallyHitBiliBudgetCap) {
      // Natural list completion (< 500 entries and < 10 full pages): never attribute shortfalls to pagination/safety limits!
      if (entries.length === 0) {
        if (rejectedBiliCount > 0 && inferredShortfallCount > 0) {
          warnings.push(
            `B 站关注接口已返回全部列表，其中 ${rejectedBiliCount} 条记录因缺少有效昵称或 UID 被跳过，另有 ${inferredShortfallCount} 位关注未在接口返回列表中出现（可能为已注销或隐私受限账号），未能导入有效 UP 主。`
          );
        } else if (rejectedBiliCount > 0) {
          warnings.push(
            `B 站关注接口返回了 ${rejectedBiliCount} 条缺少有效昵称或 UID 的异常关注记录，已跳过且未能导入有效 UP 主；可通过手动粘贴 UP 主空间链接或 UID 补充。`
          );
        } else {
          warnings.push(
            `B 站关注接口报告共 ${inferredShortfallCount} 位关注，但实际返回列表为空（可能为已注销或隐私受限账号），未能导入有效 UP 主；可通过手动粘贴 UP 主空间链接或 UID 补充。`
          );
        }
      } else if (rejectedBiliCount > 0 && inferredShortfallCount > 0) {
        warnings.push(
          `已完整读取 B 站关注列表并导入 ${entries.length} 位 UP 主；另有 ${rejectedBiliCount} 条记录因缺少有效昵称或 UID 被跳过，且接口报告总数比实际返回多 ${inferredShortfallCount} 位（可能为已注销或受限账号）。`
        );
      } else if (rejectedBiliCount > 0) {
        warnings.push(
          `已导入 ${entries.length} 位 B 站关注 UP 主；另有 ${rejectedBiliCount} 条关注记录因缺少有效昵称或 UID 被跳过，可通过手动粘贴 UP 主空间链接或 UID 补充。`
        );
      } else {
        warnings.push(
          `已完整读取 B 站关注列表并导入 ${entries.length} 位 UP 主；接口报告总数比实际返回多 ${inferredShortfallCount} 位（可能为已注销或隐私受限账号）。`
        );
      }
    } else if (entries.length === 0 && rejectedBiliCount > 0) {
      if (uninspectedOrOverflowCount > 0) {
        warnings.push(
          `B 站关注接口已检查的记录中有 ${rejectedBiliCount} 条缺少有效昵称或 UID 被跳过，另有 ${uninspectedOrOverflowCount} 位关注超出单次分页检查上限未读取，未能导入有效 UP 主；可通过手动粘贴 UP 主空间链接或 UID 补充。`
        );
      } else {
        warnings.push(
          `B 站关注接口返回了 ${rejectedBiliCount} 条缺少有效昵称或 UID 的异常关注记录，已跳过且未能导入有效 UP 主；可通过手动粘贴 UP 主空间链接或 UID 补充。`
        );
      }
    } else if (rejectedBiliCount > 0 && uninspectedOrOverflowCount > 0) {
      warnings.push(
        `已按单次同步上限导入 ${entries.length} 位 B 站关注 UP 主；已检查记录中有 ${rejectedBiliCount} 条因缺少有效昵称或 UID 被跳过，另有 ${uninspectedOrOverflowCount} 位关注超出分页检查范围未读取。`
      );
    } else if (rejectedBiliCount > 0) {
      warnings.push(
        `已按单次同步分页上限导入 ${entries.length} 位 B 站关注 UP 主，已检查记录中有 ${rejectedBiliCount} 条因缺少有效昵称或 UID 被跳过；若仍有更多关注未覆盖，可通过手动粘贴 UP 主空间链接或 UID 补充。`
      );
    } else if (uninspectedOrOverflowCount > 0) {
      warnings.push(
        `已按单次同步安全上限导入前 ${entries.length} 位 B 站关注 UP 主，另有 ${uninspectedOrOverflowCount} 位关注超出单次同步范围未导入；其余可通过手动粘贴 UP 主空间链接或 UID 补充。`
      );
    } else {
      warnings.push(
        `已按单次同步安全上限导入前 ${entries.length} 位 B 站关注 UP 主；超出 500 上限的部分可通过手动粘贴 UP 主空间链接或 UID 补充。`
      );
    }
  }

  if (onCollected) {
    onCollected(entries, sawPositiveReportedBiliTotal ? maxReportedBiliTotal : null);
    return collected('bilibili', warnings);
  }
  onImport?.(entries.length);
  const report = await ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'bilibili',
    entries,
  });
  return {
    ...report,
    skipped: report.skipped + unaccountedBiliCount,
    warnings: [...warnings, ...report.warnings],
  };
}

export async function syncYouTubeSubscriptions(
  mediaViews: Pick<MediaViewsManager, 'mediaSession' | 'mediaView' | 'safeLoadMediaURL'> &
    Partial<Pick<MediaViewsManager, 'getNavigationEpoch' | 'withBackgroundMediaDocument'>>,
  ledger: Pick<LedgerWorkerClient, 'call'>,
  autoLogin = true,
  onImport?: (count: number) => void,
  onCollected?: Collect
): Promise<SessionSyncReport> {
  let expectedEpoch =
    typeof mediaViews.getNavigationEpoch === 'function'
      ? mediaViews.getNavigationEpoch()
      : undefined;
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
    const loginAttempt = await tryOpenForegroundLoginStage(autoLogin,
      mediaViews,
      targetAuthUrl,
      '打开 YouTube 登录重定向视图',
      {
        allowGoogleAuth: targetAuthUrl === loc ? allowGoogleAuth : false,
        expectedEpoch,
      }
    );
    return {
      platform: 'youtube',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      superseded: loginAttempt.superseded,
      stageResetToReader: loginAttempt.stageResetToReader,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`打开 YouTube 登录页失败 (${loginAttempt.errorNote})，也可通过 Takeout CSV 导入订阅。`]
        : loginAttempt.opened
          ? [
              '尚未在媒体视图登录 YouTube。已打开登录入口；若 Google 账号限制内嵌浏览器登录，可直接使用「导入 OPML / YouTube Takeout CSV」或粘贴频道 @Handle 一键接入。',
            ]
          : [],
    };
  }

  // Distinguish HTTP 5xx / 429 provider errors from signed-out responses (`P1-10`)
  if (htmlRes.status >= 400 && htmlRes.status !== 401 && htmlRes.status !== 403) {
    throw new Error(`YouTube 订阅页请求异常 (HTTP ${htmlRes.status})，请稍后重试或使用 OPML/Takeout 导入`);
  }
  if (htmlRes.status === 401 || htmlRes.status === 403) {
    const loginAttempt = await tryOpenForegroundLoginStage(autoLogin,
      mediaViews,
      feedChannelsUrl,
      '打开 YouTube 未授权登录视图',
      { expectedEpoch }
    );
    return {
      platform: 'youtube',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      superseded: loginAttempt.superseded,
      stageResetToReader: loginAttempt.stageResetToReader,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`打开 YouTube 登录页失败 (${loginAttempt.errorNote})，请在外部导出 Takeout CSV 导入。`]
        : loginAttempt.opened
          ? ['YouTube 会话未授权 (HTTP 401/403)，请在右侧媒体视图登录或导入 Takeout CSV。']
          : [],
    };
  }

  let parsed = extractYouTubeChannelsFromHtml(htmlRes.text);
  const excludedIds = new Set<string>(parsed.excludedChannelIds ?? []);
  const overflowChannelIds = new Set<string>(
    (parsed.overflowChannelIds ?? []).filter((cid) => !excludedIds.has(cid))
  );
  const warnings: string[] = [];
  let domFallbackOverflowFloor = 0;

  const isAuthorizedYouTubeChannelsUrl = (rawUrl: string): boolean => {
    if (!isAllowedMediaUrl(rawUrl)) return false;
    try {
      const u = new URL(rawUrl);
      return u.origin === 'https://www.youtube.com' && /^\/feed\/channels\/?$/.test(u.pathname);
    } catch {
      return false;
    }
  };

  if (
    !parsed.signedOut &&
    !parsed.exclusionBudgetExhausted &&
    !parsed.invalidSurface &&
    parsed.entries.length === 0
  ) {
    const inspectDom = async (wc: {
      getURL(): string;
      executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
    }) => {
      await sleepMs(600);
      const activeUrl = wc.getURL();
      if (isAuthorizedYouTubeChannelsUrl(activeUrl)) {
        const domRes = (await withBoundedDeadline(
          wc.executeJavaScript(STATIC_YOUTUBE_CHANNELS_DOM_READER_JS, false),
          SESSION_DOM_TIMEOUT_MS,
          'YouTube 订阅 DOM 读取'
        )) as {
          signedOut?: boolean;
          invalidDocument?: boolean;
          exclusionBudgetExhausted?: boolean;
          excludedChannelIds?: unknown;
          truncatedChannelIds?: unknown;
          entries?: unknown;
          truncatedCount?: unknown;
        };
        // Revalidate host WebContents URL AFTER asynchronous scrolling completes (`P1-10/11-C`)!
        if (!isAuthorizedYouTubeChannelsUrl(wc.getURL())) {
          parsed = { ...parsed, invalidSurface: true, entries: [] };
          overflowChannelIds.clear();
          domFallbackOverflowFloor = 0;
          return;
        }
        if (Array.isArray(domRes?.excludedChannelIds)) {
          for (const rawEx of domRes.excludedChannelIds) {
            if (typeof rawEx === 'string' && /^UC[a-zA-Z0-9_-]{20,28}$/.test(rawEx.trim())) {
              const cleanEx = rawEx.trim();
              excludedIds.add(cleanEx);
              overflowChannelIds.delete(cleanEx);
            }
          }
        }
        if (Array.isArray(domRes?.truncatedChannelIds)) {
          for (const rawTr of domRes.truncatedChannelIds) {
            if (typeof rawTr === 'string' && /^UC[a-zA-Z0-9_-]{20,28}$/.test(rawTr.trim())) {
              const cleanTr = rawTr.trim();
              if (!excludedIds.has(cleanTr)) {
                overflowChannelIds.add(cleanTr);
              }
            }
          }
        } else if (
          typeof domRes?.truncatedCount === 'number' &&
          Number.isFinite(domRes.truncatedCount) &&
          domRes.truncatedCount > 0
        ) {
          domFallbackOverflowFloor = Math.floor(domRes.truncatedCount);
        }
        if (domRes?.signedOut) {
          overflowChannelIds.clear();
          domFallbackOverflowFloor = 0;
          parsed = { ...parsed, signedOut: true, entries: [], continuationTokens: [] };
        } else if (domRes?.invalidDocument === true) {
          overflowChannelIds.clear();
          domFallbackOverflowFloor = 0;
          parsed = { ...parsed, invalidSurface: true, entries: [], continuationTokens: [] };
        } else if (domRes?.exclusionBudgetExhausted === true) {
          overflowChannelIds.clear();
          domFallbackOverflowFloor = 0;
          parsed = { ...parsed, exclusionBudgetExhausted: true, entries: [], continuationTokens: [] };
        } else {
          const validated = ExtractedYouTubeEntrySchema.safeParse(domRes?.entries ?? []);
          if (validated.success) {
            // Preserve explicit JSON + DOM unsubscribe / non-subscription exclusions across DOM fallback & continuations (`P1-10-B/C`)
            parsed = {
              ...parsed,
              signedOut: false,
              excludedChannelIds: [...excludedIds],
              entries: validated.data.filter((e) => !excludedIds.has(e.channelId)),
            };
          } else {
            parsed = { ...parsed, exclusionBudgetExhausted: true, entries: [] };
          }
        }
      } else {
        parsed = { ...parsed, invalidSurface: true, entries: [] };
      }
    };

    if (typeof mediaViews.withBackgroundMediaDocument === 'function') {
      await withBoundedDeadline(
        mediaViews.withBackgroundMediaDocument(feedChannelsUrl, inspectDom),
        SESSION_DOM_TIMEOUT_MS * 2,
        'YouTube 后台订阅读取'
      );
    } else {
      const snap = await withBoundedDeadline(
        mediaViews.safeLoadMediaURL(feedChannelsUrl, { expectedEpoch }),
        SESSION_DOM_TIMEOUT_MS,
        '打开 YouTube 频道列表视图'
      );
      if (snap?.committed === false) {
        return {
          platform: 'youtube',
          authenticated: false,
          loginStageOpened: false,
          superseded: true,
          failureKind: 'unauthenticated',
          imported: 0,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          warnings: [],
        };
      }
      expectedEpoch =
        typeof mediaViews.getNavigationEpoch === 'function'
          ? mediaViews.getNavigationEpoch()
          : undefined;
      await inspectDom(mediaViews.mediaView.webContents);
    }
  }

  if (parsed.signedOut) {
    const loginAttempt = await tryOpenForegroundLoginStage(autoLogin,
      mediaViews,
      feedChannelsUrl,
      '打开 YouTube 登录引导视图',
      { expectedEpoch }
    );
    return {
      platform: 'youtube',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      superseded: loginAttempt.superseded,
      stageResetToReader: loginAttempt.stageResetToReader,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`打开 YouTube 登录页失败 (${loginAttempt.errorNote})，也可通过 Takeout CSV 导入订阅。`]
        : loginAttempt.opened
          ? [
              '尚未检测到 YouTube 登录会话。已在内嵌视图打开 YouTube；也可随时通过「导入 OPML / YouTube Takeout subscriptions.csv」批量导入全部订阅。',
            ]
          : [],
    };
  }

  if (parsed.invalidSurface) {
    warnings.push(
      'YouTube 订阅列表页 (/feed/channels) 未就绪或返回了非订阅页视图，已安全跳过自动导入；请刷新重试或使用 Google Takeout subscriptions.csv 导入。'
    );
  } else if (parsed.exclusionBudgetExhausted) {
    warnings.push(
      'YouTube 订阅页初始数据结构无法完整校验，已安全终止自动导入；请刷新重试或使用 Google Takeout subscriptions.csv 导入。'
    );
  }

  // Consume bounded YouTube Innertube continuation pages (`P1-09`)
  const mergedMap = new Map<string, string>();
  for (const entry of parsed.entries) {
    if (!excludedIds.has(entry.channelId)) {
      if (mergedMap.size < 500) {
        mergedMap.set(entry.channelId, entry.title);
        overflowChannelIds.delete(entry.channelId);
      } else {
        overflowChannelIds.add(entry.channelId);
      }
    }
  }

  const visitedTokens = new Set<string>();
  const tokenTargetMap = new Map<string, string | null>(
    Object.entries(parsed.continuationTargetByToken ?? {})
  );
  const tokenQueue =
    parsed.exclusionBudgetExhausted || parsed.invalidSurface
      ? []
      : [...parsed.continuationTokens];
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
      const expectedTargetId = tokenTargetMap.get(token) ?? null;
      const contExtracted = extractYouTubeChannelsFromBrowseJson(contJson, {
        mode: 'owned_continuation',
        expectedTargetId,
      });
      for (const ex of contExtracted.excludedChannelIds) {
        excludedIds.add(ex);
        mergedMap.delete(ex);
        overflowChannelIds.delete(ex);
      }
      if (contExtracted.exclusionBudgetExhausted || contExtracted.invalidSurface) {
        // Fail closed across the entire sync if any continuation returns an invalid non-subscription surface
        // or exceeds its exclusion verification budget (`P1-10-C`), emitting actionable recovery guidance.
        mergedMap.clear();
        overflowChannelIds.clear();
        domFallbackOverflowFloor = 0;
        tokenQueue.length = 0;
        warnings.push(
          contExtracted.invalidSurface
            ? 'YouTube 订阅续页返回了非订阅页数据结构，已安全拒绝不完整导入；请刷新重试或使用 Google Takeout subscriptions.csv 导入。'
            : 'YouTube 续页校验预算耗尽，已安全拒绝不完整导入，请使用 Takeout subscriptions.csv 导入。'
        );
        break;
      }
      for (const ch of contExtracted.entries) {
        if (!excludedIds.has(ch.channelId) && !mergedMap.has(ch.channelId)) {
          if (mergedMap.size < 500) {
            mergedMap.set(ch.channelId, ch.title);
            overflowChannelIds.delete(ch.channelId);
          } else {
            overflowChannelIds.add(ch.channelId);
          }
        }
      }
      for (const oid of contExtracted.overflowChannelIds ?? []) {
        if (!excludedIds.has(oid) && !mergedMap.has(oid)) {
          overflowChannelIds.add(oid);
        }
      }
      for (const nextTok of contExtracted.continuationTokens) {
        if (!visitedTokens.has(nextTok) && tokenQueue.length < 16) {
          if (!tokenTargetMap.has(nextTok)) {
            tokenTargetMap.set(
              nextTok,
              contExtracted.continuationTargetByToken[nextTok] ?? expectedTargetId
            );
          }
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

  for (const oid of Array.from(overflowChannelIds)) {
    if (excludedIds.has(oid) || mergedMap.has(oid)) {
      overflowChannelIds.delete(oid);
    }
  }
  const truncatedChannelCount =
    parsed.invalidSurface || parsed.exclusionBudgetExhausted
      ? 0
      : Math.max(overflowChannelIds.size, domFallbackOverflowFloor);

  if (truncatedChannelCount > 0 || tokenQueue.length > 0 || mergedMap.size >= 500) {
    warnings.push(
      truncatedChannelCount > 0
        ? `已按单次同步安全上限导入前 ${mergedMap.size} 个 YouTube 频道，另有 ${truncatedChannelCount} 个订阅频道因上限跳过；可通过「导入 OPML / YouTube Takeout subscriptions.csv」完整导入。`
        : `已按安全上限导入前 ${mergedMap.size} 个 YouTube 频道；超出部分可通过 Takeout subscriptions.csv 导入。`
    );
  }

  const finalEntries = [...mergedMap.entries()].map(([channelId, title]) => ({
    channelId,
    title,
  }));
  if (onCollected) {
    onCollected(finalEntries);
    return collected('youtube', warnings);
  }
  onImport?.(finalEntries.length);
  const report = await ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'youtube',
    entries: finalEntries,
  });
  return {
    ...report,
    skipped: report.skipped + truncatedChannelCount,
    warnings: [...warnings, ...report.warnings],
  };
}

export async function syncSpotifySavedPodcasts(
  mediaViews: Pick<MediaViewsManager, 'mediaView' | 'safeLoadMediaURL'> &
    Partial<Pick<MediaViewsManager, 'withBackgroundMediaDocument' | 'getNavigationEpoch'>>,
  ledger: Pick<LedgerWorkerClient, 'call'>,
  autoLogin = true,
  onImport?: (count: number) => void,
  onCollected?: Collect
): Promise<SessionSyncReport> {
  const startEpoch =
    typeof mediaViews.getNavigationEpoch === 'function'
      ? mediaViews.getNavigationEpoch()
      : undefined;
  const collectionUrl = 'https://open.spotify.com/collection/podcasts';

  const readCollectionFromWebContents = async (wc: {
    getURL(): string;
    executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  }): Promise<
    | { outcome: 'blocked' }
    | { outcome: 'login_redirect' }
    | { outcome: 'wrong_surface' }
    | { outcome: 'signed_out_or_invalid'; signedOut: boolean }
    | {
        outcome: 'ok';
        entries: Array<{ showId?: string; title: string; publisher?: string }>;
        truncatedCount: number;
        incompleteScroll: boolean;
      }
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
    )) as {
      signedOut?: boolean;
      invalidDocument?: boolean;
      entries?: unknown;
      truncatedCount?: unknown;
      incompleteScroll?: unknown;
    };

    // Revalidate host WebContents URL immediately AFTER asynchronous scrolling finishes (`P1-10/11-C`)!
    const postUrl = wc.getURL();
    if (!isAllowedMediaUrl(postUrl)) {
      return { outcome: 'blocked' };
    }
    const parsedPost = new URL(postUrl);
    if (parsedPost.hostname.toLowerCase() === 'accounts.spotify.com') {
      return { outcome: 'login_redirect' };
    }
    if (
      parsedPost.origin !== 'https://open.spotify.com' ||
      !/^\/collection\/podcasts\/?$/.test(parsedPost.pathname)
    ) {
      return { outcome: 'wrong_surface' };
    }

    if (domPayload?.signedOut || domPayload?.invalidDocument) {
      return { outcome: 'signed_out_or_invalid', signedOut: Boolean(domPayload?.signedOut) };
    }
    const validatedEntries = ExtractedSpotifyEntrySchema.parse(domPayload?.entries ?? []);
    const truncatedCount =
      typeof domPayload?.truncatedCount === 'number' &&
      Number.isFinite(domPayload.truncatedCount) &&
      domPayload.truncatedCount > 0
        ? Math.floor(domPayload.truncatedCount)
        : 0;
    return {
      outcome: 'ok',
      entries: validatedEntries,
      truncatedCount,
      incompleteScroll: domPayload?.incompleteScroll === true,
    };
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
    const fgSnap = await withBoundedDeadline(
      mediaViews.safeLoadMediaURL(collectionUrl, { expectedEpoch: startEpoch }),
      SESSION_DOM_TIMEOUT_MS,
      '打开 Spotify 收藏视图'
    );
    if (fgSnap?.committed === false) {
      return {
        platform: 'spotify',
        authenticated: false,
        loginStageOpened: false,
        superseded: true,
        failureKind: 'unauthenticated',
        imported: 0,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: [],
      };
    }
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
      ? await tryOpenForegroundLoginStage(autoLogin, mediaViews, collectionUrl, '打开 Spotify 登录视图', {
          expectedEpoch: startEpoch,
        })
      : {
          opened: true,
          superseded: undefined,
          stageResetToReader: undefined,
          failureKind: 'unauthenticated' as const,
          errorNote: undefined,
        };
    return {
      platform: 'spotify',
      authenticated: false,
      loginStageOpened: loginAttempt.opened,
      superseded: loginAttempt.superseded,
      stageResetToReader: loginAttempt.stageResetToReader,
      failureKind: loginAttempt.failureKind,
      imported: 0,
      updated: 0,
      skipped: 0,
      ambiguous: [],
      warnings: loginAttempt.errorNote
        ? [`Spotify 登录页导航失败 (${loginAttempt.errorNote})，原阅读舞台已为您保留，请重试或粘贴 RSS 导入。`]
        : loginAttempt.opened
          ? [
              '尚未在媒体视图登录 Spotify。已在内嵌视图打开 Spotify 登录页，登录后点击「同步已登录订阅」即可自动解析播客公开 RSS。',
            ]
          : [],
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
        ? await tryOpenForegroundLoginStage(autoLogin, mediaViews, collectionUrl, '打开 Spotify 登录引导页', {
            expectedEpoch: startEpoch,
          })
        : {
            opened: true,
            superseded: undefined,
            stageResetToReader: undefined,
            failureKind: 'unauthenticated' as const,
            errorNote: undefined,
          };
      return {
        platform: 'spotify',
        authenticated: false,
        loginStageOpened: loginAttempt.opened,
        superseded: loginAttempt.superseded,
        stageResetToReader: loginAttempt.stageResetToReader,
        failureKind: loginAttempt.failureKind,
        imported: 0,
        updated: 0,
        skipped: 0,
        ambiguous: [],
        warnings: loginAttempt.errorNote
          ? [`Spotify 登录页导航失败 (${loginAttempt.errorNote})，原阅读舞台已为您保留，请重试或粘贴 RSS 导入。`]
          : loginAttempt.opened
            ? [
                '检测到 Spotify 当前处于未登录状态。已在右侧内嵌媒体视图打开 Spotify，完成登录后再次点击同步即可解析播客公开 RSS。',
              ]
            : [],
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

  const extraSpotifyWarnings: string[] = [];
  if (inspectRes.truncatedCount > 0) {
    extraSpotifyWarnings.push(
      `已按单次同步安全上限处理前 ${inspectRes.entries.length} 个 Spotify 收藏播客，另有 ${inspectRes.truncatedCount} 个节目因上限跳过；可通过 OPML 或粘贴播客 RSS 链接补充导入。`
    );
  }
  if (inspectRes.incompleteScroll) {
    extraSpotifyWarnings.push(
      `Spotify 播客收藏列表较长，本次有界滚动已采集前 ${inspectRes.entries.length} 个可见播客，列表底部仍有未展开区域；如需补齐剩余节目，可通过 OPML 或粘贴播客 RSS 链接导入。`
    );
  }
  if (onCollected) {
    onCollected(inspectRes.entries);
    return collected('spotify', extraSpotifyWarnings);
  }
  onImport?.(inspectRes.entries.length);
  const report = await ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform: 'spotify',
    entries: inspectRes.entries,
  });
  if (extraSpotifyWarnings.length > 0) {
    return {
      ...report,
      skipped: report.skipped + inspectRes.truncatedCount,
      warnings: [...extraSpotifyWarnings, ...report.warnings],
    };
  }
  return report;
}

export async function runAuthenticatedSessionSync(
  platform: 'bilibili' | 'youtube' | 'spotify',
  mediaViews: MediaViewsManager,
  ledger: LedgerWorkerClient,
  onImport?: (count: number) => void
): Promise<SessionSyncReport> {
  if (platform === 'bilibili') {
    return syncBilibiliFollowings(mediaViews, ledger, false, onImport);
  }
  if (platform === 'youtube') {
    return syncYouTubeSubscriptions(mediaViews, ledger, false, onImport);
  }
  return syncSpotifySavedPodcasts(mediaViews, ledger, false, onImport);
}

// Reuse the hardened provider readers up to their single import boundary.
export async function discoverSessionSubscriptions(
  platform: Provider,
  mediaViews: MediaViewsManager,
  ledger: Pick<LedgerWorkerClient, 'call'>,
  options: { autoLogin?: boolean } = {}
): Promise<SessionDiscoveryReport> {
  let entries: SessionEntry[] = [];
  let totalReported: number | null = null;
  const collect: Collect = (list, total) => {
    entries = list;
    totalReported = total ?? null;
  };
  const reader = {
    bilibili: syncBilibiliFollowings,
    youtube: syncYouTubeSubscriptions,
    spotify: syncSpotifySavedPodcasts,
  }[platform];
  const report = await reader(mediaViews, ledger, options.autoLogin ?? false, undefined, collect);
  const sources = report.authenticated
    ? await ledger.call<SourceRecord[]>('listSources', { includeUnsubscribed: false })
    : [];
  const subscribed = new Set(
    sources.filter((s) => s.platform === platform).map((s) => s.canonicalHandle)
  );
  if (platform === 'spotify') {
    // Earlier versions stored the original Spotify title, but no show ID.
    // Only use that exact title when it identifies one show in the collection.
    const legacy = new Set<unknown>();
    for (const source of sources) {
      if (source.meta?.spotifyShowId) subscribed.add('spotify:show:' + source.meta.spotifyShowId);
      else if (source.meta?.resolvedFromSpotify) legacy.add(source.meta.resolvedFromSpotify);
    }
    for (const entry of entries) {
      if (legacy.has(entry.title) && entries.filter((e) => e.title === entry.title).length === 1)
        subscribed.add('spotify:show:' + entry.showId);
    }
  }
  const candidates = entries.map<DiscoveredSubscriptionCandidate>(
    ({ uid, channelId, showId, title, publisher }) => {
      const id = uid ? 'uid:' + uid : channelId ? 'channel:' + channelId : 'spotify:show:' + showId;
      return {
        id,
        platform,
        title: title.slice(0, 240),
        alreadySubscribed: subscribed.has(id),
        subtitle: uid ? 'UID ' + uid : (channelId ?? publisher ?? ''),
        uid,
        channelId,
        publisher,
      };
    }
  );
  const { authenticated, loginStageOpened, superseded, stageResetToReader, failureKind } = report;
  return {
    platform,
    authenticated,
    loginStageOpened,
    superseded,
    stageResetToReader,
    failureKind,
    totalReported,
    candidates,
    warnings: report.warnings.map((w) =>
      w
        .replace(/读取 B 站关注列表并导入/g, '读取 B 站关注列表，共')
        .replace(/(上限|已|未能|未)导入/g, '$1读取')
    ),
  };
}

export function importSelectedSessionSubscriptions(
  payload: SessionSelection,
  ledger: Pick<LedgerWorkerClient, 'call'>
) {
  // Derive all network addresses in the worker. Never fetch renderer-provided URLs.
  const { platform, candidates, hubIds } = payload;
  const entries = candidates.map(({ id, title, uid, channelId, publisher }) => ({
    uid,
    title,
    channelId,
    publisher,
    showId: platform === 'spotify' ? id.slice('spotify:show:'.length) : undefined,
  }));
  return ledger.call<SessionSyncReport>('importSessionExtractedFollowings', {
    platform,
    entries,
    hubIds,
    selective: true,
  });
}

export const providerLoginUrls: Record<Provider, string> = {
  bilibili: 'https://passport.bilibili.com/login',
  youtube: 'https://www.youtube.com/feed/channels',
  spotify: 'https://open.spotify.com/collection/podcasts',
};
export const cookieNames = {
  bilibili: ['SESSDATA'],
  youtube: ['SID', 'SAPISID', '__Secure-3PAPISID'],
  spotify: ['sp_dc'],
};
export async function getSessionStatus(
  platform: Provider,
  session: Pick<SessionFetchLike, 'cookies'>,
  verification: SessionStatus['verification'] = 'unknown'
): Promise<SessionStatus> {
  const cookies = await session.cookies?.get({ url: providerLoginUrls[platform] }).catch(() => []);
  const cookieHint = Boolean(cookies?.some((c) => cookieNames[platform].includes(c.name) && c.value));
  return { platform, cookieHint, verification };
}
