import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import url from 'node:url';
import { z } from 'zod';
import type { UpsertSourceInput } from '../core/database.js';
import {
  canonicalizeFeedHandleUrl,
  canonicalizeYouTubeFeedOrChannelUrl,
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

export interface HostAllowlistPolicy {
  readonly exact: ReadonlySet<string>;
  readonly wildcardSuffixes: readonly string[];
}

/**
 * Strict media host allowlist matching `docs/ARCHITECTURE.md` §3.1.2 literally:
 * `bilibili.com`, `*.bilibili.com`, `*.hdslb.com`, `*.bilivideo.com`,
 * `youtube.com`, `*.youtube.com`, `*.googlevideo.com`, `*.ytimg.com`,
 * `accounts.google.com`, `*.google.com`,
 * `open.spotify.com`, `accounts.spotify.com`, `*.spotify.com`, `*.scdn.co`.
 */
export const MEDIA_HOST_POLICY: HostAllowlistPolicy = {
  exact: new Set([
    'bilibili.com',
    'youtube.com',
    'accounts.google.com',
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
    '.google.com',
    '.spotify.com',
    '.scdn.co',
  ],
};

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

const FORBIDDEN_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/u;

/**
 * Rejects empty, oversized, untrimmed, whitespace-containing, or control/format-char URLs
 * BEFORE WHATWG `new URL()` can silently strip `\t`, `\r`, `\n`, or leading/trailing C0 bytes.
 */
export function hasForbiddenUrlChars(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
    return true;
  }
  if (rawUrl !== rawUrl.trim()) {
    return true;
  }
  return FORBIDDEN_URL_CHARS_RE.test(rawUrl);
}

/**
 * Extracts and validates the raw authority segment of an `https://` URL before WHATWG normalization,
 * blocking empty userinfo (`https://@host`, `https://:@host`), explicit ports (`:443`, `:8443`),
 * backslashes (`https://good.com\@evil.com`), IPv6 literals, and trailing FQDN dots (`host.`).
 */
function parseStrictHttpsDomainUrl(rawUrl: string): URL | null {
  if (hasForbiddenUrlChars(rawUrl)) {
    return null;
  }
  if (!/^https:\/\//i.test(rawUrl)) {
    return null;
  }
  const rest = rawUrl.slice('https://'.length);
  if (!rest || rest.startsWith('/') || rest.includes('\\')) {
    return null;
  }
  let authorityEnd = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      authorityEnd = i;
      break;
    }
  }
  const rawAuthority = rest.slice(0, authorityEnd);
  if (
    !rawAuthority ||
    rawAuthority.includes('@') ||
    rawAuthority.includes(':') ||
    rawAuthority.includes('[') ||
    rawAuthority.includes(']') ||
    rawAuthority.endsWith('.')
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    !parsed.hostname ||
    parsed.hostname.endsWith('.') ||
    net.isIP(parsed.hostname) !== 0
  ) {
    return null;
  }
  return parsed;
}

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

export function isAllowedMediaUrl(rawUrl: string): boolean {
  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  return matchesHostAllowlist(parsed.hostname, MEDIA_HOST_POLICY);
}

export function isAllowedMediaPermission(permission: string, requestingUrl: string): boolean {
  if (permission !== 'fullscreen' && permission !== 'mediaKeySystem') {
    return false;
  }
  return isAllowedMediaUrl(requestingUrl);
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

export function isAllowedPdfUrl(rawUrl: string, pdfCacheDir?: string): boolean {
  if (hasForbiddenUrlChars(rawUrl)) {
    return false;
  }
  if (rawUrl.startsWith('meridian-pdf://')) {
    const localParsed = parseMeridianPdfUrl(rawUrl);
    if (!localParsed) {
      return false;
    }
    if (pdfCacheDir !== undefined) {
      try {
        return resolveSafeLocalPdfPath(pdfCacheDir, localParsed.filename) !== null;
      } catch {
        return false;
      }
    }
    return true;
  }

  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    return false;
  }
  return matchesHostAllowlist(parsed.hostname, PDF_HTTPS_HOST_POLICY);
}

/**
 * Validates URLs handed to `shell.openExternal` (`docs/ARCHITECTURE.md` §3.1.4):
 * strictly `https:`, clean raw authority (no userinfo, no control chars, no backslashes),
 * and non-empty public domain hostname (rejects `localhost` / `.localhost` / IP literals).
 */
