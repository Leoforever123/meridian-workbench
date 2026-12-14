import { DatabaseSync } from 'node:sqlite';

export const MIN_ELECTRON_MAJOR = 40;

export const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('video', 'podcast', 'newsletter', 'paper', 'discovery')),
  platform TEXT NOT NULL,
  canonical_handle TEXT NOT NULL,
  title TEXT NOT NULL,
  feed_url TEXT,
  site_url TEXT NOT NULL,
  avatar_url TEXT,
  subscribed INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT,
  last_error TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(platform, canonical_handle)
);

CREATE TABLE IF NOT EXISTS items (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
  platform TEXT NOT NULL,
  canonical_external_id TEXT NOT NULL,
  partition TEXT NOT NULL CHECK (partition IN ('video', 'podcast', 'newsletter', 'paper', 'discovery')),
  venue TEXT,
  title TEXT NOT NULL,
  author TEXT,
  url TEXT NOT NULL,
  media_url TEXT,
  pdf_url TEXT,
  local_pdf_path TEXT,
  thumbnail_url TEXT,
  published_at TEXT NOT NULL,
  duration_sec INTEGER,
  summary_text TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL DEFAULT '',
  fulltext_status TEXT NOT NULL DEFAULT 'abstract_only'
    CHECK (fulltext_status IN ('abstract_only', 'markdown_full', 'pdf_extracted')),
  pages_json TEXT NOT NULL DEFAULT '[]',
  transcript_kind TEXT NOT NULL DEFAULT 'none'
    CHECK (transcript_kind IN ('none', 'timed', 'untimed_guide')),
  transcript_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  metrics_json TEXT NOT NULL DEFAULT '{}',
  discovery_json TEXT,
  ai_digest_md TEXT,
  ai_provenance TEXT NOT NULL DEFAULT 'none'
    CHECK (ai_provenance IN ('none', 'dsh_live', 'local_extractive')),
  ai_model_id TEXT,
  ai_grounding_json TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(platform, canonical_external_id)
);

CREATE INDEX IF NOT EXISTS idx_items_partition_pub ON items(partition, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_source_id ON items(source_id);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, author, summary_text, content_md,
  content='items', content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS items_fts_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, author, summary_text, content_md)
  VALUES (new.rowid, new.title, COALESCE(new.author, ''), new.summary_text, new.content_md);
END;

CREATE TRIGGER IF NOT EXISTS items_fts_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, author, summary_text, content_md)
  VALUES ('delete', old.rowid, old.title, COALESCE(old.author, ''), old.summary_text, old.content_md);
END;

CREATE TRIGGER IF NOT EXISTS items_fts_au AFTER UPDATE OF title, author, summary_text, content_md ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, author, summary_text, content_md)
  VALUES ('delete', old.rowid, old.title, COALESCE(old.author, ''), old.summary_text, old.content_md);
  INSERT INTO items_fts(rowid, title, author, summary_text, content_md)
  VALUES (new.rowid, new.title, COALESCE(new.author, ''), new.summary_text, new.content_md);
