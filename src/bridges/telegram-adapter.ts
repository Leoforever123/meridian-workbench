import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import { parseStrictCalendarIsoTimestamp } from '../core/pipelines/connectors.js';
import { safeFetchText, type SafeFetchOptions } from '../core/ssrf-fetcher.js';

export interface ParsedTelegramChannelMessage {
  platform: 'telegram';
  bridgeType: 'telegram_public_web';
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

export function parseTelegramPublicChannelHtml(
  html: string,
  expectedHandle: string
): ParsedTelegramChannelMessage[] {
  const handle = normalizeTelegramChannelHandle(expectedHandle);
  if (!handle) {
    throw new Error(`Invalid Telegram channel handle: ${expectedHandle}`);
  }

  const { document } = parseHTML(html);
  const channelTitle =
    document.querySelector('.tgme_channel_info_header_title')?.textContent?.trim() ||
    document.querySelector('.tgme_header_title')?.textContent?.trim() ||
    `@${handle}`;

interface TelegramDomElement {
  innerHTML?: string;
  textContent?: string | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): TelegramDomElement | null;
}

  const nodes = Array.from(
    document.querySelectorAll('.tgme_widget_message')
  ) as unknown as TelegramDomElement[];
  const out: ParsedTelegramChannelMessage[] = [];

  for (const msgEl of nodes) {
    const dataPost = (msgEl.getAttribute('data-post') ?? '').trim();
    const postMatch = dataPost.match(/^([A-Za-z][A-Za-z0-9_]{3,31})\/(\d+)$/);
    if (!postMatch) continue;

    const postChannel = postMatch[1]!.toLowerCase();
    if (postChannel !== handle) continue;
    const postId = postMatch[2]!;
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
  const res = await safeFetchText(url, {
    timeoutMs: 10_000,
    maxBytes: 3 * 1024 * 1024,
    ...fetchOpts,
  });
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
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface TelegramVaultStatus {
  configured: boolean;
  mode: 'none' | 'bot' | 'mtproto';
  keyringAvailable: boolean;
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
    const keyringAvailable = this.protector.isEncryptionAvailable();
    if (!fs.existsSync(this.vaultFilePath)) {
      return { configured: false, mode: 'none', keyringAvailable };
    }
    if (!keyringAvailable) {
      return { configured: true, mode: 'none', keyringAvailable: false };
    }
    try {
      const creds = this.loadCredentials();
      return {
        configured: creds !== null,
        mode: creds?.mode ?? 'none',
        keyringAvailable: true,
      };
    } catch {
      return { configured: false, mode: 'none', keyringAvailable };
    }
  }

  saveCredentials(rawInput: TelegramCredentials): TelegramVaultStatus {
    const parsed = TelegramCredentialsSchema.parse(rawInput);
    if (!this.protector.isEncryptionAvailable()) {
      throw new Error(
        '当前桌面环境未启用系统密钥环 (safeStorage 不可用)，已拒绝明文落盘 Telegram 私钥凭据'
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
    };
  }

  loadCredentials(): TelegramCredentials | null {
    if (!fs.existsSync(this.vaultFilePath)) return null;
    if (!this.protector.isEncryptionAvailable()) {
      throw new Error('safeStorage 不可用，无法解密 Telegram 凭据');
    }
    const stat = fs.statSync(this.vaultFilePath);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `Telegram 凭据文件权限过宽 (0o${(stat.mode & 0o777).toString(8)})，拒绝读取`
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
}