export function validateExternalHttpsUrl(rawUrl: string): string {
  const parsed = parseStrictHttpsDomainUrl(rawUrl);
  if (!parsed) {
    throw new Error('Blocked unsafe external URL: only clean https:// domain URLs are permitted');
  }
  const host = parsed.hostname.toLowerCase();
  const tld = host.split('.').pop() ?? '';
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'invalid' ||
    host.endsWith('.invalid') ||
    !host.includes('.') ||
    /^\d+$/.test(tld)
  ) {
    throw new Error(`Blocked non-public external hostname: ${host}`);
  }
  return parsed.toString();
}

/**
 * Verifies `event.senderFrame.url` belongs to the packaged `dist/index.html` file
 * (via exact `fileURLToPath` comparison, tolerating `#hash` only) or an explicit loopback Vite dev server.
 */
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
    if (hasForbiddenUrlChars(devServerOrigin)) {
      return false;
    }
    try {
      const parsedDev = new URL(devServerOrigin);
      if (
        parsedDev.protocol !== 'http:' ||
        parsedDev.hostname !== '127.0.0.1' ||
        parsedDev.port === '' ||
        parsedDev.username !== '' ||
        parsedDev.password !== ''
      ) {
        return false;
      }
      return (
        parsedFrame.origin === parsedDev.origin &&
        (parsedFrame.pathname === '/' || parsedFrame.pathname === '/index.html')
      );
    } catch {
      return false;
    }
  }

  return false;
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

/**
 * Converts renderer CSS viewport coordinates into content-relative Electron DIP integer bounds,
 * immediately hiding the native `WebContentsView` whenever `occlusionCount !== 0`, `stageMode !== 'embed'`,
 * or the visible slot dimensions drop below `16x16` DIP (`docs/ARCHITECTURE.md` §3.2).
 */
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

/**
 * Canonicalizes convenience video/media URLs (e.g. `https://youtu.be/<id>`) into allowlisted `MEDIA_HOST_POLICY` URLs.
 */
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