END;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('wechat', 'telegram', 'whatsapp')),
  bridge_type TEXT NOT NULL,
  thread_name TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  is_redacted INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL,
  is_unread INTEGER NOT NULL DEFAULT 1,
  priority TEXT NOT NULL DEFAULT 'normal',
  ai_summary TEXT,
  ai_draft_reply TEXT,
  ai_provenance TEXT NOT NULL DEFAULT 'none',
  ai_model_id TEXT,
  dedupe_key TEXT NOT NULL UNIQUE,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at DESC);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS copilot_threads (
  id TEXT PRIMARY KEY,
  context_kind TEXT NOT NULL,
  context_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(context_kind, context_id)
);
`;

export function verifyRuntimeAndSqliteCapabilities(dbPath = ':memory:'): {
  nodeVersion: string;
  electronVersion: string | null;
  sqliteVersion: string;
  walMode: string;
  fts5Enabled: boolean;
} {
  const electronVersion = process.versions.electron ?? null;
  if (electronVersion !== null) {
    const major = Number(electronVersion.split('.')[0]);
    if (!Number.isFinite(major) || major < MIN_ELECTRON_MAJOR) {
      throw new Error(
        `Unsupported Electron runtime v${electronVersion}: Meridian requires Electron >= ${MIN_ELECTRON_MAJOR}.0.0 for unflagged node:sqlite + FTS5.`
      );
    }
  }

  const probe = new DatabaseSync(dbPath);
  try {
    const sqliteRow = probe.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    const journalRow = probe.prepare('PRAGMA journal_mode = WAL').get() as {
      journal_mode: string;
    };
    const walMode = String(journalRow?.journal_mode ?? '').toLowerCase();
    if (dbPath !== ':memory:' && walMode !== 'wal') {
      throw new Error(
        `SQLite file-backed ledger failed to enter WAL mode (received "${walMode}") for ${dbPath}`
      );
    }
    probe.exec('CREATE VIRTUAL TABLE temp._meridian_fts_probe USING fts5(token);');
    probe.exec("INSERT INTO temp._meridian_fts_probe(token) VALUES ('meridian');");
    const ftsHit = probe
      .prepare(
        "SELECT count(*) AS n FROM temp._meridian_fts_probe WHERE _meridian_fts_probe MATCH 'meridian'"
      )
      .get() as { n: number };
    probe.exec('DROP TABLE temp._meridian_fts_probe;');
    if (ftsHit.n !== 1) {
      throw new Error('SQLite FTS5 probe query failed');
    }
    return {
      nodeVersion: process.versions.node,
      electronVersion,
      sqliteVersion: sqliteRow.v,
      walMode,
      fts5Enabled: true,
    };
  } finally {
    probe.close();
  }
}

export function canonicalizeStoredFeedHandleUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    const protocol = u.protocol.toLowerCase();
    const hostname = u.hostname.toLowerCase();
    const port =
      (protocol === 'https:' && u.port === '443') || (protocol === 'http:' && u.port === '80')
        ? ''
        : u.port
          ? `:${u.port}`
          : '';
    return `${protocol}//${hostname}${port}${u.pathname}${u.search}`;
  } catch {
    return rawUrl.trim();
  }
}

export function pickNewestNumericIsoTimestamp(
  candidates: Array<string | null | undefined>,
  fallbackIso = new Date().toISOString()
): string {
  let bestMs = -Infinity;
  for (const cand of candidates) {
    if (!cand) continue;
    const ms = Date.parse(cand);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
    }
  }
  return Number.isFinite(bestMs) ? new Date(bestMs).toISOString() : fallbackIso;
}

function mergeCopilotThreadsOnDuplicateItem(
  db: DatabaseSync,
  survivingItemId: string,
  obsoleteItemId: string
): void {
  const oldThread = db
    .prepare(
      "SELECT id, messages_json, updated_at FROM copilot_threads WHERE context_kind = 'item' AND context_id = ?"
    )
    .get(obsoleteItemId) as { id: string; messages_json: string; updated_at: string } | undefined;
  if (!oldThread) return;

  const newThread = db
    .prepare(
      "SELECT id, messages_json, updated_at FROM copilot_threads WHERE context_kind = 'item' AND context_id = ?"
    )
    .get(survivingItemId) as { id: string; messages_json: string; updated_at: string } | undefined;

  if (!newThread) {
    db.prepare('UPDATE copilot_threads SET context_id = ? WHERE id = ?').run(
      survivingItemId,
      oldThread.id
    );
    return;
  }

  let mergedMessages: Array<{ id?: string; createdAt?: string }> = [];
  try {
    const a = JSON.parse(oldThread.messages_json) as Array<{ id?: string; createdAt?: string }>;
    const b = JSON.parse(newThread.messages_json) as Array<{ id?: string; createdAt?: string }>;
    const seenIds = new Set<string>();
    for (const m of [...a, ...b]) {
      const mid = typeof m.id === 'string' ? m.id : JSON.stringify(m);
      if (!seenIds.has(mid)) {
        seenIds.add(mid);
        mergedMessages.push(m);
      }
    }
    mergedMessages.sort((x, y) => {
      const tx = Date.parse(String(x.createdAt ?? ''));
      const ty = Date.parse(String(y.createdAt ?? ''));
      if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) {
        return tx - ty;
      }
      return String(x.createdAt ?? '').localeCompare(String(y.createdAt ?? ''));
    });
  } catch {
    mergedMessages = [];
  }

  const newestUpdatedAt = pickNewestNumericIsoTimestamp([
    oldThread.updated_at,
    newThread.updated_at,
    ...mergedMessages.map((m) => m.createdAt),
  ]);

  if (mergedMessages.length > 0) {
    db.prepare(
      'UPDATE copilot_threads SET messages_json = ?, updated_at = ? WHERE id = ?'
    ).run(JSON.stringify(mergedMessages.slice(-40)), newestUpdatedAt, newThread.id);
  }
  db.prepare('DELETE FROM copilot_threads WHERE id = ?').run(oldThread.id);
}

