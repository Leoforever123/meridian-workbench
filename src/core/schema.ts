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

function applyMigrationV2(db: DatabaseSync): void {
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

  // 2. Canonicalize rss: source handles without lowercasing case-sensitive URL paths
  const rssSources = db
    .prepare("SELECT id, platform, canonical_handle, feed_url FROM sources WHERE canonical_handle LIKE 'rss:%'")
    .all() as Array<{
    id: string;
    platform: string;
    canonical_handle: string;
    feed_url: string | null;
  }>;

  for (const src of rssSources) {
    const rawTarget = src.feed_url || src.canonical_handle.slice(4);
    const nextHandle = `rss:${canonicalizeStoredFeedHandleUrl(rawTarget)}`;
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

  // 3. Reconcile legacy Round-1 unscoped pod:/rss:/atom: item IDs to feed-scoped IDs, merging read/starred/digest state
  const unscopedItems = db
    .prepare(
      `SELECT i.id, i.platform, i.canonical_external_id, i.is_read, i.is_starred,
              i.ai_digest_md, i.ai_provenance, s.canonical_handle AS source_handle
       FROM items i
       JOIN sources s ON s.id = i.source_id
       WHERE (i.canonical_external_id LIKE 'pod:%'
           OR i.canonical_external_id LIKE 'rss:%'
           OR i.canonical_external_id LIKE 'atom:%')
         AND instr(i.canonical_external_id, '::') = 0`
    )
    .all() as Array<{
    id: string;
    platform: string;
    canonical_external_id: string;
    is_read: number;
    is_starred: number;
    ai_digest_md: string | null;
    ai_provenance: string;
    source_handle: string;
  }>;

  for (const row of unscopedItems) {
    const colonIdx = row.canonical_external_id.indexOf(':');
    if (colonIdx <= 0) continue;
    const prefix = row.canonical_external_id.slice(0, colonIdx);
    const rawGuid = row.canonical_external_id.slice(colonIdx + 1);
    const nextExtId = `${prefix}:${row.source_handle}::${rawGuid}`;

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
      db.prepare(
        `UPDATE OR IGNORE copilot_threads
         SET context_id = ?
         WHERE context_kind = 'item' AND context_id = ?`
      ).run(duplicate.id, row.id);
      db.prepare('DELETE FROM items WHERE id = ?').run(row.id);
    } else if (!duplicate) {
      db.prepare('UPDATE items SET canonical_external_id = ? WHERE id = ?').run(
        nextExtId,
        row.id
      );
    }
  }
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

  const v2Applied = db
    .prepare('SELECT version FROM schema_migrations WHERE version = 2')
    .get() as { version: number } | undefined;
  if (!v2Applied) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      applyMigrationV2(db);
      db.prepare('INSERT INTO schema_migrations(version) VALUES (2)').run();
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
}
