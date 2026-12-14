import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import { parseStrictCalendarIsoTimestamp } from '../core/pipelines/connectors.js';
import {
  safeFetchBytes,
  safeFetchJson,
  safeFetchText,
  type SafeFetchOptions,
} from '../core/ssrf-fetcher.js';

export interface ParsedTelegramChannelMessage {
  platform: 'telegram';
  bridgeType: 'telegram_public_web' | 'telegram_bot_api';
  threadName: string;
  senderName: string;
  body: string;
  isRedacted: false;
  receivedAt: string;
  dedupeKey: string;
  meta: {
    channelHandle: string;
    postId: string;
    postUrl: string;
    views: string | null;
    chatId?: string;
    botId?: string | null;
    telegramUpdateId?: number | null;
  };
}

// Strict Telegram public username grammar: 4..32 chars, starts with ASCII letter, alphanumeric + single underscores
const TELEGRAM_HANDLE_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

/**
 * Normalizes `@channel`, `channel`, or `https://t.me/s/channel` into a validated lowercase handle,
 * returning `null` for malformed, path-traversal, or query-injected inputs.
 */
export function normalizeTelegramChannelHandle(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== 't.me' && parsed.hostname.toLowerCase() !== 'telegram.me') {
        return null;
      }
      if (parsed.search || parsed.hash || parsed.username || parsed.password) {
        return null;
      }
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length === 1) {
        candidate = segments[0]!;
      } else if (segments.length === 2 && segments[0] === 's') {
        candidate = segments[1]!;
      } else {
        return null;
      }
    } catch {
      return null;
    }
  } else if (candidate.startsWith('@')) {
    candidate = candidate.slice(1);
  }

  if (!TELEGRAM_HANDLE_RE.test(candidate) || candidate.endsWith('_') || candidate.includes('__')) {
    return null;
  }
  return candidate.toLowerCase();
}

