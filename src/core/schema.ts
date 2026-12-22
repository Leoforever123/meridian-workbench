import { establishedBilibiliAid, indexBilibiliHistory } from './bilibili-identity.js';
import { hasWhatsAppChatConflict, threadKey } from '../shared/messages.js';
import type { MessagePlatform } from '../shared/types.js';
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

function assignConflictFreeMessageIds(
  entries: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  // Step 1: Recover each entry's true pre-migration `origId` (`m.originalId ?? m.id`) so sequential
  // or multi-pass merges across 3+ duplicate item aliases remain associative and lossless (`P1-15-B`).
  const deduped: Array<{ msg: Record<string, unknown>; origId: string }> = [];
  const seenFullSignatures = new Set<string>();

  for (const m of entries) {
    const origId =
      typeof m.originalId === 'string' && m.originalId.trim().length > 0
        ? m.originalId.trim()
        : typeof m.id === 'string' && m.id.trim().length > 0
          ? m.id.trim()
          : `mig_${deduped.length}`;
    const fullSig = JSON.stringify([
      origId,
      m.role ?? '',
      m.content ?? '',
      m.createdAt ?? '',
      m.provenance ?? '',
      m.modelId ?? '',
    ]);
    if (seenFullSignatures.has(fullSig)) {
      continue;
    }
    seenFullSignatures.add(fullSig);
    deduped.push({ msg: m, origId });
  }

  // Step 2: Reserve every true original ID present in the deduplicated set so generated `__migN` suffixes
  // NEVER collide with an existing original ID (e.g. `x__mig2`) from any merged thread (`P1-15-B`).
  const reservedOriginalIds = new Set(deduped.map((d) => d.origId));
  const usedIds = new Set<string>();
  const out: Array<Record<string, unknown>> = [];

  for (const { msg, origId } of deduped) {
    let assignedId = origId;
    if (usedIds.has(assignedId)) {
      let suffix = 2;
      while (
        usedIds.has(`${origId}__mig${suffix}`) ||
        reservedOriginalIds.has(`${origId}__mig${suffix}`)
      ) {
        suffix += 1;
      }
      assignedId = `${origId}__mig${suffix}`;
    }
    usedIds.add(assignedId);
    const nextMsg: Record<string, unknown> = { ...msg, id: assignedId };
    if (assignedId !== origId) {
      nextMsg.originalId = origId;
    } else {
      delete nextMsg.originalId;
    }
    out.push(nextMsg);
  }
  return out;
}

function extractValidRecordTimestamp(obj: Record<string, unknown>, fallbackIso: string): string {
  for (const field of ['createdAt', 'created_at', 'timestamp', 'updatedAt', 'updated_at']) {
    const val = obj[field];
    if (typeof val === 'string' && Number.isFinite(Date.parse(val))) {
      return val;
    }
  }
  return fallbackIso;
}

function isRecoverableCopilotMessageObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  const hasValidRole = obj.role === 'user' || obj.role === 'assistant';
  const hasTextBody = typeof obj.content === 'string' || typeof obj.text === 'string';
  return hasValidRole && hasTextBody;
}

function extractRawEntriesFromParsedThreadPayload(parsed: unknown): {
  entries: unknown[];
  isCollection: boolean;
} {
  if (Array.isArray(parsed)) {
    return { entries: parsed, isCollection: true };
  }
  if (parsed && typeof parsed === 'object') {
    if (isRecoverableCopilotMessageObject(parsed)) {
      return { entries: [parsed], isCollection: false };
    }
    const obj = parsed as Record<string, unknown>;
    for (const collectionKey of ['messages', 'turns', 'history', 'items', 'entries']) {
      if (Array.isArray(obj[collectionKey])) {
        return { entries: obj[collectionKey] as unknown[], isCollection: true };
      }
    }
    const kvPairs = Object.entries(obj);
    if (kvPairs.length > 0 && kvPairs.every(([, v]) => isRecoverableCopilotMessageObject(v))) {
      // Preserve dictionary keys as message IDs when the inner record lacks an explicit `id` (`P1-15-B`)
      return {
        entries: kvPairs.map(([dictKey, v]) => {
          const rec = v as Record<string, unknown>;
          const hasExplicitId = typeof rec.id === 'string' && rec.id.trim().length > 0;
          return hasExplicitId || !dictKey.trim() ? rec : { ...rec, id: dictKey.trim() };
        }),
        isCollection: true,
      };
    }
    return { entries: [obj], isCollection: false };
  }
  return { entries: [parsed], isCollection: false };
}

const HISTORICAL_RECOVERY_ENVELOPE_RE = /^\[历史会话恢复记录 ([^\]]+)\]: ([\s\S]+)$/;

