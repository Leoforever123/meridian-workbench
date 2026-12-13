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

  const applied = db
    .prepare('SELECT version FROM schema_migrations WHERE version = 1')
    .get() as { version: number } | undefined;
  if (!applied) {
    db.prepare('INSERT INTO schema_migrations(version) VALUES (1)').run();
  }
}