function reconcileLegacySourcesAndItems(db: DatabaseSync): void {
  // 1. Upgrade legacy seeded arXiv subscription in-place to include cs.AI
  const legacyArxiv = db
    .prepare(
      "SELECT id FROM sources WHERE platform = 'arxiv' AND canonical_handle = 'query:cs.os+cs.ni+cs.dc'"
    )
    .get() as { id: string } | undefined;
  const newArxiv = db
    .prepare(
      "SELECT id FROM sources WHERE platform = 'arxiv' AND canonical_handle = 'query:cs.os+cs.ni+cs.dc+cs.ai'"
    )
    .get() as { id: string } | undefined;

  const updatedArxivFeed =
    'https://export.arxiv.org/api/query?search_query=cat:cs.OS+OR+cat:cs.NI+OR+cat:cs.DC+OR+cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results=14';
  if (legacyArxiv && !newArxiv) {
    db.prepare(
      `UPDATE sources
       SET canonical_handle = 'query:cs.os+cs.ni+cs.dc+cs.ai',
           title = 'arXiv Systems, Networking & AI (cs.OS · cs.NI · cs.DC · cs.AI)',
           feed_url = ?
       WHERE id = ?`
    ).run(updatedArxivFeed, legacyArxiv.id);
  } else if (legacyArxiv && newArxiv && legacyArxiv.id !== newArxiv.id) {
    db.prepare('UPDATE items SET source_id = ? WHERE source_id = ?').run(
      newArxiv.id,
      legacyArxiv.id
    );
    db.prepare('DELETE FROM sources WHERE id = ?').run(legacyArxiv.id);
  }

  // 2. Canonicalize rss: source handles without lowercasing case-sensitive URL paths, recording previous handle aliases
  const previousHandlesBySourceId = new Map<string, Set<string>>();
  const rssSources = db
    .prepare(
      "SELECT id, platform, canonical_handle, feed_url, site_url FROM sources WHERE canonical_handle LIKE 'rss:%'"
    )
    .all() as Array<{
    id: string;
    platform: string;
    canonical_handle: string;
    feed_url: string | null;
    site_url: string;
  }>;

  for (const src of rssSources) {
    const aliases = new Set<string>([
      src.canonical_handle,
      src.canonical_handle.toLowerCase(),
      src.site_url.toLowerCase(),
      src.id.toLowerCase(),
    ]);
    const rawTarget = src.feed_url || src.canonical_handle.slice(4);
    const nextHandle = `rss:${canonicalizeStoredFeedHandleUrl(rawTarget)}`;
    aliases.add(nextHandle.toLowerCase());
    previousHandlesBySourceId.set(src.id, aliases);

    if (nextHandle !== src.canonical_handle) {
      const collision = db
        .prepare('SELECT id FROM sources WHERE platform = ? AND canonical_handle = ?')
        .get(src.platform, nextHandle) as { id: string } | undefined;
      if (!collision) {
        db.prepare('UPDATE sources SET canonical_handle = ? WHERE id = ?').run(
          nextHandle,
          src.id
        );
      }
    }
  }

  // 3. Reconcile ALL pod:/rss:/atom: items (including GUIDs containing `::`, Round-1 `${source.id}:${title}` no-GUID items,
  //    and Round-2 `06f682b` lowercase-scoped items!) onto `${prefix}:${currentSourceHandle}::${normalizedRawGuid}`
  const candidateItems = db
    .prepare(
      `SELECT i.id, i.source_id, i.platform, i.title, i.canonical_external_id, i.is_read, i.is_starred,
              i.ai_digest_md, i.ai_provenance, s.canonical_handle AS source_handle, s.site_url AS source_site_url
       FROM items i
       JOIN sources s ON s.id = i.source_id
       WHERE i.canonical_external_id LIKE 'pod:%'
          OR i.canonical_external_id LIKE 'rss:%'
          OR i.canonical_external_id LIKE 'atom:%'`
    )
    .all() as Array<{
    id: string;
    source_id: string;
    platform: string;
    title: string;
    canonical_external_id: string;
    is_read: number;
    is_starred: number;
    ai_digest_md: string | null;
    ai_provenance: string;
    source_handle: string;
    source_site_url: string;
  }>;

  for (const row of candidateItems) {
    const colonIdx = row.canonical_external_id.indexOf(':');
    if (colonIdx <= 0) continue;
    const prefix = row.canonical_external_id.slice(0, colonIdx);
    const body = row.canonical_external_id.slice(colonIdx + 1);
    const targetScopePrefix = `${row.source_handle}::`;

    let rawGuid: string;
    if (body.startsWith(targetScopePrefix)) {
      rawGuid = body.slice(targetScopePrefix.length);
    } else {
      const knownScopes = new Set<string>([
        row.source_handle.toLowerCase(),
        row.source_site_url.toLowerCase(),
        row.source_id.toLowerCase(),
        ...(previousHandlesBySourceId.get(row.source_id) ?? []),
      ]);
      let matchedLegacyScope: string | null = null;
      for (const scope of knownScopes) {
        if (scope && body.startsWith(`${scope}::`)) {
          matchedLegacyScope = scope;
          break;
        }
      }
      if (matchedLegacyScope !== null) {
        rawGuid = body.slice(matchedLegacyScope.length + 2);
      } else {
        // Unscoped Round-1 record (even if `body` itself contains `::`, like `urn::ep::42`!)
        rawGuid = body;
      }
    }

    // Round-1 no-GUID/no-enclosure podcast fallback used `${source.id}:${title}`; normalize to `${title}`!
    if (prefix === 'pod' && rawGuid.startsWith(`${row.source_id}:`)) {
      const afterSourceId = rawGuid.slice(row.source_id.length + 1);
      if (afterSourceId.length > 0) {
        rawGuid = afterSourceId;
      }
    }

    const nextExtId = `${prefix}:${row.source_handle}::${rawGuid}`;
    if (nextExtId === row.canonical_external_id) {
      continue;
    }

    const duplicate = db
      .prepare(
        'SELECT id, is_read, is_starred, ai_digest_md, ai_provenance FROM items WHERE platform = ? AND canonical_external_id = ?'
      )
      .get(row.platform, nextExtId) as
      | {
          id: string;
          is_read: number;
          is_starred: number;
          ai_digest_md: string | null;
          ai_provenance: string;
        }
      | undefined;

    if (duplicate && duplicate.id !== row.id) {
      db.exec("INSERT INTO items_fts(items_fts) VALUES ('rebuild');");
      const mergedRead = Math.max(row.is_read, duplicate.is_read);
      const mergedStar = Math.max(row.is_starred, duplicate.is_starred);
      const mergedDigest = duplicate.ai_digest_md ?? row.ai_digest_md;
      const mergedProv =
        duplicate.ai_provenance !== 'none' ? duplicate.ai_provenance : row.ai_provenance;
      db.prepare(
        `UPDATE items
         SET is_read = ?, is_starred = ?, ai_digest_md = ?, ai_provenance = ?
         WHERE id = ?`
      ).run(mergedRead, mergedStar, mergedDigest, mergedProv, duplicate.id);
      mergeCopilotThreadsOnDuplicateItem(db, duplicate.id, row.id);
      db.prepare('DELETE FROM items WHERE id = ?').run(row.id);
    } else if (!duplicate) {
      db.prepare('UPDATE items SET canonical_external_id = ? WHERE id = ?').run(
        nextExtId,
        row.id
      );
    }
  }

  // 4. Clean up any orphaned item-scoped Copilot threads left behind by earlier migrations (e.g. v2 `UPDATE OR IGNORE`)
  db.prepare(
    "DELETE FROM copilot_threads WHERE context_kind = 'item' AND context_id NOT IN (SELECT id FROM items)"
  ).run();
}

