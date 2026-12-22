import { buildBilibiliFeedUrl } from '../core/pipelines/bilibili.js';
import { contextKind, questionInput } from '../shared/workbench.js';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { z } from 'zod';
import type { UpsertSourceInput } from '../core/database.js';
import {
  canonicalizeFeedHandleUrl,
  canonicalizeYouTubeFeedOrChannelUrl,
  parseYouTubeHandleCandidate,
} from '../core/pipelines/connectors.js';
import { resolveSafeLocalPdfPath } from '../core/pipelines/pdf-grounding.js';
import type { GlobalShortcutAction } from '../shared/ipc-contract.js';
import {
  DiscoverySettingsSchema,
  PartitionSchema,
  type SourceKind,
  SourceKindSchema,
  WorkbenchSettingsSchema,
} from '../shared/types.js';
import {
  hasForbiddenUrlChars,
  parseStrictHttpsDomainUrl,
  parseStrictPublicHttpsUrl,
} from '../shared/url-policy.js';

export { hasForbiddenUrlChars, parseStrictHttpsDomainUrl, parseStrictPublicHttpsUrl };

export const LINUX_TMPFS_MAGIC = 0x01021994;
export const LINUX_RAMFS_MAGIC = 0x858458f6;

/**
 * Positively verifies via `statfs` that a candidate path is backed by kernel RAM (`tmpfs` or `ramfs`).
 * Never permits disk-backed directories (such as `ext4`/`btrfs` `/tmp` or container bind mounts) (`P1-08`).
 */
export function resolveVerifiedRamTmpfsRoot(
  candidateDir = '/dev/shm',
  statfsFn: (p: string) => { type: number | bigint } = fs.statfsSync
): string | null {
  try {
    if (!fs.existsSync(candidateDir)) {
      return null;
    }
    const st = statfsFn(candidateDir);
    const fsMagic = Number(st.type);
    if (fsMagic === LINUX_TMPFS_MAGIC || fsMagic === LINUX_RAMFS_MAGIC) {
      return candidateDir;
    }
    return null;
  } catch {
    return null;
  }
}

export interface HostAllowlistPolicy {
  readonly exact: ReadonlySet<string>;
  readonly wildcardSuffixes: readonly string[];
}

/**
 * Ordinary media playback host allowlist (`docs/ARCHITECTURE.md` §3.1.2).
 * Note: `accounts.google.com` and `*.google.com` are EXCLUDED from general media playback
 * and gated strictly behind an active Google authentication flow (`GOOGLE_AUTH_HOST_POLICY`).
 */
export const MEDIA_HOST_POLICY: HostAllowlistPolicy = {
  exact: new Set([
    'bilibili.com',
    'youtube.com',
    'open.spotify.com',
    'accounts.spotify.com',
  ]),
  wildcardSuffixes: [
    '.bilibili.com',
    '.hdslb.com',
    '.bilivideo.com',
    '.youtube.com',
    '.googlevideo.com',
    '.ytimg.com',
    '.spotify.com',
    '.scdn.co',
  ],
};

/**
 * Scoped Google authentication host policy active ONLY during YouTube sign-in flows (`docs/ARCHITECTURE.md` §3.1.2).
 */
export const GOOGLE_AUTH_HOST_POLICY: HostAllowlistPolicy = {
  exact: new Set([
    'accounts.google.com',
    'consent.google.com',
    'ogs.google.com',
    'apis.google.com',
  ]),
  wildcardSuffixes: ['.accounts.google.com'],
};

const BLOCKED_GOOGLE_NON_AUTH_HOSTS = new Set([
  'mail.google.com',
  'drive.google.com',
  'docs.google.com',
  'maps.google.com',
  'play.google.com',
  'news.google.com',
]);

/**
 * Strict remote PDF host allowlist matching `docs/ARCHITECTURE.md` §3.1.3 literally:
 * `arxiv.org`, `export.arxiv.org`, `*.usenix.org`, `dl.acm.org`, `openreview.net`.
 */
export const PDF_HTTPS_HOST_POLICY: HostAllowlistPolicy = {
  exact: new Set([
    'arxiv.org',
    'export.arxiv.org',
    'dl.acm.org',
    'openreview.net',
  ]),
  wildcardSuffixes: ['.usenix.org'],
};

export function matchesHostAllowlist(hostname: string, policy: HostAllowlistPolicy): boolean {
  const lower = hostname.toLowerCase();
  if (!lower || lower.endsWith('.') || lower.startsWith('.')) {
    return false;
  }
  if (policy.exact.has(lower)) {
    return true;
  }
  for (const suffix of policy.wildcardSuffixes) {
    if (lower.endsWith(suffix) && lower.length > suffix.length) {
      return true;
    }
  }
  return false;
}