function extractTelegramFormattedText(el: {
  innerHTML?: string;
  textContent?: string | null;
} | null): string {
  if (!el) return '';
  const html = el.innerHTML ?? '';
  if (!html) return (el.textContent ?? '').trim();
  // Preserve line breaks from `<br>` / `<br/>` before reading DOM textContent
  const withBreaks = html.replace(/<br\s*\/?>/gi, '\n');
  const { document } = parseHTML(`<div>${withBreaks}</div>`);
  return (document.querySelector('div')?.textContent ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface TelegramDomElement {
  innerHTML?: string;
  outerHTML?: string;
  textContent?: string | null;
  parentNode?: TelegramDomElement | null;
  cloneNode?(deep?: boolean): TelegramDomElement;
  remove?(): void;
  getAttribute(name: string): string | null;
  querySelector(selector: string): TelegramDomElement | null;
  querySelectorAll(selector: string): ArrayLike<TelegramDomElement>;
}

function isInsideWidgetMessage(el: TelegramDomElement | null): boolean {
  let cur = el?.parentNode ?? null;
  while (cur) {
    const cls = cur.getAttribute?.('class') ?? '';
    if (/\btgme_widget_message\b/.test(cls)) {
      return true;
    }
    cur = cur.parentNode ?? null;
  }
  return false;
}

function isOrInsideWidgetMessage(el: TelegramDomElement | null): boolean {
  let cur = el;
  while (cur) {
    const cls = cur.getAttribute?.('class') ?? '';
    if (/\btgme_widget_message\b/.test(cls)) {
      return true;
    }
    cur = cur.parentNode ?? null;
  }
  return false;
}

function isInsideChannelTitleElement(el: TelegramDomElement | null): boolean {
  let cur = el?.parentNode ?? null;
  while (cur) {
    const cls = cur.getAttribute?.('class') ?? '';
    if (/\b(?:tgme_channel_info_header_title|tgme_header_title)\b/.test(cls)) {
      return true;
    }
    cur = cur.parentNode ?? null;
  }
  return false;
}

function extractIsolatedChannelTitle(titleEl: TelegramDomElement): string {
  let isolated: TelegramDomElement;
  if (typeof titleEl.cloneNode === 'function') {
    isolated = titleEl.cloneNode(true);
  } else {
    const { document } = parseHTML(
      titleEl.outerHTML ?? `<div>${titleEl.innerHTML ?? ''}</div>`
    );
    isolated = (document.documentElement ?? titleEl) as unknown as TelegramDomElement;
  }
  const contaminatingNodes = Array.from(
    isolated.querySelectorAll(
      '.tgme_widget_message, .tgme_channel_info_header_title, .tgme_header_title, .tgme_widget_message_text, .tgme_widget_message_author, .tgme_widget_message_from_author, .tgme_widget_message_owner_name'
    )
  );
  for (const child of contaminatingNodes) {
    if (child !== isolated) {
      child.remove?.();
    }
  }
  return (isolated.textContent ?? '').replace(/\u0000/g, '').trim();
}

/**
 * Clones a `.tgme_widget_message` DOM node and removes all nested `.tgme_widget_message`
 * subtrees BEFORE extracting text, poll, media, author, timestamp, or views, preventing
 * any nested foreign post from contaminating the outer post's body or metadata!
 */
function isolateOwnPostDom(msgEl: TelegramDomElement): TelegramDomElement {
  let isolated: TelegramDomElement;
  if (typeof msgEl.cloneNode === 'function') {
    isolated = msgEl.cloneNode(true);
  } else {
    const { document } = parseHTML(msgEl.outerHTML ?? `<div>${msgEl.innerHTML ?? ''}</div>`);
    isolated = (document.querySelector('.tgme_widget_message') ??
      document.documentElement) as unknown as TelegramDomElement;
  }
  const nestedPosts = Array.from(isolated.querySelectorAll('.tgme_widget_message'));
  for (const nested of nestedPosts) {
    if (nested !== isolated) {
      nested.remove?.();
    }
  }
  return isolated;
}

export function parseTelegramPublicChannelHtml(
  html: string,
  expectedHandle: string
): ParsedTelegramChannelMessage[] {
  const handle = normalizeTelegramChannelHandle(expectedHandle);
  if (!handle) {
    throw new Error(`Invalid Telegram channel handle: ${expectedHandle}`);
  }

  const { document } = parseHTML(html);
  const titleCandidates = [
    ...Array.from(document.querySelectorAll('.tgme_channel_info_header_title')),
    ...Array.from(document.querySelectorAll('.tgme_header_title')),
  ] as unknown as TelegramDomElement[];
  let channelTitle = `@${handle}`;
  for (const cand of titleCandidates) {
    if (isOrInsideWidgetMessage(cand) || isInsideChannelTitleElement(cand)) continue;
    const cleanTitle = extractIsolatedChannelTitle(cand);
    if (cleanTitle) {
      channelTitle = cleanTitle;
      break;
    }
  }

  const nodes = Array.from(
    document.querySelectorAll('.tgme_widget_message')
  ) as unknown as TelegramDomElement[];
  const out: ParsedTelegramChannelMessage[] = [];

  for (const rawMsgEl of nodes) {
    if (isInsideWidgetMessage(rawMsgEl)) continue;
    const dataPost = (rawMsgEl.getAttribute('data-post') ?? '').trim();
    const postMatch = dataPost.match(/^([A-Za-z][A-Za-z0-9_]{3,31})\/(\d+)$/);
    if (!postMatch) continue;

    const postChannel = postMatch[1]!.toLowerCase();
    if (postChannel !== handle) continue;
    const postId = postMatch[2]!;
    const msgEl = isolateOwnPostDom(rawMsgEl);
    const textEl = msgEl.querySelector('.tgme_widget_message_text');
    let body = extractTelegramFormattedText(textEl);

    if (!body) {
      const pollQuestion = msgEl
        .querySelector('.tgme_widget_message_poll_question')
        ?.textContent?.trim();
      const hasPhoto = Boolean(msgEl.querySelector('.tgme_widget_message_photo_wrap'));
      const hasVideo = Boolean(msgEl.querySelector('.tgme_widget_message_video_wrap'));
      if (pollQuestion) body = `[投票] ${pollQuestion}`;
      else if (hasVideo) body = '[视频动态 — 点击在原频道查看]';
      else if (hasPhoto) body = '[图片动态 — 点击在原频道查看]';
      else continue;
    }

    const author =
      msgEl.querySelector('.tgme_widget_message_from_author')?.textContent?.trim() ||
      msgEl.querySelector('.tgme_widget_message_owner_name')?.textContent?.trim() ||
      channelTitle;

    const rawDatetime =
      msgEl.querySelector('time[datetime]')?.getAttribute('datetime')?.trim() ?? '';
    const receivedAt =
      parseStrictCalendarIsoTimestamp(rawDatetime) ?? new Date().toISOString();

    const views =
      msgEl.querySelector('.tgme_widget_message_views')?.textContent?.trim() ?? null;

    out.push({
      platform: 'telegram',
      bridgeType: 'telegram_public_web',
      threadName: channelTitle,
      senderName: author,
      body,
      isRedacted: false,
      receivedAt,
      dedupeKey: `tg:public:${postChannel}/${postId}`,
      meta: {
        channelHandle: postChannel,
        postId,
        postUrl: `https://t.me/${postChannel}/${postId}`,
        views,
      },
    });
  }

  return out;
}

export async function fetchTelegramPublicChannelMessages(
  rawHandle: string,
  fetchOpts: SafeFetchOptions = {}
): Promise<{ handle: string; messages: ParsedTelegramChannelMessage[] }> {
  const handle = normalizeTelegramChannelHandle(rawHandle);
  if (!handle) {
    throw new Error(`无效的 Telegram 公开频道标识: ${rawHandle}`);
  }
  const url = `https://t.me/s/${handle}`;
  // Disallow redirects (`maxRedirects: 0`) so cross-origin, HTTP downgrade, or cross-channel redirects fail closed!
  const res = await safeFetchText(url, {
    timeoutMs: 10_000,
    maxBytes: 3 * 1024 * 1024,
    ...fetchOpts,
    maxRedirects: 0,
  });
  const finalParsed = new URL(res.finalUrl);
  if (
    finalParsed.protocol !== 'https:' ||
    finalParsed.hostname.toLowerCase() !== 't.me' ||
    finalParsed.pathname.toLowerCase() !== `/s/${handle}`
  ) {
    throw new Error(`Telegram 公开频道响应偏离目标源: ${res.finalUrl}`);
  }
  return {
    handle,
    messages: parseTelegramPublicChannelHtml(res.text, handle),
  };
}

// ── Encrypted Optional Telegram Bot / MTProto Credential Vault (`safeStorage`) ─

export const TelegramCredentialsSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('bot'),
    botToken: z.string().regex(/^\d{5,14}:[A-Za-z0-9_-]{30,64}$/, 'Invalid Telegram Bot API token'),
    allowedChatId: z.string().regex(/^-?\d{4,20}$/, 'Invalid Telegram chat ID'),
  }),
  z.object({
    mode: z.literal('mtproto'),
    apiId: z.number().int().positive(),
    apiHash: z.string().regex(/^[0-9a-fA-F]{32}$/, 'Invalid 32-hex MTProto api_hash'),
    sessionString: z.string().min(16).max(4096),
  }),
]);
export type TelegramCredentials = z.infer<typeof TelegramCredentialsSchema>;

