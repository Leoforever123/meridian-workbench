import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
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
  wsUrl: string;
}

// Dedicated proxy-disabled HTTP agent (`proxyEnv: {}`) + direct IPv4 127.0.0.1 socket creation
// guarantees `NODE_USE_ENV_PROXY=1` / `HTTP_PROXY` can NEVER route Bearer tokens or replies off-host!
export const LOOPBACK_DIRECT_HTTP_AGENT = new http.Agent({
  keepAlive: false,
  proxyEnv: {},
  createConnection: (
    opts: net.TcpSocketConnectOpts,
    oncreate: (err: Error | null, socket: net.Socket) => void
  ) =>
    net.connect(
      {
        host: '127.0.0.1',
        port: Number(opts.port),
        family: 4,
      },
      () => undefined
    ),
} as unknown as http.AgentOptions);

// Raw authority guard prevents non-canonical IPv4 spellings (`0x7f000001`, `2130706433`, `0177.0.0.1`, `localhost`, `user:pass@`)
const STRICT_LOOPBACK_RAW_RE = /^(http|ws):\/\/127\.0\.0\.1:(\d{4,5})(\/[^\s#?]*)?$/i;

/**
 * Redacts credentials, query strings, and fragments so rejected URLs never leak secrets into errors or health status.
 */
export function redactEndpointForDiagnostic(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '<empty-url>';
  try {
    const parsed = new URL(trimmed);
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname}${portSuffix}`;
  } catch {
    const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    return schemeMatch ? `${schemeMatch[1]}://<invalid-authority>` : '<invalid-url>';
  }
}

function validateAndNormalizeLoopbackPath(rawPath: string | undefined): string {
  if (!rawPath || rawPath === '/') return '';
  if (rawPath.includes('\\')) {
    throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 路径不得包含反斜杠');
  }
  const rawSegments = rawPath.split('/');
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (!seg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 路径包含非法百分号编码');
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\u0000')
    ) {
      throw new WhatsAppSidecarSecurityError(
        'WhatsApp sidecar 路径包含禁止的目录穿越或分隔符编码段'
      );
    }
    cleanSegments.push(seg);
  }

  return cleanSegments.length > 0 ? `/${cleanSegments.join('/')}` : '';
}

/**
 * Enforces strict loopback-only `127.0.0.1` binding (`http://` or `ws://`, explicit port 1024..65535,
 * zero credentials, zero query/fragment, zero encoded traversal segments, zero DNS hostnames).
 */
export function validateWhatsAppSidecarUrl(rawUrl: string): ValidatedLoopbackEndpoint {
  const trimmed = rawUrl.trim();
  const safeDiag = redactEndpointForDiagnostic(trimmed);
  const rawMatch = trimmed.match(STRICT_LOOPBACK_RAW_RE);
  if (!rawMatch) {
    throw new WhatsAppSidecarSecurityError(
      `WhatsApp 本地 sidecar 仅允许绑定规范环回地址 http://127.0.0.1:<1024..65535> 或 ws://127.0.0.1:<1024..65535>（不含凭据或查询参数），已拒绝 ${safeDiag}`
    );
  }

  const normalizedPath = validateAndNormalizeLoopbackPath(rawMatch[3]);

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WhatsAppSidecarSecurityError(`无效的 WhatsApp sidecar URL (${safeDiag})`);
  }

  const protocol = parsed.protocol;
  if (protocol !== 'http:' && protocol !== 'ws:') {
    throw new WhatsAppSidecarSecurityError(`不支持的协议 ${protocol}`);
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new WhatsAppSidecarSecurityError(`仅允许 127.0.0.1 环回主机，已拒绝 ${parsed.hostname}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new WhatsAppSidecarSecurityError('WhatsApp sidecar URL 不得包含凭据、查询参数或片段');
  }

  const port = Number(rawMatch[2]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new WhatsAppSidecarSecurityError(
      `WhatsApp sidecar 端口必须介于 1024..65535，当前: ${rawMatch[2]}`
    );
  }

  return {
    protocol,
    hostname: '127.0.0.1',
    port,
    pathname: normalizedPath,
    httpBaseUrl: `http://127.0.0.1:${port}${normalizedPath}`,
    wsUrl: `ws://127.0.0.1:${port}${normalizedPath || '/'}`,
  };
}

