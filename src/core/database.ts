import { mediumPartition } from '../shared/reading.js';
import { bilibiliIdentity, establishedBilibiliAid } from './bilibili-identity.js';
import { threadKey } from '../shared/messages.js';
import { seedPlugins } from './pipelines/plugins.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type AiProvenance,
  type Medium,
  MediumSchema,
  type ResolvedSettings,
  type CopilotMessage,
  type DiscoveryMeta,
  type DiscoverySettings,
  DiscoverySettingsSchema,
  type FeedItem,
  type FulltextStatus,
  type ItemDigestGrounding,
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
import { validateWhatsAppSidecarUrl } from '../bridges/whatsapp-sidecar.js';
import { isValidSingleDatabaseFilename } from '../shared/visual-gate-policy.js';
import {
  initializeDatabaseSchema,
  mergeBilibiliItems,
  normalizeOrRecoverThreadMessages,
  pickNewestNumericIsoTimestamp,
  verifyRuntimeAndSqliteCapabilities,
} from './schema.js';

export const DEFAULT_DISCOVERY_SETTINGS: DiscoverySettings = {
  mode: 'topic_guided',
  topics: ['eBPF & Kernel Scheduling', 'RDMA & Datacenter Networking', 'LLM Inference Systems'],
  depthSlider: 45,
  recencySlider: 30,
  noveltySlider: 25,
  runDshFilter: true,
};

export const DEFAULT_WORKBENCH_SETTINGS: ResolvedSettings = {
  locale: 'zh-CN',
  groupBy: 'date',
  density: 'comfortable',
  landingView: 'today',
  customThemeId: null,
  notesDirectory: null,
  sidebarCollapsed: false,
  assistantOpen: false,
  autoTranslateCover: true,
  sidebarWidth: null,
  streamWidth: null,
  assistantWidth: null,
  theme: 'dark',
  dshProvider: 'deepseek-account',
  dshModel: 'deepseek-flash',
  imCloudAiConsent: false,
  whatsappSidecarEnabled: false,
  whatsappSidecarUrl: 'ws://127.0.0.1:29341/events',
  telegramPublicChannels: ['durov', 'telegram'],
};

const COPILOT_RETENTION_DAYS = 30;
const AUTO_PRUNE_INTERVAL_MS = 10 * 60_000;

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
]);

export function extractItemCanonicalFingerprints(input: {
  canonicalExternalId: string;
  url: string;
  title: string;
  pdfUrl?: string | null;
  explicitDoi?: string | null;
}): string[] {
  const keys = new Set<string>();
  const rawExt = input.canonicalExternalId.replace(/^disc:/, '').trim();
  if (rawExt) {
    keys.add(`ext:${rawExt.toLowerCase()}`);
  }

  // Extract DOI and arXiv IDs ONLY from authoritative identity fields (never free-form body citations!)
  const identityText = [rawExt, input.url, input.pdfUrl ?? '', input.explicitDoi ?? ''].join(' ');
  const doiMatches = identityText.match(/10\.\d{4,9}\/[-._;()/:a-zA-Z0-9]+/g) ?? [];
  for (const rawDoi of doiMatches) {
    const cleanDoi = rawDoi.replace(/[.,;)\]]+$/, '').toLowerCase();
    if (cleanDoi) keys.add(`doi:${cleanDoi}`);
  }

  const arxivMatches =
    identityText.match(
      /(?:arxiv:|(?:^|[\s/])(?:export\.|www\.)?arxiv\.org\/(?:abs|pdf|html)\/)(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?/gi
    ) ?? [];
  for (const m of arxivMatches) {
    const idMatch = m.match(/(\d{4}\.\d{4,5})/);
    if (idMatch?.[1]) {
      keys.add(`arxiv:${idMatch[1]}`);
    }
  }

  try {
    const u = new URL(input.url);
    const normPath = u.pathname.replace(/\/+$/, '');
    const keptParams = [...u.searchParams.entries()]
      .filter(([k]) => !TRACKING_QUERY_PARAMS.has(k.toLowerCase()))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const canonicalQuery =
      keptParams.length > 0
        ? `?${keptParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : '';
    keys.add(`url:${u.hostname.toLowerCase()}${normPath}${canonicalQuery}`);
  } catch {
    // ignore malformed URL
  }

  const normTitle = input.title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
  if (normTitle.length >= 3) {
    keys.add(`title:${normTitle}`);
  }

  return [...keys];
}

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

/**
 * Escapes user search text into a safe FTS5 prefix phrase query.
 * Strips NUL bytes and control characters FIRST so embedded `\0` cannot truncate C strings in SQLite FTS5.
 */
export function buildSafeFts5Query(rawQuery: string): string {
  const tokens = rawQuery
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/["'*()^:+~<>\\/-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"*`).join(' AND ');
}

function filterNonExpiredCopilotMessages(
  messages: CopilotMessage[],
  maxAgeDays = COPILOT_RETENTION_DAYS,
  nowMs = Date.now()
): CopilotMessage[] {
  const cutoffMs = nowMs - maxAgeDays * 86_400_000;
  return messages.filter((m) => {
    const ts = Date.parse(m.createdAt);
    return Number.isFinite(ts) && ts >= cutoffMs;
  });
}

export interface UpsertSourceInput {
  connectorId?: string;
  muteFromAll?: boolean;
  config?: Record<string, unknown>;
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
  medium?: Medium;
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

// One row per item even when several subscribed sources expose the same work.
// Standalone items (discovery and locally imported documents) have no membership.
export function visibleItem(unmuted = false): string {
  return `(i.source_id IS NULL OR EXISTS (SELECT 1 FROM subscribed_items a WHERE a.item_id=i.id
    ${unmuted ? 'AND a.mute_from_all=0' : ''}))`;
}

export const CARD_COLUMNS = `i.id, i.medium, i.revision, i.platform, i.canonical_external_id, i.partition,
  i.venue, i.title, i.author, i.url, i.media_url, i.pdf_url, i.local_pdf_path, i.thumbnail_url,
  i.published_at, i.duration_sec, i.summary_text, i.fulltext_status, i.pages_count, i.transcript_kind,
  i.tags_json, i.metrics_json, i.discovery_json, i.ai_digest_md, i.ai_provenance, i.ai_model_id,
  i.ai_grounding_json, i.is_read, i.is_starred, i.created_at, s.id AS source_id, s.title AS source_title`;

export class MeridianDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly dataDir: string;
  private lastAutoPruneAtMs = 0;
  private coverTranslations = new AbortController();

