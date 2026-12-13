import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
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

/**
 * Dedicated proxy-disabled HTTP agent (`proxyEnv: {}`) with an actual `createConnection` method override
 * on the Agent subclass, pinning every socket strictly to IPv4 `127.0.0.1` (`family: 4`) so neither
 * `NODE_USE_ENV_PROXY=1`, `HTTP_PROXY`, nor `http.setGlobalProxyFromEnv` can ever route Bearer tokens off-host!
 */
export class LoopbackDirectHttpAgent extends http.Agent {
  createConnectionCalls = 0;

  constructor() {
    super({ keepAlive: false, proxyEnv: {} } as http.AgentOptions);
  }

  override createConnection(
    opts: http.ClientRequestArgs,
    oncreate?: (err: Error | null, stream: net.Socket) => void
  ): net.Socket {
    this.createConnectionCalls += 1;
    const port = Number(opts.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      const err = new WhatsAppSidecarSecurityError(
        `Loopback agent blocked invalid port: ${String(opts.port)}`
      );
      if (oncreate) {
        queueMicrotask(() => oncreate(err, undefined as unknown as net.Socket));
      }
      throw err;
    }
    return super.createConnection(
      {
        ...opts,
        host: '127.0.0.1',
        hostname: '127.0.0.1',
        port,
        family: 4,
      },
      oncreate as never
    ) as net.Socket;
  }
}

export const LOOPBACK_DIRECT_HTTP_AGENT = new LoopbackDirectHttpAgent();

// Raw authority + strict RFC 3986 ASCII path guard: blocks non-canonical IPv4 spellings (`0x7f000001`,
// `2130706433`, `localhost`, `user:pass@`), raw control chars (`\u0000..\u001f`, `\u007f`), and raw non-ASCII chars
// that would trigger Node `ERR_UNESCAPED_CHARACTERS`.
const STRICT_LOOPBACK_RAW_RE =
  /^(http|ws):\/\/127\.0\.0\.1:(\d{4,5})(\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*)?$/i;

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

function assertSafeDecodedSegment(value: string): void {
  if (
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new WhatsAppSidecarSecurityError(
      'WhatsApp sidecar 路径包含禁止的目录穿越、分隔符或控制字符编码段'
    );
  }
}

