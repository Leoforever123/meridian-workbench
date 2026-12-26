import { parseStrictPublicHttpsUrl, resolveStrictPublicHttpsUrl } from '../shared/url-policy.js';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

export class SsrfBlockedError extends Error {
  readonly code = 'ERR_SSRF_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

const DEFAULT_USER_AGENT =
  'MeridianWorkbench/0.1 (+https://local.meridian; Linux x86_64; Research Reader)';

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.lan',
  '.corp',
  '.intranet',
  '.invalid',
  '.test',
];

function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    throw new SsrfBlockedError(`Malformed IPv4 literal: ${ip}`);
  }
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      throw new SsrfBlockedError(`Malformed IPv4 octet in ${ip}`);
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      throw new SsrfBlockedError(`Out-of-range IPv4 octet in ${ip}`);
    }
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

const TUN_FAKE_IP_MIN = ipv4ToUint32('198.18.0.4');
const TUN_FAKE_IP_MAX = ipv4ToUint32('198.19.255.254');

function inCidr4(u32: number, baseIp: string, prefixBits: number): boolean {
  const base = ipv4ToUint32(baseIp);
  const mask = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
  return (u32 & mask) >>> 0 === (base & mask) >>> 0;
}

export function assertPublicGlobalIpv4(
  ip: string,
  options: { allowTunFakeIpFromDns?: boolean } = {}
): void {
  const u32 = ipv4ToUint32(ip);

  // Exact inclusive Linux TUN Fake-IP DNS interval: 198.18.0.4 .. 198.19.255.254
  // Blocks 198.18.0.0..198.18.0.3 (gateway/link) AND 198.19.255.255 (broadcast), and all raw literals.
  if (inCidr4(u32, '198.18.0.0', 15)) {
    if (
      options.allowTunFakeIpFromDns === true &&
      u32 >= TUN_FAKE_IP_MIN &&
      u32 <= TUN_FAKE_IP_MAX
    ) {
      return;
    }
    throw new SsrfBlockedError(
      `Blocked non-public IPv4 address ${ip} (RFC2544 / disallowed Fake-IP boundary)`
    );
  }

  const blockedRanges: Array<[string, number, string]> = [
    ['0.0.0.0', 8, 'unspecified/this-network'],
    ['10.0.0.0', 8, 'RFC1918 private'],
    ['100.64.0.0', 10, 'CGNAT RFC6598'],
    ['127.0.0.0', 8, 'loopback'],
    ['169.254.0.0', 16, 'link-local / metadata'],
    ['172.16.0.0', 12, 'RFC1918 private'],
    ['192.0.0.0', 24, 'IETF protocol assignments'],
    ['192.0.2.0', 24, 'TEST-NET-1'],
    ['192.88.99.0', 24, '6to4 relay anycast'],
    ['192.168.0.0', 16, 'RFC1918 private'],
    ['198.51.100.0', 24, 'TEST-NET-2'],
    ['203.0.113.0', 24, 'TEST-NET-3'],
    ['224.0.0.0', 4, 'multicast'],
    ['240.0.0.0', 4, 'reserved/broadcast'],
  ];
  for (const [cidrBase, bits, reason] of blockedRanges) {
    if (inCidr4(u32, cidrBase, bits)) {
      throw new SsrfBlockedError(`Blocked non-public IPv4 address ${ip} (${reason})`);
    }
  }
}

export function parseIpv6Words(rawIp: string): Uint16Array {
  if (rawIp.includes('%')) {
    throw new SsrfBlockedError(`Blocked IPv6 zone index in ${rawIp}`);
  }
  let working = rawIp.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    const u32 = ipv4ToUint32(v4Part);
    const hi = ((u32 >>> 16) & 0xffff).toString(16);
    const lo = (u32 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) {
    throw new SsrfBlockedError(`Invalid IPv6 address ${rawIp}`);
  }
  const head = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const tail =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(':')
      : [];
  const missing = doubleColonParts.length === 2 ? 8 - (head.length + tail.length) : 0;
  if (
    (doubleColonParts.length === 1 && head.length !== 8) ||
    (doubleColonParts.length === 2 && missing < 1)
  ) {
    throw new SsrfBlockedError(`Invalid IPv6 group count in ${rawIp}`);
  }

  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (groups.length !== 8) {
    throw new SsrfBlockedError(`Invalid expanded IPv6 length in ${rawIp}`);
  }
  const words = new Uint16Array(8);
  for (let i = 0; i < 8; i++) {
    const g = groups[i]!;
    if (!/^[0-9a-f]{1,4}$/.test(g)) {
      throw new SsrfBlockedError(`Invalid IPv6 hex group "${g}" in ${rawIp}`);
    }
    words[i] = parseInt(g, 16);
  }
  return words;
}

function wordsToIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function assertPublicGlobalIp(
  rawIp: string,
  options: { allowTunFakeIpFromDns?: boolean } = {}
): { ip: string; family: 4 | 6 } {
  if (rawIp.includes('%')) {
    throw new SsrfBlockedError(`Blocked IPv6 zone identifier: ${rawIp}`);
  }
  const kind = net.isIP(rawIp);
  if (kind === 4) {
    assertPublicGlobalIpv4(rawIp, options);
    return { ip: rawIp, family: 4 };
  }
  if (kind !== 6) {
    throw new SsrfBlockedError(`Not a valid IP literal: ${rawIp}`);
  }

  const w = parseIpv6Words(rawIp);
  const allZeroPrefix5 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;

  if (allZeroPrefix5 && w[5] === 0) {
    if (w[6] === 0 && w[7] === 0) {
      throw new SsrfBlockedError('Blocked IPv6 unspecified address ::');
    }
    if (w[6] === 0 && w[7] === 1) {
      throw new SsrfBlockedError('Blocked IPv6 loopback address ::1');
    }
    const embedded = wordsToIpv4(w[6]!, w[7]!);
    assertPublicGlobalIpv4(embedded, options);
    throw new SsrfBlockedError(`Blocked deprecated IPv4-compatible IPv6 ${rawIp} (${embedded})`);
  }

  // IPv4-mapped ::ffff:w6:w7 — preserve same policy options after canonicalization!
  if (allZeroPrefix5 && w[5] === 0xffff) {
    const embedded = wordsToIpv4(w[6]!, w[7]!);
    assertPublicGlobalIpv4(embedded, options);
    return { ip: embedded, family: 4 };
  }

  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    const embedded = wordsToIpv4(w[6]!, w[7]!);
    assertPublicGlobalIpv4(embedded);
    throw new SsrfBlockedError(`Blocked IPv4-translated IPv6 ${rawIp}`);
  }

  if (w[0] === 0x0064 && w[1] === 0xff9b) {
    const embedded = wordsToIpv4(w[6]!, w[7]!);
    assertPublicGlobalIpv4(embedded);
    throw new SsrfBlockedError(`Blocked NAT64 transition address ${rawIp}`);
  }

  if (w[0] === 0x2002) {
    const embedded = wordsToIpv4(w[1]!, w[2]!);
    assertPublicGlobalIpv4(embedded);
  }

  if (w[0] === 0x2001 && (w[1] === 0x0db8 || w[1] === 0x0000 || w[1] === 0x0002)) {
    throw new SsrfBlockedError(`Blocked reserved/documentation/Teredo IPv6 ${rawIp}`);
  }

  if ((w[0]! & 0xfe00) === 0xfc00) {
    throw new SsrfBlockedError(`Blocked unique-local IPv6 ${rawIp}`);
  }
  if ((w[0]! & 0xffc0) === 0xfe80 || (w[0]! & 0xffc0) === 0xfec0) {
    throw new SsrfBlockedError(`Blocked link/site-local IPv6 ${rawIp}`);
  }
  if ((w[0]! & 0xff00) === 0xff00) {
    throw new SsrfBlockedError(`Blocked multicast IPv6 ${rawIp}`);
  }

  if ((w[0]! & 0xe000) !== 0x2000) {
    throw new SsrfBlockedError(`Blocked non-global-unicast IPv6 ${rawIp}`);
  }

  return { ip: rawIp, family: 6 };
}