export interface SecretProtector {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export const VERIFIED_LINUX_KEYRING_BACKENDS = new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
]);

export function isVerifiedOsKeyringProtector(protector: SecretProtector): boolean {
  if (!protector.isEncryptionAvailable()) return false;
  if (typeof protector.getSelectedStorageBackend !== 'function') return false;
  const backend = protector.getSelectedStorageBackend();
  return VERIFIED_LINUX_KEYRING_BACKENDS.has(backend);
}

export interface TelegramVaultStatus {
  configured: boolean;
  mode: 'none' | 'bot' | 'mtproto';
  keyringAvailable: boolean;
  backend: string;
}

export class TelegramCredentialVault {
  private readonly vaultFilePath: string;

  constructor(
    private readonly dataDir: string,
    private readonly protector: SecretProtector
  ) {
    this.vaultFilePath = path.join(dataDir, 'telegram-credentials.enc');
  }

  getStatus(): TelegramVaultStatus {
    const backend =
      typeof this.protector.getSelectedStorageBackend === 'function'
        ? this.protector.getSelectedStorageBackend()
        : 'unknown';
    const keyringAvailable = isVerifiedOsKeyringProtector(this.protector);
    if (!fs.existsSync(this.vaultFilePath)) {
      return { configured: false, mode: 'none', keyringAvailable, backend };
    }
    if (!keyringAvailable) {
      return { configured: false, mode: 'none', keyringAvailable: false, backend };
    }
    try {
      const creds = this.loadCredentials();
      return {
        configured: creds !== null,
        mode: creds?.mode ?? 'none',
        keyringAvailable: true,
        backend,
      };
    } catch {
      return { configured: false, mode: 'none', keyringAvailable, backend };
    }
  }

