import { createHash } from 'node:crypto';
import { existsSync, realpathSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { MeridianDatabase } from './database.js';
import { parseStrictPublicHttpsUrl } from '../shared/url-policy.js';
import { id } from '../shared/workbench.js';
import { MediumSchema } from '../shared/types.js';
import { canonicalUrl, type SnapshotPage } from '../shared/mobile.js';

const url = z
  .string()
  .max(4096)
  .refine((v) => !!parseStrictPublicHttpsUrl(v));
export const captureSchema = z.object({
  url,
  title: z.string().max(1000).optional(),
  summaryText: z.string().max(10000).optional(),
  contentMd: z.string().max(200000).optional(),
  medium: MediumSchema.optional(),
  pdfUrl: url.optional(),
  mediaUrl: url.optional(),
  queue: z.boolean().optional(),
});
export const queueState = z.enum(['none', 'queued', 'completed']);
export const checkpointSchema = z.object({
  itemId: id,
  partId: z
    .string()
    .regex(/^(p[1-9]\d{0,8})?$/)
    .optional(),
  sessionId: id,
  sequence: z.number().int().safe().nonnegative(),
  positionSec: z.number().finite().nonnegative(),
  durationSec: z.number().finite().positive(),
  recordedAt: z.string().datetime().optional(),
  baseUpdatedAt: z.string().datetime().optional(),
  resolveConflict: z.boolean().optional(),
});
const op = { operationId: id };
const item = { ...op, itemId: id };
const batch = z
  .array(
    z.discriminatedUnion('kind', [
      z.object({ ...item, kind: z.literal('setRead'), isRead: z.boolean() }),
      z.object({ ...item, kind: z.literal('setStarred'), isStarred: z.boolean() }),
      z.object({ ...item, kind: z.literal('setDesktopQueue'), state: queueState }),
      captureSchema.extend({ ...op, kind: z.literal('captureUrl'), itemId: id.optional() }),
      z.object({
        ...op,
        kind: z.literal('subscribeSource'),
        url,
        title: id.optional(),
        sourceId: id.optional(),
      }),
      checkpointSchema.extend({ ...op, kind: z.literal('playbackCheckpoint') }),
      z.object({
        ...op,
        kind: z.literal('hubMembership'),
        hubId: id,
        sourceId: id,
        action: z.enum(['add', 'remove']),
        title: id.optional(),
      }),
    ]),
  )
  .max(100);

export class MobileSync {
  constructor(readonly ledger: MeridianDatabase) {}
  get db() {
    return this.ledger.db;
  }
  get cursor() {
    return Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM sync_events').get()!.seq);
  }
  alias(device: string, entity: string, local: string) {
    const row = this.db
      .prepare('SELECT remote_id FROM mobile_aliases WHERE device_id=? AND entity=? AND local_id=?')
      .get(device, entity, local);
    return row ? String(row.remote_id) : local;
  }
  apply(device: string, raw: unknown) {
    const ops = batch.parse(raw);
    const link = (entity: string, local: string | undefined, remote: string) => {
      if (local)
        this.db
          .prepare('INSERT OR REPLACE INTO mobile_aliases VALUES(?,?,?,?)')
          .run(device, local, entity, remote);
    };
    return this.ledger.transaction(() => {
      const receipts = ops.map((p) =>
        this.ledger.withReceipt(p.operationId, device, p.kind, () => {
          const receipt = { operationId: p.operationId, kind: p.kind };
          if (p.kind === 'captureUrl') {
            const saved = this.ledger.captureItem({ ...p, operationId: undefined });
            link('items', p.itemId, saved.id);
            return { ...receipt, itemId: saved.id };
          }
          if (p.kind === 'subscribeSource') {
            const feedUrl = canonicalUrl(p.url);
            const existing = this.db
              .prepare('SELECT id FROM sources WHERE feed_url=? AND subscribed=1')
              .get(feedUrl);
            const sourceId = existing
              ? String(existing.id)
              : this.ledger.upsertSource({
                  kind: 'newsletter',
                  platform: 'rss',
                  canonicalHandle: feedUrl,
                  title: p.title || new URL(feedUrl).hostname,
                  feedUrl,
                  siteUrl: feedUrl,
                  connectorId: 'universal',
                }).record.id;
            link('sources', p.sourceId, sourceId);
            return { ...receipt, sourceId };
          }
          if (p.kind === 'hubMembership') {
            const source = this.alias(device, 'sources', p.sourceId);
            if (p.action === 'add') {
              if (p.title)
                this.db
                  .prepare(
                    'INSERT OR IGNORE INTO interest_hubs(id,title,position) VALUES (?,?,(SELECT count(*) FROM interest_hubs))',
                  )
                  .run(p.hubId, p.title);
              this.db.prepare('INSERT OR IGNORE INTO hub_sources VALUES (?,?)').run(p.hubId, source);
            } else
              this.db
                .prepare('DELETE FROM hub_sources WHERE hub_id=? AND source_id=?')
                .run(p.hubId, source);
            return receipt;
          }
          const itemId = this.alias(device, 'items', p.itemId);
          if (!this.db.prepare('SELECT id FROM items WHERE id=?').get(itemId))
            throw new Error('Unknown item');
          if (p.kind === 'setRead') this.ledger.setReadState({ itemId, isRead: p.isRead });
          if (p.kind === 'setStarred') this.ledger.setStarred({ itemId, isStarred: p.isStarred });
          if (p.kind === 'setDesktopQueue') this.ledger.setDesktopQueueState({ itemId, state: p.state });
          if (p.kind === 'playbackCheckpoint') {
            if (p.positionSec > p.durationSec) throw new Error('Invalid position');
            this.ledger.saveMediaProgress({ ...p, itemId, deviceId: device });
            const progress = this.ledger.getMediaProgress(itemId, p.partId);
            return { ...receipt, itemId, progress };
          }
          return { ...receipt, itemId };
        }),
      );
      return {
        receipts,
        conflicts: receipts.flatMap((r) =>
          'progress' in r && r.progress?.conflict ? [r.progress] : [],
        ),
        cursor: this.cursor,
      };
    });
  }
  item(id: string, detail = false) {
    const record = this.ledger.getItemById(id, detail ? 'full' : 'card');
    if (!record) return null;
    const { localPdfPath, aiGrounding, ...rest } = record;
    let pdfSha256 = localPdfPath?.match(/([0-9a-f]{64})\.pdf$/i)?.[1] ?? null;
    // Older caches may not yet use a content-addressed file name.
    if (
      detail &&
      !pdfSha256 &&
      localPdfPath?.endsWith('.pdf') &&
      existsSync(localPdfPath) &&
      path.dirname(realpathSync(localPdfPath)) === path.join(this.ledger.dataDir, 'pdfs') &&
      statSync(localPdfPath).size <= 41943040
    )
      pdfSha256 = createHash('sha256').update(readFileSync(localPdfPath)).digest('hex');
    return {
      ...rest,
      updatedAtSeq: this.cursor,
      aiGrounding: aiGrounding
        ? {
            ...aiGrounding,
            localPdfPath: null,
            suppliedPageNumbers:
              aiGrounding.localPdfPath === localPdfPath ? aiGrounding.suppliedPageNumbers : undefined,
          }
        : null,
      pdfSha256,
      ...(detail
        ? { pages: this.ledger.getItemPages(id) }
        : { summaryText: rest.summaryText.slice(0, 3000), aiDigestMd: rest.aiDigestMd?.slice(0, 5000) }),
    };
  }
  read(cursor: number | null, limit: number, pageToken?: SnapshotPage) {
    const initial = cursor === null;
    const end = this.cursor;
    if (cursor !== null && cursor > end) return { reset: true, nextCursor: 0 };
    const events = initial
      ? []
      : this.db
          .prepare('SELECT seq,entity,entity_id FROM sync_events WHERE seq>? ORDER BY seq LIMIT ?')
          .all(cursor!, limit);
    const keys = (entity: string) => [
      ...new Set(events.filter((e) => e.entity === entity).map((e) => String(e.entity_id))),
    ];
    const tombstones: { entity: string; id: string }[] = [];
    const collect = <T>(entity: string, ids: string[], get: (id: string) => T | null | undefined): T[] =>
      ids.flatMap((id) => {
        const row = get(id);
        if (row) return [row];
        tombstones.push({ entity, id });
        return [];
      });
    // Each collection advances independently. Rows changed after the first
    // page are deferred to delta replay, including insertions ahead of the key.
    const snapshotSeq = pageToken?.snapshotSeq ?? end;
    if (snapshotSeq > end) return { reset: true, nextCursor: 0 };
    const after: SnapshotPage['after'] = {};
    const page = (table: string, entity: string) => {
      if (!initial) return keys(entity);
      const key = pageToken ? pageToken.after[entity] : '';
      after[entity] = null;
      if (key == null) return [];
      const rows = this.db
        .prepare(
          (entity === 'playback'
            ? 'SELECT DISTINCT item_id AS id FROM media_playback_progress'
            : 'SELECT id FROM ' + table) +
            ' WHERE id > ? AND id NOT IN (SELECT entity_id FROM sync_events WHERE seq > ? AND entity = ?)' +
            (entity === 'sources' ? ' AND subscribed=1' : '') +
            ' ORDER BY id ASC LIMIT ?',
        )
        .all(key, snapshotSeq, entity, limit + 1);
      if (rows.length > limit) after[entity] = String(rows[limit - 1].id);
      return rows.slice(0, limit).map((r) => String(r.id));
    };
    const ids = page('items', 'items');
    const items = collect('items', ids, (id) => this.item(id));
    const sourceIds = page('sources', 'sources');
    const sources = collect('sources', sourceIds, (id) =>
      this.db
        .prepare(
          'SELECT id,title,kind,platform,feed_url AS feedUrl,site_url AS siteUrl,mute_from_all AS muteFromAll,enabled FROM sources WHERE subscribed=1 AND id=?',
        )
        .get(id),
    );
    const hubIds = page('interest_hubs', 'hubs');
    const hubs = collect('hubs', hubIds, (id) => {
      const row = this.db
        .prepare('SELECT id,title,description,position FROM interest_hubs WHERE id=?')
        .get(id);
      return (
        row && {
          ...row,
          sourceIds: this.db
            .prepare('SELECT source_id FROM hub_sources WHERE hub_id=?')
            .all(id)
            .map((r) => r.source_id),
        }
      );
    });
    const briefingIds = page('briefings', 'briefings');
    const briefings = collect('briefings', briefingIds, (id) => {
      const row = this.db.prepare('SELECT result_json FROM briefings WHERE id=?').get(id);
      return (
        row &&
        JSON.parse(String(row.result_json), (key, value) => (key === 'localPdfPath' ? undefined : value))
      );
    });
    const playback = page('media_playback_progress', 'playback').flatMap((id) => {
      const rows = this.db
        .prepare('SELECT part_id FROM media_playback_progress WHERE item_id=?')
        .all(id);
      if (!rows.length && !initial) tombstones.push({ entity: 'playback', id });
      return rows.map((r) => this.ledger.getMediaProgress(id, String(r.part_id)));
    });
    const nextCursor = Number(events.at(-1)?.seq ?? end);
    return {
      items,
      sources,
      hubs,
      briefings,
      playback,
      tombstones,
      nextCursor: initial ? snapshotSeq : nextCursor,
      hasMore: nextCursor < end,
      nextPage: initial && Object.values(after).some((k) => k !== null) ? { snapshotSeq, after } : null,
      discoverySettings: this.ledger.getDiscoverySettings(),
    };
  }
}