function ensureColumnExists(db: DatabaseSync, tableName: string, columnName: string, sqlDef: string): void {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${sqlDef};`);
  }
}

function reconcilePodcastRssSources(db: DatabaseSync): void {
  // Reconcile any `podcast_rss` sources onto canonical `platform = 'podcast'` preserving complete subscription, enabled, and sync metadata (`P1-15`)
  const legacyPodcastSources = db
    .prepare(
      "SELECT id, canonical_handle, avatar_url, subscribed, enabled, last_synced_at, last_error FROM sources WHERE platform = 'podcast_rss'"
    )
    .all() as Array<{
    id: string;
    canonical_handle: string;
    avatar_url: string | null;
    subscribed: number;
    enabled: number;
    last_synced_at: string | null;
    last_error: string | null;
  }>;

  for (const leg of legacyPodcastSources) {
    const canonicalTarget = db
      .prepare(
        "SELECT id, avatar_url, subscribed, enabled, last_synced_at, last_error FROM sources WHERE platform = 'podcast' AND canonical_handle = ?"
      )
      .get(leg.canonical_handle) as
      | {
          id: string;
          avatar_url: string | null;
          subscribed: number;
          enabled: number;
          last_synced_at: string | null;
          last_error: string | null;
        }
      | undefined;

    if (canonicalTarget && canonicalTarget.id !== leg.id) {
      const mergedSub = Math.max(leg.subscribed, canonicalTarget.subscribed);
      const mergedEnabled =
        mergedSub === 1
          ? Math.max(leg.enabled, canonicalTarget.enabled, 1)
          : Math.max(leg.enabled, canonicalTarget.enabled);
      const mergedAvatar = canonicalTarget.avatar_url ?? leg.avatar_url ?? null;

      let mergedSyncedAt = canonicalTarget.last_synced_at;
      let mergedLastError = canonicalTarget.last_error;
      if (!mergedSyncedAt && leg.last_synced_at) {
        mergedSyncedAt = leg.last_synced_at;
        mergedLastError = leg.last_error;
      } else if (mergedSyncedAt && leg.last_synced_at && leg.last_synced_at > mergedSyncedAt) {
        mergedSyncedAt = leg.last_synced_at;
        mergedLastError = leg.last_error;
      } else if (mergedSyncedAt && !leg.last_synced_at) {
        // Keep canonicalTarget's verified `last_synced_at`; clear error if canonical succeeded
        mergedLastError = canonicalTarget.last_error;
      }

      db.prepare(
        `UPDATE sources
         SET subscribed = ?,
             enabled = ?,
             avatar_url = ?,
             last_synced_at = ?,
             last_error = ?
         WHERE id = ?`
      ).run(
        mergedSub,
        mergedEnabled,
        mergedAvatar,
        mergedSyncedAt,
        mergedLastError,
        canonicalTarget.id
      );
      db.prepare('UPDATE items SET source_id = ? WHERE source_id = ?').run(canonicalTarget.id, leg.id);
      db.prepare('DELETE FROM sources WHERE id = ?').run(leg.id);
    } else if (!canonicalTarget) {
      db.prepare("UPDATE sources SET platform = 'podcast' WHERE id = ?").run(leg.id);
    }
  }

  // Reconcile item-level `(platform, canonical_external_id)` collisions BEFORE normalizing `podcast_rss` -> `podcast` (`P1-15`)
  const collidingPodcastItems = db
    .prepare(
      `SELECT
         leg.id AS leg_id,
         leg.author AS leg_author,
         leg.media_url AS leg_media_url,
         leg.thumbnail_url AS leg_thumbnail_url,
         leg.duration_sec AS leg_duration_sec,
         leg.summary_text AS leg_summary_text,
         leg.content_md AS leg_content_md,
         leg.transcript_kind AS leg_transcript_kind,
         leg.transcript_json AS leg_transcript_json,
         leg.is_read AS leg_read,
         leg.is_starred AS leg_star,
         leg.ai_digest_md AS leg_digest,
         leg.ai_provenance AS leg_prov,
         leg.ai_model_id AS leg_model,
         leg.ai_grounding_json AS leg_grounding,
         can.id AS can_id,
         can.author AS can_author,
         can.media_url AS can_media_url,
         can.thumbnail_url AS can_thumbnail_url,
         can.duration_sec AS can_duration_sec,
         can.summary_text AS can_summary_text,
         can.content_md AS can_content_md,
         can.transcript_kind AS can_transcript_kind,
         can.transcript_json AS can_transcript_json,
         can.is_read AS can_read,
         can.is_starred AS can_star,
         can.ai_digest_md AS can_digest,
         can.ai_provenance AS can_prov,
         can.ai_model_id AS can_model,
         can.ai_grounding_json AS can_grounding
       FROM items leg
       JOIN items can
         ON can.platform = 'podcast'
        AND can.canonical_external_id = leg.canonical_external_id
       WHERE leg.platform = 'podcast_rss'`
    )
    .all() as Array<{
    leg_id: string;
    leg_author: string | null;
    leg_media_url: string | null;
    leg_thumbnail_url: string | null;
    leg_duration_sec: number | null;
    leg_summary_text: string;
    leg_content_md: string;
    leg_transcript_kind: string;
    leg_transcript_json: string;
    leg_read: number;
    leg_star: number;
    leg_digest: string | null;
    leg_prov: string;
    leg_model: string | null;
    leg_grounding: string | null;
    can_id: string;
    can_author: string | null;
    can_media_url: string | null;
    can_thumbnail_url: string | null;
    can_duration_sec: number | null;
    can_summary_text: string;
    can_content_md: string;
    can_transcript_kind: string;
    can_transcript_json: string;
    can_read: number;
    can_star: number;
    can_digest: string | null;
    can_prov: string;
    can_model: string | null;
    can_grounding: string | null;
  }>;

  const rankTranscript = (kind: string, rawJson: string): number => {
    const trimmed = (rawJson ?? '').trim();
    if (!trimmed || trimmed === '[]') return 0;
    if (kind === 'timed') return 3;
    if (kind === 'untimed_guide') return 2;
    return 1;
  };
  const rankProvenance = (prov: string, digest: string | null): number => {
    if (!digest || !digest.trim()) return 0;
    if (prov === 'dsh_live') return 2;
    if (prov === 'local_extractive') return 1;
    return 1;
  };
  const pickNonEmpty = (primary: string | null, fallback: string | null): string | null => {
    if (primary && primary.trim().length > 0) return primary;
    if (fallback && fallback.trim().length > 0) return fallback;
    return primary ?? fallback ?? null;
  };

  if (collidingPodcastItems.length > 0) {
    // Ensure external-content FTS5 index is synchronized before firing `AFTER DELETE ON items` trigger (`P1-15`)
    db.exec("INSERT INTO items_fts(items_fts) VALUES ('rebuild');");
  }

  for (const col of collidingPodcastItems) {
    const mergedRead = Math.max(col.leg_read, col.can_read);
    const mergedStar = Math.max(col.leg_star, col.can_star);
    const mergedAuthor = pickNonEmpty(col.can_author, col.leg_author);
    const mergedMediaUrl = pickNonEmpty(col.can_media_url, col.leg_media_url);
    const mergedThumbUrl = pickNonEmpty(col.can_thumbnail_url, col.leg_thumbnail_url);
    const mergedDuration = col.can_duration_sec ?? col.leg_duration_sec ?? null;
    const mergedSummary = pickNonEmpty(col.can_summary_text, col.leg_summary_text) ?? '';
    const mergedContentMd =
      col.can_content_md.trim().length >= col.leg_content_md.trim().length &&
      col.can_content_md.trim().length > 0
        ? col.can_content_md
        : col.leg_content_md.trim().length > 0
          ? col.leg_content_md
          : col.can_content_md;

    const useLegTranscript =
      rankTranscript(col.leg_transcript_kind, col.leg_transcript_json) >
      rankTranscript(col.can_transcript_kind, col.can_transcript_json);
    const mergedTranscriptKind = useLegTranscript
      ? col.leg_transcript_kind
      : col.can_transcript_kind;
    const mergedTranscriptJson = useLegTranscript
      ? col.leg_transcript_json
      : col.can_transcript_json;

    const useLegDigest =
      rankProvenance(col.leg_prov, col.leg_digest) >
      rankProvenance(col.can_prov, col.can_digest);
    const mergedDigest = useLegDigest ? col.leg_digest : col.can_digest;
    const mergedProv = useLegDigest ? col.leg_prov : col.can_prov;
    const mergedModel = useLegDigest ? col.leg_model : col.can_model;
    const mergedGrounding = useLegDigest ? col.leg_grounding : col.can_grounding;

    db.prepare(
      `UPDATE items
       SET author = ?,
           media_url = ?,
           thumbnail_url = ?,
           duration_sec = ?,
           summary_text = ?,
           content_md = ?,
           transcript_kind = ?,
           transcript_json = ?,
           is_read = ?,
           is_starred = ?,
           ai_digest_md = ?,
           ai_provenance = ?,
           ai_model_id = ?,
           ai_grounding_json = ?
       WHERE id = ?`
    ).run(
      mergedAuthor,
      mergedMediaUrl,
      mergedThumbUrl,
      mergedDuration,
      mergedSummary,
      mergedContentMd,
      mergedTranscriptKind,
      mergedTranscriptJson,
      mergedRead,
      mergedStar,
      mergedDigest,
      mergedProv,
      mergedModel,
      mergedGrounding,
      col.can_id
    );

    // Non-destructively merge distinct Copilot messages from both `can_id` and `leg_id` (`P1-15`)
    mergeCopilotThreadsOnDuplicateItem(db, col.can_id, col.leg_id);

    db.prepare('DELETE FROM items WHERE id = ?').run(col.leg_id);
  }

  db.prepare("UPDATE items SET platform = 'podcast' WHERE platform = 'podcast_rss'").run();
}

function applyMigrationV5(db: DatabaseSync): void {
  ensureColumnExists(db, 'items', 'ai_model_id', 'TEXT');
  ensureColumnExists(db, 'items', 'ai_grounding_json', 'TEXT');
  ensureColumnExists(db, 'messages', 'ai_model_id', 'TEXT');
  reconcilePodcastRssSources(db);
}

export function initializeDatabaseSchema(db: DatabaseSync, isMemory = false): void {
  db.exec('PRAGMA foreign_keys = ON;');
  const journalRow = db.prepare('PRAGMA journal_mode = WAL').get() as {
    journal_mode?: string;
  };
  const walMode = String(journalRow?.journal_mode ?? '').toLowerCase();
  if (!isMemory && walMode !== 'wal') {
    throw new Error(`SQLite database failed to enable WAL mode (got "${walMode}")`);
  }
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_V1_SQL);

  const v1Applied = db
    .prepare('SELECT version FROM schema_migrations WHERE version = 1')
    .get() as { version: number } | undefined;
  if (!v1Applied) {
    db.prepare('INSERT INTO schema_migrations(version) VALUES (1)').run();
  }

  for (const migVersion of [2, 3, 4]) {
    const applied = db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(migVersion) as { version: number } | undefined;
    if (!applied) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        reconcileLegacySourcesAndItems(db);
        db.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(migVersion);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  const v5Applied = db
    .prepare('SELECT version FROM schema_migrations WHERE version = 5')
    .get() as { version: number } | undefined;
  if (!v5Applied) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      applyMigrationV5(db);
      reconcileLegacySourcesAndItems(db);
      db.prepare('INSERT INTO schema_migrations(version) VALUES (5)').run();
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  for (const migVersion of [6, 7, 8]) {
    const applied = db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(migVersion) as { version: number } | undefined;
    if (!applied) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        reconcilePodcastRssSources(db);
        db.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(migVersion);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    }
  }
}