export const IpcSchemas = {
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
  messageById: z.object({ messageId: z.string().min(1).max(256) }).strict(),
  copyAndFocus: z
    .object({
      platform: z.enum(['wechat', 'telegram', 'whatsapp']),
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
      text: z.string().min(1).max(4096),
    })
    .strict(),
  sendWhatsAppReply: z
    .object({
      chatId: z.string().min(1).max(256),
      text: z.string().min(1).max(4096),
    })
    .strict(),
  getCopilotThread: z
    .object({
      contextKind: z.enum(['item', 'global']),
      contextId: z.string().min(1).max(256),
    })
    .strict(),
  askCopilot: z
    .object({
      contextKind: z.enum(['item', 'global']),
      contextId: z.string().min(1).max(256),
      question: z.string().min(1).max(8000),
    })
    .strict(),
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
    })
    .strict(),
  openExternal: z
    .object({
      url: z.string().min(1).max(4096),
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
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}): GlobalShortcutAction | null {
  if (input.type !== 'keyDown') {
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

const PDF_MAGIC_HEADER = Buffer.from('%PDF-');
const MAX_SERVED_PDF_BYTES = 40 * 1024 * 1024;

/**
 * Serves cached local PDFs strictly inside `pdfCacheDir` over `meridian-pdf://local/<sha256>.pdf`
 * from a single `O_NOFOLLOW` file descriptor (verifying `isFile()`, `%PDF-` magic header, and
 * supporting HTTP `Range: bytes=start-end` for Chromium PDFium without TOCTOU).
 */
export function serveMeridianPdfRequest(request: Request, pdfCacheDir: string): Response {
  const parsed = parseMeridianPdfUrl(request.url);
  if (!parsed) {
    return new Response('Forbidden meridian-pdf URL', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  let baseReal: string;
  try {
    baseReal = fs.realpathSync(pdfCacheDir);
  } catch {
    return new Response('PDF Cache Unavailable', { status: 404 });
  }

  const candidatePath = path.join(baseReal, parsed.filename);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(candidatePath, openFlags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 16 || stat.size > MAX_SERVED_PDF_BYTES) {
      return new Response('Invalid PDF resource', { status: 403 });
    }

    const magic = Buffer.alloc(5);
    const magicBytes = fs.readSync(fd, magic, 0, 5, 0);
    if (magicBytes !== 5 || !magic.equals(PDF_MAGIC_HEADER)) {
      return new Response('Invalid PDF magic header', { status: 403 });
    }

    const baseHeaders: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${parsed.filename}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    const rangeHeader = request.headers.get('range') ?? request.headers.get('Range');
    if (rangeHeader) {
      const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
      if (!m || (m[1] === '' && m[2] === '')) {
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
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: {
            ...baseHeaders,
            'Content-Range': `bytes */${stat.size}`,
          },
        });
      }
      end = Math.min(end, stat.size - 1);
      const chunkLen = end - start + 1;
      const chunk = Buffer.alloc(chunkLen);
      const bytesRead = fs.readSync(fd, chunk, 0, chunkLen, start);
      return new Response(chunk.subarray(0, bytesRead), {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Length': String(bytesRead),
          'Content-Range': `bytes ${start}-${start + bytesRead - 1}/${stat.size}`,
        },
      });
    }

    const fullBuf = Buffer.alloc(stat.size);
    const totalRead = fs.readSync(fd, fullBuf, 0, stat.size, 0);
    return new Response(fullBuf.subarray(0, totalRead), {
      status: 200,
      headers: {
        ...baseHeaders,
        'Content-Length': String(totalRead),
      },
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return new Response('PDF Not Found', { status: 404 });
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      return new Response('Forbidden PDF Target', { status: 403 });
    }
    return new Response('Failed to read local PDF', { status: 500 });
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function buildManualUpsertSourceInput(
  kind: SourceKind,
  rawUrlOrHandle: string,
  customTitle?: string
): UpsertSourceInput {
  const trimmed = rawUrlOrHandle.trim();
  if (!trimmed || hasForbiddenUrlChars(trimmed)) {
    throw new Error('订阅地址或频道标识包含非法空白/控制字符，请检查后重试');
  }

  const biliUidDirect = trimmed.match(/^(?:uid:)?(\d{3,16})$/i);
  if (biliUidDirect && kind === 'video') {
    const uid = biliUidDirect[1]!;
    return {
      kind: 'video',
      platform: 'bilibili',
      canonicalHandle: `uid:${uid}`,
      title: customTitle?.trim() || `Bilibili UP #${uid}`,
      feedUrl: `https://rsshub.app/bilibili/user/video/${uid}`,
      siteUrl: `https://space.bilibili.com/${uid}`,
    };
  }
  if (/^https:\/\/space\.bilibili\.com\//i.test(trimmed)) {
    const cleanBiliUrl = validateExternalHttpsUrl(trimmed);
    const biliSpaceMatch = cleanBiliUrl.match(
      /^https:\/\/space\.bilibili\.com\/(\d{3,16})(?:[/?#]|$)/i
    );
    if (biliSpaceMatch?.[1]) {
      const uid = biliSpaceMatch[1];
      return {
        kind: 'video',
        platform: 'bilibili',
        canonicalHandle: `uid:${uid}`,
        title: customTitle?.trim() || `Bilibili UP #${uid}`,
        feedUrl: `https://rsshub.app/bilibili/user/video/${uid}`,
        siteUrl: `https://space.bilibili.com/${uid}`,
      };
    }
  }

  if (/^UC[a-zA-Z0-9_-]{20,28}$/.test(trimmed)) {
    return {
      kind: 'video',
      platform: 'youtube',
      canonicalHandle: `channel:${trimmed}`,
      title: customTitle?.trim() || `YouTube ${trimmed}`,
      feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${trimmed}`,
      siteUrl: `https://www.youtube.com/channel/${trimmed}`,
    };
  }

  const validatedFeedUrl = validateExternalHttpsUrl(trimmed);
  const ytResolved = canonicalizeYouTubeFeedOrChannelUrl(validatedFeedUrl);
  if (ytResolved) {
    return {
      kind: 'video',
      platform: 'youtube',
      canonicalHandle: `channel:${ytResolved.channelId}`,
      title: customTitle?.trim() || `YouTube ${ytResolved.channelId}`,
      feedUrl: ytResolved.feedUrl,
      siteUrl: ytResolved.siteUrl,
    };
  }

  const parsedUrl = new URL(validatedFeedUrl);
  const platform =
    kind === 'podcast'
      ? 'podcast_rss'
      : kind === 'newsletter'
        ? 'rss'
        : kind === 'paper'
          ? 'paper_rss'
          : 'rss';
  return {
    kind,
    platform,
    canonicalHandle: `rss:${canonicalizeFeedHandleUrl(validatedFeedUrl)}`,
    title: customTitle?.trim() || parsedUrl.hostname,
    feedUrl: validatedFeedUrl,
    siteUrl: parsedUrl.origin,
  };
}