const RESERVED_OR_SPECIAL_USE_TLDS = new Set([
  'localhost',
  'local',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'invalid',
  'test',
  'example',
  'onion',
  'alt',
  'arpa',
  'localdomain',
  'belkin',
  'dlink',
  'router',
]);

const RESERVED_SECOND_LEVEL_DOMAINS = new Set([
  'example.com',
  'example.net',
  'example.org',
  'example.edu',
  'home.arpa',
]);

export function assertEligiblePublicDomainName(rawHost: string): string {
  if (rawHost.endsWith('..')) {
    throw new SsrfBlockedError(`Invalid multiple trailing root dots in hostname: ${rawHost}`);
  }
  const withoutSingleRootDot = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost;
  const trimmed = withoutSingleRootDot.toLowerCase();
  if (!trimmed || trimmed.length > 253 || trimmed.includes('..') || trimmed.startsWith('.')) {
    throw new SsrfBlockedError(`Invalid domain hostname: ${rawHost}`);
  }
  if (
    trimmed === 'localhost' ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => trimmed === suffix.slice(1) || trimmed.endsWith(suffix))
  ) {
    throw new SsrfBlockedError(`Blocked local/reserved domain hostname: ${rawHost}`);
  }
  const labels = trimmed.split('.');
  if (labels.length < 2) {
    throw new SsrfBlockedError(`Blocked single-label non-public hostname: ${rawHost}`);
  }
  for (const label of labels) {
    if (
      label.length < 1 ||
      label.length > 63 ||
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
    ) {
      throw new SsrfBlockedError(`Invalid RFC 1123 DNS label "${label}" in hostname: ${rawHost}`);
    }
  }
  const tld = labels[labels.length - 1]!;
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
    throw new SsrfBlockedError(`Invalid TLD in domain hostname: ${rawHost}`);
  }
  if (RESERVED_OR_SPECIAL_USE_TLDS.has(tld) || labels.slice(-2).join('.') === 'home.arpa') {
    throw new SsrfBlockedError(`Blocked reserved/special-use TLD ".${tld}" in hostname: ${rawHost}`);
  }
  return trimmed;
}

export function isDomainEligibleForTunFakeIp(normalizedDomain: string): boolean {
  const labels = normalizedDomain.split('.');
  const secondLevel = labels.slice(-2).join('.');
  return !RESERVED_SECOND_LEVEL_DOMAINS.has(secondLevel);
}

export interface ValidatedTarget {
  url: URL;
  bareHost: string;
  port: number;
  isIpLiteral: boolean;
  pinnedIp: string;
  pinnedFamily: 4 | 6;
}

export async function validateAndResolvePublicTarget(
  rawUrl: string,
  lookupImpl: typeof dns.promises.lookup = dns.promises.lookup
): Promise<ValidatedTarget> {
  if (/%25/i.test(rawUrl) && rawUrl.includes('[')) {
    throw new SsrfBlockedError('Blocked percent-encoded IPv6 zone identifier in URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfBlockedError(`Disallowed URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Disallowed credentials in URL');
  }

  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (port !== 80 && port !== 443) {
    throw new SsrfBlockedError(`Disallowed port ${port}; only 80 and 443 are permitted`);
  }

  const hostname = parsed.hostname;
  if (!hostname || hostname.includes('%')) {
    throw new SsrfBlockedError(`Invalid or zone-indexed hostname: ${hostname}`);
  }

  const rawBare =
    hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;

  // Pre-socket IP-literal check (raw Fake-IP literals remain strictly blocked!)
  const literalKind = net.isIP(rawBare);
  if (literalKind !== 0) {
    const validated = assertPublicGlobalIp(rawBare, { allowTunFakeIpFromDns: false });
    return {
      url: parsed,
      bareHost: rawBare,
      port,
      isIpLiteral: true,
      pinnedIp: validated.ip,
      pinnedFamily: validated.family,
    };
  }

  // Normalize trailing root dots and verify syntactic public-domain eligibility BEFORE DNS lookup
  const normalizedDomain = assertEligiblePublicDomainName(rawBare);
  const allowFakeIp = isDomainEligibleForTunFakeIp(normalizedDomain);

  const records = await lookupImpl(normalizedDomain, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new SsrfBlockedError(`DNS lookup returned zero addresses for ${normalizedDomain}`);
  }

  let chosen: { ip: string; family: 4 | 6 } | null = null;
  for (const rec of records) {
    const checked = assertPublicGlobalIp(rec.address, { allowTunFakeIpFromDns: allowFakeIp });
    if (!chosen || (chosen.family === 6 && checked.family === 4)) {
      chosen = checked;
    }
  }

  return {
    url: parsed,
    bareHost: normalizedDomain,
    port,
    isIpLiteral: false,
    pinnedIp: chosen!.ip,
    pinnedFamily: chosen!.family,
  };
}