/**
 * Creates or loads a per-install 32-byte (64-hex) Bearer token stored as an exact `0600` regular file.
 * Rejects symlinks, directories, `0400`, `0700`, and any group/world-accessible modes.
 */
export function ensureWhatsAppSidecarBearerToken(dataDir: string): {
  token: string;
  tokenPath: string;
} {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dataDir, 'whatsapp-sidecar.token');

  if (fs.existsSync(tokenPath)) {
    const stat = fs.lstatSync(tokenPath);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) {
      throw new WhatsAppSidecarSecurityError(
        `WhatsApp sidecar 令牌文件必须为严格 0o600 普通文件 (当前 0o${(stat.mode & 0o777).toString(8)})，已拒绝加载`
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

// Fail-closed authentication: `authenticated` is REQUIRED (never defaults to `true`)!
const SidecarPollResponseSchema = z.object({
  authenticated: z.boolean(),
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

function mapVerifiedSidecarMessage(
  m: z.infer<typeof SidecarMessageEventSchema>
): ParsedWhatsAppSidecarMessage {
  return {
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
  };
}

export type LoopbackHttpRequestFn = (
  options: http.RequestOptions,
  body: string | null
) => Promise<{ status: number; bodyText: string }>;

const defaultLoopbackHttpRequest: LoopbackHttpRequestFn = (options, body) =>
  new Promise((resolve, reject) => {
    // Dedicated proxy-disabled agent pinned to 127.0.0.1 with ZERO redirect following!
    const req = http.request(
      {
        ...options,
        agent: LOOPBACK_DIRECT_HTTP_AGENT,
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

// ── RFC 6455 Loopback WebSocket Framing Helpers (`ws://127.0.0.1:<port>/...`) ─

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function encodeMaskedClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const maskKey = crypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ maskKey[i & 3]!;
  }
  return Buffer.concat([header, maskKey, masked]);
}

export function decodeServerWsFrames(buffer: Buffer): {
  frames: Array<{ opcode: number; payload: Buffer }>;
  remaining: Buffer;
} {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset]!;
    const b1 = buffer[offset + 1]!;
    const opcode = b0 & 0x0f;
    const isMasked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      if (bigLen > BigInt(1024 * 1024)) {
        throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket 帧超出 1 MiB 安全上限');
      }
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    if (payloadLen > 1024 * 1024) {
      throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket 帧超出 1 MiB 安全上限');
    }

    const maskLen = isMasked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let payload = buffer.subarray(cursor + maskLen, cursor + maskLen + payloadLen);
    if (isMasked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      const unmasked = Buffer.alloc(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i]! ^ mask[i & 3]!;
      }
      payload = unmasked;
    } else {
      payload = Buffer.from(payload);
    }

    frames.push({ opcode, payload });
    offset = cursor + maskLen + payloadLen;
  }

  return {
    frames,
    remaining: offset === 0 ? buffer : offset === buffer.length ? Buffer.alloc(0) : Buffer.from(buffer.subarray(offset)),
  };
}

export class WhatsAppSidecarAdapter extends EventEmitter {
  private enabled = false;
  private endpoint: ValidatedLoopbackEndpoint | null = null;
  private lastError: string | null = null;
  private authenticated = false;
  private wsSocket: Duplex | null = null;
  private wsAuthenticated = false;

  constructor(
    private readonly dataDir: string,
    private readonly requestImpl: LoopbackHttpRequestFn = defaultLoopbackHttpRequest
  ) {
    super();
  }

  configure(options: { enabled: boolean; url: string }): void {
    this.disconnectWebSocket();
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
      this.authenticated = false;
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
    protocol: 'http:' | 'ws:' | null;
    wsConnected: boolean;
    lastError: string | null;
    riskNotice: string;
  } {
    return {
      enabled: this.isEnabled(),
      authenticated: this.authenticated,
      endpoint:
        this.endpoint?.protocol === 'ws:'
          ? this.endpoint.wsUrl
          : this.endpoint?.httpBaseUrl ?? null,
      protocol: this.endpoint?.protocol ?? null,
      wsConnected: this.wsSocket !== null && this.wsAuthenticated,
      lastError: this.lastError,
      riskNotice: WHATSAPP_SIDECAR_RISK_NOTICE,
    };
  }

  async connectLoopbackWebSocket(
    customUpgradeImpl?: (options: http.RequestOptions) => Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      socket: Duplex;
      head: Buffer;
    }>
  ): Promise<void> {
    if (!this.enabled || !this.endpoint || this.endpoint.protocol !== 'ws:') {
      throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket sidecar 未启用或协议非 ws://');
    }
    this.disconnectWebSocket();

    try {
      const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto
        .createHash('sha1')
        .update(`${wsKey}${WS_GUID}`)
        .digest('base64');

      const reqOpts: http.RequestOptions = {
        method: 'GET',
        agent: LOOPBACK_DIRECT_HTTP_AGENT,
        hostname: '127.0.0.1',
        host: `127.0.0.1:${this.endpoint.port}`,
        port: this.endpoint.port,
        path: this.endpoint.pathname || '/',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': wsKey,
          Authorization: `Bearer ${token}`,
        },
      };

      const upgraded = customUpgradeImpl
        ? await customUpgradeImpl(reqOpts)
        : await new Promise<{
            statusCode: number;
            headers: http.IncomingHttpHeaders;
            socket: Duplex;
            head: Buffer;
          }>((resolve, reject) => {
            const req = http.request(reqOpts);
            req.setTimeout(4000, () => {
              req.destroy(new Error('WhatsApp WebSocket 握手超时'));
            });
            req.on('upgrade', (res, socket, head) => {
              resolve({
                statusCode: res.statusCode ?? 101,
                headers: res.headers,
                socket,
                head,
              });
            });
            req.on('response', (res) => {
              res.destroy();
              reject(
                new WhatsAppSidecarSecurityError(
                  `WhatsApp WebSocket 握手被拒绝 (HTTP ${res.statusCode ?? 0})`
                )
              );
            });
            req.on('error', reject);
            req.end();
          });

      if (
        upgraded.statusCode !== 101 ||
        String(upgraded.headers['sec-websocket-accept'] ?? '').trim() !== expectedAccept
      ) {
        upgraded.socket.destroy();
        throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket 101 握手校验失败');
      }

      this.wsSocket = upgraded.socket;
      this.wsAuthenticated = false;
      let wsBuf: Buffer = upgraded.head.length > 0 ? Buffer.from(upgraded.head) : Buffer.alloc(0);

      const processBuffer = () => {
        try {
          const decoded = decodeServerWsFrames(wsBuf);
          wsBuf = decoded.remaining;
          for (const frame of decoded.frames) {
            if (frame.opcode === 0x8) {
              this.disconnectWebSocket();
              return;
            }
            if (frame.opcode === 0x9) {
              this.wsSocket?.write(encodeMaskedClientWsFrame(0xa, frame.payload));
              continue;
            }
            if (frame.opcode !== 0x1) continue;

            const payloadObj = JSON.parse(frame.payload.toString('utf8')) as Record<
              string,
              unknown
            >;
            if (typeof payloadObj.authenticated === 'boolean') {
              this.wsAuthenticated = payloadObj.authenticated;
              this.authenticated = payloadObj.authenticated;
              if (!payloadObj.authenticated) {
                this.lastError = 'WhatsApp WebSocket sidecar 尚未完成设备扫码认证';
                this.emit('auth_changed', false);
                continue;
              }
              this.lastError = null;
              this.emit('auth_changed', true);
            }

            // Fail-closed: NEVER accept message events until authenticated === true!
            if (!this.wsAuthenticated) {
              continue;
            }

            if (Array.isArray(payloadObj.messages)) {
              for (const rawMsg of payloadObj.messages) {
                const valid = SidecarMessageEventSchema.safeParse(rawMsg);
                if (valid.success) {
                  this.emit('message', mapVerifiedSidecarMessage(valid.data));
                }
              }
            } else if (payloadObj.type === 'message' && payloadObj.message) {
              const valid = SidecarMessageEventSchema.safeParse(payloadObj.message);
              if (valid.success) {
                this.emit('message', mapVerifiedSidecarMessage(valid.data));
              }
            }
          }
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.disconnectWebSocket();
        }
      };

      upgraded.socket.on('data', (chunk: Buffer) => {
        wsBuf = wsBuf.length === 0 ? chunk : Buffer.concat([wsBuf, chunk]);
        if (wsBuf.length > 2 * 1024 * 1024) {
          this.lastError = 'WhatsApp WebSocket 缓冲区超出安全上限';
          this.disconnectWebSocket();
          return;
        }
        processBuffer();
      });
      upgraded.socket.on('error', (err) => {
        this.lastError = err.message;
        this.disconnectWebSocket();
      });
      upgraded.socket.on('close', () => {
        if (this.wsSocket === upgraded.socket) {
          this.wsSocket = null;
          this.wsAuthenticated = false;
        }
      });

      if (wsBuf.length > 0) {
        processBuffer();
      }
    } catch (err) {
      this.authenticated = false;
      this.wsAuthenticated = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  disconnectWebSocket(): void {
    const sock = this.wsSocket;
    this.wsSocket = null;
    this.wsAuthenticated = false;
    if (sock) {
      sock.removeAllListeners();
      sock.on('error', () => undefined);
      try {
        sock.write(encodeMaskedClientWsFrame(0x8, Buffer.alloc(0)));
        sock.destroy();
      } catch {
        // ignore close error
      }
    }
  }

  async pollMessages(): Promise<ParsedWhatsAppSidecarMessage[]> {
    if (!this.enabled || !this.endpoint) {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 默认关闭，未启用时禁止建立网络连接');
    }

    try {
      const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
      const reqPath = `${this.endpoint.pathname}/messages` || '/messages';

      const res = await this.requestImpl(
        {
          method: 'GET',
          agent: LOOPBACK_DIRECT_HTTP_AGENT,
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
        this.authenticated = false;
        this.lastError = `WhatsApp sidecar 返回非 200 状态码 (${res.status})`;
        throw new Error(this.lastError);
      }

      const parsed = SidecarPollResponseSchema.parse(JSON.parse(res.bodyText));
      if (!parsed.authenticated) {
        this.authenticated = false;
        this.lastError = 'WhatsApp sidecar 尚未完成设备扫码认证 (authenticated=false)';
        throw new WhatsAppSidecarSecurityError(this.lastError);
      }

      this.authenticated = true;
      this.lastError = null;
      return parsed.messages.map((m) => mapVerifiedSidecarMessage(m));
    } catch (err) {
      this.authenticated = false;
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

    try {
      // Ensure valid 0600 Bearer token even when replying over active loopback WebSocket
      const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
      const payload = JSON.stringify({ type: 'reply', chatId: cleanChat, text: cleanText });

      if (this.wsSocket && this.wsAuthenticated) {
        this.wsSocket.write(encodeMaskedClientWsFrame(0x1, Buffer.from(payload, 'utf8')));
        this.lastError = null;
        return { ok: true };
      }

      const httpPayload = JSON.stringify({ chatId: cleanChat, text: cleanText });
      const res = await this.requestImpl(
        {
          method: 'POST',
          agent: LOOPBACK_DIRECT_HTTP_AGENT,
          hostname: '127.0.0.1',
          port: this.endpoint.port,
          path: `${this.endpoint.pathname}/reply` || '/reply',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(httpPayload, 'utf8'),
            Authorization: `Bearer ${token}`,
          },
        },
        httpPayload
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
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }
}