export function isGoogleAuthFlowUrl(rawUrl: string): boolean {
  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_GOOGLE_NON_AUTH_HOSTS.has(host)) {
    return false;
  }
  return matchesHostAllowlist(host, GOOGLE_AUTH_HOST_POLICY);
}

export function isAllowedMediaUrl(
  rawUrl: string,
  options: { allowGoogleAuth?: boolean } = {}
): boolean {
  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  if (matchesHostAllowlist(parsed.hostname, MEDIA_HOST_POLICY)) {
    return true;
  }
  if (options.allowGoogleAuth === true) {
    return isGoogleAuthFlowUrl(rawUrl);
  }
  return false;
}

/**
 * Media permissions (`fullscreen`, `mediaKeySystem`) are NEVER granted to Google auth origins.
 */
export function isAllowedMediaPermission(permission: string, requestingUrl: string): boolean {
  if (permission !== 'fullscreen' && permission !== 'mediaKeySystem') {
    return false;
  }
  return isAllowedMediaUrl(requestingUrl, { allowGoogleAuth: false });
}

const MERIDIAN_PDF_URL_RE =
  /^meridian-pdf:\/\/local\/([a-f0-9]{64}\.pdf)(?:#([A-Za-z0-9=_&.-]{0,64}))?$/;

export function parseMeridianPdfUrl(
  rawUrl: string
): { filename: string; sha256: string; fragment: string | null } | null {
  if (hasForbiddenUrlChars(rawUrl)) {
    return null;
  }
  const match = rawUrl.match(MERIDIAN_PDF_URL_RE);
  if (!match?.[1]) {
    return null;
  }
  const filename = match[1];
  return {
    filename,
    sha256: filename.slice(0, 64),
    fragment: match[2] !== undefined && match[2].length > 0 ? match[2] : null,
  };
}

/**
 * Pure zero-I/O URL grammar & host-allowlist check for synchronous Electron navigation callbacks (`P1-08`).
 * Local `meridian-pdf://` descriptor + `%PDF-` magic verification runs asynchronously in `isAllowedPdfUrlAsync`
 * and `serveMeridianPdfRequest` without ever blocking the Electron main thread on synchronous filesystem I/O.
 */
export function isAllowedPdfUrlSyntax(rawUrl: string): boolean {
  if (hasForbiddenUrlChars(rawUrl)) {
    return false;
  }
  if (rawUrl.startsWith('meridian-pdf://')) {
    return parseMeridianPdfUrl(rawUrl) !== null;
  }
  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  return matchesHostAllowlist(parsed.hostname, PDF_HTTPS_HOST_POLICY);
}

export function isAllowedPdfUrl(rawUrl: string, pdfCacheDir?: string): boolean {
  if (!isAllowedPdfUrlSyntax(rawUrl)) {
    return false;
  }
  if (rawUrl.startsWith('meridian-pdf://') && pdfCacheDir !== undefined) {
    const localParsed = parseMeridianPdfUrl(rawUrl);
    if (!localParsed) {
      return false;
    }
    try {
      return resolveSafeLocalPdfPath(pdfCacheDir, localParsed.filename) !== null;
    } catch {
      return false;
    }
  }
  return true;
}

const PDF_MAGIC_HEADER = Buffer.from('%PDF-');
const MAX_SERVED_PDF_BYTES = 40 * 1024 * 1024;
const PDF_STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * Non-blocking async variant of `isAllowedPdfUrl` using `O_NOFOLLOW` descriptor verification
 * so `safeLoadPdfURL` never blocks the Electron main thread on filesystem checks.
 */
export async function isAllowedPdfUrlAsync(
  rawUrl: string,
  pdfCacheDir?: string
): Promise<boolean> {
  if (hasForbiddenUrlChars(rawUrl)) {
    return false;
  }
  if (rawUrl.startsWith('meridian-pdf://')) {
    const localParsed = parseMeridianPdfUrl(rawUrl);
    if (!localParsed) {
      return false;
    }
    if (pdfCacheDir === undefined) {
      return true;
    }
    let handle: fs.promises.FileHandle | null = null;
    try {
      const baseReal = await fs.promises.realpath(pdfCacheDir);
      const candidatePath = path.join(baseReal, localParsed.filename);
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      handle = await fs.promises.open(candidatePath, openFlags);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 16 || stat.size > MAX_SERVED_PDF_BYTES) {
        return false;
      }
      const magic = Buffer.alloc(5);
      const { bytesRead } = await handle.read(magic, 0, 5, 0);
      return bytesRead === 5 && magic.equals(PDF_MAGIC_HEADER);
    } catch {
      return false;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  return matchesHostAllowlist(parsed.hostname, PDF_HTTPS_HOST_POLICY);
}

/**
 * Rejects non-PDF remote document responses (`text/html`, scripts, landing pages) inside
 * `meridian-pdf-ephemeral` (`P1-07`).
 */
const VALID_HTTP_REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

export function isAcceptableRemotePdfDocumentResponse(details: {
  url: string;
  resourceType?: string;
  statusCode?: number;
  responseHeaders?: Record<string, string[]>;
}): boolean {
  if (details.url.startsWith('meridian-pdf://') || details.url.startsWith('chrome-extension://')) {
    return true;
  }
  const rt = details.resourceType ?? 'mainFrame';
  if (rt !== 'mainFrame' && rt !== 'subFrame') {
    return true;
  }
  const headers = details.responseHeaders ?? {};
  const code = details.statusCode ?? 200;

  if (code >= 300 && code < 400) {
    if (!VALID_HTTP_REDIRECT_CODES.has(code)) {
      return false;
    }
    let locationHeader = '';
    for (const [key, values] of Object.entries(headers)) {
      if (key.toLowerCase() === 'location' && Array.isArray(values) && values.length > 0) {
        locationHeader = (values[0] ?? '').trim();
        break;
      }
    }
    if (!locationHeader || hasForbiddenUrlChars(locationHeader)) {
      return false;
    }
    try {
      const resolvedDest = new URL(locationHeader, details.url).toString();
      const parsedDest = parseStrictHttpsDomainUrl(resolvedDest);
      return Boolean(parsedDest && matchesHostAllowlist(parsedDest.hostname, PDF_HTTPS_HOST_POLICY));
    } catch {
      return false;
    }
  }

  let contentType = '';
  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === 'content-type' && Array.isArray(values) && values.length > 0) {
      contentType = values[0] ?? '';
      break;
    }
  }
  const mimeEssence = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return mimeEssence === 'application/pdf';
}