  saveCredentials(rawInput: TelegramCredentials): TelegramVaultStatus {
    const parsed = TelegramCredentialsSchema.parse(rawInput);
    const backend =
      typeof this.protector.getSelectedStorageBackend === 'function'
        ? this.protector.getSelectedStorageBackend()
        : 'unknown';
    if (!isVerifiedOsKeyringProtector(this.protector)) {
      throw new Error(
        `当前桌面环境未启用受验证的系统密钥环 (backend=${backend}，safeStorage 不可用或降级为 basic_text)，已拒绝落盘 Telegram 私钥凭据`
      );
    }
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const encrypted = this.protector.encryptString(JSON.stringify(parsed));
    const tmpPath = `${this.vaultFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.vaultFilePath);
    fs.chmodSync(this.vaultFilePath, 0o600);
    return {
      configured: true,
      mode: parsed.mode,
      keyringAvailable: true,
      backend,
    };
  }

  loadCredentials(): TelegramCredentials | null {
    if (!fs.existsSync(this.vaultFilePath)) return null;
    if (!isVerifiedOsKeyringProtector(this.protector)) {
      throw new Error('受验证的系统密钥环不可用，拒绝解密 Telegram 凭据');
    }
    const stat = fs.lstatSync(this.vaultFilePath);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600) {
      throw new Error(
        `Telegram 凭据文件必须为严格 0o0600 普通文件 (当前 0o${(stat.mode & 0o7777).toString(8)})，拒绝读取`
      );
    }
    const cipher = fs.readFileSync(this.vaultFilePath);
    const decrypted = this.protector.decryptString(cipher);
    return TelegramCredentialsSchema.parse(JSON.parse(decrypted));
  }

  clearCredentials(): void {
    try {
      fs.rmSync(this.vaultFilePath, { force: true });
    } catch {
      // ignore missing file
    }
  }

  /**
   * Returns non-secret destination metadata (`allowedChatId` and numeric `botId`) so UI/Main
   * can verify direct-reply chat bindings without ever exposing `botToken` or `sessionString`.
   */
  getPublicDestinationInfo(): { allowedChatId: string | null; botId: string | null } {
    try {
      const creds = this.loadCredentials();
      if (!creds || creds.mode !== 'bot') {
        return { allowedChatId: null, botId: null };
      }
      const botId = creds.botToken.split(':')[0] ?? null;
      return {
        allowedChatId: creds.allowedChatId,
        botId,
      };
    } catch {
      return { allowedChatId: null, botId: null };
    }
  }
}

const RECOGNIZED_TELEGRAM_NET_CODES: Readonly<Record<string, string>> = {
  ETIMEDOUT: '连接超时',
  ESOCKETTIMEDOUT: '套接字超时',
  ECONNREFUSED: '连接被拒绝',
  ECONNRESET: '连接被重置',
  ENOTFOUND: 'DNS 解析失败',
  EAI_AGAIN: 'DNS 临时不可用',
  EHOSTUNREACH: '目标主机不可达',
  ENETUNREACH: '网络不可达',
  EPIPE: '传输管道中断',
};

function stripCaseInsensitiveHeaders(
  headers: Record<string, string> | undefined,
  protectedLowerNames: ReadonlySet<string>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  if (!headers) return cleaned;
  for (const [key, val] of Object.entries(headers)) {
    if (!protectedLowerNames.has(key.toLowerCase())) {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

const PROTECTED_TELEGRAM_HTTP_HEADERS = new Set([
  'content-type',
  'content-length',
  'transfer-encoding',
  'host',
]);

/**
 * Bounded, application-defined diagnostic classifier for Telegram Bot API transport failures.
 * Never interpolates arbitrary `err.message`, `err.code`, URLs, headers, chat IDs, bot tokens, or request bodies;
 * maps only a fixed allowlist of recognized POSIX network codes to static application labels.
 */
function buildBoundedTelegramTransportDiagnostic(rawError: unknown): string {
  const rawCode =
    typeof rawError === 'object' &&
    rawError !== null &&
    'code' in rawError &&
    typeof (rawError as { code?: unknown }).code === 'string'
      ? (rawError as { code: string }).code
      : '';
  const mappedCodeLabel = Object.prototype.hasOwnProperty.call(
    RECOGNIZED_TELEGRAM_NET_CODES,
    rawCode
  )
    ? ` (${RECOGNIZED_TELEGRAM_NET_CODES[rawCode]})`
    : '';
  const rawMsg = rawError instanceof Error ? rawError.message : '';
  // Match redirect & SSRF errors BEFORE timeout so URLs containing `timeout=0` are never misclassified!
  if (/maximum redirects|redirect/i.test(rawMsg)) {
    return `非预期重定向已拦截 [REDACTED_BOT_TOKEN]${mappedCodeLabel}`;
  }
  if (/SSRF|blocked|private|loopback/i.test(rawMsg)) {
    return `目标地址安全校验未通过 [REDACTED_BOT_TOKEN]${mappedCodeLabel}`;
  }
  if (/timed out|\btimeout\b(?!=)/i.test(rawMsg)) {
    return `请求超时 [REDACTED_BOT_TOKEN]${mappedCodeLabel}`;
  }
  return `传输层请求异常 [REDACTED_BOT_TOKEN]${mappedCodeLabel}`;
}

export async function pollTelegramBotUpdates(
  vault: TelegramCredentialVault,
  offset = 0,
  fetchOpts: SafeFetchOptions = {}
): Promise<{ nextOffset: number; messages: ParsedTelegramChannelMessage[] }> {
  const creds = vault.loadCredentials();
  if (!creds || creds.mode !== 'bot') {
    throw new Error('Telegram Bot API 凭据未配置');
  }
  const url = `https://api.telegram.org/bot${creds.botToken}/getUpdates?offset=${Math.max(
    0,
    Math.trunc(offset)
  )}&limit=50&timeout=0`;

  let payload: {
    ok?: unknown;
    result?: Array<{
      update_id?: number;
      message?: {
        message_id?: number;
        date?: number;
        text?: string;
        caption?: string;
        chat?: { id?: number | string; title?: string; username?: string; first_name?: string };
        from?: { first_name?: string; username?: string };
      };
    }>;
  };
  const { headers: callerPollHeaders, ...safePollOpts } = fetchOpts;
  const sanitizedPollHeaders = stripCaseInsensitiveHeaders(
    callerPollHeaders,
    PROTECTED_TELEGRAM_HTTP_HEADERS
  );
  try {
    payload = await safeFetchJson(url, {
      timeoutMs: 10_000,
      ...safePollOpts,
      method: 'GET',
      body: undefined,
      maxRedirects: 0,
      headers: sanitizedPollHeaders,
    });
  } catch (err) {
    throw new Error(`Telegram Bot API 拉取失败: ${buildBoundedTelegramTransportDiagnostic(err)}`);
  }

  if (payload.ok !== true || !Array.isArray(payload.result)) {
    throw new Error('Telegram Bot API 返回无效响应');
  }

  let nextOffset = offset;
  const messages: ParsedTelegramChannelMessage[] = [];
  // Sort updates strictly ascending by `update_id` so out-of-order batches NEVER advance past uncommitted updates (`P1-31`)
  const sortedUpdates = [...payload.result].sort((a, b) => {
    const ua =
      typeof a?.update_id === 'number' && Number.isSafeInteger(a.update_id)
        ? a.update_id
        : Number.MAX_SAFE_INTEGER;
    const ub =
      typeof b?.update_id === 'number' && Number.isSafeInteger(b.update_id)
        ? b.update_id
        : Number.MAX_SAFE_INTEGER;
    return ua - ub;
  });
  for (const upd of sortedUpdates) {
    if (
      typeof upd.update_id === 'number' &&
      Number.isSafeInteger(upd.update_id) &&
      upd.update_id >= nextOffset
    ) {
      nextOffset = upd.update_id + 1;
    }
    const m = upd.message;
    if (!m || String(m.chat?.id ?? '') !== creds.allowedChatId) continue;
    if (
      typeof m.message_id !== 'number' ||
      !Number.isSafeInteger(m.message_id) ||
      m.message_id <= 0
    ) {
      continue;
    }
    const text = (m.text ?? m.caption ?? '').replace(/\u0000/g, '').trim();
    if (!text) continue;
    const msgId = String(m.message_id);
    const threadName =
      m.chat?.title?.trim() ||
      m.chat?.first_name?.trim() ||
      m.chat?.username?.trim() ||
      'Telegram Verified Chat';
    const senderName =
      m.from?.first_name?.trim() || m.from?.username?.trim() || threadName;
    const receivedAt =
      typeof m.date === 'number' && m.date > 0
        ? new Date(m.date * 1000).toISOString()
        : new Date().toISOString();

      const botId = creds.botToken.split(':')[0] ?? null;
    messages.push({
      platform: 'telegram',
      bridgeType: 'telegram_bot_api',
      threadName,
      senderName,
      body: text,
      isRedacted: false,
      receivedAt,
      dedupeKey: `tg:bot:${botId ?? 'bot'}:${creds.allowedChatId}/${msgId}`,
      meta: {
        channelHandle: m.chat?.username ?? 'bot_chat',
        postId: msgId,
        postUrl: m.chat?.username ? `https://t.me/${m.chat.username}/${msgId}` : 'https://t.me',
        views: null,
        chatId: creds.allowedChatId,
        botId,
        telegramUpdateId:
          typeof upd.update_id === 'number' && Number.isSafeInteger(upd.update_id)
            ? upd.update_id
            : null,
      },
    });
  }

  return { nextOffset, messages };
}

