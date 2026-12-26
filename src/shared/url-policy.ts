const FORBIDDEN_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/u;

/**
 * Rejects empty, oversized, untrimmed, whitespace-containing, or control/format-char URLs
 * BEFORE WHATWG `new URL()` can silently strip `\t`, `\r`, `\n`, or leading/trailing C0 bytes.
 */
export function hasForbiddenUrlChars(rawUrl: string, maxLength = 4096): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > maxLength) {
    return true;
  }
  if (rawUrl !== rawUrl.trim()) {
    return true;
  }
  return FORBIDDEN_URL_CHARS_RE.test(rawUrl);
}

function isIpLiteralHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (!lower || lower.startsWith('[') || lower.endsWith(']') || lower.includes(':')) {
    return true;
  }
  if (/^\d+(?:\.\d+){0,3}$/.test(lower) || /^0x[0-9a-f]+$/i.test(lower)) {
    return true;
  }
  const labels = lower.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (/^\d+$/.test(tld)) {
    return true;
  }
  return false;
}

/**
 * Parses an `https://` domain URL with strict raw-authority and normalized-hostname checks:
 * rejects empty userinfo (`https://@host`), explicit ports (`:443`, `:8443`), backslashes,
 * IPv4/IPv6/octal/hex IP literals, and raw OR normalized trailing FQDN dots (`host.` / `host%2e`).
 */
export function parseStrictHttpsDomainUrl(rawUrl: string, maxLength = 4096): URL | null {
  if (hasForbiddenUrlChars(rawUrl, maxLength)) {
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

  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..') ||
    isIpLiteralHostname(host)
  ) {
    return null;
  }
  return parsed;
}

const RESERVED_NON_PUBLIC_TLDS = new Set([
  'localhost',
  'local',
  'internal',
  'invalid',
  'test',
  'home',
  'lan',
]);

/**
 * Shared public-HTTPS URL validator used identically across Main (`validateExternalHttpsUrl`)
 * and Renderer (`safeMarkdownUrlTransform`).
 */
export function parseStrictPublicHttpsUrl(rawUrl: string, maxLength = 4096): URL | null {
  const parsed = parseStrictHttpsDomainUrl(rawUrl, maxLength);
  if (!parsed) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host.includes('.') || host === 'home.arpa' || host.endsWith('.home.arpa')) {
    return null;
  }
  const labels = host.split('.');
  if (labels.some((l) => l.length === 0)) {
    return null;
  }
  const tld = labels[labels.length - 1]!;
  if (RESERVED_NON_PUBLIC_TLDS.has(host) || RESERVED_NON_PUBLIC_TLDS.has(tld)) {
    return null;
  }
  return parsed;
}

/** Check absolute authorities before URL normalization can hide :443 or empty userinfo. */
export function resolveStrictPublicHttpsUrl(raw: string, base?: string): URL | null {
  if (hasForbiddenUrlChars(raw) || raw.includes('\\')) return null;
  if (raw.startsWith('//')) return parseStrictPublicHttpsUrl('https:' + raw);
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return parseStrictPublicHttpsUrl(raw);
  if (!base) return null;
  try {
    return parseStrictPublicHttpsUrl(new URL(raw, base).href);
  } catch {
    return null;
  }
}