/**
 * Validates URLs handed to `shell.openExternal` (`docs/ARCHITECTURE.md` §3.1.4):
 * uses the shared `parseStrictPublicHttpsUrl` validator across Main & Renderer.
 */
export function validateExternalHttpsUrl(rawUrl: string): string {
  const parsed = parseStrictPublicHttpsUrl(rawUrl);
  if (!parsed) {
    throw new Error('Blocked unsafe external URL: only clean public https:// domain URLs are permitted');
  }
  return parsed.toString();
}

/**
 * Strictly validates an optional `MERIDIAN_DEV_SERVER_URL` BEFORE any window loads it (`P0-01`).
 * Disabled unconditionally in packaged builds; permits ONLY `http://127.0.0.1:<port>` with no path/query/userinfo.
 */
export function resolveTrustedDevServerOrigin(
  rawDevServerUrl: string | undefined,
  isPackaged: boolean
): string | undefined {
  if (rawDevServerUrl === undefined || rawDevServerUrl === '') {
    return undefined;
  }
  if (isPackaged) {
    throw new Error('MERIDIAN_DEV_SERVER_URL is forbidden in packaged builds');
  }
  if (hasForbiddenUrlChars(rawDevServerUrl)) {
    throw new Error('Rejected MERIDIAN_DEV_SERVER_URL: contains forbidden whitespace or control characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawDevServerUrl);
  } catch {
    throw new Error('Rejected MERIDIAN_DEV_SERVER_URL: malformed URL');
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port === '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '/index.html') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error(
      `Rejected untrusted MERIDIAN_DEV_SERVER_URL (${parsed.protocol}//${parsed.hostname}): must be http://127.0.0.1:<port>`
    );
  }
  return parsed.origin;
}

