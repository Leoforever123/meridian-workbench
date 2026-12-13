import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AiProvenance,
  type CopilotMessage,
  type DiscoveryMeta,
  type DiscoverySettings,
  DiscoverySettingsSchema,
  type FeedItem,
  type FulltextStatus,
  type ItemPartition,
  type MessagePlatform,
  type MessageRecord,
  type PaperPage,
  type PartitionId,
  type SourceKind,
  type SourceRecord,
  type TranscriptKind,
  type TranscriptSegment,
  type WorkbenchSettings,
  WorkbenchSettingsSchema,
} from '../shared/types.js';
import { initializeDatabaseSchema, verifyRuntimeAndSqliteCapabilities } from './schema.js';

export const DEFAULT_DISCOVERY_SETTINGS: DiscoverySettings = {
  mode: 'topic_guided',
  topics: ['eBPF & Kernel Scheduling', 'RDMA & Datacenter Networking', 'LLM Inference Systems'],
  depthSlider: 45,
  recencySlider: 30,
  noveltySlider: 25,
  runDshFilter: true,
};

export const DEFAULT_WORKBENCH_SETTINGS: WorkbenchSettings = {
  theme: 'dark',
  dshProvider: 'deepseek-account',
  dshModel: 'deepseek-flash',
  imCloudAiConsent: false,
  whatsappSidecarEnabled: false,
  whatsappSidecarUrl: 'ws://127.0.0.1:29341/events',
  telegramPublicChannels: ['durov', 'telegram'],
};

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function deterministicId(prefix: string, ...parts: string[]): string {
  const hash = crypto
    .createHash('sha256')
    .update(parts.join('::'))
    .digest('hex')
    .slice(0, 20);
  return `${prefix}_${hash}`;
}

