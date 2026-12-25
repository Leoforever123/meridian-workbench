// Pure identities and ordering used by both SQLite stores.
export function mediaPartIdentity(url: string) {
  try {
    const { hostname, searchParams } = new URL(url);
    const p = searchParams.get('p') ?? '';
    return /(^|\.)bilibili\.com$/i.test(hostname) &&
      /^\d+$/.test(p) &&
      Number.isSafeInteger(+p) &&
      +p > 1
      ? 'p' + Number(p)
      : '';
  } catch {
    return '';
  }
}

export function canonicalUrl(input: string) {
  const u = new URL(input);
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password)
    throw new Error('Invalid URL');
  u.hash = '';
  for (const key of Array.from(u.searchParams.keys()))
    if (/^(?:utm_|spm_id_from|share_source|fbclid|gclid|si$)/i.test(key)) u.searchParams.delete(key);
  if (/(^|\.)bilibili\.com$/i.test(u.hostname) && /^\/video\/(BV\w+|av\d+)\/?$/i.test(u.pathname))
    return (
      'https://www.bilibili.com' +
      u.pathname.replace(/\/$/, '') +
      (mediaPartIdentity(input) ? '?p=' + Number(u.searchParams.get('p')) : '')
    );
  const yt =
    u.hostname === 'youtu.be'
      ? u.pathname.slice(1)
      : /(^|\.)youtube\.com$/.test(u.hostname)
        ? u.searchParams.get('v')
        : '';
  if (yt && /^[\w-]+$/.test(yt)) return 'https://www.youtube.com/watch?v=' + yt;
  if (/^(?:www\.)?arxiv\.org$/.test(u.hostname))
    u.pathname = u.pathname.replace(/^\/pdf\//, '/abs/').replace(/\.pdf$/, '');
  return u.toString();
}

export type Sample = {
  deviceId?: string;
  sessionId?: string;
  sequence?: number;
  positionSec: number;
  durationSec: number;
  recordedAt?: string;
  updatedAt?: string;
  baseUpdatedAt?: string;
  resolveConflict?: boolean;
};
export function orderSample(old: Sample | null, next: Sample, seen = -1) {
  if (
    !Number.isFinite(next.positionSec) ||
    !Number.isFinite(next.durationSec) ||
    next.positionSec < 0 ||
    next.durationSec <= 0 ||
    next.positionSec > next.durationSec
  )
    return 'ignore';
  if (seen >= (next.sequence ?? 0)) return 'ignore';
  if (!old) return 'accept';
  if (next.durationSec <= 90 && old.durationSec >= 120 && next.durationSec * 2 < old.durationSec)
    return 'ignore';
  if (old.deviceId !== next.deviceId) {
    if (next.resolveConflict || (next.baseUpdatedAt && next.baseUpdatedAt === old.updatedAt))
      return 'accept';
    return 'conflict';
  }
  if (old.sessionId === next.sessionId)
    return next.sessionId && (next.sequence ?? 0) <= Math.max(seen, old.sequence ?? 0)
      ? 'ignore'
      : 'accept';
  if (
    seen >= 0 ||
    (next.recordedAt && old.recordedAt && Date.parse(next.recordedAt) < Date.parse(old.recordedAt))
  )
    return 'ignore';
  return 'accept';
}

export function isBridgeAddress(ip: string) {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^(0|[1-9]\d{0,2})$/.test(p) || +p > 255)) return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export type SnapshotPage = { snapshotSeq: number; after: Record<string, string | null> };

export function pairingInvitation(
  host: string,
  {
    port,
    inviteId,
    secret,
    desktopId,
  }: { port: number; inviteId: string; secret: string; desktopId: string },
) {
  const invite = [inviteId, secret, desktopId].join('.');
  const query = new URLSearchParams({ host, port: String(port), invite });
  return { code: host + ':' + port + '#' + invite, url: 'meridian://pair?' + query };
}