export function isTrustedWorkbenchFrameUrl(
  frameUrl: string,
  allowedDistIndexFileUrl: string,
  devServerOrigin?: string
): boolean {
  if (hasForbiddenUrlChars(frameUrl) || hasForbiddenUrlChars(allowedDistIndexFileUrl)) {
    return false;
  }
  let parsedFrame: URL;
  let parsedAllowedFile: URL;
  try {
    parsedFrame = new URL(frameUrl);
    parsedAllowedFile = new URL(allowedDistIndexFileUrl);
  } catch {
    return false;
  }

  if (parsedFrame.protocol === 'file:') {
    if (
      parsedAllowedFile.protocol !== 'file:' ||
      parsedFrame.hostname !== '' ||
      parsedFrame.search !== '' ||
      parsedFrame.username !== '' ||
      parsedFrame.password !== ''
    ) {
      return false;
    }
    try {
      const actualPath = url.fileURLToPath(parsedFrame);
      const expectedPath = url.fileURLToPath(parsedAllowedFile);
      return actualPath === expectedPath;
    } catch {
      return false;
    }
  }

  if (devServerOrigin !== undefined && devServerOrigin.length > 0) {
    let validOrigin: string | undefined;
    try {
      validOrigin = resolveTrustedDevServerOrigin(devServerOrigin, false);
    } catch {
      return false;
    }
    if (!validOrigin) {
      return false;
    }
    return (
      parsedFrame.origin === validOrigin &&
      (parsedFrame.pathname === '/' || parsedFrame.pathname === '/index.html')
    );
  }

  return false;
}

export function canDeliverOutboundEventToMainWindow(snapshot: {
  windowDestroyed: boolean;
  webContentsDestroyed: boolean;
  hasMainFrame: boolean;
  mainFrameUrl: string;
  allowedDistIndexFileUrl: string;
  devServerOrigin?: string;
}): boolean {
  if (snapshot.windowDestroyed || snapshot.webContentsDestroyed || !snapshot.hasMainFrame) {
    return false;
  }
  return isTrustedWorkbenchFrameUrl(
    snapshot.mainFrameUrl,
    snapshot.allowedDistIndexFileUrl,
    snapshot.devServerOrigin
  );
}

const STRIPPED_PDF_REQUEST_HEADERS = new Set([
  'cookie',
  'cookie2',
  'authorization',
  'proxy-authorization',
]);

const STRIPPED_PDF_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);

export function stripPdfRequestAuthHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!STRIPPED_PDF_REQUEST_HEADERS.has(key.toLowerCase())) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export function stripPdfResponseCookieHeaders(
  headers: Record<string, string[]> | undefined
): Record<string, string[]> {
  const cleaned: Record<string, string[]> = {};
  if (!headers) {
    return cleaned;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (!STRIPPED_PDF_RESPONSE_HEADERS.has(key.toLowerCase())) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export interface CssSlotRect {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface DipBoundsResult {
  visible: boolean;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export function computeDipViewBounds(
  rect: CssSlotRect,
  zoomFactor: number,
  occlusionCount: number,
  stageMode: 'reader' | 'embed',
  contentBounds?: { width: number; height: number }
): DipBoundsResult {
  const hidden: DipBoundsResult = {
    visible: false,
    bounds: { x: 0, y: 0, width: 0, height: 0 },
  };

  if (
    stageMode !== 'embed' ||
    !Number.isInteger(occlusionCount) ||
    occlusionCount !== 0 ||
    !rect.visible ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width < 16 ||
    rect.height < 16
  ) {
    return hidden;
  }

  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const rawLeft = Math.round(rect.x * safeZoom);
  const rawTop = Math.round(rect.y * safeZoom);
  const rawRight = Math.round((rect.x + rect.width) * safeZoom);
  const rawBottom = Math.round((rect.y + rect.height) * safeZoom);

  const x = Math.max(0, rawLeft);
  const y = Math.max(0, rawTop);
  const right =
    contentBounds && Number.isFinite(contentBounds.width)
      ? Math.min(Math.max(0, Math.floor(contentBounds.width)), rawRight)
      : rawRight;
  const bottom =
    contentBounds && Number.isFinite(contentBounds.height)
      ? Math.min(Math.max(0, Math.floor(contentBounds.height)), rawBottom)
      : rawBottom;

  const width = Math.max(0, right - x);
  const height = Math.max(0, bottom - y);
  if (width < 16 || height < 16) {
    return hidden;
  }

  return {
    visible: true,
    bounds: { x, y, width, height },
  };
}

export function normalizeMediaStageUrl(rawUrl: string): string {
  if (hasForbiddenUrlChars(rawUrl)) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'youtu.be' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === ''
    ) {
      const videoId = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
      if (/^[A-Za-z0-9_-]{8,16}$/.test(videoId)) {
        return `https://www.youtube.com/watch?v=${videoId}`;
      }
    }
  } catch {
    // Let `isAllowedMediaUrl` reject malformed inputs
  }
  return rawUrl;
}

const StrictTelegramCredentialsSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('bot'),
      botToken: z
        .string()
        .regex(/^\d{6,14}:[A-Za-z0-9_-]{30,64}$/, 'Invalid Telegram Bot API token format'),
      allowedChatId: z
        .string()
        .regex(/^-?\d{4,20}$/, 'Invalid Telegram numeric chat_id'),
    })
    .strict(),
  z
    .object({
      mode: z.literal('mtproto'),
      apiId: z.number().int().positive(),
      apiHash: z.string().regex(/^[0-9a-fA-F]{32}$/, 'Invalid 32-hex MTProto api_hash'),
      sessionString: z.string().min(16).max(4096),
    })
    .strict(),
]);