export type HttpRequestImpl = typeof https.request;

export interface SafeFetchOptions {
  publicHttpsOnly?: boolean;
  method?: 'GET' | 'POST';
  body?: Buffer | string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  accept?: string;
  lookupImpl?: typeof dns.promises.lookup;
  requestImpl?: HttpRequestImpl;
}

export interface SafeFetchResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  finalUrl: string;
  body: Buffer;
}

function decompressBounded(buf: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  const enc = (encoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') {
    return buf;
  }
  const opts: zlib.ZlibOptions = { maxOutputLength: maxBytes };
  if (enc === 'gzip' || enc === 'x-gzip') {
    return zlib.gunzipSync(buf, opts);
  }
  if (enc === 'deflate') {
    try {
      return zlib.inflateSync(buf, opts);
    } catch {
      return zlib.inflateRawSync(buf, opts);
    }
  }
  if (enc === 'br') {
    return zlib.brotliDecompressSync(buf, { maxOutputLength: maxBytes });
  }
  return buf;
}

function remainingMs(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Request timed out');
  return remaining;
}

async function resolveBeforeDeadline(url: string, options: SafeFetchOptions, deadline: number) {
  // dns.lookup cannot be cancelled. A late answer must never initiate a connection.
  const remaining = remainingMs(deadline);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      validateAndResolvePublicTarget(url, options.lookupImpl),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timed out')), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function safeFetchBytes(
  initialUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResponse> {
  const method = options.method ?? 'GET';
  const deadline = Date.now() + (options.timeoutMs ?? 12_000);
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const maxRedirects = method === 'GET' ? (options.maxRedirects ?? 3) : 0;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.publicHttpsOnly && !parseStrictPublicHttpsUrl(currentUrl))
      throw new SsrfBlockedError('Public HTTPS URL required for every redirect');
    const target = await resolveBeforeDeadline(currentUrl, options, deadline);
    const response = await performPinnedRequest(target, {
      method,
      body: options.body,
      deadline,
      maxBytes,
      requestImpl: options.requestImpl,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: options.accept ?? '*/*',
        'Accept-Encoding': 'gzip, deflate, br',
        ...options.headers,
      },
    });

    remainingMs(deadline);
    if (
      [301, 302, 303, 307, 308].includes(response.status) &&
      typeof response.headers.location === 'string'
    ) {
      if (hop === maxRedirects) {
        throw new Error(`Exceeded maximum redirects (${maxRedirects}) fetching ${initialUrl}`);
      }
      const location = response.headers.location;
      if (options.publicHttpsOnly) {
        const next = resolveStrictPublicHttpsUrl(location, target.url.href);
        if (!next) throw new SsrfBlockedError('Public HTTPS URL required for every redirect');
        currentUrl = next.href;
      } else {
        currentUrl = new URL(location, target.url).href;
      }
      continue;
    }

    return response;
  }

  throw new Error(`Unreachable redirect state for ${initialUrl}`);
}