function tryUnwrapHistoricalRecoveryEnvelope(
  entry: Record<string, unknown>,
  threadId: string,
  fallbackIso: string,
  unwrapDepth: number
): Array<Record<string, unknown>> | null {
  if (unwrapDepth >= 3) return null;
  if (entry.role !== 'assistant' || entry.provenance !== 'local_extractive') return null;
  if (typeof entry.id !== 'string' || !entry.id.startsWith('recovered_')) return null;
  if (typeof entry.content !== 'string') return null;
  const match = entry.content.match(HISTORICAL_RECOVERY_ENVELOPE_RE);
  if (!match || !match[1] || !match[2]) return null;
  const envelopeLabel = match[1].trim();
  const embeddedRaw = match[2].trim();
  if (!embeddedRaw) return null;

  try {
    const embeddedParsed = JSON.parse(embeddedRaw) as unknown;
    const isStructuredEmbedded =
      Array.isArray(embeddedParsed) ||
      isRecoverableCopilotMessageObject(embeddedParsed) ||
      (Boolean(embeddedParsed) &&
        typeof embeddedParsed === 'object' &&
        !Array.isArray(embeddedParsed) &&
        (['messages', 'turns', 'history', 'items', 'entries'].some((k) =>
          Array.isArray((embeddedParsed as Record<string, unknown>)[k])
        ) ||
          (Object.values(embeddedParsed as Record<string, unknown>).length > 0 &&
            Object.values(embeddedParsed as Record<string, unknown>).every((v) =>
              isRecoverableCopilotMessageObject(v)
            )) ||
          extractValidRecordTimestamp(embeddedParsed as Record<string, unknown>, '') !== ''));
    if (!isStructuredEmbedded) {
      return null;
    }
    const outerIso =
      typeof entry.createdAt === 'string' && Number.isFinite(Date.parse(entry.createdAt))
        ? entry.createdAt
        : fallbackIso;
    // Preserve the envelope's unique index/label (`thd#0` -> `thd_0`) so distinct ID-less turns
    // (`[{"role":"user","text":"go on"}, ..., {"role":"user","text":"go on"}]`) never collapse (`P1-15-A`).
    const envelopeSeedId =
      envelopeLabel.replace(/[^A-Za-z0-9_-]+/g, '_') ||
      entry.id.replace(/^recovered_/, '') ||
      threadId;
    return normalizeOrRecoverThreadMessagesRaw(
      embeddedRaw,
      envelopeSeedId,
      outerIso,
      unwrapDepth + 1
    );
  } catch {
    return null;
  }
}

function normalizeOrRecoverThreadMessagesRaw(
  rawJson: string,
  threadId: string,
  updatedAt?: string | null,
  unwrapDepth = 0
): Array<Record<string, unknown>> {
  const effectiveIso =
    updatedAt && Number.isFinite(Date.parse(updatedAt)) ? updatedAt : new Date().toISOString();
  const trimmed = (rawJson ?? '').trim();
  if (!trimmed || trimmed === '[]') {
    return [];
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const { entries, isCollection } = extractRawEntriesFromParsedThreadPayload(parsed);
    const normalized: Array<Record<string, unknown>> = [];
    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx];
      if (isRecoverableCopilotMessageObject(entry)) {
        const unwrapped = tryUnwrapHistoricalRecoveryEnvelope(
          entry,
          threadId,
          effectiveIso,
          unwrapDepth
        );
        if (unwrapped !== null) {
          normalized.push(...unwrapped);
          continue;
        }
        const validCreated = extractValidRecordTimestamp(entry, effectiveIso);
        const validContent =
          typeof entry.content === 'string' ? entry.content : String(entry.text ?? '');
        const validId =
          typeof entry.id === 'string' && entry.id.trim().length > 0
            ? entry.id.trim()
            : isCollection
              ? `mig_${threadId}_${idx}`
              : `mig_${threadId}`;
        normalized.push({
          ...entry,
          id: validId,
          content: validContent,
          createdAt: validCreated,
        });
        continue;
      }
      if (entry !== null && entry !== undefined) {
        const entryIso =
          typeof entry === 'object' && !Array.isArray(entry)
            ? extractValidRecordTimestamp(entry as Record<string, unknown>, effectiveIso)
            : effectiveIso;
        const rawEntryText = typeof entry === 'string' ? entry.trim() : JSON.stringify(entry);
        if (rawEntryText) {
          normalized.push({
            id: isCollection ? `recovered_${threadId}_${idx}` : `recovered_${threadId}`,
            role: 'assistant',
            content: isCollection
              ? `[历史会话恢复记录 ${threadId}#${idx}]: ${rawEntryText}`
              : `[历史会话恢复记录 ${threadId}]: ${rawEntryText}`,
            provenance: 'local_extractive',
            createdAt: entryIso,
          });
        }
      }
    }
    return normalized;
  } catch {
    // Preserve unparseable raw payload as a deterministic recovery envelope below (`P1-15`)
  }
  return [
    {
      id: `recovered_${threadId}`,
      role: 'assistant',
      content: `[历史会话恢复记录 ${threadId}]: ${trimmed}`,
      provenance: 'local_extractive',
      createdAt: effectiveIso,
    },
  ];
}

/**
 * Repairs equal-instant `Assistant -> User` turn inversions produced by the historical v14 `localeCompare` tie-breaker
 * (`P1-15-B`), where equivalent UTC instants formatted with different timezone offsets (e.g. `07:54:12.111Z` vs `15:54:12.111+08:00`)
 * sorted all `Z` assistant replies ahead of `+08:00` user prompts while preserving intra-role relative order.
 *
 * Whole-group classification recovery policy:
 * - Classifies each contiguous equal-instant group `group` AS A WHOLE before modifying its order.
 * - Repairs `group` IFF `group.length === 2 * N` (`N >= 1`), the entire first half consists of `N` non-envelope `assistant` turns,
 *   the entire second half consists of `N` `user` turns, AND every `assistant[k].createdAt` is lexicographically strictly less
 *   than `user[k].createdAt`.
 * - Any ambiguous equal-instant group (`A U U`, `A A U`, `A A A U U`, `A U A`, same-role groups, etc.) is preserved completely
 *   unchanged as a whole without partial suffix reordering.
 */