const provider = z.enum(['bilibili', 'youtube', 'spotify']);
const hubIds = z.array(z.string().trim().min(1).max(256)).max(1000).optional();
const showId = z.string().regex(/^[A-Za-z0-9]{12,40}$/);
const candidate = z
  .object({
    id: z.string().min(1).max(100),
    platform: provider,
    title: z.string().trim().min(1).max(240),
    subtitle: z.string().max(256).nullish(),
    alreadySubscribed: z.boolean(),
    uid: z
      .string()
      .regex(/^[1-9]\d{0,19}$/)
      .optional(),
    channelId: z
      .string()
      .regex(/^UC[a-zA-Z0-9_-]{20,28}$/)
      .optional(),
    publisher: z.string().max(240).optional(),
    feedUrl: z.string().max(2048).optional(),
    siteUrl: z.string().max(2048).optional(),
  })
  .strict();

export const IpcSchemas = {
  discoverSession: z.object({ platform: provider, autoLogin: z.boolean().optional() }).strict(),
  importSelectedSession: z
    .object({
      platform: provider,
      candidates: z.array(candidate).min(1).max(500),
      hubIds,
    })
    .strict()
    .refine(
      ({ platform, candidates }) =>
        (platform !== 'spotify' || candidates.length <= 300) &&
        new Set(candidates.map((c) => c.id)).size === candidates.length &&
        candidates.every(
          (c) =>
            c.platform === platform &&
            (platform === 'bilibili'
              ? !!c.uid && c.id === 'uid:' + c.uid
              : platform === 'youtube'
                ? !!c.channelId && c.id === 'channel:' + c.channelId
                : /^spotify:show:[a-zA-Z0-9]{12,40}$/.test(c.id))
        )
    ),
  bootstrap: z.object({ forceSync: z.boolean().optional() }).strict(),
  listSources: z.object({ includeUnsubscribed: z.boolean().optional() }).strict(),
  addSource: z
    .object({
      kind: SourceKindSchema,
      urlOrHandle: z.string().min(1).max(2048),
      title: z.string().max(200).optional(),
    })
    .strict(),
  unsubscribeSource: z.object({ sourceId: z.string().min(1).max(256) }).strict(),
  empty: z.object({}).strict(),
  importOpmlOrCsv: z
    .object({
      format: z.enum(['opml', 'youtube_csv']),
      content: z.string().min(1).max(5_000_000),
    })
    .strict(),
  syncSession: z
    .object({
      platform: z.enum(['bilibili', 'youtube', 'spotify']),
    })
    .strict(),
  resolveAmbiguousPodcast: z
    .object({
      hubIds,
      spotifyShowId: showId.optional(),
      title: z.string().min(1).max(300),
      feedUrl: z.string().min(1).max(2048),
      siteUrl: z.string().min(1).max(2048),
      artworkUrl: z.string().max(2048).nullable().optional(),
    })
    .strict(),
  listItems: z
    .object({
      partition: PartitionSchema.optional(),
      venue: z.string().max(64).optional(),
      unreadOnly: z.boolean().optional(),
      starredOnly: z.boolean().optional(),
      includeFilteredDiscovery: z.boolean().optional(),
      searchQuery: z.string().max(256).optional(),
      limit: z.number().int().min(1).max(300).optional(),
    })
    .strict(),
  itemById: z.object({ itemId: z.string().min(1).max(256) }).strict(),
  markItemRead: z
    .object({
      itemId: z.string().min(1).max(256),
      isRead: z.boolean().optional(),
    })
    .strict(),
  refreshDiscovery: z
    .object({
      settings: DiscoverySettingsSchema.partial().strict().optional(),
      includeFilteredDiscovery: z.boolean().optional(),
    })
    .strict(),
  saveDiscoverySettings: z
    .object({
      settings: DiscoverySettingsSchema.partial().strict(),
    })
    .strict(),
  listMessages: z
    .object({
      platform: z.enum(['wechat', 'telegram', 'whatsapp']).optional(),
    })
    .strict(),
  triageMessage: z.object({
    messageId: z.string().min(1).max(256),
    thread: z.boolean().optional(),
  }).strict(),
  messageById: z.object({ messageId: z.string().min(1).max(256) }).strict(),
  copyAndFocus: z
    .object({
      platform: z.enum(['wechat', 'telegram', 'whatsapp']),
      messageId: z.string().min(1).max(256).optional(),
      draftText: z.string().min(1).max(16_000),
    })
    .strict(),
  saveTelegramVault: z
    .object({
      credentials: StrictTelegramCredentialsSchema,
    })
    .strict(),
  sendTelegramBotReply: z
    .object({
      messageId: z.string().min(1).max(256),
      expectedChatId: z.string().regex(/^-?\d{4,20}$/, 'Invalid verified Telegram chat_id'),
      text: z.string().min(1).max(4096),
    })
    .strict(),
  sendWhatsAppReply: z
    .object({
      messageId: z.string().min(1).max(256),
      chatId: z.string().min(1).max(256),
      text: z.string().min(1).max(4096),
    })
    .strict(),
  getCopilotThread: z
    .object({
      contextKind,
      contextId: z.string().min(1).max(4096),
    })
    .strict(),
  askCopilot: questionInput,
  saveWorkbenchSettings: z
    .object({
      settings: WorkbenchSettingsSchema.extend({
        whatsappSidecarUrl: z.string().max(512),
        telegramPublicChannels: z.array(z.string().max(128)).max(32),
      })
        .partial()
        .strict(),
    })
    .strict(),
  loadEmbeddedStage: z
    .object({
      target: z.enum(['media', 'pdf']),
      url: z.string().min(1).max(4096),
    })
    .strict(),
  stageOcclusion: z
    .object({
      occlusionCount: z.number().int().min(0).max(100),
      revision: z.number().int().nonnegative().safe().optional(),
    })
    .strict(),
  syncStageGeometry: z
    .object({
      rect: z
        .object({
          x: z.number().finite(),
          y: z.number().finite(),
          width: z.number().finite().min(0),
          height: z.number().finite().min(0),
          visible: z.boolean(),
        })
        .strict(),
      stageMode: z.enum(['reader', 'embed']),
      activeTarget: z.enum(['media', 'pdf']).nullable(),
      occlusionCount: z.number().int().min(0).max(100),
      revision: z.number().int().nonnegative().safe().optional(),
      navigationSeq: z.number().int().min(0).max(1_000_000_000).optional(),
    })
    .strict(),
  openExternal: z
    .object({
      url: z.string().min(1).max(4096),
    })
    .strict(),
  syncSourcesBatch: z
    .object({
      sourceIds: z.array(z.string().min(1).max(160)).min(1).max(250),
    })
    .strict(),
} as const;

