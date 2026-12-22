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

// Raw authority + strict RFC 3986 ASCII path guard: blocks non-canonical IPv4 spellings (`0x7f000001`,
// `2130706433`, `localhost`, `user:pass@`), raw control chars (`\u0000..\u001f`, `\u007f`), and raw non-ASCII chars
// that would trigger Node `ERR_UNESCAPED_CHARACTERS`.
const STRICT_LOOPBACK_RAW_RE =
  /^(http|ws):\/\/127\.0\.0\.1:(\d{4,5})(\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*)?$/i;

/**
 * Redacts credentials, query strings, and fragments so rejected URLs never leak secrets into errors or health status.
 */
export function redactEndpointForDiagnostic(rawUrl: string): string {
  if (!rawUrl || !/^[\x21-\x7e]+$/.test(rawUrl)) return '<invalid-url>';
  try {
    const parsed = new URL(rawUrl);
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    return `${parsed.protocol}//${parsed.hostname}${portSuffix}`;
  } catch {
    const schemeMatch = rawUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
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