  get translationSignal() {
    return this.coverTranslations.signal;
  }

  constructor(dataDir: string, filename = 'meridian.sqlite') {
    const isMemory = filename === ':memory:';
    if (!isMemory && !isValidSingleDatabaseFilename(filename)) {
      throw new Error(
        `Invalid SQLite database filename "${filename}": must be ":memory:" or a single filename component`
      );
    }
    this.dataDir = isMemory ? ':memory:' : path.resolve(dataDir);
    if (!isMemory) {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.mkdirSync(path.join(this.dataDir, 'pdfs'), { recursive: true });
    }
    this.dbPath = isMemory ? ':memory:' : path.join(this.dataDir, filename);

    verifyRuntimeAndSqliteCapabilities(this.dbPath);
    this.db = new DatabaseSync(this.dbPath);
    initializeDatabaseSchema(this.db, isMemory);
    seedPlugins(this);
    this.pruneOldCopilotThreads(COPILOT_RETENTION_DAYS);
    this.lastAutoPruneAtMs = Date.now();
  }

  maybeRunPeriodicMaintenance(nowMs = Date.now(), intervalMs = AUTO_PRUNE_INTERVAL_MS): boolean {
    if (nowMs - this.lastAutoPruneAtMs < intervalMs) {
      return false;
    }
    this.pruneOldCopilotThreads(COPILOT_RETENTION_DAYS);
    this.lastAutoPruneAtMs = nowMs;
    return true;
  }

  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.coverTranslations.abort();
    this.db.close();
  }

  upsertSource(rawInput: UpsertSourceInput): {
    record: SourceRecord;
    created: boolean;
    reactivated: boolean;
  } {
    const normalizedPlatform =
      rawInput.kind === 'podcast' && rawInput.platform === 'podcast_rss'
        ? 'podcast'
        : rawInput.platform;
    const input: UpsertSourceInput = {
      ...rawInput,
      platform: normalizedPlatform,
    };
    const existing = this.db
      .prepare(
        'SELECT id, subscribed, config_json FROM sources WHERE platform = ? AND canonical_handle = ?'
      )
      .get(input.platform, input.canonicalHandle) as
      { id: string; subscribed: number; config_json: string } | undefined;

    const reactivated = existing?.subscribed === 0 && input.subscribed !== false;
    if (reactivated) {
      if (!this.db.isTransaction) return this.transaction(() => this.upsertSource(rawInput));
      this.db.prepare('DELETE FROM hub_sources WHERE source_id=?').run(existing.id);
      input.muteFromAll ??= false;
      const previous = { ...safeJsonParse<Record<string, unknown>>(existing.config_json, {}) };
      const hadOverride = !!previous.medium;
      delete previous.medium;
      input.config = { ...previous, ...input.config };
      const override = MediumSchema.safeParse(input.config.medium);
      const defaultMedium =
        input.kind === 'video'
          ? 'video'
          : input.kind === 'podcast'
            ? 'audio'
            : input.kind === 'paper'
              ? 'paper'
              : 'article';
      const medium = override.success ? override.data : defaultMedium;
      if (hadOverride || override.success) {
        this.db
          .prepare(
            `UPDATE items SET medium=?, partition=? WHERE source_id=?
          AND NOT EXISTS (SELECT 1 FROM item_sources WHERE item_id=items.id AND source_id!=?)`
          )
          .run(medium, mediumPartition[medium], existing.id, existing.id);
      }
    }
    let targetId =
      existing?.id ?? deterministicId('src', input.platform.toLowerCase(), input.canonicalHandle);
    if (!existing) {
      const idCollision = this.db.prepare('SELECT 1 FROM sources WHERE id = ?').get(targetId);
      if (idCollision) {
        // Collision-safe ID allocation when a legacy migrated source retained an old lowercase hash ID
        targetId = deterministicId(
          'src',
          input.platform,
          input.canonicalHandle,
          crypto.randomUUID()
        );
      }
    }

    const subscribedInt = input.subscribed === false ? 0 : 1;
    const enabledInt = input.enabled === false ? 0 : 1;

    this.db
      .prepare(
        `INSERT INTO sources (
          id, kind, platform, canonical_handle, title, feed_url, site_url, avatar_url,
          subscribed, enabled, meta_json, connector_id, mute_from_all, config_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, canonical_handle) DO UPDATE SET
          kind = excluded.kind,
          title = excluded.title,
          feed_url = COALESCE(excluded.feed_url, sources.feed_url),
          site_url = excluded.site_url,
          avatar_url = COALESCE(excluded.avatar_url, sources.avatar_url),
          subscribed = excluded.subscribed,
          enabled = excluded.enabled,
          meta_json = excluded.meta_json,
          connector_id = COALESCE(?, sources.connector_id),
          mute_from_all = COALESCE(?, sources.mute_from_all),
          config_json = COALESCE(?, sources.config_json)`
      )
      .run(
        targetId,
        input.kind,
        input.platform,
        input.canonicalHandle,
        input.title,
        input.feedUrl ?? null,
        input.siteUrl,
        input.avatarUrl ?? null,
        subscribedInt,
        enabledInt,
        JSON.stringify(input.meta ?? {}),
        input.connectorId ??
          (['youtube', 'bilibili', 'usenix', 'arxiv', 'github'].includes(input.platform)
            ? input.platform
            : input.kind === 'podcast'
              ? 'podcast'
              : 'universal'),
        Number(input.muteFromAll ?? false),
        JSON.stringify(input.config ?? {}),
        input.connectorId ?? null,
        input.muteFromAll === undefined ? null : Number(input.muteFromAll),
        input.config ? JSON.stringify(input.config) : null
      );

    const row = this.db
      .prepare('SELECT * FROM sources WHERE platform = ? AND canonical_handle = ?')
      .get(input.platform, input.canonicalHandle) as Record<string, unknown>;
    return { record: this.mapSourceRow(row), created: !existing, reactivated };
  }

  unsubscribeSource(sourceId: string): void {
    this.db.prepare('UPDATE sources SET subscribed = 0, enabled = 0 WHERE id = ?').run(sourceId);
  }

  markSourceSynced(sourceId: string, errorMessage: string | null = null): void {
    if (errorMessage === null) {
      this.db
        .prepare('UPDATE sources SET last_synced_at = ?, last_error = NULL WHERE id = ?')
        .run(new Date().toISOString(), sourceId);
    } else {
      // Failed sync attempt MUST NOT overwrite `last_synced_at` with a misleading fresh timestamp (`P1-17`)
      this.db.prepare('UPDATE sources SET last_error = ? WHERE id = ?').run(errorMessage, sourceId);
    }
  }

  countVisibleLedgerItems(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM items i
         WHERE ${visibleItem()}`
      )
      .get() as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  listSources(includeUnsubscribed = false): SourceRecord[] {
    const sql = includeUnsubscribed
      ? 'SELECT * FROM sources ORDER BY kind ASC, title ASC'
      : 'SELECT * FROM sources WHERE subscribed = 1 ORDER BY kind ASC, title ASC';
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSourceRow(r));
  }

  // Bulk sync never needs the full record it just wrote.
  upsertItem(input: UpsertItemInput, hydrate: false): void;
  upsertItem(input: UpsertItemInput): FeedItem;
  upsertItem(input: UpsertItemInput, hydrate = true): FeedItem | void {
    const video = input.platform === 'bilibili' && input.partition !== 'discovery';
    if (video && !this.db.isTransaction)
      return this.transaction(() =>
        hydrate ? this.upsertItem(input) : this.upsertItem(input, false)
      );
    const identity = video ? bilibiliIdentity(input) : null;
    let canonicalId = identity?.canonicalId ?? input.canonicalExternalId;
    let existing: { id: string } | undefined;
    if (identity) {
      const { aid, aliases } = identity;
      const [bvId, avId] = aliases;
      // A mirror GUID is only a candidate. Resolve identities before moving any
      // memberships, digests or aliases, preferring the oldest confirmed match.
      const candidates = this.db
        .prepare(
          `
        WITH keys AS (SELECT value FROM json_each(?))
        SELECT id, canonical_external_id, url FROM items WHERE id IN (
          SELECT item_id FROM bilibili_aliases WHERE alias IN keys
          UNION SELECT id FROM items WHERE platform='bilibili' AND partition!='discovery'
            AND canonical_external_id IN keys
        ) ORDER BY rowid`
        )
        .all(JSON.stringify([canonicalId, ...aliases]))
        .map((row) => ({
          id: String(row.id),
          canonicalId: String(row.canonical_external_id),
          aid: establishedBilibiliAid(this.db, row),
        }));
      const confirmed = candidates.filter((row) => row.aid === aid);
      const matches = confirmed.length ? confirmed : candidates.filter((row) => !row.aid);
      if (matches.length) {
        existing = matches[0];
        for (const duplicate of matches.slice(1))
          mergeBilibiliItems(this.db, existing.id, duplicate.id);
        const original = matches[0].canonicalId;
        // A later RSS GUID or AV-only fallback must not demote a BV identity.
        if (original === bvId || (canonicalId !== bvId && canonicalId !== avId))
          canonicalId = original;
        if (canonicalId !== original)
          this.db
            .prepare('UPDATE items SET canonical_external_id=? WHERE id=?')
            .run(canonicalId, existing.id);
      } else if (candidates.length) {
        // The GUID belongs to another video. Avoid updating it via ON CONFLICT.
        canonicalId = bvId;
      }
    } else {
      existing = this.db
        .prepare('SELECT id FROM items WHERE platform = ? AND canonical_external_id = ?')
        .get(input.platform, canonicalId) as { id: string } | undefined;
    }

    let targetId = existing?.id ?? deterministicId('itm', input.platform.toLowerCase(), canonicalId);
    if (!existing) {
      const idCollision = this.db.prepare('SELECT 1 FROM items WHERE id = ?').get(targetId);
      if (idCollision) {
        targetId = deterministicId('itm', input.platform, canonicalId, crypto.randomUUID());
      }
    }
    const summary = input.summaryText ?? '';
    const contentMd = input.contentMd ?? '';
    const hasNonBlankPdfPages = Boolean(
      input.pages && input.pages.some((p) => p.text.trim().length > 0)
    );
    const fulltextStatus: FulltextStatus =
      input.fulltextStatus ??
      (hasNonBlankPdfPages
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
          tags_json, metrics_json, discovery_json, medium
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, canonical_external_id) DO UPDATE SET
          source_id = COALESCE(excluded.source_id, items.source_id),
          partition = excluded.partition,
          medium = excluded.medium,
          venue = COALESCE(excluded.venue, items.venue),
          title = excluded.title,
          author = COALESCE(excluded.author, items.author),
          url = excluded.url,
          media_url = COALESCE(excluded.media_url, items.media_url),
          pdf_url = COALESCE(excluded.pdf_url, items.pdf_url),
          local_pdf_path = COALESCE(excluded.local_pdf_path, items.local_pdf_path),
          thumbnail_url = COALESCE(excluded.thumbnail_url, items.thumbnail_url),
          published_at = CASE WHEN ? THEN excluded.published_at ELSE items.published_at END,
          duration_sec = COALESCE(excluded.duration_sec, items.duration_sec),
          summary_text = CASE WHEN length(excluded.summary_text) > 0 THEN excluded.summary_text ELSE items.summary_text END,
          content_md = CASE WHEN length(excluded.content_md) >= length(items.content_md) THEN excluded.content_md ELSE items.content_md END,
          fulltext_status = CASE
            WHEN items.fulltext_status = 'pdf_extracted' AND items.pages_json != '[]' THEN 'pdf_extracted'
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
        canonicalId,
        input.partition,
        input.venue ?? null,
        input.title,
        input.author ?? null,
        input.url,
        input.mediaUrl ?? null,
        input.pdfUrl ?? null,
        input.localPdfPath ?? null,
        input.thumbnailUrl ?? null,
        Number.isFinite(Date.parse(input.publishedAt))
          ? new Date(input.publishedAt).toISOString()
          : new Date().toISOString(),
        input.durationSec ?? null,
        summary,
        contentMd,
        fulltextStatus,
        JSON.stringify(input.pages ?? []),
        input.transcriptKind ?? 'none',
        JSON.stringify(input.transcript ?? []),
        JSON.stringify(input.tags ?? []),
        JSON.stringify(input.metrics ?? {}),
        input.discovery ? JSON.stringify(input.discovery) : null,
        input.medium ??
          (input.partition === 'paper' || ['arxiv', 'usenix'].includes(input.platform)
            ? 'paper'
            : input.partition === 'video' || ['youtube', 'bilibili'].includes(input.platform)
              ? 'video'
              : input.partition === 'podcast'
                ? 'audio'
                : input.pdfUrl
                  ? 'document'
                  : 'article'),
        Number(Number.isFinite(Date.parse(input.publishedAt)))
      );

    if (identity) {
      const link = this.db.prepare(`INSERT INTO bilibili_aliases VALUES (?, ?)
        ON CONFLICT(alias) DO UPDATE SET item_id=excluded.item_id WHERE item_id!=excluded.item_id`);
      for (const alias of identity.aliases) link.run(alias, targetId);
    }
    if (hydrate) return this.getItemById(targetId)!;
  }

  getItemById(itemId: string, projection: 'full' | 'card' = 'full'): FeedItem | null {
    const row = this.db
      .prepare(
        `SELECT ${CARD_COLUMNS}${projection === 'full' ? ', i.content_md, i.transcript_json' : ''}
         FROM items i
         LEFT JOIN sources s ON s.id = COALESCE(
           (SELECT source_id FROM subscribed_items WHERE item_id=i.id
            ORDER BY mute_from_all, source_id LIMIT 1), i.source_id)
         WHERE i.id = ?`
      )
      .get(itemId) as Record<string, unknown> | undefined;
    return row ? this.mapItemRow(row) : null;
  }

  getItemPages(itemId: string): PaperPage[] {
    const row = this.db.prepare('SELECT pages_json FROM items WHERE id = ?').get(itemId) as
      { pages_json: string } | undefined;
    return safeJsonParse<PaperPage[]>(row?.pages_json, []);
  }

  listItems(
    options: {
      partition?: PartitionId;
      venue?: string;
      unreadOnly?: boolean;
      starredOnly?: boolean;
      includeFilteredDiscovery?: boolean;
      searchQuery?: string;
      limit?: number;
    } = {}
  ): FeedItem[] {
    this.maybeRunPeriodicMaintenance();
    if (options.partition === 'messages') {
      return [];
    }
    const limit = Math.min(Math.max(options.limit ?? 150, 1), 500);
    const all =
      (!options.partition || options.partition === 'all') && !options.venue && !options.searchQuery;
    const clauses: string[] = [visibleItem(all)];
    // Preserve short show-note previews for v0.1 podcast callers. octet_length
    // reads the SQLite record header without materializing large transcript values.
    const projection =
      options.partition === 'podcast'
        ? `${CARD_COLUMNS}, CASE WHEN octet_length(i.transcript_json)<=4096 THEN i.transcript_json END AS transcript_json`
        : CARD_COLUMNS;
    const sourceJoin = `LEFT JOIN sources s ON s.id = (SELECT a.source_id FROM subscribed_items a
      WHERE a.item_id=i.id ${all ? 'AND a.mute_from_all=0' : ''} ORDER BY a.source_id LIMIT 1)`;
    const params: Array<string | number> = [];

    if (options.partition && options.partition !== 'all') {
      clauses.push('i.partition = ?');
      params.push(options.partition);
      if (options.partition === 'discovery') {
        const discSettings = this.getDiscoverySettings();
        const activeTopics = discSettings.topics.map((t) => t.trim()).filter(Boolean);
        if (discSettings.mode === 'topic_guided' && activeTopics.length === 0) {
          return [];
        }
        if (!options.includeFilteredDiscovery) {
          clauses.push(
            "COALESCE(json_extract(i.discovery_json, '$.dshVerdict'), 'not_run') != 'filtered_out'"
          );
        }
      }
    } else if (!options.partition || options.partition === 'all') {
      if (!options.searchQuery) {
        clauses.push("(i.partition != 'discovery')");
      } else if (!options.includeFilteredDiscovery) {
        clauses.push(
          "(i.partition != 'discovery' OR COALESCE(json_extract(i.discovery_json, '$.dshVerdict'), 'not_run') != 'filtered_out')"
        );
      }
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

    if (options.searchQuery && options.searchQuery.trim().length > 0) {
      const ftsExpr = buildSafeFts5Query(options.searchQuery);
      if (!ftsExpr) return [];
      const ftsClauses = ['items_fts MATCH ?', ...clauses];
      const rows = this.db
        .prepare(
          `SELECT ${projection}
           FROM items_fts f
           JOIN items i ON i.rowid = f.rowid
           ${sourceJoin}
           WHERE ${ftsClauses.join(' AND ')}
           ORDER BY bm25(items_fts) ASC, i.published_at DESC, i.canonical_external_id ASC
           LIMIT ?`
        )
        .all(ftsExpr, ...params, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapItemRow(r));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBySql =
      options.partition === 'discovery'
        ? `ORDER BY CAST(COALESCE(json_extract(i.discovery_json, '$.scores.composite'), 0.0) AS REAL) DESC,
                    i.published_at DESC,
                    i.canonical_external_id ASC`
        : 'ORDER BY i.published_at DESC, i.canonical_external_id ASC';

    const rows = this.db
      .prepare(
        `SELECT ${projection}
         FROM items i
         ${sourceJoin}
         ${whereSql}
         ${orderBySql}
         LIMIT ?`
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapItemRow(r));
  }

  /**
   * Returns up to `limit` recent items strictly from currently subscribed sources
   * (excluding unsubscribed sources and discovery items) for reproducible novelty calculation.
   */
  getRecentSubscribedItemsForNovelty(
    limit = 200
  ): Array<{ title: string; summaryText: string; tags: string[] }> {
    const rows = this.db
      .prepare(
        `SELECT i.title, i.summary_text, i.tags_json
         FROM items i
         WHERE i.partition != 'discovery' AND i.source_id IS NOT NULL AND ${visibleItem()}
         ORDER BY i.published_at DESC
         LIMIT ?`
      )
      .all(limit) as Array<{ title: string; summary_text: string; tags_json: string }>;
    return rows.map((r) => ({
      title: r.title,
      summaryText: r.summary_text,
      tags: safeJsonParse<string[]>(r.tags_json, []),
    }));
  }

  /**
   * Checks whether a canonical item already exists in a non-discovery subscribed partition,
   * while allowing existing `discovery` (`disc:...`) items to be re-scored cleanly when sliders change.
   */
  hasSubscribedCanonicalItem(platform: string, canonicalExternalId: string): boolean {
    const rawId = canonicalExternalId.replace(/^disc:/, '');
    const hit = this.db
      .prepare(
        `SELECT 1
         FROM items i
         WHERE i.platform = ?
           AND i.canonical_external_id = ?
           AND i.partition != 'discovery'
           AND i.source_id IS NOT NULL AND ${visibleItem()}`
      )
      .get(platform, rawId);
    return Boolean(hit);
  }

  buildSubscribedFingerprintSet(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT i.canonical_external_id, i.url, i.pdf_url, i.title, i.metrics_json
         FROM items i
         WHERE i.partition != 'discovery'
           AND i.source_id IS NOT NULL AND ${visibleItem()}`
      )
      .all() as Array<{
      canonical_external_id: string;
      url: string;
      pdf_url: string | null;
      title: string;
      metrics_json: string;
    }>;

    const set = new Set<string>();
    for (const r of rows) {
      const metrics = safeJsonParse<Record<string, unknown>>(r.metrics_json, {});
      const explicitDoi = typeof metrics.doi === 'string' ? metrics.doi : null;
      for (const fp of extractItemCanonicalFingerprints({
        canonicalExternalId: r.canonical_external_id,
        url: r.url,
        pdfUrl: r.pdf_url,
        title: r.title,
        explicitDoi,
      })) {
        set.add(fp);
      }
    }
    return set;
  }

  clearUnstarredDiscoveryItems(): void {
    this.db.prepare("DELETE FROM items WHERE partition = 'discovery' AND is_starred = 0").run();
  }

  pruneUnstarredDiscoveryItemsExcept(keepCanonicalExternalIds: string[]): void {
    if (keepCanonicalExternalIds.length === 0) {
      this.clearUnstarredDiscoveryItems();
      return;
    }
    const placeholders = keepCanonicalExternalIds.map(() => '?').join(', ');
    this.db
      .prepare(
        `DELETE FROM items
         WHERE partition = 'discovery'
           AND is_starred = 0
           AND canonical_external_id NOT IN (${placeholders})`
      )
      .run(...keepCanonicalExternalIds);
  }

  markItemRead(itemId: string, isRead = true): FeedItem | null {
    this.db.prepare('UPDATE items SET is_read = ? WHERE id = ?').run(isRead ? 1 : 0, itemId);
    return this.getItemById(itemId);
  }

  toggleItemStar(itemId: string): FeedItem | null {
    this.db
      .prepare(
        'UPDATE items SET is_starred = CASE WHEN is_starred = 1 THEN 0 ELSE 1 END WHERE id = ?'
      )
      .run(itemId);
    return this.getItemById(itemId);
  }

  saveItemDigest(
    itemId: string,
    digestMd: string,
    provenance: AiProvenance,
    modelId?: string | null,
    grounding?: ItemDigestGrounding | null
  ): FeedItem | null {
    const current = this.getItemById(itemId);
    const resolvedModelId =
      modelId !== undefined
        ? modelId
        : provenance === 'local_extractive'
          ? 'local-extractive'
          : provenance === 'dsh_live'
            ? this.getWorkbenchSettings().dshModel
            : null;
    const nonBlankPages =
      current?.fulltextStatus === 'pdf_extracted'
        ? this.getItemPages(itemId).filter((p) => p.text.trim().length > 0)
        : [];
    // Match actual sampling caps (`dsh_live` <= 14 non-blank pages, `local_extractive` <= 3 non-blank pages) (`P0-03`)
    const suppliedCap = provenance === 'dsh_live' ? 14 : 3;
    const defaultSuppliedPageNumbers = nonBlankPages.slice(0, suppliedCap).map((p) => p.page);
    const resolvedGrounding: ItemDigestGrounding | null =
      grounding !== undefined
        ? grounding
        : current && provenance !== 'none'
          ? {
              fulltextStatus: current.fulltextStatus,
              pagesCount: current.pagesCount,
              nonBlankPagesCount:
                current.fulltextStatus === 'pdf_extracted' ? nonBlankPages.length : 0,
              suppliedPagesCount:
                current.fulltextStatus === 'pdf_extracted' ? defaultSuppliedPageNumbers.length : 0,
              suppliedPageNumbers:
                current.fulltextStatus === 'pdf_extracted' ? defaultSuppliedPageNumbers : [],
              samplingMode:
                current.fulltextStatus === 'pdf_extracted' && nonBlankPages.length > 0
                  ? provenance === 'dsh_live'
                    ? 'dsh_14p_1700c'
                    : 'local_extractive_3p'
                  : 'none',
              localPdfPath: current.localPdfPath,
              locale: this.locale,
              generatedAt: new Date().toISOString(),
            }
          : null;
    this.db
      .prepare(
        `UPDATE items
         SET ai_digest_md = ?, ai_provenance = ?, ai_model_id = ?, ai_grounding_json = ?
         WHERE id = ?`
      )
      .run(
        digestMd,
        provenance,
        resolvedModelId,
        resolvedGrounding ? JSON.stringify(resolvedGrounding) : null,
        itemId
      );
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

  savePaperExtraction(itemId: string, localPdfPath: string, pages: PaperPage[]): FeedItem | null {
    const nonBlankPages = pages.filter((p) => p.text.trim().length > 0);
    if (nonBlankPages.length === 0) {
      // Blank/image-only PDF without extractable text: keep localPdfPath for visual reading,
      // and explicitly downgrade/clear any stale prior PDF extraction or digest!
      this.db
        .prepare(
          `UPDATE items
           SET local_pdf_path = ?,
               pages_json = '[]',
               content_md = summary_text,
               fulltext_status = 'abstract_only',
               ai_digest_md = NULL,
               ai_provenance = 'none',
               ai_model_id = NULL,
               ai_grounding_json = NULL
           WHERE id = ?`
        )
        .run(localPdfPath, itemId);
      return this.getItemById(itemId);
    }

    const combinedMd = pages
      .slice(0, 16)
      .map((p) => `### Page ${p.page}\n\n${p.text.trim() || '*(Blank page)*'}`)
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
    bridgeSourceId?: string | null;
    isUnread?: boolean;
    meta?: Record<string, unknown>;
  }): { record: MessageRecord; inserted: boolean } {
    if (!this.db.isTransaction) return this.transaction(() => this.upsertMessage(input));
    const scope = threadKey(input);
    const receivedAt = input.receivedAt ?? new Date().toISOString();
    let dedupeKey =
      input.dedupeKey ??
      crypto
        .createHash('sha256')
        .update(`${scope}|${input.senderName}|${input.body}|${receivedAt.slice(0, 16)}`)
        .digest('hex');

    const lookup = this.db.prepare('SELECT rowid AS seq, * FROM messages WHERE dedupe_key = ?');
    let existing = lookup.get(dedupeKey);
    // Some transports issue message IDs unique only within a chat.
    if (existing && existing.bridge_source_id !== threadKey({ ...input, id: String(existing.id) })) {
      dedupeKey = JSON.stringify([scope, dedupeKey]);
      existing = lookup.get(dedupeKey);
    }
    if (existing) {
      return { record: this.mapMessageRow(existing), inserted: false };
    }

    const id = deterministicId('msg', dedupeKey);
    // Conflicting WhatsApp events have a per-message thread, including on replay.
    const sourceId = threadKey({ ...input, id });
    this.db
      .prepare(
        `INSERT INTO bridge_sources(id,platform,thread_name) VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET thread_name=excluded.thread_name`
      )
      .run(sourceId, input.platform, input.threadName);
    this.db
      .prepare(
        `INSERT INTO messages (
          id, platform, bridge_type, thread_name, sender_name, body,
          is_redacted, received_at, is_unread, priority, dedupe_key, meta_json, bridge_source_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        input.isUnread === false ? 0 : 1,
        input.priority ?? 'normal',
        dedupeKey,
        JSON.stringify(input.meta ?? {}),
        sourceId
      );

    const row = this.db
      .prepare('SELECT rowid AS seq, * FROM messages WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return { record: this.mapMessageRow(row), inserted: true };
  }

  recordOutgoingReply(
    messageId: string,
    body: string,
    delivery: 'sent' | 'copied_to_client' | 'submitted'
  ) {
    const target = this.getMessageById(messageId);
    if (!target || !body.trim()) throw Error('Missing conversation or reply');
    return this.upsertMessage({
      platform: target.platform,
      bridgeType: 'local_reply',
      bridgeSourceId: target.bridgeSourceId,
      threadName: target.threadName,
      senderName: this.locale === 'zh-CN' ? '我' : 'Me',
      body,
      isUnread: false,
      dedupeKey: crypto.randomUUID(),
      meta: {
        direction: 'outgoing',
        delivery,
        isGroup: target.meta.isGroup === true,
        ...Object.fromEntries(
          [
            'chatId',
            'remoteJid',
            'botId',
            'accountId',
            'whatsappAccount',
            'sidecarEndpoint',
          ].flatMap((field) => (target.meta[field] == null ? [] : [[field, target.meta[field]]]))
        ),
      },
    }).record;
  }

  threadMessages(key: string, limit = 200, excludeRedacted = false) {
    const rows = this.db
      .prepare(
        `SELECT rowid AS seq, * FROM messages WHERE bridge_source_id=? AND (?=0 OR is_redacted=0)
      ORDER BY received_at DESC, rowid DESC LIMIT ?`
      )
      .all(key, Number(excludeRedacted), limit);
    return rows.map((row) => this.mapMessageRow(row));
  }

  markThreadRead(key: string) {
    this.db
      .prepare('UPDATE messages SET is_unread=0 WHERE is_unread=1 AND bridge_source_id=?')
      .run(key);
    return this.getUnreadCounts();
  }

  listMessages(platform?: MessagePlatform): MessageRecord[] {
    // Keep the recent timeline window, plus one preview for every older conversation.
    // Count older unread rows in SQLite without shipping their bodies over IPC.
    const rows = this.db
      .prepare(
        `
      WITH recent AS (
        SELECT rowid AS rid FROM messages WHERE (? IS NULL OR platform=?)
        ORDER BY received_at DESC, rowid DESC LIMIT 200
      ), previews AS (
        SELECT (SELECT m.rowid FROM messages m WHERE m.bridge_source_id=b.id
                ORDER BY received_at DESC, rowid DESC LIMIT 1) AS rid
        FROM bridge_sources b WHERE (? IS NULL OR b.platform=?)
      ), visible AS (SELECT rid FROM recent UNION SELECT rid FROM previews),
      older AS (
        SELECT bridge_source_id, COUNT(*) AS unread FROM messages
        WHERE is_unread=1 AND rowid NOT IN (SELECT rid FROM visible WHERE rid IS NOT NULL)
        GROUP BY bridge_source_id
      )
      SELECT m.rowid AS seq, m.*, older.unread FROM messages m
      LEFT JOIN older USING(bridge_source_id)
      WHERE m.rowid IN (SELECT rid FROM visible)
      ORDER BY received_at DESC, m.rowid DESC
    `
      )
      .all(platform ?? null, platform ?? null, platform ?? null, platform ?? null);
    const counted = new Set<string>();
    return rows.map((row) => {
      const message = this.mapMessageRow(row);
      if (row.unread && message.bridgeSourceId && !counted.has(message.bridgeSourceId)) {
        message.earlierUnread = Number(row.unread);
        counted.add(message.bridgeSourceId);
      }
      return message;
    });
  }

  getMessageById(messageId: string): MessageRecord | null {
    const row = this.db
      .prepare('SELECT rowid AS seq, * FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  deleteMessageById(messageId: string): boolean {
    const res = this.db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
    return Number(res.changes ?? 0) > 0;
  }

  markMessageRead(messageId: string): MessageRecord | null {
    this.db.prepare('UPDATE messages SET is_unread = 0 WHERE id = ?').run(messageId);
    const row = this.db
      .prepare('SELECT rowid AS seq, * FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  saveMessageTriage(
    messageId: string,
    aiSummary: string,
    aiDraftReply: string,
    provenance: AiProvenance,
    modelId?: string | null,
    locale = this.locale
  ): MessageRecord | null {
    const resolvedModelId =
      modelId !== undefined
        ? modelId
        : provenance === 'local_extractive'
          ? 'local-extractive'
          : provenance === 'dsh_live'
            ? this.getWorkbenchSettings().dshModel
            : null;
    this.db
      .prepare(
        `UPDATE messages
         SET ai_summary = ?, ai_draft_reply = ?, ai_provenance = ?, ai_model_id = ?, ai_locale = ?, is_unread = 0
         WHERE id = ?`
      )
      .run(aiSummary, aiDraftReply, provenance, resolvedModelId, locale, messageId);
    const row = this.db
      .prepare('SELECT rowid AS seq, * FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined;
    return row ? this.mapMessageRow(row) : null;
  }

  getUnreadCounts(): Record<PartitionId, number> {
    const itemRows = this.db
      .prepare(
        `SELECT i.partition, COUNT(*) AS cnt, SUM(${visibleItem(true)}) AS unmuted
         FROM items i
         WHERE i.is_read = 0
           AND ${visibleItem()}
         GROUP BY i.partition`
      )
      .all() as Array<{ partition: ItemPartition; unmuted: number; cnt: number }>;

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
        counts.all += Number(r.unmuted);
      }
    }
    const msgRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE is_unread = 1')
      .get() as { cnt: number };
    counts.messages = Number(msgRow.cnt);
    return counts;
  }

  get locale() {
    return this.getWorkbenchSettings().locale ?? DEFAULT_WORKBENCH_SETTINGS.locale;
  }

  getWorkbenchSettings(): WorkbenchSettings {
    const row = this.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'workbench'")
      .get() as { value_json: string } | undefined;
    const parsed = safeJsonParse<Partial<WorkbenchSettings>>(row?.value_json, {});
    const merged = { ...DEFAULT_WORKBENCH_SETTINGS, ...parsed };
    // Fail-closed reload validation on raw persisted URL (never normalizing `%2e%2e`, numeric IPs, or credentials!)
    try {
      const checked = validateWhatsAppSidecarUrl(merged.whatsappSidecarUrl);
      merged.whatsappSidecarUrl = checked.protocol === 'ws:' ? checked.wsUrl : checked.httpBaseUrl;
    } catch {
      merged.whatsappSidecarUrl = DEFAULT_WORKBENCH_SETTINGS.whatsappSidecarUrl;
      merged.whatsappSidecarEnabled = false;
    }
    return WorkbenchSettingsSchema.parse(merged);
  }

  saveWorkbenchSettings(patch: Partial<WorkbenchSettings>): ResolvedSettings {
    const current = this.getWorkbenchSettings();
    const candidateUrl =
      patch.whatsappSidecarUrl !== undefined
        ? patch.whatsappSidecarUrl
        : current.whatsappSidecarUrl;

    // Validate the ORIGINAL unnormalized endpoint BEFORE any URL normalization;
    // reject invalid URLs (including `%2e%2e`, noncanonical numeric loopback, credentials, or non-127.0.0.1)
    // without persisting raw input or silently converting it into an enabled endpoint!
    let canonicalSidecarUrl = current.whatsappSidecarUrl;
    if (
      patch.whatsappSidecarUrl !== undefined ||
      (patch.whatsappSidecarEnabled ?? current.whatsappSidecarEnabled) === true
    ) {
      const validated = validateWhatsAppSidecarUrl(candidateUrl);
      canonicalSidecarUrl = validated.protocol === 'ws:' ? validated.wsUrl : validated.httpBaseUrl;
    }

    const next = WorkbenchSettingsSchema.parse({
      ...current,
      ...patch,
      whatsappSidecarUrl: canonicalSidecarUrl,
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
    // Invalidate even a cached batch across a rapid disable/re-enable cycle.
    if (next.locale !== 'zh-CN' || !next.autoTranslateCover) {
      const previous = this.coverTranslations;
      this.coverTranslations = new AbortController();
      previous.abort();
    }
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

  getCopilotMessages(
    contextKind: string,
    contextId: string,
    maxAgeDays = COPILOT_RETENTION_DAYS
  ): CopilotMessage[] {
    this.maybeRunPeriodicMaintenance();
    const row = this.db
      .prepare(
        'SELECT id, messages_json, updated_at FROM copilot_threads WHERE context_kind = ? AND context_id = ?'
      )
      .get(contextKind, contextId) as
      { id: string; messages_json: string; updated_at: string } | undefined;
    if (!row) return [];

    const all = normalizeOrRecoverThreadMessages(
      row.messages_json,
      row.id,
      row.updated_at
    ) as unknown as CopilotMessage[];
    const fresh = filterNonExpiredCopilotMessages(all, maxAgeDays);
    const serializedFresh = JSON.stringify(fresh);
    if (
      fresh.length === 0 &&
      (row.messages_json ?? '').trim() !== '' &&
      (row.messages_json ?? '').trim() !== '[]'
    ) {
      this.db.prepare('DELETE FROM copilot_threads WHERE id = ?').run(row.id);
    } else if (fresh.length > 0 && serializedFresh !== row.messages_json) {
      this.db
        .prepare('UPDATE copilot_threads SET messages_json = ? WHERE id = ?')
        .run(serializedFresh, row.id);
    }
    return fresh;
  }

  appendCopilotMessages(
    contextKind: string,
    contextId: string,
    modelId: string,
    newMessages: CopilotMessage[],
    maxAgeDays = COPILOT_RETENTION_DAYS
  ): CopilotMessage[] {
    const current = this.getCopilotMessages(contextKind, contextId, maxAgeDays);
    const freshIncoming = filterNonExpiredCopilotMessages(newMessages, maxAgeDays);
    const combined = [...current, ...freshIncoming];
    const id = deterministicId('thd', contextKind, contextId);

    if (combined.length === 0) {
      this.db
        .prepare('DELETE FROM copilot_threads WHERE context_kind = ? AND context_id = ?')
        .run(contextKind, contextId);
      return [];
    }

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

  /**
   * Enforces per-message 30-day retention across all threads (not only thread-level `updated_at`),
   * removing expired individual messages even in recently active threads.
   */
  pruneOldCopilotThreads(maxAgeDays = COPILOT_RETENTION_DAYS): void {
    const allRows = this.db
      .prepare('SELECT id, messages_json, updated_at FROM copilot_threads')
      .all() as Array<{ id: string; messages_json: string; updated_at: string }>;

    const cutoffMs = Date.now() - maxAgeDays * 86_400_000;

    for (const row of allRows) {
      // Normalize/recover malformed or primitive thread payloads BEFORE applying 30-day retention (`P1-15-A`)
      const all = normalizeOrRecoverThreadMessages(
        row.messages_json,
        row.id,
        row.updated_at
      ) as unknown as CopilotMessage[];
      const fresh = filterNonExpiredCopilotMessages(all, maxAgeDays);
      if (fresh.length === 0) {
        // Delete thread only when zero non-expired messages remain (and thread itself is expired or empty)
        const updatedMs = Date.parse(row.updated_at);
        if (all.length > 0 || !Number.isFinite(updatedMs) || updatedMs < cutoffMs) {
          this.db.prepare('DELETE FROM copilot_threads WHERE id = ?').run(row.id);
        }
      } else {
        const nextUpdatedAt = pickNewestNumericIsoTimestamp([
          row.updated_at,
          ...fresh.map((m) => m.createdAt),
        ]);
        const nextJson = JSON.stringify(fresh);
        const prevUpdatedMs = Date.parse(row.updated_at);
        const nextUpdatedMs = Date.parse(nextUpdatedAt);
        if (
          nextJson !== row.messages_json ||
          fresh.length !== all.length ||
          !Number.isFinite(prevUpdatedMs) ||
          prevUpdatedMs < nextUpdatedMs
        ) {
          this.db
            .prepare('UPDATE copilot_threads SET messages_json = ?, updated_at = ? WHERE id = ?')
            .run(nextJson, nextUpdatedAt, row.id);
        }
      }
    }
  }

  private mapSourceRow(row: Record<string, unknown>): SourceRecord {
    return {
      id: String(row.id),
      kind: row.kind as SourceKind,
      platform: String(row.platform),
      canonicalHandle: String(row.canonical_handle),
      connectorId: String(row.connector_id),
      config: safeJsonParse(String(row.config_json), {}),
      muteFromAll: Boolean(row.mute_from_all),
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

  mapItemRow(row: Record<string, unknown>): FeedItem {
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
      durationSec:
        row.duration_sec !== null && row.duration_sec !== undefined
          ? Number(row.duration_sec)
          : null,
      summaryText: String(row.summary_text ?? ''),
      contentMd: String(row.content_md ?? ''),
      fulltextStatus: (row.fulltext_status as FulltextStatus) ?? 'abstract_only',
      pagesCount: Number(row.pages_count),
      medium: row.medium as Medium,
      revision: Number(row.revision),
      detailLoaded: Object.hasOwn(row, 'content_md'),
      transcriptKind: (row.transcript_kind as TranscriptKind) ?? 'none',
      transcript: safeJsonParse<TranscriptSegment[]>(String(row.transcript_json ?? '[]'), []),
      tags: safeJsonParse<string[]>(String(row.tags_json ?? '[]'), []),
      metrics: safeJsonParse<Record<string, number | string>>(String(row.metrics_json ?? '{}'), {}),
      discovery: row.discovery_json
        ? safeJsonParse<DiscoveryMeta | null>(String(row.discovery_json), null)
        : null,
      aiDigestMd: row.ai_digest_md ? String(row.ai_digest_md) : null,
      aiProvenance: (row.ai_provenance as AiProvenance) ?? 'none',
      aiModelId: row.ai_model_id ? String(row.ai_model_id) : null,
      aiGrounding: row.ai_grounding_json
        ? safeJsonParse<ItemDigestGrounding | null>(String(row.ai_grounding_json), null)
        : null,
      isRead: Number(row.is_read) === 1,
      isStarred: Number(row.is_starred) === 1,
      createdAt: String(row.created_at),
    };
  }

  private mapMessageRow(row: Record<string, unknown>): MessageRecord {
    return {
      id: String(row.id),
      platform: row.platform as MessagePlatform,
      seq: Number(row.seq),
      bridgeType: String(row.bridge_type),
      bridgeSourceId: row.bridge_source_id ? String(row.bridge_source_id) : null,
      threadName: String(row.thread_name),
      senderName: String(row.sender_name),
      body: String(row.body),
      isRedacted: Number(row.is_redacted) === 1,
      receivedAt: String(row.received_at),
      isUnread: Number(row.is_unread) === 1,
      priority: (row.priority as 'normal' | 'high' | 'low') ?? 'normal',
      aiLocale: row.ai_locale === 'en-US' || row.ai_locale === 'zh-CN' ? row.ai_locale : undefined,
      aiSummary: row.ai_summary ? String(row.ai_summary) : null,
      aiDraftReply: row.ai_draft_reply ? String(row.ai_draft_reply) : null,
      aiProvenance: (row.ai_provenance as AiProvenance) ?? 'none',
      aiModelId: row.ai_model_id ? String(row.ai_model_id) : null,
      dedupeKey: String(row.dedupe_key),
      meta: safeJsonParse<Record<string, unknown>>(String(row.meta_json ?? '{}'), {}),
    };
  }
}