function performPinnedRequest(
  target: ValidatedTarget,
  opts: {
    method: 'GET' | 'POST';
    body?: Buffer | string;
    deadline: number;
    maxBytes: number;
    headers: Record<string, string>;
    requestImpl?: HttpRequestImpl;
  }
): Promise<SafeFetchResponse> {
  let timer: NodeJS.Timeout | undefined;
  return new Promise<SafeFetchResponse>((resolve, reject) => {
    const isHttps = target.url.protocol === 'https:';
    const requestFn = opts.requestImpl ?? (isHttps ? https.request : http.request);
    const bodyBuf =
      opts.body === undefined
        ? null
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, 'utf8');

    const pinnedLookup: net.LookupFunction = (_hostname, lookupOpts, callback) => {
      if (typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all) {
        callback(null, [{ address: target.pinnedIp, family: target.pinnedFamily }]);
        return;
      }
      callback(null, target.pinnedIp, target.pinnedFamily);
    };

    const hostHeader = target.url.port
      ? `${target.bareHost}:${target.url.port}`
      : target.bareHost;

    const reqOpts: https.RequestOptions = {
      protocol: target.url.protocol,
      host: target.pinnedIp,
      port: target.port,
      family: target.pinnedFamily,
      path: `${target.url.pathname}${target.url.search}`,
      method: opts.method,
      timeout: remainingMs(opts.deadline),
      lookup: pinnedLookup,
      headers: {
        ...opts.headers,
        ...(bodyBuf !== null ? { 'Content-Length': String(bodyBuf.length) } : {}),
        Host: target.isIpLiteral ? target.url.host : hostHeader,
      },
      ...(isHttps && !target.isIpLiteral
        ? {
            servername: target.bareHost,
            checkServerIdentity: (_host, cert) =>
              tls.checkServerIdentity(target.bareHost, cert),
          }
        : {}),
    };

    let response: http.IncomingMessage | undefined;
    function abort(error: Error) {
      reject(error);
      response?.destroy();
      req.destroy(error);
    }
    const req = requestFn(reqOpts, (res) => {
      response = res;
      const status = res.statusCode ?? 0;
      const isRedirect = [301, 302, 303, 307, 308].includes(status);
      if (isRedirect) {
        // Immediately terminate redirect response stream so zero unbounded body bytes are drained!
        res.destroy();
        req.destroy();
        resolve({
          status,
          headers: res.headers,
          finalUrl: target.url.toString(),
          body: Buffer.alloc(0),
        });
        return;
      }

      const declaredLength = Number(res.headers['content-length'] ?? 0);
      if (Number.isFinite(declaredLength) && declaredLength > opts.maxBytes) {
        abort(
          new Error(`Response Content-Length ${declaredLength} exceeds cap ${opts.maxBytes}`)
        );
        return;
      }

      const chunks: Buffer[] = [];
      let received = 0;

      res.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > opts.maxBytes) {
          abort(
            new Error(`Response stream exceeded byte cap (${opts.maxBytes} bytes)`)
          );
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        try {
          const raw = Buffer.concat(chunks);
          const body = decompressBounded(
            raw,
            typeof res.headers['content-encoding'] === 'string'
              ? res.headers['content-encoding']
              : undefined,
            opts.maxBytes
          );
          resolve({
            status,
            headers: res.headers,
            finalUrl: target.url.toString(),
            body,
          });
        } catch (err) {
          reject(err);
        }
      });

      res.on('error', reject);
    });

    // Socket timeouts alone reset on each chunk. Bound the entire response as well.
    const expire = () => abort(new Error(`Request timed out: ${target.url.origin}`));
    req.on('timeout', expire);
    req.on('error', reject);
    const remaining = opts.deadline - Date.now();
    if (remaining <= 0) return expire();
    timer = setTimeout(expire, remaining);
    if (bodyBuf !== null && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  }).finally(() => clearTimeout(timer));
}

export async function safeFetchText(
  url: string,
  options: SafeFetchOptions = {}
): Promise<{ status: number; finalUrl: string; text: string; contentType: string }> {
  const res = await safeFetchBytes(url, {
    maxBytes: 5 * 1024 * 1024,
    ...options,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return {
    status: res.status,
    finalUrl: res.finalUrl,
    text: res.body.toString('utf8'),
    contentType: String(res.headers['content-type'] ?? ''),
  };
}

export async function safeFetchJson<T = unknown>(
  url: string,
  options: SafeFetchOptions = {}
): Promise<T> {
  const { text } = await safeFetchText(url, {
    accept: 'application/json',
    ...options,
  });
  return JSON.parse(text) as T;
}