export function isVerifiedMainFrameSenderSnapshot(snapshot: {
  windowDestroyed: boolean;
  isSameWebContents: boolean;
  hasSenderFrame: boolean;
  isMainFrame: boolean;
  senderFrameUrl: string;
  allowedDistIndexFileUrl: string;
  devServerOrigin?: string;
}): boolean {
  if (
    snapshot.windowDestroyed ||
    !snapshot.isSameWebContents ||
    !snapshot.hasSenderFrame ||
    !snapshot.isMainFrame
  ) {
    return false;
  }
  return isTrustedWorkbenchFrameUrl(
    snapshot.senderFrameUrl,
    snapshot.allowedDistIndexFileUrl,
    snapshot.devServerOrigin
  );
}

export function matchGlobalWorkbenchShortcut(input: {
  type?: string;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}): GlobalShortcutAction | null {
  if (input.type !== 'keyDown') {
    return null;
  }
  if (input.isComposing === true || input.keyCode === 229) {
    return null;
  }
  const ctrlOrMeta = Boolean(input.control || input.meta);
  if (!ctrlOrMeta || input.alt) {
    return null;
  }
  const lowerKey = (input.key ?? '').toLowerCase();
  if (!input.shift && lowerKey === 'k') {
    return 'toggle-command-palette';
  }
  if (!input.shift && lowerKey === 'j') {
    return 'toggle-copilot';
  }
  if (input.shift && lowerKey === 'escape') {
    return 'escape-embedded-focus';
  }
  return null;
}

/**
 * Asynchronously serves cached local PDFs strictly inside `pdfCacheDir` over `meridian-pdf://local/<sha256>.pdf`
 * from a single `O_NOFOLLOW` `FileHandle`, streaming in bounded 64 KiB chunks without blocking the Electron main thread.
 */