function repairEqualInstantLocaleCompareInversions(
  sortedMessages: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  if (sortedMessages.length < 2) {
    return sortedMessages;
  }
  const isRecoveryEnvelopeRecord = (msg: Record<string, unknown>): boolean =>
    typeof msg.content === 'string' && msg.content.startsWith('[历史会话恢复记录 ');

  const out: Array<Record<string, unknown>> = [];
  let i = 0;
  while (i < sortedMessages.length) {
    const ti = Date.parse(String(sortedMessages[i]?.createdAt ?? ''));
    if (!Number.isFinite(ti)) {
      out.push(sortedMessages[i]!);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (
      j < sortedMessages.length &&
      Date.parse(String(sortedMessages[j]?.createdAt ?? '')) === ti
    ) {
      j += 1;
    }
    const group = sortedMessages.slice(i, j);
    if (group.length >= 2 && group.length % 2 === 0) {
      const half = group.length / 2;
      const assistants = group.slice(0, half);
      const users = group.slice(half);
      const allFirstHalfAssistants = assistants.every(
        (m) => m.role === 'assistant' && !isRecoveryEnvelopeRecord(m)
      );
      const allSecondHalfUsers = users.every((m) => m.role === 'user');
      const matchesWholeGroupLexicalInversion =
        allFirstHalfAssistants &&
        allSecondHalfUsers &&
        assistants.every(
          (aMsg, idx) =>
            String(aMsg.createdAt ?? '').localeCompare(String(users[idx]!.createdAt ?? '')) < 0
        );
      if (matchesWholeGroupLexicalInversion) {
        for (let k = 0; k < half; k += 1) {
          out.push(users[k]!, assistants[k]!);
        }
        i = j;
        continue;
      }
    }
    out.push(...group);
    i = j;
  }
  return out;
}

export function normalizeOrRecoverThreadMessages(
  rawJson: string,
  threadId: string,
  updatedAt?: string | null,
  options?: { applyEqualInstantTurnRepair?: boolean }
): Array<Record<string, unknown>> {
  const rawList = normalizeOrRecoverThreadMessagesRaw(rawJson, threadId, updatedAt);
  // Apply stable numeric chronological sort after envelope expansion and before deduplication (`P1-15-A`, `P1-15-B`)
  rawList.sort((x, y) => {
    const tx = Date.parse(String(x.createdAt ?? ''));
    const ty = Date.parse(String(y.createdAt ?? ''));
    if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) {
      return tx - ty;
    }
    return 0;
  });
  const shouldRepair = options?.applyEqualInstantTurnRepair ?? true;
  const finalOrdered = shouldRepair
    ? repairEqualInstantLocaleCompareInversions(rawList)
    : rawList;
  return assignConflictFreeMessageIds(finalOrdered);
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
    // Normalize/recover sole legacy thread WITHOUT premature equal-instant turn repair (`applyEqualInstantTurnRepair: false`)
    // so subsequent multi-alias merges onto `survivingItemId` complete pure stable chronological merging first (`P1-15-B`).
    const recoveredSole = normalizeOrRecoverThreadMessages(
      oldThread.messages_json,
      oldThread.id,
      oldThread.updated_at,
      { applyEqualInstantTurnRepair: false }
    );
    const soleUpdatedAt = pickNewestNumericIsoTimestamp([
      oldThread.updated_at,
      ...recoveredSole.map((m) => (typeof m.createdAt === 'string' ? m.createdAt : null)),
    ]);
    const moveRes = db
      .prepare(
        'UPDATE copilot_threads SET context_id = ?, messages_json = ?, updated_at = ? WHERE id = ?'
      )
      .run(survivingItemId, JSON.stringify(recoveredSole), soleUpdatedAt, oldThread.id);
    if (Number(moveRes.changes) !== 1) {
      throw new Error(`Failed to rebind copilot thread ${oldThread.id} onto ${survivingItemId}`);
    }
    return;
  }

  // Preserve original un-suffixed message IDs across BOTH threads before sorting and deduplicating (`P1-15-B`)
  const oldRawMessages = normalizeOrRecoverThreadMessagesRaw(
    oldThread.messages_json,
    oldThread.id,
    oldThread.updated_at
  );
  const newRawMessages = normalizeOrRecoverThreadMessagesRaw(
    newThread.messages_json,
    newThread.id,
    newThread.updated_at
  );

  const combinedChronological = [...oldRawMessages, ...newRawMessages];
  combinedChronological.sort((x, y) => {
    const tx = Date.parse(String(x.createdAt ?? ''));
    const ty = Date.parse(String(y.createdAt ?? ''));
    if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) {
      return tx - ty;
    }
    return 0;
  });

  // Complete ALL duplicate-item alias reconciliations using pure stable chronological merging first;
  // whole-group equal-instant turn recovery runs once on the final surviving conversation in `normalizeExistingCopilotThreadPayloads` (`P1-15-B`).
  const mergedMessages = assignConflictFreeMessageIds(combinedChronological);

  const newestUpdatedAt = pickNewestNumericIsoTimestamp([
    oldThread.updated_at,
    newThread.updated_at,
    ...mergedMessages.map((m) => (typeof m.createdAt === 'string' ? m.createdAt : null)),
  ]);

  // Preserve ALL distinct merged messages during duplicate-item reconciliation without destructive truncation (`P1-15`),
  // and verify the surviving row update succeeded before removing the obsolete thread row.
  const updateRes = db
    .prepare('UPDATE copilot_threads SET messages_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(mergedMessages), newestUpdatedAt, newThread.id);
  if (Number(updateRes.changes) !== 1) {
    throw new Error(
      `Refusing to delete legacy copilot thread ${oldThread.id}: surviving thread ${newThread.id} update affected ${String(
        updateRes.changes
      )} rows`
    );
  }
  db.prepare('DELETE FROM copilot_threads WHERE id = ?').run(oldThread.id);
}

interface ReconcilableItemRow {
  id: string;
  source_id: string | null;
  source_subscribed: number | null;
  venue: string | null;
  title: string;
  author: string | null;
  url: string;
  media_url: string | null;
  pdf_url: string | null;
  local_pdf_path: string | null;
  thumbnail_url: string | null;
  duration_sec: number | null;
  summary_text: string;
  content_md: string;
  fulltext_status: string;
  pages_json: string;
  transcript_kind: string;
  transcript_json: string;
  tags_json: string;
  metrics_json: string;
  discovery_json: string | null;
  ai_digest_md: string | null;
  ai_provenance: string;
  ai_model_id: string | null;
  ai_grounding_json: string | null;
  is_read: number;
  is_starred: number;
}