/** Escape user text into a safe FTS5 prefix phrase query so special punctuation never throws SQLite syntax errors */
export function buildSafeFts5Query(rawQuery: string): string {
  const tokens = rawQuery
    .replace(/["'*()^:-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"*`).join(' AND ');
}

export interface UpsertSourceInput {
  kind: SourceKind;
  platform: string;
  canonicalHandle: string;
  title: string;
  feedUrl?: string | null;
  siteUrl: string;
  avatarUrl?: string | null;
  subscribed?: boolean;
  enabled?: boolean;
  meta?: Record<string, unknown>;
}

export interface UpsertItemInput {
  sourceId: string | null;
  platform: string;
  canonicalExternalId: string;
  partition: ItemPartition;
  venue?: string | null;
  title: string;
  author?: string | null;
  url: string;
  mediaUrl?: string | null;
  pdfUrl?: string | null;
  localPdfPath?: string | null;
  thumbnailUrl?: string | null;
  publishedAt: string;
  durationSec?: number | null;
  summaryText?: string;
  contentMd?: string;
  fulltextStatus?: FulltextStatus;
  pages?: PaperPage[];
  transcriptKind?: TranscriptKind;
  transcript?: TranscriptSegment[];
  tags?: string[];
  metrics?: Record<string, number | string>;
  discovery?: DiscoveryMeta | null;
}

export class MeridianDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly dataDir: string;

  constructor(dataDir: string, filename = 'meridian.sqlite') {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'pdfs'), { recursive: true });
    this.dbPath = filename === ':memory:' ? ':memory:' : path.join(this.dataDir, filename);

    verifyRuntimeAndSqliteCapabilities(this.dbPath === ':memory:' ? ':memory:' : this.dbPath);
    this.db = new DatabaseSync(this.dbPath);
    initializeDatabaseSchema(this.db);
    this.pruneOldCopilotThreads(30);
  }

  close(): void {
    this.db.close();
  }

  upsertSource(input: UpsertSourceInput): { record: SourceRecord; created: boolean } {
    const id = deterministicId('src', input.platform.toLowerCase(), input.canonicalHandle);
    const existing = this.db
      .prepare('SELECT id, subscribed FROM sources WHERE platform = ? AND canonical_handle = ?')
      .get(input.platform, input.canonicalHandle) as { id: string; subscribed: number } | undefined;

    const subscribedInt = input.subscribed === undefined ? (existing ? existing.subscribed : 1) : input.subscribed ? 1 : 0;
    const enabledInt = input.enabled === false ? 0 : 1;

    this.db
      .prepare(
        `INSERT INTO sources (
          id, kind, platform, canonical_handle, title, feed_url, site_url, avatar_url,
          subscribed, enabled, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, canonical_handle) DO UPDATE SET
          kind = excluded.kind,
          title = excluded.title,
          feed_url = COALESCE(excluded.feed_url, sources.feed_url),
          site_url = excluded.site_url,
          avatar_url = COALESCE(excluded.avatar_url, sources.avatar_url),
          subscribed = excluded.subscribed,
          enabled = excluded.enabled,
          meta_json = excluded.meta_json`
      )
      .run(
        existing?.id ?? id,
        input.kind,
        input.platform,
        input.canonicalHandle,
        input.title,
        input.feedUrl ?? null,
        input.siteUrl,
        input.avatarUrl ?? null,
        subscribedInt,
        enabledInt,
        JSON.stringify(input.meta ?? {})
      );

    const row = this.db
      .prepare('SELECT * FROM sources WHERE platform = ? AND canonical_handle = ?')
      .get(input.platform, input.canonicalHandle) as Record<string, unknown>;
    return { record: this.mapSourceRow(row), created: !existing };
  }

  /** Soft-unsubscribe: preserves all existing items, starred items, notes, and AI digests! */
  unsubscribeSource(sourceId: string): void {
    this.db
      .prepare('UPDATE sources SET subscribed = 0, enabled = 0 WHERE id = ?')
      .run(sourceId);
  }

  markSourceSynced(sourceId: string, errorMessage: string | null = null): void {
    this.db
      .prepare(
        'UPDATE sources SET last_synced_at = ?, last_error = ? WHERE id = ?'
      )
      .run(new Date().toISOString(), errorMessage, sourceId);
  }

  listSources(includeUnsubscribed = false): SourceRecord[] {
    const sql = includeUnsubscribed
      ? 'SELECT * FROM sources ORDER BY kind ASC, title ASC'
      : 'SELECT * FROM sources WHERE subscribed = 1 ORDER BY kind ASC, title ASC';
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSourceRow(r));
  }

  upsertItem(input: UpsertItemInput): FeedItem {
    const id = deterministicId('itm', input.platform.toLowerCase(), input.canonicalExternalId);
    const existing = this.db
      .prepare('SELECT id FROM items WHERE platform = ? AND canonical_external_id = ?')
      .get(input.platform, input.canonicalExternalId) as { id: string } | undefined;

    const targetId = existing?.id ?? id;
    const summary = input.summaryText ?? '';
    const contentMd = input.contentMd ?? '';
    const fulltextStatus: FulltextStatus =
      input.fulltextStatus ??
      (input.pages && input.pages.length > 0
        ? 'pdf_extracted'
        : contentMd.trim().length > 200
          ? 'markdown_full'
          : 'abstract_only');

    this.db
      .prepare(
        `INSERT INTO items (
          id, source_id, platform, canonical_external_id, partition, venue, title, author,
          url, media_url, pdf_url, local_pdf_path, thumbnail_url, published_at, duration_sec,
          summary_text, content_md, fulltext_status, pages_json, transcript_kind, transcript_json,
          tags_json, metrics_json, discovery_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, canonical_external_id) DO UPDATE SET
          source_id = COALESCE(excluded.source_id, items.source_id),
          partition = excluded.partition,
          venue = COALESCE(excluded.venue, items.venue),
          title = excluded.title,
          author = COALESCE(excluded.author, items.author),
          url = excluded.url,
          media_url = COALESCE(excluded.media_url, items.media_url),
          pdf_url = COALESCE(excluded.pdf_url, items.pdf_url),
          local_pdf_path = COALESCE(excluded.local_pdf_path, items.local_pdf_path),
          thumbnail_url = COALESCE(excluded.thumbnail_url, items.thumbnail_url),
          published_at = excluded.published_at,
          duration_sec = COALESCE(excluded.duration_sec, items.duration_sec),
          summary_text = CASE WHEN length(excluded.summary_text) > 0 THEN excluded.summary_text ELSE items.summary_text END,
          content_md = CASE WHEN length(excluded.content_md) >= length(items.content_md) THEN excluded.content_md ELSE items.content_md END,
          fulltext_status = CASE
            WHEN items.fulltext_status = 'pdf_extracted' THEN 'pdf_extracted'
            WHEN excluded.fulltext_status = 'pdf_extracted' THEN 'pdf_extracted'
            WHEN items.fulltext_status = 'markdown_full' OR excluded.fulltext_status = 'markdown_full' THEN 'markdown_full'
            ELSE 'abstract_only'
          END,
          pages_json = CASE WHEN excluded.pages_json != '[]' THEN excluded.pages_json ELSE items.pages_json END,
          transcript_kind = CASE
            WHEN items.transcript_kind = 'timed' THEN 'timed'
            WHEN excluded.transcript_kind != 'none' THEN excluded.transcript_kind
            ELSE items.transcript_kind
          END,
          transcript_json = CASE
            WHEN items.transcript_kind = 'timed' AND excluded.transcript_kind != 'timed' THEN items.transcript_json
            WHEN excluded.transcript_json != '[]' THEN excluded.transcript_json
            ELSE items.transcript_json
          END,
          tags_json = CASE WHEN excluded.tags_json != '[]' THEN excluded.tags_json ELSE items.tags_json END,
          metrics_json = CASE WHEN excluded.metrics_json != '{}' THEN excluded.metrics_json ELSE items.metrics_json END,
          discovery_json = COALESCE(excluded.discovery_json, items.discovery_json)`
      )
      .run(
        targetId,
        input.sourceId,
        input.platform,
        input.canonicalExternalId,
        input.partition,
        input.venue ?? null,
        input.title,
        input.author ?? null,
        input.url,
        input.mediaUrl ?? null,
        input.pdfUrl ?? null,
        input.localPdfPath ?? null,
        input.thumbnailUrl ?? null,
        input.publishedAt,
        input.durationSec ?? null,
        summary,
        contentMd,
        fulltextStatus,
        JSON.stringify(input.pages ?? []),
        input.transcriptKind ?? 'none',
        JSON.stringify(input.transcript ?? []),
        JSON.stringify(input.tags ?? []),
        JSON.stringify(input.metrics ?? {}),
        input.discovery ? JSON.stringify(input.discovery) : null
      );

    return this.getItemById(targetId)!;
  }

  getItemById(itemId: string): FeedItem | null {
    const row = this.db
      .prepare(
        `SELECT i.*, s.title AS source_title
         FROM items i
         LEFT JOIN sources s ON s.id = i.source_id
         WHERE i.id = ?`
      )
      .get(itemId) as Record<string, unknown> | undefined;
    return row ? this.mapItemRow(row) : null;
  }

  getItemPages(itemId: string): PaperPage[] {
    const row = this.db
      .prepare('SELECT pages_json FROM items WHERE id = ?')
      .get(itemId) as { pages_json: string } | undefined;
    return safeJsonParse<PaperPage[]>(row?.pages_json, []);
  }

  listItems(options: {
    partition?: PartitionId;
    venue?: string;
    unreadOnly?: boolean;
    starredOnly?: boolean;
    includeFilteredDiscovery?: boolean;
    searchQuery?: string;
    limit?: number;
  } = {}): FeedItem[] {
    const limit = Math.min(Math.max(options.limit ?? 150, 1), 500);

    if (options.searchQuery && options.searchQuery.trim().length > 0) {
      const ftsExpr = buildSafeFts5Query(options.searchQuery);
      if (!ftsExpr) return [];
      const rows = this.db
        .prepare(
          `SELECT i.*, s.title AS source_title
           FROM items_fts f
           JOIN items i ON i.rowid = f.rowid
           LEFT JOIN sources s ON s.id = i.source_id
           WHERE items_fts MATCH ?
           ORDER BY bm25(items_fts) ASC, i.published_at DESC
           LIMIT ?`
        )
        .all(ftsExpr, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapItemRow(r));
    }

    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.partition && options.partition !== 'all' && options.partition !== 'messages') {
      clauses.push('i.partition = ?');
      params.push(options.partition);
    } else if (!options.partition || options.partition === 'all') {
      // 'all' shows subscribed stream items (excluding unsubscribed non-starred items and filtered-out discovery)
      clauses.push("(i.partition != 'discovery')");
      clauses.push('(i.is_starred = 1 OR i.source_id IS NULL OR s.subscribed = 1)');
    }

    if (options.venue && options.venue !== 'all') {
      clauses.push('UPPER(COALESCE(i.venue, i.platform)) = UPPER(?)');
      params.push(options.venue);
    }

    if (options.unreadOnly) {
      clauses.push('i.is_read = 0');
    }
    if (options.starredOnly) {
      clauses.push('i.is_starred = 1');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT i.*, s.title AS source_title
         FROM items i
         LEFT JOIN sources s ON s.id = i.source_id
         ${whereSql}
         ORDER BY i.published_at DESC, i.canonical_external_id ASC
         LIMIT ?`
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    let mapped = rows.map((r) => this.mapItemRow(r));
    if (options.partition === 'discovery') {
      if (!options.includeFilteredDiscovery) {
        mapped = mapped.filter((m) => m.discovery?.dshVerdict !== 'filtered_out');
      }
      mapped.sort((a, b) => {
        const sa = a.discovery?.scores.composite ?? 0;
        const sb = b.discovery?.scores.composite ?? 0;
        if (sb !== sa) return sb - sa;
        if (b.publishedAt !== a.publishedAt) return b.publishedAt.localeCompare(a.publishedAt);
        return a.canonicalExternalId.localeCompare(b.canonicalExternalId);
      });
    }
    return mapped;
  }

  getRecentSubscribedItemsForNovelty(limit = 200): Array<{ title: string; summaryText: string; tags: string[] }> {
    const rows = this.db
      .prepare(
        `SELECT title, summary_text, tags_json
         FROM items
         WHERE partition != 'discovery'
         ORDER BY published_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<{ title: string; summary_text: string; tags_json: string }>;
    return rows.map((r) => ({
      title: r.title,
      summaryText: r.summary_text,
      tags: safeJsonParse<string[]>(r.tags_json, []),
    }));
  }

  hasCanonicalItem(platform: string, canonicalExternalId: string): boolean {
    const hit = this.db
      .prepare('SELECT 1 FROM items WHERE platform = ? AND canonical_external_id = ?')
      .get(platform, canonicalExternalId);
    return Boolean(hit);
  }

  markItemRead(itemId: string, isRead = true): FeedItem | null {
    this.db
      .prepare('UPDATE items SET is_read = ? WHERE id = ?')
      .run(isRead ? 1 : 0, itemId);
    return this.getItemById(itemId);
  }

  toggleItemStar(itemId: string): FeedItem | null {
    this.db
      .prepare('UPDATE items SET is_starred = CASE WHEN is_starred = 1 THEN 0 ELSE 1 END WHERE id = ?')
      .run(itemId);
    return this.getItemById(itemId);
  }

  saveItemDigest(itemId: string, digestMd: string, provenance: AiProvenance): FeedItem | null {
    this.db
      .prepare('UPDATE items SET ai_digest_md = ?, ai_provenance = ? WHERE id = ?')
      .run(digestMd, provenance, itemId);
    return this.getItemById(itemId);
  }

  saveItemTranscript(
    itemId: string,
    kind: TranscriptKind,
    segments: TranscriptSegment[]
  ): FeedItem | null {
    this.db
      .prepare('UPDATE items SET transcript_kind = ?, transcript_json = ? WHERE id = ?')
      .run(kind, JSON.stringify(segments), itemId);
    return this.getItemById(itemId);
  }

  savePaperExtraction(
    itemId: string,
    localPdfPath: string,
    pages: PaperPage[]
  ): FeedItem | null {
    const combinedMd = pages
      .slice(0, 16)
      .map((p) => `### Page ${p.page}\n\n${p.text.trim()}`)
      .join('\n\n---\n\n');
    this.db
      .prepare(
        `UPDATE items
         SET local_pdf_path = ?, pages_json = ?, content_md = ?, fulltext_status = 'pdf_extracted'
         WHERE id = ?`
      )
      .run(localPdfPath, JSON.stringify(pages), combinedMd, itemId);
    return this.getItemById(itemId);
  }

  upsertMessage(input: {
    platform: MessagePlatform;
    bridgeType: string;
    threadName: string;
    senderName: string;
    body: string;
    isRedacted?: boolean;
    receivedAt?: string;
    priority?: 'normal' | 'high' | 'low';
    dedupeKey?: string;
    meta?: Record<string, unknown>;
  }): { record: MessageRecord; inserted: boolean } {
    const receivedAt = input.receivedAt ?? new Date().toISOString();
    const dedupeKey =
      input.dedupeKey ??
      crypto
        .createHash('sha256')
        .update(`${input.platform}|${input.threadName}|${input.senderName}|${input.body}|${receivedAt.slice(0, 16)}`)
        .digest('hex');

    const existing = this.db
      .prepare('SELECT * FROM messages WHERE dedupe_key = ?')
      .get(dedupeKey) as Record<string, unknown> | undefined;
    if (existing) {
      return { record: this.mapMessageRow(existing), inserted: false };
    }

    const id = deterministicId('msg', dedupeKey);
    this.db
      .prepare(
        `INSERT INTO messages (
          id, platform, bridge_type, thread_name, sender_name, body,
          is_redacted, received_at, is_unread, priority, dedupe_key, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        id,
        input.platform,
        input.bridgeType,
        input.threadName,
        input.senderName,
        input.body,
        input.isRedacted ? 1 : 0,
        receivedAt,
        input.priority ?? 'normal',
        dedupeKey,
        JSON.stringify(input.meta ?? {})
      );

    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return { record: this.mapMessageRow(row), inserted: true };
  }

  listMessages(platform?: MessagePlatform): MessageRecord[] {
    const rows = (
      platform
        ? this.db
            .prepare('SELECT * FROM messages WHERE platform = ? ORDER BY received_at DESC LIMIT 200')
            .all(platform)
        : this.db
            .prepare('SELECT * FROM messages ORDER BY received_at DESC LIMIT 200')
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMessageRow(r));
  }

  markMessageRead(messageId: string): MessageRecord | null {
    this.db.prepare('UPDATE messages SET is_unread = 0 WHERE id = ?').run(messageId);
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  saveMessageTriage(
    messageId: string,
    aiSummary: string,
    aiDraftReply: string,
    provenance: AiProvenance
  ): MessageRecord | null {
    this.db
      .prepare(
        `UPDATE messages
         SET ai_summary = ?, ai_draft_reply = ?, ai_provenance = ?, is_unread = 0
         WHERE id = ?`
      )
      .run(aiSummary, aiDraftReply, provenance, messageId);
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  getUnreadCounts(): Record<PartitionId, number> {
    const itemRows = this.db
      .prepare(
        `SELECT partition, COUNT(*) AS cnt
         FROM items
         WHERE is_read = 0
         GROUP BY partition`
      )
      .all() as Array<{ partition: ItemPartition; cnt: number }>;

    const counts: Record<PartitionId, number> = {
      all: 0,
      video: 0,
      podcast: 0,
      newsletter: 0,
      paper: 0,
      discovery: 0,
      messages: 0,
    };
    for (const r of itemRows) {
      counts[r.partition] = Number(r.cnt);
      if (r.partition !== 'discovery') {
        counts.all += Number(r.cnt);
      }
    }
    const msgRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE is_unread = 1')
      .get() as { cnt: number };
    counts.messages = Number(msgRow.cnt);
    return counts;
  }

  getWorkbenchSettings(): WorkbenchSettings {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
      .get() as { value_json: string } | undefined;
    const parsed = safeJsonParse<Partial<WorkbenchSettings>>(row?.value_json, {});
    const merged = { ...DEFAULT_WORKBENCH_SETTINGS, ...parsed };
    return WorkbenchSettingsSchema.parse(merged);
  }

  saveWorkbenchSettings(patch: Partial<WorkbenchSettings>): WorkbenchSettings {
    const next = WorkbenchSettingsSchema.parse({
      ...this.getWorkbenchSettings(),
      ...patch,
    });
    this.db
      .prepare(
        `INSERT INTO app_settings(key, value_json, updated_at)
         VALUES ('workbench', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(next));
    return next;
  }

  getDiscoverySettings(): DiscoverySettings {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'discovery'")
      .get() as { value_json: string } | undefined;
    const parsed = safeJsonParse<Partial<DiscoverySettings>>(row?.value_json, {});
    const merged = { ...DEFAULT_DISCOVERY_SETTINGS, ...parsed };
    return DiscoverySettingsSchema.parse(merged);
  }

  saveDiscoverySettings(patch: Partial<DiscoverySettings>): DiscoverySettings {
    const next = DiscoverySettingsSchema.parse({
      ...this.getDiscoverySettings(),
      ...patch,
    });
    this.db
      .prepare(
        `INSERT INTO app_settings(key, value_json, updated_at)
         VALUES ('discovery', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(next));
    return next;
  }

  getCopilotMessages(contextKind: string, contextId: string): CopilotMessage[] {
    const row = this.db
      .prepare(
        'SELECT messages_json FROM copilot_threads WHERE context_kind = ? AND context_id = ?'
      )
      .get(contextKind, contextId) as { messages_json: string } | undefined;
    return safeJsonParse<CopilotMessage[]>(row?.messages_json, []);
  }

  appendCopilotMessages(
    contextKind: string,
    contextId: string,
    modelId: string,
    newMessages: CopilotMessage[]
  ): CopilotMessage[] {
    const current = this.getCopilotMessages(contextKind, contextId);
    const combined = [...current, ...newMessages].slice(-40);
    const id = deterministicId('thd', contextKind, contextId);
    this.db
      .prepare(
        `INSERT INTO copilot_threads(id, context_kind, context_id, model_id, messages_json, updated_at)
         VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(context_kind, context_id) DO UPDATE SET
           model_id = excluded.model_id,
           messages_json = excluded.messages_json,
           updated_at = excluded.updated_at`
      )
      .run(id, contextKind, contextId, modelId, JSON.stringify(combined));
    return combined;
  }

  purgeCopilotHistory(): void {
    this.db.exec('DELETE FROM copilot_threads;');
  }

  pruneOldCopilotThreads(maxAgeDays = 30): void {
    const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM copilot_threads WHERE updated_at < ?').run(cutoff);
  }

  private mapSourceRow(row: Record<string, unknown>): SourceRecord {
    return {
      id: String(row.id),
      kind: row.kind as SourceKind,
      platform: String(row.platform),
      canonicalHandle: String(row.canonical_handle),
      title: String(row.title),
      feedUrl: row.feed_url ? String(row.feed_url) : null,
      siteUrl: String(row.site_url),
      avatarUrl: row.avatar_url ? String(row.avatar_url) : null,
      subscribed: Number(row.subscribed) === 1,
      enabled: Number(row.enabled) === 1,
      lastSyncedAt: row.last_synced_at ? String(row.last_synced_at) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      meta: safeJsonParse<Record<string, unknown>>(String(row.meta_json ?? '{}'), {}),
      createdAt: String(row.created_at),
    };
  }

  private mapItemRow(row: Record<string, unknown>): FeedItem {
    const pages = safeJsonParse<PaperPage[]>(String(row.pages_json ?? '[]'), []);
    return {
      id: String(row.id),
      sourceId: row.source_id ? String(row.source_id) : null,
      sourceTitle: row.source_title ? String(row.source_title) : undefined,
      platform: String(row.platform),
      canonicalExternalId: String(row.canonical_external_id),
      partition: row.partition as ItemPartition,
      venue: row.venue ? String(row.venue) : null,
      title: String(row.title),
      author: row.author ? String(row.author) : null,
      url: String(row.url),
      mediaUrl: row.media_url ? String(row.media_url) : null,
      pdfUrl: row.pdf_url ? String(row.pdf_url) : null,
      localPdfPath: row.local_pdf_path ? String(row.local_pdf_path) : null,
      thumbnailUrl: row.thumbnail_url ? String(row.thumbnail_url) : null,
      publishedAt: String(row.published_at),
      durationSec: row.duration_sec !== null && row.duration_sec !== undefined ? Number(row.duration_sec) : null,
      summaryText: String(row.summary_text ?? ''),
      contentMd: String(row.content_md ?? ''),
      fulltextStatus: (row.fulltext_status as FulltextStatus) ?? 'abstract_only',
      pagesCount: pages.length,
      transcriptKind: (row.transcript_kind as TranscriptKind) ?? 'none',
      transcript: safeJsonParse<TranscriptSegment[]>(String(row.transcript_json ?? '[]'), []),
      tags: safeJsonParse<string[]>(String(row.tags_json ?? '[]'), []),
      metrics: safeJsonParse<Record<string, number | string>>(String(row.metrics_json ?? '{}'), {}),
      discovery: row.discovery_json
        ? safeJsonParse<DiscoveryMeta | null>(String(row.discovery_json), null)
        : null,
      aiDigestMd: row.ai_digest_md ? String(row.ai_digest_md) : null,
      aiProvenance: (row.ai_provenance as AiProvenance) ?? 'none',
      isRead: Number(row.is_read) === 1,
      isStarred: Number(row.is_starred) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapMessageRow(row: Record<string, unknown>): MessageRecord {
    return {
      id: String(row.id),
      platform: row.platform as MessagePlatform,
      bridgeType: String(row.bridge_type),
      threadName: String(row.thread_name),
      senderName: String(row.sender_name),
      body: String(row.body),
      isRedacted: Number(row.is_redacted) === 1,
      receivedAt: String(row.received_at),
      isUnread: Number(row.is_unread) === 1,
      priority: (row.priority as 'normal' | 'high' | 'low') ?? 'normal',
      aiSummary: row.ai_summary ? String(row.ai_summary) : null,
      aiDraftReply: row.ai_draft_reply ? String(row.ai_draft_reply) : null,
      aiProvenance: (row.ai_provenance as AiProvenance) ?? 'none',
      dedupeKey: String(row.dedupe_key),
      meta: safeJsonParse<Record<string, unknown>>(String(row.meta_json ?? '{}'), {}),
    };
  }
}