function validateAndNormalizeLoopbackPath(rawPath: string | undefined): string {
  if (!rawPath || rawPath === '/') return '';
  if (rawPath.includes('\\') || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 路径不得包含反斜杠或控制字符');
  }
  if (/%(?![0-9A-Fa-f]{2})/.test(rawPath)) {
    throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 路径包含非法百分号编码');
  }
  const rawSegments = rawPath.split('/');
  const cleanSegments: string[] = [];

  for (const seg of rawSegments) {
    if (!seg) continue;
    let cur = seg;
    let resolved = false;
    for (let depth = 0; depth < 3; depth++) {
      if (/%(?![0-9A-Fa-f]{2})/.test(cur)) {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 路径包含非法百分号编码');
      }
      let next: string;
      try {
        next = decodeURIComponent(cur);
      } catch {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 路径包含非法百分号编码');
      }
      assertSafeDecodedSegment(next);
      if (!next.includes('%')) {
        resolved = true;
        break;
      }
      cur = next;
    }
    if (!resolved) {
      throw new WhatsAppSidecarSecurityError(
        'WhatsApp sidecar 路径包含多层未决百分号编码，已拒绝加载或持久化'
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
  const safeDiag = redactEndpointForDiagnostic(rawUrl);
  // Validate the ORIGINAL untrimmed string so trailing/leading raw controls (`\r`, `\n`, `\t`, `\u00a0`, spaces)
  // are rejected outright rather than stripped and persisted!
  if (!/^[\x21-\x7e]+$/.test(rawUrl)) {
    throw new WhatsAppSidecarSecurityError(
      `WhatsApp 本地 sidecar URL 包含空白、控制字符或非 ASCII 字符，已拒绝 ${safeDiag}`
    );
  }
  const rawMatch = rawUrl.match(STRICT_LOOPBACK_RAW_RE);
  if (!rawMatch) {
    throw new WhatsAppSidecarSecurityError(
      `WhatsApp 本地 sidecar 仅允许绑定规范环回地址 http://127.0.0.1:<1024..65535> 或 ws://127.0.0.1:<1024..65535>（不含凭据或查询参数），已拒绝 ${safeDiag}`
    );
  }

  const normalizedPath = validateAndNormalizeLoopbackPath(rawMatch[3]);

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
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
 * Creates or loads a per-install 32-byte (64-hex) Bearer token stored as an exact `0o0600` regular file
 * (`(stat.mode & 0o7777) === 0o600`, rejecting symlinks, special suid/sgid/sticky bits, `0400`, `0700`, and `0644`).
 */
export function ensureWhatsAppSidecarBearerToken(dataDir: string): {
  token: string;
  tokenPath: string;
} {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = path.join(dataDir, 'whatsapp-sidecar.token');

  if (fs.existsSync(tokenPath)) {
    const stat = fs.lstatSync(tokenPath);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600) {
      throw new WhatsAppSidecarSecurityError(
        `WhatsApp sidecar 令牌文件必须为严格 0o0600 普通文件 (当前 0o${(stat.mode & 0o7777).toString(8)})，已拒绝加载`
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

// ── RFC 6455 Loopback WebSocket Framing (`ws://127.0.0.1:<port>/...`) ───────

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function isValidRfc6455CloseCode(code: number): boolean {
  return (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  );
}

export interface ParsedRawWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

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

/**
 * Unmasks a client-originated RFC 6455 frame in unit tests (verifying client outbound masking).
 */
export function decodeMaskedClientWsFrame(buffer: Buffer): ParsedRawWsFrame {
  if (buffer.length < 6) {
    throw new Error('Truncated client WebSocket frame');
  }
  const b0 = buffer[0]!;
  const b1 = buffer[1]!;
  if ((b1 & 0x80) === 0) {
    throw new Error('RFC 6455 client frame must be masked');
  }
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  let payloadLen = b1 & 0x7f;
  let cursor = 2;
  if (payloadLen === 126) {
    payloadLen = buffer.readUInt16BE(cursor);
    cursor += 2;
  } else if (payloadLen === 127) {
    payloadLen = Number(buffer.readBigUInt64BE(cursor));
    cursor += 8;
  }
  const mask = buffer.subarray(cursor, cursor + 4);
  const raw = buffer.subarray(cursor + 4, cursor + 4 + payloadLen);
  const unmasked = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i++) {
    unmasked[i] = raw[i]! ^ mask[i & 3]!;
  }
  return { fin, opcode, payload: unmasked };
}

/**
 * Strictly parses server-to-client RFC 6455 frames:
 * - Rejects RSV1/RSV2/RSV3 non-zero extension bits (`(b0 & 0x70) !== 0`)
 * - Rejects ANY masked server frame (`(b1 & 0x80) !== 0` per RFC 6455 §5.1)
 * - Rejects reserved opcodes (`0x3..0x7`, `0xB..0xF`)
 * - Rejects fragmented control frames (`opcode >= 0x8 && !fin`) and control frames with length > 125
 * - Rejects non-minimal extended length encodings
 */
export function decodeServerWsFrames(buffer: Buffer): {
  frames: ParsedRawWsFrame[];
  remaining: Buffer;
} {
  const frames: ParsedRawWsFrame[] = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset]!;
    const b1 = buffer[offset + 1]!;
    if ((b0 & 0x70) !== 0) {
      throw new WhatsAppSidecarSecurityError('RFC 6455 协议错误：未协商扩展但 RSV 位非零');
    }
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const isControl = (opcode & 0x08) !== 0;

    if (
      (opcode >= 0x3 && opcode <= 0x7) ||
      opcode >= 0xb
    ) {
      throw new WhatsAppSidecarSecurityError(`RFC 6455 协议错误：非法保留 opcode 0x${opcode.toString(16)}`);
    }
    if ((b1 & 0x80) !== 0) {
      throw new WhatsAppSidecarSecurityError('RFC 6455 §5.1 协议错误：服务端发送的帧严禁设置 MASK 位');
    }

    const len7 = b1 & 0x7f;
    if (isControl && (!fin || len7 > 125)) {
      throw new WhatsAppSidecarSecurityError(
        'RFC 6455 §5.5 协议错误：控制帧不得分片且负载长度不得超过 125 字节'
      );
    }

    let payloadLen = len7;
    let cursor = offset + 2;

    if (len7 === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      if (payloadLen < 126) {
        throw new WhatsAppSidecarSecurityError('RFC 6455 协议错误：非最小化 16-bit 帧长度编码');
      }
      cursor += 2;
    } else if (len7 === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      if (bigLen <= BigInt(0xffff)) {
        throw new WhatsAppSidecarSecurityError('RFC 6455 协议错误：非最小化 64-bit 帧长度编码');
      }
      if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
        throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket 帧超出 1 MiB 安全上限');
      }
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
      throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket 帧超出 1 MiB 安全上限');
    }

    if (cursor + payloadLen > buffer.length) break;

    if (opcode === 0x8) {
      if (payloadLen === 1) {
        throw new WhatsAppSidecarSecurityError(
          'RFC 6455 §5.5.1 协议错误：Close 控制帧负载不能为 1 字节'
        );
      }
      if (payloadLen >= 2) {
        const closeCode = buffer.readUInt16BE(cursor);
        if (!isValidRfc6455CloseCode(closeCode)) {
          throw new WhatsAppSidecarSecurityError(
            `RFC 6455 §7.4 协议错误：非法或保留的 Close 状态码 ${closeCode}`
          );
        }
        if (payloadLen > 2) {
          try {
            strictUtf8Decoder.decode(buffer.subarray(cursor + 2, cursor + payloadLen));
          } catch {
            throw new WhatsAppSidecarSecurityError(
              'RFC 6455 §8.1 协议错误：Close 原因包含非法 UTF-8 字节序列'
            );
          }
        }
      }
    }

    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    frames.push({ fin, opcode, payload });
    offset = cursor + payloadLen;
  }

  return {
    frames,
    remaining:
      offset === 0
        ? buffer
        : offset === buffer.length
          ? Buffer.alloc(0)
          : Buffer.from(buffer.subarray(offset)),
  };
}

export class WhatsAppSidecarAdapter extends EventEmitter {
  private enabled = false;
  private endpoint: ValidatedLoopbackEndpoint | null = null;
  private lastError: string | null = null;
  private authenticated = false;
  private wsSocket: Duplex | null = null;
  private wsAuthenticated = false;
  private pendingUpgradeReq: http.ClientRequest | null = null;
  private readonly pendingHttpReqs = new Set<http.ClientRequest>();
  private readonly pendingWsReplyRejectors = new Set<(err: Error) => void>();
  private readonly requestImpl: LoopbackHttpRequestFn;
  private connectionGen = 0;

  constructor(
    private readonly dataDir: string,
    customRequestImpl?: LoopbackHttpRequestFn
  ) {
    super();
    this.requestImpl =
      customRequestImpl ?? ((options, body) => this.trackedLoopbackHttpRequest(options, body));
  }

  getGeneration(): number {
    return this.connectionGen;
  }

  private trackedLoopbackHttpRequest(
    options: http.RequestOptions,
    body: string | null
  ): Promise<{ status: number; bodyText: string }> {
    return new Promise((resolve, reject) => {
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
            this.pendingHttpReqs.delete(req);
            resolve({
              status: res.statusCode ?? 0,
              bodyText: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', (err) => {
            this.pendingHttpReqs.delete(req);
            reject(err);
          });
        }
      );
      this.pendingHttpReqs.add(req);
      req.setTimeout(4000, () => {
        req.destroy(new Error('WhatsApp sidecar loopback request timed out'));
      });
      req.on('close', () => {
        this.pendingHttpReqs.delete(req);
      });
      req.on('error', (err) => {
        this.pendingHttpReqs.delete(req);
        reject(err);
      });
      if (body !== null) {
        req.write(body, 'utf8');
      }
      req.end();
    });
  }

  configure(options: { enabled: boolean; url: string }): void {
    this.connectionGen += 1;
    this.teardownActiveTransport(/* clearAuth */ true);
    if (!options.enabled) {
      this.enabled = false;
      this.endpoint = null;
      this.lastError = null;
      return;
    }
    try {
      this.endpoint = validateWhatsAppSidecarUrl(options.url);
      this.enabled = true;
      this.authenticated = false;
      this.wsAuthenticated = false;
      this.lastError = null;
    } catch (err) {
      this.enabled = false;
      this.endpoint = null;
      this.authenticated = false;
      this.wsAuthenticated = false;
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
      wsConnected: this.wsSocket !== null && !this.wsSocket.destroyed,
      lastError: this.lastError,
      riskNotice: WHATSAPP_SIDECAR_RISK_NOTICE,
    };
  }

  private invalidateAuthAndClose(reason: string, closeSocket: boolean): void {
    const wasAuth = this.authenticated || this.wsAuthenticated;
    this.authenticated = false;
    this.wsAuthenticated = false;
    this.lastError = reason;
    if (closeSocket) {
      this.connectionGen += 1;
      this.teardownActiveTransport(/* clearAuth */ true);
    }
    if (wasAuth) {
      this.emit('auth_changed', false);
    }
  }

  private teardownActiveTransport(clearAuth: boolean): void {
    if (this.pendingWsReplyRejectors.size > 0) {
      const rejectors = [...this.pendingWsReplyRejectors];
      this.pendingWsReplyRejectors.clear();
      const abortErr = new WhatsAppSidecarSecurityError(
        'WhatsApp WebSocket 传输已关闭或配置变更，待决回复发送已中止'
      );
      for (const rejectPending of rejectors) {
        try {
          rejectPending(abortErr);
        } catch {
          // ignore
        }
      }
    }
    for (const httpReq of this.pendingHttpReqs) {
      this.pendingHttpReqs.delete(httpReq);
      try {
        httpReq.destroy();
      } catch {
        // ignore
      }
    }
    const pendingReq = this.pendingUpgradeReq;
    this.pendingUpgradeReq = null;
    if (pendingReq) {
      try {
        pendingReq.destroy();
      } catch {
        // ignore
      }
    }
    const sock = this.wsSocket;
    this.wsSocket = null;
    if (clearAuth) {
      this.wsAuthenticated = false;
      this.authenticated = false;
    }
    if (sock) {
      sock.removeAllListeners();
      sock.on('error', () => undefined);
      try {
        sock.write(encodeMaskedClientWsFrame(0x8, Buffer.alloc(0)));
      } catch {
        // ignore write on closed socket
      }
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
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

    const myGen = ++this.connectionGen;
    this.teardownActiveTransport(/* clearAuth */ true);
    const targetEndpoint = this.endpoint;

    try {
      const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
      if (!this.enabled || this.connectionGen !== myGen) {
        return;
      }

      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto
        .createHash('sha1')
        .update(`${wsKey}${WS_GUID}`)
        .digest('base64');

      const reqOpts: http.RequestOptions = {
        method: 'GET',
        agent: LOOPBACK_DIRECT_HTTP_AGENT,
        hostname: '127.0.0.1',
        host: `127.0.0.1:${targetEndpoint.port}`,
        port: targetEndpoint.port,
        path: targetEndpoint.pathname || '/',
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
            this.pendingUpgradeReq = req;
            req.setTimeout(4000, () => {
              req.destroy(new Error('WhatsApp WebSocket 握手超时'));
            });
            req.on('upgrade', (res, socket, head) => {
              if (this.pendingUpgradeReq === req) this.pendingUpgradeReq = null;
              resolve({
                statusCode: res.statusCode ?? 101,
                headers: res.headers,
                socket,
                head,
              });
            });
            req.on('response', (res) => {
              if (this.pendingUpgradeReq === req) this.pendingUpgradeReq = null;
              res.destroy();
              reject(
                new WhatsAppSidecarSecurityError(
                  `WhatsApp WebSocket 握手被拒绝 (HTTP ${res.statusCode ?? 0})`
                )
              );
            });
            req.on('error', (err) => {
              if (this.pendingUpgradeReq === req) this.pendingUpgradeReq = null;
              reject(err);
            });
            req.end();
          });

      // Stale-upgrade guard: if `stop()`, `configure(...)`, or a newer `connectLoopbackWebSocket()`
      // ran while the upgrade was pending, immediately destroy the late socket and discard!
      if (!this.enabled || this.connectionGen !== myGen) {
        upgraded.socket.removeAllListeners();
        upgraded.socket.on('error', () => undefined);
        upgraded.socket.destroy();
        return;
      }

      if (
        upgraded.statusCode !== 101 ||
        String(upgraded.headers['sec-websocket-accept'] ?? '').trim() !== expectedAccept
      ) {
        upgraded.socket.removeAllListeners();
        upgraded.socket.on('error', () => undefined);
        upgraded.socket.destroy();
        throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket 101 握手校验失败');
      }

      const boundSocket = upgraded.socket;
      this.wsSocket = boundSocket;
      this.wsAuthenticated = false;
      this.authenticated = false;

      let wsBuf: Buffer = upgraded.head.length > 0 ? Buffer.from(upgraded.head) : Buffer.alloc(0);
      let fragOpcode: number | null = null;
      let fragChunks: Buffer[] = [];
      let fragTotalBytes = 0;

      const isCurrentConnection = () =>
        this.enabled && this.connectionGen === myGen && this.wsSocket === boundSocket;

      const handleCompleteTextMessage = (payloadBuf: Buffer) => {
        if (!isCurrentConnection()) return;
        let jsonText: string;
        try {
          jsonText = strictUtf8Decoder.decode(payloadBuf);
        } catch {
          throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket sidecar 返回非法 UTF-8 帧');
        }
        let rawParsed: unknown;
        try {
          rawParsed = JSON.parse(jsonText);
        } catch {
          throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket sidecar 返回非 JSON 消息帧');
        }
        if (typeof rawParsed !== 'object' || rawParsed === null || Array.isArray(rawParsed)) {
          throw new WhatsAppSidecarSecurityError('WhatsApp WebSocket sidecar 返回非法消息对象');
        }
        const payloadObj = rawParsed as Record<string, unknown>;

        if ('authenticated' in payloadObj) {
          if (typeof payloadObj.authenticated !== 'boolean') {
            throw new WhatsAppSidecarSecurityError(
              'WhatsApp WebSocket sidecar 返回非法 authenticated 字段类型'
            );
          }
          if (!payloadObj.authenticated) {
            this.invalidateAuthAndClose(
              'WhatsApp WebSocket sidecar 尚未完成或已撤销设备扫码认证',
              true
            );
            return;
          }
          this.wsAuthenticated = true;
          this.authenticated = true;
          this.lastError = null;
          this.emit('auth_changed', true);
        }

        // Fail-closed: NEVER accept message events unless THIS socket is authenticated!
        if (!isCurrentConnection() || !this.wsAuthenticated || !this.authenticated) {
          return;
        }

        if (Array.isArray(payloadObj.messages)) {
          for (const rawMsg of payloadObj.messages) {
            if (!isCurrentConnection() || !this.wsAuthenticated) break;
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
      };

      const processBuffer = () => {
        if (!isCurrentConnection()) return;
        try {
          const decoded = decodeServerWsFrames(wsBuf);
          wsBuf = decoded.remaining;
          for (const frame of decoded.frames) {
            if (!isCurrentConnection()) return;

            // Control frames (0x8 Close, 0x9 Ping, 0xA Pong) may arrive even mid-fragmentation!
            if (frame.opcode === 0x8) {
              this.invalidateAuthAndClose('WhatsApp WebSocket 服务端主动关闭连接', true);
              return;
            }
            if (frame.opcode === 0x9) {
              boundSocket.write(encodeMaskedClientWsFrame(0xa, frame.payload));
              continue;
            }
            if (frame.opcode === 0xa) {
              continue;
            }

            // Data frames (`0x1` Text, `0x2` Binary, `0x0` Continuation)
            if (frame.opcode === 0x1 || frame.opcode === 0x2) {
              if (fragOpcode !== null) {
                throw new WhatsAppSidecarSecurityError(
                  'RFC 6455 §5.4 协议错误：分片消息尚未结束即收到新数据帧'
                );
              }
              if (frame.fin) {
                if (frame.opcode === 0x1) {
                  handleCompleteTextMessage(frame.payload);
                }
              } else {
                fragOpcode = frame.opcode;
                fragChunks = [frame.payload];
                fragTotalBytes = frame.payload.length;
              }
              continue;
            }

            if (frame.opcode === 0x0) {
              if (fragOpcode === null) {
                throw new WhatsAppSidecarSecurityError(
                  'RFC 6455 §5.4 协议错误：未起始分片却收到 Continuation 帧'
                );
              }
              fragTotalBytes += frame.payload.length;
              if (fragTotalBytes > MAX_WS_PAYLOAD_BYTES) {
                throw new WhatsAppSidecarSecurityError(
                  'WhatsApp WebSocket 分片重组超出 1 MiB 安全上限'
                );
              }
              fragChunks.push(frame.payload);
              if (frame.fin) {
                const assembled = Buffer.concat(fragChunks, fragTotalBytes);
                const doneOpcode = fragOpcode;
                fragOpcode = null;
                fragChunks = [];
                fragTotalBytes = 0;
                if (doneOpcode === 0x1) {
                  handleCompleteTextMessage(assembled);
                }
              }
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.invalidateAuthAndClose(msg, true);
        }
      };

      boundSocket.on('data', (chunk: Buffer) => {
        if (!isCurrentConnection()) return;
        wsBuf = wsBuf.length === 0 ? chunk : Buffer.concat([wsBuf, chunk]);
        if (wsBuf.length > 2 * MAX_WS_PAYLOAD_BYTES) {
          this.invalidateAuthAndClose('WhatsApp WebSocket 缓冲区超出安全上限', true);
          return;
        }
        processBuffer();
      });

      boundSocket.on('error', (err) => {
        if (!isCurrentConnection()) return;
        this.invalidateAuthAndClose(err.message, true);
      });

      boundSocket.on('close', () => {
        if (!isCurrentConnection()) return;
        this.wsSocket = null;
        this.invalidateAuthAndClose(
          this.lastError ?? 'WhatsApp WebSocket 连接已关闭',
          false
        );
      });

      if (wsBuf.length > 0) {
        processBuffer();
      }
    } catch (err) {
      if (this.connectionGen === myGen) {
        this.invalidateAuthAndClose(
          err instanceof Error ? err.message : String(err),
          true
        );
      }
      throw err;
    }
  }

  disconnectWebSocket(): void {
    this.connectionGen += 1;
    this.teardownActiveTransport(/* clearAuth */ true);
  }

  async pollMessages(): Promise<ParsedWhatsAppSidecarMessage[]> {
    if (!this.enabled || !this.endpoint) {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 默认关闭，未启用时禁止建立网络连接');
    }
    if (this.endpoint.protocol !== 'http:') {
      throw new WhatsAppSidecarSecurityError(
        'WhatsApp sidecar 当前配置为 ws:// 协议，禁止回退至 HTTP /messages 轮询'
      );
    }

    const myGen = this.connectionGen;
    const targetEndpoint = this.endpoint;

    try {
      const { token } = ensureWhatsAppSidecarBearerToken(this.dataDir);
      if (!this.enabled || this.connectionGen !== myGen) {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 配置已变更或已禁用，取消轮询');
      }
      const reqPath = `${targetEndpoint.pathname}/messages` || '/messages';

      const res = await this.requestImpl(
        {
          method: 'GET',
          agent: LOOPBACK_DIRECT_HTTP_AGENT,
          hostname: '127.0.0.1',
          port: targetEndpoint.port,
          path: reqPath,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
          },
        },
        null
      );

      // Configuration-generation check BEFORE modifying authentication or accepting messages!
      if (!this.enabled || !this.endpoint || this.connectionGen !== myGen) {
        throw new WhatsAppSidecarSecurityError(
          'WhatsApp sidecar 配置已变更或已禁用，已丢弃过期 HTTP 轮询结果'
        );
      }

      if (res.status === 401 || res.status === 403) {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar Bearer 鉴权失败或尚未扫码登录');
      }
      // Reject 3xx redirects explicitly (never follow!)
      if (res.status !== 200) {
        throw new Error(`WhatsApp sidecar 返回非 200 状态码 (${res.status})`);
      }

      let rawPollJson: unknown;
      try {
        rawPollJson = JSON.parse(res.bodyText);
      } catch {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar /messages 返回非 JSON 响应');
      }
      const checkedPoll = SidecarPollResponseSchema.safeParse(rawPollJson);
      if (!checkedPoll.success) {
        throw new WhatsAppSidecarSecurityError(
          'WhatsApp sidecar /messages 响应结构校验失败（需布尔型 authenticated 与合规 messages 列表）'
        );
      }
      const parsed = checkedPoll.data;
      if (!parsed.authenticated) {
        throw new WhatsAppSidecarSecurityError(
          'WhatsApp sidecar 尚未完成设备扫码认证 (authenticated=false)'
        );
      }

      this.authenticated = true;
      this.lastError = null;
      return parsed.messages.map((m) => mapVerifiedSidecarMessage(m));
    } catch (err) {
      if (this.enabled && this.connectionGen === myGen) {
        const msg = err instanceof Error ? err.message : String(err);
        this.invalidateAuthAndClose(msg, true);
      }
      throw err;
    }
  }

  async sendSingleChatManualReply(
    chatId: string,
    text: string
  ): Promise<{
    ok: true;
    delivery: 'ws_transport_submitted' | 'http_remote_confirmed';
    remoteConfirmed: boolean;
  }> {
    if (!this.enabled || !this.endpoint) {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 未启用，无法通过 sidecar 发送回复');
    }
    const cleanChat = chatId.trim();
    const cleanText = text.trim();
    if (!cleanChat || !cleanText) {
      throw new Error('回复目标会话与正文不能为空');
    }

    const myGen = this.connectionGen;
    const targetEndpoint = this.endpoint;

    // Re-verify exact 0600 Bearer token on every manual reply; any permission/token violation
    // immediately revokes authentication and closes any active WebSocket!
    let token: string;
    try {
      token = ensureWhatsAppSidecarBearerToken(this.dataDir).token;
    } catch (err) {
      if (this.connectionGen === myGen) {
        const msg = err instanceof Error ? err.message : String(err);
        this.invalidateAuthAndClose(msg, true);
      }
      throw err;
    }

    if (!this.enabled || !this.endpoint || this.connectionGen !== myGen) {
      throw new WhatsAppSidecarSecurityError('WhatsApp sidecar 配置已变更或已禁用，已取消发送回复');
    }

    if (targetEndpoint.protocol === 'ws:') {
      const sock = this.wsSocket;
      const sockState = sock as
        | (Duplex & { writableEnded?: boolean; writableFinished?: boolean; closed?: boolean })
        | null;
      if (
        sock &&
        (sock.destroyed ||
          sockState?.closed === true ||
          !sock.writable ||
          sockState?.writableEnded === true ||
          sockState?.writableFinished === true)
      ) {
        const msg = 'WhatsApp WebSocket 套接字已关闭或不可写，已拒绝发送回复';
        if (this.connectionGen === myGen) {
          this.invalidateAuthAndClose(msg, true);
        }
        throw new WhatsAppSidecarSecurityError(msg);
      }

      // Never silently fall back to HTTP when configured as ws:// or when WebSocket is unauthenticated!
      if (!sock || !this.wsAuthenticated || !this.authenticated) {
        const msg = 'WhatsApp WebSocket 未连接或尚未完成设备认证，已拒绝发送回复';
        if (this.connectionGen === myGen) {
          this.invalidateAuthAndClose(msg, false);
        }
        throw new WhatsAppSidecarSecurityError(msg);
      }

      try {
        const wsPayload = JSON.stringify({ type: 'reply', chatId: cleanChat, text: cleanText });
        const frame = encodeMaskedClientWsFrame(0x1, Buffer.from(wsPayload, 'utf8'));
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            this.pendingWsReplyRejectors.delete(onFail);
            sock.off('error', onFail);
            sock.off('close', onClose);
          };
          const onFail = (err?: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(
              err ?? new WhatsAppSidecarSecurityError('WhatsApp WebSocket 发送回复时传输失败')
            );
          };
          const onClose = () =>
            onFail(new WhatsAppSidecarSecurityError('WhatsApp WebSocket 发送回复时连接关闭'));
          this.pendingWsReplyRejectors.add(onFail);
          sock.once('error', onFail);
          sock.once('close', onClose);
          try {
            sock.write(frame, (cbErr?: Error | null) => {
              if (settled) return;
              if (cbErr) {
                onFail(cbErr);
                return;
              }
              if (
                sock.destroyed ||
                sockState?.closed === true ||
                !sock.writable ||
                sockState?.writableEnded === true
              ) {
                onFail(
                  new WhatsAppSidecarSecurityError(
                    'WhatsApp WebSocket 写入回调完成时套接字已失效'
                  )
                );
                return;
              }
              settled = true;
              cleanup();
              resolve();
            });
          } catch (syncErr) {
            onFail(syncErr instanceof Error ? syncErr : new Error(String(syncErr)));
          }
        });

        if (
          !this.enabled ||
          !this.endpoint ||
          this.connectionGen !== myGen ||
          this.wsSocket !== sock ||
          !this.wsAuthenticated ||
          !this.authenticated
        ) {
          throw new WhatsAppSidecarSecurityError(
            'WhatsApp WebSocket 发送期间配置或认证状态已失效'
          );
        }
        this.lastError = null;
        return {
          ok: true,
          delivery: 'ws_transport_submitted',
          remoteConfirmed: false,
        };
      } catch (err) {
        if (this.enabled && this.connectionGen === myGen) {
          const msg = err instanceof Error ? err.message : String(err);
          this.invalidateAuthAndClose(msg, true);
        }
        throw err;
      }
    }

    try {
      const httpPayload = JSON.stringify({ chatId: cleanChat, text: cleanText });
      const res = await this.requestImpl(
        {
          method: 'POST',
          agent: LOOPBACK_DIRECT_HTTP_AGENT,
          hostname: '127.0.0.1',
          port: targetEndpoint.port,
          path: `${targetEndpoint.pathname}/reply` || '/reply',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(httpPayload, 'utf8'),
            Authorization: `Bearer ${token}`,
          },
        },
        httpPayload
      );

      // Configuration-generation check BEFORE modifying authentication or reporting delivery!
      if (!this.enabled || !this.endpoint || this.connectionGen !== myGen) {
        throw new WhatsAppSidecarSecurityError(
          'WhatsApp sidecar 配置已变更或已禁用，回复结果未采纳'
        );
      }

      if (res.status === 401 || res.status === 403) {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar Bearer 鉴权失败或尚未扫码登录');
      }
      if (res.status !== 200) {
        throw new Error(`WhatsApp sidecar 发送失败 (HTTP ${res.status})`);
      }

      let rawReplyJson: unknown;
      try {
        rawReplyJson = JSON.parse(res.bodyText);
      } catch {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar /reply 返回非 JSON 响应');
      }
      if (
        typeof rawReplyJson !== 'object' ||
        rawReplyJson === null ||
        Array.isArray(rawReplyJson)
      ) {
        throw new WhatsAppSidecarSecurityError('WhatsApp sidecar /reply 返回非法响应对象');
      }
      const replyAck = rawReplyJson as Record<string, unknown>;
      if ('authenticated' in replyAck && replyAck.authenticated !== true) {
        throw new WhatsAppSidecarSecurityError(
          'WhatsApp sidecar 拒绝回复请求（设备未认证 authenticated!=true）'
        );
      }
      if (replyAck.ok !== true) {
        throw new WhatsAppSidecarSecurityError(
          'WhatsApp sidecar /reply 缺少明确的 ok=true 远端投递确认'
        );
      }

      if (replyAck.authenticated === true) {
        this.authenticated = true;
      }
      this.lastError = null;
      return {
        ok: true,
        delivery: 'http_remote_confirmed',
        remoteConfirmed: true,
      };
    } catch (err) {
      if (this.enabled && this.connectionGen === myGen) {
        const msg = err instanceof Error ? err.message : String(err);
        this.invalidateAuthAndClose(msg, true);
      }
      throw err;
    }
  }
}