function loadReconcilableItemRow(db: DatabaseSync, itemId: string): ReconcilableItemRow | undefined {
  return db
    .prepare(
      `SELECT
         i.id,
         i.source_id,
         s.subscribed AS source_subscribed,
         i.venue,
         i.title,
         i.author,
         i.url,
         i.media_url,
         i.pdf_url,
         i.local_pdf_path,
         i.thumbnail_url,
         i.duration_sec,
         i.summary_text,
         i.content_md,
         i.fulltext_status,
         i.pages_json,
         i.transcript_kind,
         i.transcript_json,
         i.tags_json,
         i.metrics_json,
         i.discovery_json,
         i.ai_digest_md,
         i.ai_provenance,
         i.ai_model_id,
         i.ai_grounding_json,
         i.is_read,
         i.is_starred
       FROM items i
       LEFT JOIN sources s ON s.id = i.source_id
       WHERE i.id = ?`
    )
    .get(itemId) as ReconcilableItemRow | undefined;
}

function mergeDuplicateItemRowsNonDestructively(
  db: DatabaseSync,
  survivingItemId: string,
  obsoleteItemId: string,
  options: { keepOriginalDigest?: boolean } = {}
): void {
  const can = loadReconcilableItemRow(db, survivingItemId);
  const leg = loadReconcilableItemRow(db, obsoleteItemId);
  if (!can || !leg || can.id === leg.id) {
    return;
  }

  const pickNonEmpty = (primary: string | null, fallback: string | null): string | null => {
    if (primary && primary.trim().length > 0) return primary;
    if (fallback && fallback.trim().length > 0) return fallback;
    return primary ?? fallback ?? null;
  };
  const rankFulltext = (status: string): number => {
    if (status === 'pdf_extracted') return 3;
    if (status === 'markdown_full') return 2;
    return 1;
  };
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
  const hasNonEmptyArrayJson = (rawJson: string): boolean => {
    const trimmed = (rawJson ?? '').trim();
    if (!trimmed || trimmed === '[]') return false;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  };
  const mergeTagsJson = (primaryRaw: string, secondaryRaw: string): string => {
    const parseArr = (raw: string): string[] => {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          return parsed
            .filter((x): x is string => typeof x === 'string')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        }
      } catch {
        // ignore invalid tags_json
      }
      return [];
    };
    const union = [...new Set([...parseArr(primaryRaw), ...parseArr(secondaryRaw)])];
    return JSON.stringify(union);
  };
  const mergeMetricsJson = (primaryRaw: string, secondaryRaw: string): string => {
    const parseObj = (raw: string): Record<string, unknown> => {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore invalid metrics_json
      }
      return {};
    };
    const merged: Record<string, unknown> = { ...parseObj(secondaryRaw) };
    for (const [k, v] of Object.entries(parseObj(primaryRaw))) {
      if (v !== undefined && v !== null && v !== '') {
        merged[k] = v;
      }
    }
    return JSON.stringify(merged);
  };

  let mergedSourceId: string | null = can.source_id ?? leg.source_id ?? null;
  if (can.source_id && leg.source_id) {
    const canSub = can.source_subscribed ?? 0;
    const legSub = leg.source_subscribed ?? 0;
    mergedSourceId = legSub > canSub ? leg.source_id : can.source_id;
  }

  const mergedVenue = pickNonEmpty(can.venue, leg.venue);
  const mergedTitle = pickNonEmpty(can.title, leg.title) ?? can.title;
  const mergedAuthor = pickNonEmpty(can.author, leg.author);
  const mergedUrl = pickNonEmpty(can.url, leg.url) ?? can.url;
  const mergedMediaUrl = pickNonEmpty(can.media_url, leg.media_url);
  const mergedPdfUrl = pickNonEmpty(can.pdf_url, leg.pdf_url);
  const mergedLocalPdfPath = pickNonEmpty(can.local_pdf_path, leg.local_pdf_path);
  const mergedThumbUrl = pickNonEmpty(can.thumbnail_url, leg.thumbnail_url);
  const mergedDuration = can.duration_sec ?? leg.duration_sec ?? null;
  const mergedSummary =
    can.summary_text.trim().length >= leg.summary_text.trim().length &&
    can.summary_text.trim().length > 0
      ? can.summary_text
      : leg.summary_text.trim().length > 0
        ? leg.summary_text
        : can.summary_text;
  const mergedContentMd =
    can.content_md.trim().length >= leg.content_md.trim().length &&
    can.content_md.trim().length > 0
      ? can.content_md
      : leg.content_md.trim().length > 0
        ? leg.content_md
        : can.content_md;
  const mergedFulltextStatus =
    rankFulltext(leg.fulltext_status) > rankFulltext(can.fulltext_status)
      ? leg.fulltext_status
      : can.fulltext_status;
  const mergedPagesJson = hasNonEmptyArrayJson(can.pages_json)
    ? can.pages_json
    : hasNonEmptyArrayJson(leg.pages_json)
      ? leg.pages_json
      : '[]';

  const useLegTranscript =
    rankTranscript(leg.transcript_kind, leg.transcript_json) >
    rankTranscript(can.transcript_kind, can.transcript_json);
  const mergedTranscriptKind = useLegTranscript ? leg.transcript_kind : can.transcript_kind;
  const mergedTranscriptJson = useLegTranscript ? leg.transcript_json : can.transcript_json;

  const mergedTagsJson = mergeTagsJson(can.tags_json, leg.tags_json);
  const mergedMetricsJson = mergeMetricsJson(can.metrics_json, leg.metrics_json);
  const mergedDiscoveryJson = pickNonEmpty(can.discovery_json, leg.discovery_json);

  const mergedRead = Math.max(leg.is_read, can.is_read);
  const mergedStar = Math.max(leg.is_starred, can.is_starred);

  const canProvRank = rankProvenance(can.ai_provenance, can.ai_digest_md);
  const legProvRank =
    options.keepOriginalDigest && can.ai_digest_md?.trim() && can.ai_digest_md !== leg.ai_digest_md
      ? 0
      : rankProvenance(leg.ai_provenance, leg.ai_digest_md);
  const scoreDigestMetaCompleteness = (row: ReconcilableItemRow): number =>
    (row.ai_grounding_json && row.ai_grounding_json.trim().length > 0 ? 2 : 0) +
    (row.ai_model_id && row.ai_model_id.trim().length > 0 ? 1 : 0);

  let mergedDigest: string | null;
  let mergedProv: string;
  let mergedModel: string | null;
  let mergedGrounding: string | null;

  if (legProvRank > canProvRank) {
    mergedDigest = leg.ai_digest_md;
    mergedProv = leg.ai_provenance;
    mergedModel = leg.ai_model_id;
    mergedGrounding = leg.ai_grounding_json;
  } else if (canProvRank > legProvRank) {
    mergedDigest = can.ai_digest_md;
    mergedProv = can.ai_provenance;
    mergedModel = can.ai_model_id;
    mergedGrounding = can.ai_grounding_json;
  } else if (canProvRank > 0) {
    // Equal non-empty provenance (`P1-15` D): if digest text matches, merge complementary `ai_model_id` & `ai_grounding_json`;
    // if digest text differs, select the bundle with more complete provenance metadata so digest + grounding remain coherent.
    const sameDigestText =
      (can.ai_digest_md ?? '').trim() === (leg.ai_digest_md ?? '').trim();
    if (sameDigestText) {
      mergedDigest = can.ai_digest_md;
      mergedProv = can.ai_provenance;
      mergedModel = pickNonEmpty(can.ai_model_id, leg.ai_model_id);
      mergedGrounding = pickNonEmpty(can.ai_grounding_json, leg.ai_grounding_json);
    } else if (scoreDigestMetaCompleteness(leg) > scoreDigestMetaCompleteness(can)) {
      mergedDigest = leg.ai_digest_md;
      mergedProv = leg.ai_provenance;
      mergedModel = leg.ai_model_id;
      mergedGrounding = leg.ai_grounding_json;
    } else {
      // Distinct digest texts (`P1-15-B`): keep `(digest, provenance, model, grounding)` strictly
      // together as one coherent atomic bundle — NEVER borrow the other row's `ai_model_id`!
      mergedDigest = can.ai_digest_md;
      mergedProv = can.ai_provenance;
      mergedModel = can.ai_model_id;
      mergedGrounding = can.ai_grounding_json;
    }
  } else {
    mergedDigest = can.ai_digest_md ?? leg.ai_digest_md ?? null;
    mergedProv = can.ai_provenance;
    mergedModel = pickNonEmpty(can.ai_model_id, leg.ai_model_id);
    mergedGrounding = pickNonEmpty(can.ai_grounding_json, leg.ai_grounding_json);
  }

  const updRes = db
    .prepare(
      `UPDATE items
       SET source_id = ?,
           venue = ?,
           title = ?,
           author = ?,
           url = ?,
           media_url = ?,
           pdf_url = ?,
           local_pdf_path = ?,
           thumbnail_url = ?,
           duration_sec = ?,
           summary_text = ?,
           content_md = ?,
           fulltext_status = ?,
           pages_json = ?,
           transcript_kind = ?,
           transcript_json = ?,
           tags_json = ?,
           metrics_json = ?,
           discovery_json = ?,
           is_read = ?,
           is_starred = ?,
           ai_digest_md = ?,
           ai_provenance = ?,
           ai_model_id = ?,
           ai_grounding_json = ?
       WHERE id = ?`
    )
    .run(
      mergedSourceId,
      mergedVenue,
      mergedTitle,
      mergedAuthor,
      mergedUrl,
      mergedMediaUrl,
      mergedPdfUrl,
      mergedLocalPdfPath,
      mergedThumbUrl,
      mergedDuration,
      mergedSummary,
      mergedContentMd,
      mergedFulltextStatus,
      mergedPagesJson,
      mergedTranscriptKind,
      mergedTranscriptJson,
      mergedTagsJson,
      mergedMetricsJson,
      mergedDiscoveryJson,
      mergedRead,
      mergedStar,
      mergedDigest,
      mergedProv,
      mergedModel,
      mergedGrounding,
      can.id
    );
  if (Number(updRes.changes) !== 1) {
    throw new Error(`Failed to update surviving reconciled item ${can.id}`);
  }

  mergeCopilotThreadsOnDuplicateItem(db, can.id, leg.id);
  db.prepare('DELETE FROM items WHERE id = ?').run(leg.id);
}