export async function sendTelegramBotReply(
  vault: TelegramCredentialVault,
  text: string,
  fetchOpts: SafeFetchOptions & { expectedChatId?: string } = {}
): Promise<{ messageId: string }> {
  const creds = vault.loadCredentials();
  if (!creds || creds.mode !== 'bot') {
    throw new Error('Telegram Bot API 凭据未配置');
  }
  if (
    fetchOpts.expectedChatId !== undefined &&
    creds.allowedChatId !== fetchOpts.expectedChatId
  ) {
    throw new Error('目标会话与当前绑定的受验证 Telegram Bot 会话不一致，已拒绝发送');
  }
  const cleanText = text.replace(/\u0000/g, '').trim();
  if (!cleanText) {
    throw new Error('Telegram 回复正文不能为空');
  }

  // Send chat_id and private reply text strictly inside a JSON POST body (never in the URL!)
  const url = `https://api.telegram.org/bot${creds.botToken}/sendMessage`;
  const jsonBody = JSON.stringify({
    chat_id: creds.allowedChatId,
    text: cleanText,
  });

  let statusCode = 0;
  let bodyText = '';
  const { headers: callerHeaders, expectedChatId: _ignoredExpectedChatId, ...safeCallerOpts } = fetchOpts;
  const sanitizedCallerHeaders = stripCaseInsensitiveHeaders(
    callerHeaders,
    PROTECTED_TELEGRAM_HTTP_HEADERS
  );
  try {
    const res = await safeFetchBytes(url, {
      timeoutMs: 10_000,
      maxBytes: 512 * 1024,
      ...safeCallerOpts,
      method: 'POST',
      body: jsonBody,
      accept: 'application/json',
      maxRedirects: 0,
      headers: {
        ...sanitizedCallerHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
    statusCode = res.status;
    bodyText = res.body.toString('utf8');
  } catch (err) {
    throw new Error(`Telegram Bot API 发送失败: ${buildBoundedTelegramTransportDiagnostic(err)}`);
  }

  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(`Telegram Bot API 发送失败 (HTTP ${statusCode})`);
  }

  let payload: { ok?: unknown; result?: { message_id?: unknown } };
  try {
    payload = JSON.parse(bodyText) as { ok?: unknown; result?: { message_id?: unknown } };
  } catch {
    throw new Error('Telegram Bot API 返回非 JSON 响应');
  }

  if (payload.ok !== true) {
    throw new Error('Telegram Bot API 响应 ok 字段非布尔 true');
  }
  const returnedId = payload.result?.message_id;
  if (
    typeof returnedId !== 'number' ||
    !Number.isSafeInteger(returnedId) ||
    returnedId <= 0
  ) {
    throw new Error('Telegram Bot API 响应缺少有效的 message_id');
  }
  return { messageId: String(returnedId) };
}
