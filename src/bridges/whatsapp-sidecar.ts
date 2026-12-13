import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { parseStrictCalendarIsoTimestamp } from '../core/pipelines/connectors.js';

export const WHATSAPP_SIDECAR_RISK_NOTICE =
  '风险提示：可选 whatsmeow 本地桥接使用非官方多设备 Web 协议，存在中度账号限制风险；默认关闭，仅建议用于低频单聊手动回复，严禁群发或高频轮询。';

export class WhatsAppSidecarSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WhatsAppSidecarSecurityError';
  }
}

export interface ValidatedLoopbackEndpoint {
  protocol: 'http:' | 'ws:';
  hostname: '127.0.0.1';
  port: number;
  pathname: string;
  httpBaseUrl: string;
}

// Raw authority guard prevents non-canonical IPv4 spellings (`0x7f000001`, `2130706433`, `0177.0.0.1`, `localhost`, `user:pass@`)
const STRICT_LOOPBACK_RAW_RE = /^(http|ws):\/\/127\.0\.0\.1:(\d{4,5})(\/[^\s#?]*)?$/i;

/**
 * Enforces strict loopback-only `127.0.0.1` binding (`http://` or `ws://`, explicit port 1024..65535,
 * zero credentials, zero query/fragment, zero DNS hostnames) per `docs/ARCHITECTURE.md` §7.
 */
export function validateWhatsAppSidecarUrl(rawUrl: string): ValidatedLoopbackEndpoint {
  const trimmed = rawUrl.trim();
  const rawMatch = trimmed.match(STRICT_LOOPBACK_RAW_RE);
  if (!rawMatch || trimmed.includes('..')) {
    throw new WhatsAppSidecarSecurityError(
      `WhatsApp 本地 sidecar 仅允许绑定规范环回地址 http://127.0.0.1:<1024..65535> 或 ws://127.0.0.1:<1024..65535>，已拒绝: ${rawUrl}`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WhatsAppSidecarSecurityError(`无效的 WhatsApp sidecar URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') {
    throw new WhatsAppSidecarSecurityError(`不支持的协议 ${parsed.protocol}`);
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new WhatsAppSidecarSecurityError(`仅允许 127.0.0.1 环回主机，已拒绝 ${parsed.hostname}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new WhatsAppSidecarSecurityError('WhatsApp sidecar URL 不得包含凭据、查询参数或片段');
  }

  const port = Number(rawMatch[2]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new WhatsAppSidecarSecurityError(`WhatsApp sidecar 端口必须介于 1024..65535，当前: ${rawMatch[2]}`);
  }

  const pathname = parsed.pathname.replace(/\/+$/, '') || '';
  return {
    protocol: parsed.protocol,
    hostname: '127.0.0.1',
    port,
    pathname,
    httpBaseUrl: `http://127.0.0.1:${port}${pathname}`,
  };
}

/**
 * Creates or loads a per-install 32-byte (64-hex) Bearer token stored with `0600` permissions.
 * Refuses to trust token files with group/world permissions (`(mode & 0o077) !== 0`).
 */
export function ensureWhatsAppSidecarBearerToken(dataDir: string): {
  token: string;
  tokenPath: string;
} {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dataDir, 'whatsapp-sidecar.token');

  if (fs.existsSync(tokenPath)) {
    const stat = fs.statSync(tokenPath);
    if ((stat.mode & 0o077) !== 0) {
      throw new WhatsAppSidecarSecurityError(
        `WhatsApp sidecar 令牌文件权限过宽 (0o${(stat.mode & 0o777).toString(8)})，已拒绝加载`
      );
    }
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(existing)) {
      return { token: existing, tokenPath };
    }
    throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 令牌文件格式损坏');
  }

  const freshToken = crypto.randomBytes(32).toString('hex');
  const tmpPath = `${tokenPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${freshToken}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, tokenPath);
  fs.chmodSync(tokenPath, 0o600);
  return { token: freshToken, tokenPath };
}

export function verifySidecarBearerAuthorization(
  authorizationHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!authorizationHeader || !/^[0-9a-f]{64}$/.test(expectedToken)) return false;
  const expectedHeader = Buffer.from(`Bearer ${expectedToken}`, 'utf8');
  const actualHeader = Buffer.from(authorizationHeader.trim(), 'utf8');
  if (expectedHeader.length !== actualHeader.length) return false;
  return crypto.timingSafeEqual(expectedHeader, actualHeader);
}

const SidecarMessageEventSchema = z.object({
  id: z.string().min(1).max(128),
  chatName: z.string().min(1).max(160),
  senderName: z.string().min(1).max(160),
  text: z.string().min(1).max(8000),
  timestamp: z.string().optional(),
});

const SidecarPollResponseSchema = z.object({
  authenticated: z.boolean().default(true),
  messages: z.array(SidecarMessageEventSchema).max(100),
});

export interface ParsedWhatsAppSidecarMessage {
  platform: 'whatsapp';
  bridgeType: 'whatsmeow_sidecar';
  threadName: string;
  senderName: string;
  body: string;
  isRedacted: false;
  receivedAt: string;
  dedupeKey: string;
  meta: {
    sidecarMessageId: string;
  };
}

export type LoopbackHttpRequestFn = (
  options: http.RequestOptions,
  body: string | null
) => Promise<{ status: number; bodyText: string }>;

const defaultLoopbackHttpRequest: LoopbackHttpRequestFn = (options, body) =>
  new Promise((resolve, reject) => {
    // Direct `http.request` pinned to `127.0.0.1` with ZERO redirect following so Bearer token never leaks!
    const req = http.request(
      {
        ...options,
        hostname: '127.0.0.1',
        host: `127.0.0.1:${options.port}`,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 1024 * 1024) {
            req.destroy(new Error('WhatsApp sidecar response exceeded 1 MiB cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(4000, () => {
      req.destroy(new Error('WhatsApp sidecar loopback request timed out'));
    });
    req.on('error', reject);
    if (body !== null) {
      req.write(body, 'utf8');
    }
    req.end();
  });

export class WhatsAppSidecarAdapter {
  private enabled = false;
  private endpoint: ValidatedLoopbackEndpoint | null = null;
  private lastError: string | null = null;
  private authenticated = false;

  constructor(
    private readonly dataDir: string,
    private readonly requestImpl: LoopbackHttpRequestFn = defaultLoopbackHttpRequest
  ) {}

  configure(options: { enabled: boolean; url: string }): void {
    if (!options.enabled) {
      this.enabled = false;
      this.endpoint = null;
      this.lastError = null;
      this.authenticated = false;
      return;
    }
    try {
      this.endpoint = validateWhatsAppSidecarUrl(options.url);
      this.enabled = true;
      this.lastError = null;
    } catch (err) {
      this.enabled = false;
      this.endpoint = null;
      this.authenticated = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  isEnabled(): boolean {
    return this.enabled && this.endpoint !== null;
  }

  getStatus(): {
    enabled: boolean;
    authenticated: boolean;
    endpoint: string | null;
    lastError: string | null;
    riskNotice: string;
  } {
    return {
      enabled: this.isEnabled(),
      authenticated: this.authenticated,
      endpoint: this.endpoint?.httpBaseUrl ?? null,
      lastError: this.lastError,
      riskNotice: WHATSAPP_SIDECAR_RISK_NOTICE,
    };
  }

  async pollMessages(): Promise<ParsedWhatsAppSidecarMessage[]> {
    if (!this.enabled || !this.endpoint) {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 默认关闭，未启用时禁止建立网络连接');
    }
    const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
    const reqPath = `${this.endpoint.pathname}/messages` || '/messages';

    try {
      const res = await this.requestImpl(
        {
          method: 'GET',
          hostname: '127.0.0.1',
          port: this.endpoint.port,
          path: reqPath,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
        null
      );

      if (res.status === 401 || res.status === 403) {
        this.authenticated = false;
        this.lastError = 'WhatsApp sidecar Bearer 鉴权失败或尚未扫码登录';
        throw new WhatsAppSidecarSecurityError(this.lastError);
      }
      // Reject 3xx redirects explicitly (never follow!)
      if (res.status !== 200) {
        this.lastError = `WhatsApp sidecar 返回非 200 状态码 (${res.status})`;
        throw new Error(this.lastError);
      }

      const parsed = SidecarPollResponseSchema.parse(JSON.parse(res.bodyText));
      this.authenticated = parsed.authenticated;
      this.lastError = null;

      return parsed.messages.map((m) => ({
        platform: 'whatsapp',
        bridgeType: 'whatsmeow_sidecar',
        threadName: m.chatName.replace(/\u0000/g, '').trim(),
        senderName: m.senderName.replace(/\u0000/g, '').trim(),
        body: m.text.replace(/\u0000/g, '').trim(),
        isRedacted: false,
        receivedAt:
          (m.timestamp ? parseStrictCalendarIsoTimestamp(m.timestamp) : null) ??
          new Date().toISOString(),
        dedupeKey: `wa:sidecar:${m.id}`,
        meta: {
          sidecarMessageId: m.id,
        },
      }));
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async sendSingleChatManualReply(chatId: string, text: string): Promise<{ ok: true }> {
    if (!this.enabled || !this.endpoint) {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 未启用，无法通过 sidecar 发送回复');
    }
    const cleanChat = chatId.trim();
    const cleanText = text.trim();
    if (!cleanChat || !cleanText) {
      throw new Error('回复目标会话与正文不能为空');
    }
    const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
    const payload = JSON.stringify({ chatId: cleanChat, text: cleanText });

    const res = await this.requestImpl(
      {
        method: 'POST',
        hostname: '127.0.0.1',
        port: this.endpoint.port,
        path: `${this.endpoint.pathname}/reply` || '/reply',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
          Authorization: `Bearer ${token}`,
        },
      },
      payload
    );

    if (res.status === 401 || res.status === 403) {
      this.authenticated = false;
      this.lastError = 'WhatsApp sidecar Bearer 鉴权失败或尚未扫码登录';
      throw new WhatsAppSidecarSecurityError(this.lastError);
    }
    if (res.status !== 200) {
      this.lastError = `WhatsApp sidecar 发送失败 (HTTP ${res.status})`;
      throw new Error(this.lastError);
    }
    this.lastError = null;
    return { ok: true };
  }
}