export function mergeBilibiliItems(db: DatabaseSync, original: string, duplicate: string) {
  const rows = db
    .prepare('SELECT id, canonical_external_id, url FROM items WHERE id IN (?, ?)')
    .all(original, duplicate);
  if (rows.length !== 2) return;
  const [a, b] = rows.map((row) => establishedBilibiliAid(db, row));
  if (a && b && a !== b) return;

  // The generic merger preserves reading flags, digest provenance and Copilot
  // history. Move the newer many-to-many memberships before cascading deletes.
  db.prepare(
    `INSERT OR IGNORE INTO item_sources
    SELECT ?, source_id FROM item_sources WHERE item_id=?`
  ).run(original, duplicate);
  db.prepare('UPDATE bilibili_aliases SET item_id=? WHERE item_id=?').run(original, duplicate);
  db.prepare(
    "UPDATE OR IGNORE syntheses SET scope_id=? WHERE scope_kind='item' AND scope_id=?"
  ).run(original, duplicate);
  db.prepare("DELETE FROM syntheses WHERE scope_kind='item' AND scope_id=?").run(duplicate);
  mergeDuplicateItemRowsNonDestructively(db, original, duplicate, { keepOriginalDigest: true });
}

function reconcileLegacySourcesAndItems(
  db: DatabaseSync,
  options: { pruneOrphanedItemThreads?: boolean } = {}
): void {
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
      mergeDuplicateItemRowsNonDestructively(db, duplicate.id, row.id);
    } else if (!duplicate) {
      db.prepare('UPDATE items SET canonical_external_id = ? WHERE id = ?').run(
        nextExtId,
        row.id
      );
    }
  }

  // 4. Clean up orphaned item-scoped Copilot threads ONLY when replaying early v2–v5 migrations (`UPDATE OR IGNORE`)
  if (options.pruneOrphanedItemThreads === true) {
    db.prepare(
      "DELETE FROM copilot_threads WHERE context_kind = 'item' AND context_id NOT IN (SELECT id FROM items)"
    ).run();
  }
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
      `SELECT leg.id AS leg_id, can.id AS can_id
       FROM items leg
       JOIN items can
         ON can.platform = 'podcast'
        AND can.canonical_external_id = leg.canonical_external_id
       WHERE leg.platform = 'podcast_rss'`
    )
    .all() as Array<{ leg_id: string; can_id: string }>;

  if (collidingPodcastItems.length > 0) {
    // Ensure external-content FTS5 index is synchronized before firing `AFTER DELETE ON items` trigger (`P1-15`)
    db.exec("INSERT INTO items_fts(items_fts) VALUES ('rebuild');");
  }

  for (const col of collidingPodcastItems) {
    mergeDuplicateItemRowsNonDestructively(db, col.can_id, col.leg_id);
  }

  db.prepare("UPDATE items SET platform = 'podcast' WHERE platform = 'podcast_rss'").run();
}

