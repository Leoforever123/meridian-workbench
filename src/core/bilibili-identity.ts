import type { DatabaseSync } from 'node:sqlite';
import type { UpsertItemInput } from './database.js';

// BV1 uses nine permuted base-58 digits. The 51-bit form includes the
// original six-digit AV range and avoids JS's 32-bit bitwise truncation.
const alphabet = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';
const positions = [11, 10, 3, 8, 4, 6, 5, 7, 9];
const xor = 23442827791579n;
const add = 1n << 51n;

export function aidToBv(aid: string): string | null {
  if (!/^[1-9]\d{0,15}$/.test(aid)) return null;
  const id = BigInt(aid);
  if (id >= add) return null;
  let value = (id + add) ^ xor;
  const bv = [...'BV1'];
  for (const position of positions) {
    bv[position] = alphabet[Number(value % 58n)];
    value /= 58n;
  }
  return bv.join('');
}

export function bvToAid(bvid: string): string | null {
  if (!bvid.startsWith('BV1') || bvid.length !== 12) return null;
  let value = 0n;
  for (let i = positions.length - 1; i >= 0; i--) {
    const digit = alphabet.indexOf(bvid[positions[i]]);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const id = (value ^ xor) - add;
  return id > 0n && id < add ? id.toString() : null;
}

type Video = Pick<UpsertItemInput, 'canonicalExternalId' | 'url' | 'mediaUrl' | 'metrics'>;

function parseAid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const guid = value.trim();
  const path = /^(?:(?:https?:)?\/\/)?(?:[\w-]+\.)*bilibili\.com\/video\/([^/?#]+)/i.exec(guid);
  const token = path?.[1] ?? guid.replace(/^bvid:/i, '').replace(/^aid:/i, 'av');
  const aid = /^av([1-9]\d*)$/i.exec(token)?.[1];
  if (!aid) return bvToAid(token);
  return aidToBv(aid) ? aid : null;
}

function metadataAid(mediaUrl: unknown, metrics: Video['metrics']) {
  return (
    parseAid(mediaUrl) ??
    parseAid(metrics?.bvid) ??
    parseAid(metrics?.aid && 'av' + metrics.aid)
  );
}

function aliasesForAid(aid: string) {
  const bv = aidToBv(aid);
  if (!bv) return [];
  return ['bvid:' + bv, 'aid:' + aid, 'bilibili.com/video/' + bv, 'bilibili.com/video/av' + aid];
}

function resolveVideoAid(canonicalExternalId: string, url: unknown) {
  const canonical = parseAid(canonicalExternalId.split('::').at(-1));
  const linked = parseAid(url);
  // A scoped RSS/Atom GUID can itself be a stale video URL. Only a direct
  // canonical ID outranks a conflicting video link from the current entry.
  if (/^(rss|atom):/.test(canonicalExternalId) && canonical && linked && canonical !== linked)
    return { aid: linked, reused: true };
  return { aid: canonical ?? linked, reused: false };
}

export function bilibiliIdentity(video: Video) {
  const { aid: primary, reused } = resolveVideoAid(video.canonicalExternalId, video.url);
  const aid = primary ?? metadataAid(video.mediaUrl, video.metrics);
  if (!aid) return null;
  const aliases = aliasesForAid(aid);
  return { aid, aliases, canonicalId: reused ? aliases[0] : video.canonicalExternalId };
}

export function bilibiliAliases(video: Video): string[] {
  return bilibiliIdentity(video)?.aliases ?? [];
}

// A mirror may stop publishing a recognizable URL. Its indexed identity still
// takes precedence over mutable media links and feed metrics.
export function establishedBilibiliAid(db: DatabaseSync, row: Record<string, unknown>) {
  const { aid } = resolveVideoAid(String(row.canonical_external_id), row.url);
  if (aid) return aid;
  const aliases = db.prepare('SELECT alias FROM bilibili_aliases WHERE item_id=? ORDER BY alias');
  for (const { alias } of aliases.all(String(row.id))) {
    const indexed = parseAid(alias);
    if (indexed) return indexed;
  }
  return null;
}

export function indexBilibiliHistory(
  db: DatabaseSync,
  merge: (db: DatabaseSync, original: string, duplicate: string) => void
) {
  // Keep the old index available for rows whose only surviving ID is an alias.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bilibili_aliases(
      alias TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS bilibili_aliases_item ON bilibili_aliases(item_id);
    CREATE TEMP TABLE rebuilt_aliases(alias TEXT PRIMARY KEY, item_id TEXT NOT NULL);
  `);
  const insert = db.prepare('INSERT INTO rebuilt_aliases VALUES (?, ?)');
  const lookup = db.prepare('SELECT item_id FROM rebuilt_aliases WHERE alias=?');
  const rows = db.prepare(
    "SELECT id, canonical_external_id, url, media_url, metrics_json FROM items WHERE platform='bilibili' AND partition!='discovery' ORDER BY rowid"
  );
  // Defer deletes until the cursor closes, without buffering the whole library.
  const duplicates: [string, string][] = [];
  for (const row of rows.iterate()) {
    let aid = establishedBilibiliAid(db, row);
    if (!aid) {
      let metrics = {};
      try {
        metrics = JSON.parse(String(row.metrics_json));
      } catch {
        /* Use the media URL. */
      }
      aid = metadataAid(row.media_url, metrics);
    }
    if (!aid) continue;
    const aliases = aliasesForAid(aid);
    const original = lookup.get(aliases[0]);
    if (original) duplicates.push([String(original.item_id), String(row.id)]);
    else for (const alias of aliases) insert.run(alias, row.id);
  }
  for (const [original, duplicate] of duplicates) merge(db, original, duplicate);
  db.exec(`
    DELETE FROM bilibili_aliases;
    INSERT INTO bilibili_aliases SELECT alias, item_id FROM rebuilt_aliases;
    DROP TABLE rebuilt_aliases;
  `);
}