export async function serveMeridianPdfRequest(
  request: Request,
  pdfCacheDir: string
): Promise<Response> {
  const parsed = parseMeridianPdfUrl(request.url);
  if (!parsed) {
    return new Response('Forbidden meridian-pdf URL', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  let baseReal: string;
  try {
    baseReal = await fs.promises.realpath(pdfCacheDir);
  } catch {
    return new Response('PDF Cache Unavailable', { status: 404 });
  }

  const candidatePath = path.join(baseReal, parsed.filename);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle | null = null;

  try {
    handle = await fs.promises.open(candidatePath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 16 || stat.size > MAX_SERVED_PDF_BYTES) {
      await handle.close().catch(() => undefined);
      return new Response('Invalid PDF resource', { status: 403 });
    }

    const magic = Buffer.alloc(5);
    const { bytesRead: magicBytes } = await handle.read(magic, 0, 5, 0);
    if (magicBytes !== 5 || !magic.equals(PDF_MAGIC_HEADER)) {
      await handle.close().catch(() => undefined);
      return new Response('Invalid PDF magic header', { status: 403 });
    }

    const baseHeaders: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${parsed.filename}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    let startOffset = 0;
    let endOffset = stat.size - 1;
    let status = 200;

    const rangeHeader = request.headers.get('range') ?? request.headers.get('Range');
    if (rangeHeader) {
      const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
      if (!m || (m[1] === '' && m[2] === '')) {
        await handle.close().catch(() => undefined);
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: {
            ...baseHeaders,
            'Content-Range': `bytes */${stat.size}`,
          },
        });
      }
      let start = m[1] !== '' ? Number(m[1]) : 0;
      let end = m[2] !== '' ? Number(m[2]) : stat.size - 1;
      if (m[1] === '' && m[2] !== '') {
        const suffixLen = Number(m[2]);
        if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
          await handle.close().catch(() => undefined);
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: {
              ...baseHeaders,
              'Content-Range': `bytes */${stat.size}`,
            },
          });
        }
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      }
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end < start ||
        start >= stat.size
      ) {
        await handle.close().catch(() => undefined);
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: {
            ...baseHeaders,
            'Content-Range': `bytes */${stat.size}`,
          },
        });
      }
      startOffset = start;
      endOffset = Math.min(end, stat.size - 1);
      status = 206;
    }

    const expectedLength = endOffset - startOffset + 1;
    const responseHeaders: Record<string, string> = {
      ...baseHeaders,
      'Content-Length': String(expectedLength),
    };
    if (status === 206) {
      responseHeaders['Content-Range'] = `bytes ${startOffset}-${endOffset}/${stat.size}`;
    }

    const activeHandle = handle;
    handle = null; // Ownership transferred to ReadableStream lifecycle
    let cursor = startOffset;
    let closed = false;

    const closeOnce = async () => {
      if (closed) return;
      closed = true;
      await activeHandle.close().catch(() => undefined);
    };

    const bodyStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const remaining = endOffset - cursor + 1;
        if (remaining <= 0) {
          await closeOnce();
          controller.close();
          return;
        }
        const chunkLen = Math.min(PDF_STREAM_CHUNK_BYTES, remaining);
        const buf = Buffer.allocUnsafe(chunkLen);
        try {
          const { bytesRead } = await activeHandle.read(buf, 0, chunkLen, cursor);
          if (bytesRead <= 0) {
            await closeOnce();
            controller.close();
            return;
          }
          cursor += bytesRead;
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
          if (cursor > endOffset) {
            await closeOnce();
            controller.close();
          }
        } catch (readErr) {
          await closeOnce();
          controller.error(readErr);
        }
      },
      async cancel() {
        await closeOnce();
      },
    });

    return new Response(bodyStream, {
      status,
      headers: responseHeaders,
    });
  } catch (err) {
    await handle?.close().catch(() => undefined);
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return new Response('PDF Not Found', { status: 404 });
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      return new Response('Forbidden PDF Target', { status: 403 });
    }
    return new Response('Failed to read local PDF', { status: 500 });
  }
}