function ensureAllAdditiveColumnsExist(db: DatabaseSync): void {
  const tableExists = (name: string): boolean =>
    Boolean(
      db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name)
    );
  if (tableExists('items')) {
    ensureColumnExists(db, 'items', 'ai_model_id', 'TEXT');
    ensureColumnExists(db, 'items', 'ai_grounding_json', 'TEXT');
  }
  if (tableExists('messages')) {
    ensureColumnExists(db, 'messages', 'ai_model_id', 'TEXT');
  }
  if (tableExists('copilot_threads')) {
    ensureColumnExists(
      db,
      'copilot_threads',
      'model_id',
      "TEXT NOT NULL DEFAULT 'deepseek-flash'"
    );
  }
}

function normalizeExistingCopilotThreadPayloads(db: DatabaseSync): void {
  const threads = db
    .prepare('SELECT id, messages_json, updated_at FROM copilot_threads')
    .all() as Array<{ id: string; messages_json: string; updated_at: string }>;
  for (const th of threads) {
    const normalized = normalizeOrRecoverThreadMessages(th.messages_json, th.id, th.updated_at);
    const nextJson = JSON.stringify(normalized);
    if (nextJson !== th.messages_json) {
      db.prepare('UPDATE copilot_threads SET messages_json = ? WHERE id = ?').run(nextJson, th.id);
    }
  }
}

function applyMigrationV5(db: DatabaseSync): void {
  ensureAllAdditiveColumnsExist(db);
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
  // Ensure additive v5+ columns exist BEFORE any v2–v4 reconciliation queries `items` or `copilot_threads` (`P1-15` A)
  ensureAllAdditiveColumnsExist(db);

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
        reconcileLegacySourcesAndItems(db, { pruneOrphanedItemThreads: true });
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
      reconcileLegacySourcesAndItems(db, { pruneOrphanedItemThreads: true });
      db.prepare('INSERT INTO schema_migrations(version) VALUES (5)').run();
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  for (const migVersion of [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
    const applied = db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(migVersion) as { version: number } | undefined;
    if (!applied) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        reconcileLegacySourcesAndItems(db, { pruneOrphanedItemThreads: false });
        reconcilePodcastRssSources(db);
        normalizeExistingCopilotThreadPayloads(db);
        db.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(migVersion);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    }
  }

  for (const [version, migrate] of phaseOneMigrations) {
    if (db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      migrate(db);
      db.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(version);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function seedHubMemberships(db: DatabaseSync): void {
  db.exec(`
    INSERT OR IGNORE INTO hub_sources(hub_id,source_id)
    SELECT h.id, s.id FROM interest_hubs h JOIN sources s ON
      (h.id='research' AND (s.kind='paper' OR s.title LIKE '%Two Minute Papers%'))
      OR (h.id='frontier' AND (s.kind='newsletter' OR s.platform='github' OR s.title LIKE '%Fireship%'));
  `);
}

const phaseOneMigrations: Array<[number, (db: DatabaseSync) => void]> = [
  [
    19,
    (db) => {
      ensureColumnExists(db, 'sources', 'connector_id', "TEXT NOT NULL DEFAULT 'auto'");
      ensureColumnExists(
        db,
        'sources',
        'mute_from_all',
        'INTEGER NOT NULL DEFAULT 0 CHECK(mute_from_all IN (0,1))'
      );
      ensureColumnExists(db, 'sources', 'config_json', "TEXT NOT NULL DEFAULT '{}'");
      ensureColumnExists(
        db,
        'items',
        'medium',
        "TEXT NOT NULL DEFAULT 'article' CHECK(medium IN ('article','paper','audio','video','document'))"
      );
      ensureColumnExists(db, 'items', 'pages_count', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumnExists(db, 'items', 'revision', 'INTEGER NOT NULL DEFAULT 1');
      db.exec(`
      UPDATE sources SET connector_id = CASE WHEN platform IN ('youtube','bilibili','usenix','arxiv','github')
        THEN platform WHEN kind='podcast' THEN 'podcast' ELSE 'universal' END WHERE connector_id='auto';
      UPDATE items SET medium = CASE WHEN partition='paper' OR platform IN ('arxiv','usenix') THEN 'paper'
        WHEN partition='podcast' THEN 'audio' WHEN partition='video' OR platform IN ('youtube','bilibili') THEN 'video'
        WHEN pdf_url IS NOT NULL THEN 'document' ELSE 'article' END,
        pages_count=CASE WHEN json_valid(pages_json) THEN json_array_length(pages_json) ELSE 0 END;
      CREATE TABLE IF NOT EXISTS interest_hubs(
        id TEXT PRIMARY KEY, title TEXT NOT NULL, title_en TEXT, description TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS hub_sources(
        hub_id TEXT REFERENCES interest_hubs ON DELETE CASCADE,
        source_id TEXT REFERENCES sources ON DELETE CASCADE,
        PRIMARY KEY(hub_id,source_id));
      CREATE TABLE IF NOT EXISTS item_sources(
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources ON DELETE CASCADE, PRIMARY KEY(item_id,source_id));
      INSERT OR IGNORE INTO item_sources SELECT id,source_id FROM items WHERE source_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_item_sources_source ON item_sources(source_id,item_id);
      CREATE INDEX IF NOT EXISTS idx_items_medium_pub ON items(medium,published_at DESC,id);
      CREATE INDEX IF NOT EXISTS idx_items_pub ON items(published_at DESC,id);
      CREATE INDEX IF NOT EXISTS idx_items_venue ON items(venue COLLATE NOCASE,published_at DESC);
      CREATE VIEW IF NOT EXISTS subscribed_items AS
        SELECT m.item_id,s.id AS source_id,s.title,s.mute_from_all
        FROM item_sources m JOIN sources s ON s.id=m.source_id WHERE s.subscribed=1;
      CREATE TRIGGER IF NOT EXISTS item_membership_insert AFTER INSERT ON items BEGIN
        INSERT OR IGNORE INTO item_sources SELECT NEW.id,NEW.source_id WHERE NEW.source_id IS NOT NULL;
        UPDATE items SET pages_count=CASE WHEN json_valid(NEW.pages_json) THEN json_array_length(NEW.pages_json) ELSE 0 END
          WHERE id=NEW.id AND NEW.pages_json!='[]';
      END;
      CREATE TRIGGER IF NOT EXISTS item_membership_update AFTER UPDATE OF source_id ON items
      WHEN NEW.source_id IS NOT NULL BEGIN
        INSERT INTO item_sources VALUES (NEW.id,NEW.source_id) ON CONFLICT DO NOTHING;
      END;
      CREATE TRIGGER IF NOT EXISTS update_page_count AFTER UPDATE OF pages_json ON items
      WHEN NEW.pages_json IS NOT OLD.pages_json BEGIN
        UPDATE items SET pages_count=CASE WHEN json_valid(NEW.pages_json) THEN json_array_length(NEW.pages_json) ELSE 0 END
          WHERE id=NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS item_revision AFTER UPDATE ON items
      WHEN NEW.title IS NOT OLD.title OR NEW.author IS NOT OLD.author OR NEW.summary_text IS NOT OLD.summary_text
        OR NEW.content_md IS NOT OLD.content_md OR NEW.pages_json IS NOT OLD.pages_json
        OR NEW.transcript_json IS NOT OLD.transcript_json OR NEW.url IS NOT OLD.url
        OR NEW.medium IS NOT OLD.medium OR NEW.published_at IS NOT OLD.published_at
      BEGIN UPDATE items SET revision=OLD.revision+1 WHERE id=NEW.id; END;
      CREATE TABLE IF NOT EXISTS bridge_sources(
        id TEXT PRIMARY KEY, platform TEXT NOT NULL, thread_name TEXT NOT NULL, UNIQUE(platform,thread_name));
      CREATE TABLE IF NOT EXISTS hub_bridge_sources(
        hub_id TEXT REFERENCES interest_hubs ON DELETE CASCADE,
        bridge_source_id TEXT REFERENCES bridge_sources ON DELETE CASCADE,
        PRIMARY KEY(hub_id,bridge_source_id));
    `);
      ensureColumnExists(
        db,
        'messages',
        'bridge_source_id',
        'TEXT REFERENCES bridge_sources(id) ON DELETE SET NULL'
      );
      db.exec(`
      INSERT OR IGNORE INTO bridge_sources SELECT platform||':'||thread_name,platform,thread_name FROM messages;
      UPDATE messages SET bridge_source_id=platform||':'||thread_name WHERE bridge_source_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_bridge ON messages(bridge_source_id,received_at DESC);
      CREATE TRIGGER IF NOT EXISTS message_membership AFTER INSERT ON messages WHEN NEW.bridge_source_id IS NULL BEGIN
        INSERT OR IGNORE INTO bridge_sources VALUES (NEW.platform||':'||NEW.thread_name,NEW.platform,NEW.thread_name);
        UPDATE messages SET bridge_source_id=NEW.platform||':'||NEW.thread_name WHERE id=NEW.id;
      END;
      INSERT OR IGNORE INTO interest_hubs(id,title,title_en,position) VALUES
        ('research','系统与 AI 科研','Systems & AI Research',0),
        ('frontier','开发者与开源前沿','Developer & Open-Source Frontier',1);
    `);
      seedHubMemberships(db);
    },
  ],
  [
    20,
    (db) =>
      db.exec(`
    CREATE TABLE IF NOT EXISTS syntheses(
      scope_kind TEXT NOT NULL, scope_id TEXT NOT NULL, kind TEXT NOT NULL, locale TEXT NOT NULL,
      input_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(scope_kind,scope_id,kind,locale,input_hash));
    CREATE TABLE IF NOT EXISTS briefings(
      id TEXT PRIMARY KEY, hub_id TEXT NOT NULL, period TEXT NOT NULL CHECK(period IN ('daily','weekly')),
      locale TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_briefings_hub ON briefings(hub_id,created_at DESC);
    CREATE TRIGGER IF NOT EXISTS immutable_briefings BEFORE UPDATE ON briefings
      BEGIN SELECT RAISE(ABORT,'Briefing history is immutable'); END;
    -- copilot_threads.context_kind already accepts hub, venue and selection.
  `),
  ],
  [
    21,
    (db) =>
      db.exec(`
    CREATE TABLE IF NOT EXISTS plugins(
      id TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, builtin INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS themes(
      id TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, plugin_id TEXT REFERENCES plugins(id) ON DELETE CASCADE);
  `),
  ],
  [
    22,
    (db) => {
      ensureColumnExists(db, 'messages', 'ai_locale', 'TEXT');
      db.exec(`
        UPDATE sources SET title='影视飓风 · MediaStorm'
          WHERE platform='bilibili' AND title='影视飓风 · MediaStorm (B站大会员原画测试源)';
        DELETE FROM briefings WHERE hub_id NOT IN (SELECT id FROM interest_hubs);
      `);
    },
  ],
  [
    23,
    (db) => {
      // v19 made display names unique. Snapshot memberships before replacing
      // the parent table (ON DELETE SET NULL / CASCADE), inside the migration.
      db.exec(`
        DROP TRIGGER IF EXISTS message_membership;
        CREATE TEMP TABLE old_threads AS
          SELECT id, bridge_source_id FROM messages;
        CREATE TEMP TABLE old_hubs AS SELECT * FROM hub_bridge_sources;
        CREATE INDEX old_hubs_source ON old_hubs(bridge_source_id);
        DROP TABLE bridge_sources;
        CREATE TABLE bridge_sources(
          id TEXT PRIMARY KEY, platform TEXT NOT NULL, thread_name TEXT NOT NULL);
      `);
      const create = db.prepare(`INSERT INTO bridge_sources VALUES (?,?,?)
        ON CONFLICT(id) DO UPDATE SET thread_name=excluded.thread_name`);
      const assign = db.prepare('UPDATE messages SET bridge_source_id=? WHERE id=?');
      const link = db.prepare(`INSERT OR IGNORE INTO hub_bridge_sources
        SELECT hub_id, ? FROM old_hubs WHERE bridge_source_id=?`);
      const rows = db.prepare(`SELECT m.id, m.platform, m.bridge_type, m.thread_name,
        m.sender_name, m.meta_json, o.bridge_source_id FROM old_threads o
        JOIN messages m ON m.id=o.id ORDER BY m.received_at, m.rowid`);
      for (const row of rows.iterate()) {
        const platform = row.platform as MessagePlatform;
        const threadName = String(row.thread_name);
        const old = row.bridge_source_id;
        let meta = {};
        try {
          meta = JSON.parse(String(row.meta_json));
        } catch {
          /* legacy metadata */
        }
        const key = threadKey({
          id: String(row.id),
          platform,
          threadName,
          meta,
          bridgeType: String(row.bridge_type),
          senderName: String(row.sender_name),
          bridgeSourceId: old && old !== platform + ':' + threadName ? String(old) : null,
        });
        create.run(key, platform, threadName);
        assign.run(key, row.id);
        link.run(key, old);
      }
      db.exec('DROP TABLE old_threads; DROP TABLE old_hubs;');
    },
  ],
  [
    24,
    (db) => {
      indexBilibiliHistory(db, mergeBilibiliItems);
      // v23 did not include an endpoint or the alternate account field in
      // WhatsApp thread keys. Never backfill either from today's settings.
      rekeyWhatsAppThreads(db, false);
    },
  ],
  // v24 could persist contradictory messages under one of the two verified chats.
  [25, (db) => rekeyWhatsAppThreads(db, true)],
];

function rekeyWhatsAppThreads(db: DatabaseSync, conflictsOnly: boolean) {
  const filter = conflictsOnly
    ? `meta_json LIKE '%"chatId"%' AND meta_json LIKE '%"remoteJid"%'`
    : `bridge_type IN ('whatsmeow_sidecar','whatsapp_sidecar')
       AND (meta_json LIKE '%"sidecarEndpoint"%' OR meta_json LIKE '%"whatsappAccount"%')`;
  const rows = db.prepare(`SELECT id, thread_name, sender_name, bridge_type,
    bridge_source_id, meta_json FROM messages WHERE platform='whatsapp'
    AND ${filter} ORDER BY received_at, rowid`);
  const create = db.prepare(`INSERT INTO bridge_sources VALUES (?,'whatsapp',?)
    ON CONFLICT(id) DO UPDATE SET thread_name=excluded.thread_name`);
  const assign = db.prepare('UPDATE messages SET bridge_source_id=? WHERE id=?');
  const link = db.prepare(`INSERT OR IGNORE INTO hub_bridge_sources
    SELECT hub_id, ? FROM hub_bridge_sources WHERE bridge_source_id=?`);
  const oldKeys = new Set<string>();
  for (const row of rows.all()) {
    let meta;
    try {
      meta = JSON.parse(String(row.meta_json));
    } catch {
      continue;
    }
    const message = {
      id: String(row.id),
      platform: 'whatsapp' as const,
      threadName: String(row.thread_name),
      senderName: String(row.sender_name),
      bridgeType: String(row.bridge_type),
      bridgeSourceId: row.bridge_source_id ? String(row.bridge_source_id) : null,
      meta,
    };
    if (conflictsOnly && !hasWhatsAppChatConflict(message)) continue;
    const key = threadKey(message);
    if (key === row.bridge_source_id) continue;
    create.run(key, row.thread_name);
    assign.run(key, row.id);
    link.run(key, row.bridge_source_id);
    if (row.bridge_source_id) oldKeys.add(String(row.bridge_source_id));
  }
  const removeEmpty = db.prepare(`DELETE FROM bridge_sources WHERE id=?
    AND NOT EXISTS (SELECT 1 FROM messages WHERE bridge_source_id=bridge_sources.id)`);
  for (const old of oldKeys) removeEmpty.run(old);
}