export function prepareManualSourceAddition(
  kind: SourceKind,
  rawUrlOrHandle: string,
  customTitle?: string
): {
  source?: UpsertSourceInput;
  youtubeHandleToResolve?: string;
  customTitle?: string;
} {
  const trimmed = rawUrlOrHandle.trim();
  if (!trimmed || hasForbiddenUrlChars(trimmed)) {
    throw new Error('订阅地址或频道标识包含非法空白/控制字符，请检查后重试');
  }

  // 1. Bare YouTube `@handle` (e.g., `@Fireship`)
  if (trimmed.startsWith('@')) {
    if (!parseYouTubeHandleCandidate(trimmed)) {
      throw new Error('无效的 YouTube @Handle 格式（示例：@Fireship）');
    }
    return {
      youtubeHandleToResolve: trimmed,
      customTitle: customTitle?.trim() || undefined,
    };
  }

  // 2. Bilibili UID (`uid:12345`, pure numeric UID for video, or clean `https://space.bilibili.com/<uid>`)
  const biliUidDirect = trimmed.match(/^(?:uid:)?(\d{3,16})$/i);
  if (biliUidDirect && kind === 'video') {
    const uid = biliUidDirect[1]!;
    return {
      source: {
        kind: 'video',
        platform: 'bilibili',
        canonicalHandle: `uid:${uid}`,
        title: customTitle?.trim() || `Bilibili UP #${uid}`,
        feedUrl: buildBilibiliFeedUrl(uid),
        siteUrl: `https://space.bilibili.com/${uid}`,
      },
    };
  }
  if (/^https:\/\/space\.bilibili\.com\//i.test(trimmed)) {
    const cleanBiliUrl = validateExternalHttpsUrl(trimmed);
    const biliSpaceMatch = cleanBiliUrl.match(
      /^https:\/\/space\.bilibili\.com\/(\d{3,16})(?:[/?#]|$)/i
    );
    if (!biliSpaceMatch?.[1]) {
      throw new Error('无法从该 B 站空间链接提取数字 UID，请输入 https://space.bilibili.com/<UID>');
    }
    const uid = biliSpaceMatch[1];
    return {
      source: {
        kind: 'video',
        platform: 'bilibili',
        canonicalHandle: `uid:${uid}`,
        title: customTitle?.trim() || `Bilibili UP #${uid}`,
        feedUrl: buildBilibiliFeedUrl(uid),
        siteUrl: `https://space.bilibili.com/${uid}`,
      },
    };
  }

  // 3. Direct YouTube channel ID (`UC...`)
  if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(trimmed)) {
    return {
      source: {
        kind: 'video',
        platform: 'youtube',
        canonicalHandle: `channel:${trimmed}`,
        title: customTitle?.trim() || `YouTube ${trimmed}`,
        feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${trimmed}`,
        siteUrl: `https://www.youtube.com/channel/${trimmed}`,
      },
    };
  }

  // 4. Validated HTTPS URL
  const validatedFeedUrl = validateExternalHttpsUrl(trimmed);
  const parsedUrl = new URL(validatedFeedUrl);
  const hostLower = parsedUrl.hostname.toLowerCase();

  // Check YouTube URLs explicitly so `/@handle` resolves to UC... and unsupported watch URLs never become dead `rss` feeds!
  if (
    hostLower === 'youtube.com' ||
    hostLower === 'www.youtube.com' ||
    hostLower === 'm.youtube.com'
  ) {
    const ytResolved = canonicalizeYouTubeFeedOrChannelUrl(validatedFeedUrl);
    if (ytResolved) {
      return {
        source: {
          kind: 'video',
          platform: 'youtube',
          canonicalHandle: `channel:${ytResolved.channelId}`,
          title: customTitle?.trim() || `YouTube ${ytResolved.channelId}`,
          feedUrl: ytResolved.feedUrl,
          siteUrl: ytResolved.siteUrl,
        },
      };
    }
    if (parseYouTubeHandleCandidate(validatedFeedUrl)) {
      return {
        youtubeHandleToResolve: validatedFeedUrl,
        customTitle: customTitle?.trim() || undefined,
      };
    }
    throw new Error(
      '不支持的 YouTube 链接格式：请粘贴频道页链接 (/channel/UC... 或 /@Handle)、@Handle 或频道 Atom RSS'
    );
  }

  // Canonical platform names (`podcast` matches OPML & Spotify auto-import so sources never duplicate!)
  const platform =
    kind === 'podcast'
      ? 'podcast'
      : kind === 'newsletter'
        ? 'rss'
        : kind === 'paper'
          ? 'paper_rss'
          : 'rss';
  return {
    source: {
      kind,
      platform,
      canonicalHandle: `rss:${canonicalizeFeedHandleUrl(validatedFeedUrl)}`,
      title: customTitle?.trim() || parsedUrl.hostname,
      feedUrl: validatedFeedUrl,
      siteUrl: parsedUrl.origin,
    },
  };
}

export function buildManualUpsertSourceInput(
  kind: SourceKind,
  rawUrlOrHandle: string,
  customTitle?: string
): UpsertSourceInput {
  const prepared = prepareManualSourceAddition(kind, rawUrlOrHandle, customTitle);
  if (!prepared.source) {
    throw new Error(
      `YouTube Handle "${prepared.youtubeHandleToResolve}" 需经异步频道解析器转换为规范 UC 频道 ID`
    );
  }
  return prepared.source;
}
