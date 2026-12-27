import { parseStrictPublicHttpsUrl } from '../../../src/shared/url-policy';
import type { SnapshotPage } from '../../../src/shared/mobile';
import {
  cached,
  canonicalUrl,
  content,
  fingerprint,
  mediaPartIdentity,
  orderSample,
  type Checkpoint,
  type Item,
  type Translation,
  type Source,
  type Hub,
  type Brief,
} from '../model';
import { repairCachedItemHtml } from '../html';
type Value = string | number | null;
export interface SQL {
  execSync(sql: string): void;
  runSync(sql: string, ...args: Value[]): unknown;
  getAllSync<T>(sql: string, ...args: Value[]): T[];
  getFirstSync<T>(sql: string, ...args: Value[]): T | null;
  withTransactionSync(fn: () => void): void;
}
type Entity = 'items' | 'sources' | 'hubs' | 'briefings';
type Mutation = { kind: string; operationId: string; itemId?: string; [k: string]: unknown };
type Receipt = { operationId: string; itemId?: string; sourceId?: string; progress?: Checkpoint };
export type Delta = {
  items: Item[];
  sources: Source[];
  hubs: Hub[];
  briefings: Brief[];
  playback: Checkpoint[];
  tombstones: { entity: string; id: string }[];
  nextCursor: number;
  nextPage?: SnapshotPage | null;
  hasMore?: boolean;
  reset?: boolean;
  discoverySettings?: unknown;
};
const schema = `
 PRAGMA journal_mode=WAL;
 PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS preferences(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,url TEXT NOT NULL,data TEXT NOT NULL,remote TEXT UNIQUE);
 CREATE TABLE IF NOT EXISTS hubs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS briefings(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(id UNINDEXED,title,body,tokenize='unicode61');
 CREATE TABLE IF NOT EXISTS item_translations(itemId TEXT,revision INTEGER,targetLocale TEXT,fingerprint TEXT,data TEXT,PRIMARY KEY(itemId,revision,targetLocale));
 CREATE TABLE IF NOT EXISTS media_playback_progress(itemId TEXT,partId TEXT,sessionId TEXT,sequence INTEGER,data TEXT,PRIMARY KEY(itemId,partId));
 CREATE TABLE IF NOT EXISTS sessions(itemId TEXT,partId TEXT,device TEXT,session TEXT,sequence INTEGER,PRIMARY KEY(itemId,partId,device,session));
 CREATE TABLE IF NOT EXISTS failed_operations(operationId TEXT PRIMARY KEY,data TEXT NOT NULL,reason TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS captured_shares(url TEXT PRIMARY KEY,itemId TEXT,createdAt TEXT);
 CREATE TABLE IF NOT EXISTS outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT,operationId TEXT UNIQUE NOT NULL,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,updated INTEGER,data TEXT);
 DELETE FROM conversations WHERE updated < (unixepoch()-2592000)*1000;
`;
export class Store {
  private removalListeners = new Set<(id: string) => void>();
  onItemRemoved(listener: (id: string) => void) {
    this.removalListeners.add(listener);
    return () => this.removalListeners.delete(listener);
  }
  constructor(
    readonly db: SQL,
    readonly uuid: () => string,
  ) {
    db.execSync(schema);
    if (db.getFirstSync<{ user_version: number }>('PRAGMA user_version')!.user_version < 2)
      db.withTransactionSync(() => {
        // Preserve rowids, including the external FTS mapping.
        db.execSync(`
          CREATE TABLE items_v2(id TEXT PRIMARY KEY,url TEXT NOT NULL,data TEXT NOT NULL,remote TEXT UNIQUE);
          INSERT INTO items_v2(rowid,id,url,data,remote) SELECT rowid,id,url,data,remote FROM items;
          DROP TABLE items;
          ALTER TABLE items_v2 RENAME TO items;
          CREATE INDEX items_url ON items(url);
          UPDATE items SET data=json_set(data,'$.aiGrounding.suppliedPageNumbers',json('[6,13]'))
          WHERE id='demo0' AND remote IS NULL AND json_extract(data,'$.sample')=1;
          PRAGMA user_version=2;`);
      });
    if (db.getFirstSync<{ user_version: number }>('PRAGMA user_version')!.user_version < 3)
      db.withTransactionSync(() => {
        const rows = db.getAllSync<{ id: string; data: string }>(
          "SELECT id,data FROM items WHERE COALESCE(json_extract(data,'$.sample'),0)<>1",
        );
        for (const row of rows) {
          const current = JSON.parse(row.data) as Item;
          const repaired = repairCachedItemHtml(current);
          if (!repaired.changed) continue;
          const value = repaired.item.digestTag
            ? { ...repaired.item, digestTag: cached(repaired.item.digestTag) }
            : repaired.item;
          db.runSync('UPDATE items SET data=? WHERE id=?', JSON.stringify(value), row.id);
          db.runSync('DELETE FROM items_fts WHERE rowid=(SELECT rowid FROM items WHERE id=?)', row.id);
          db.runSync(
            'INSERT INTO items_fts(rowid,id,title,body) SELECT rowid,id,?,? FROM items WHERE id=?',
            value.title,
            (value.sourceTitle || '') + ' ' + content(value),
            row.id,
          );
        }
        db.execSync('PRAGMA user_version=3;');
      });
  }
  pref<T>(key: string, fallback: T): T {
    const row = this.db.getFirstSync<{ data: string }>('SELECT data FROM preferences WHERE id=?', key);
    return row ? JSON.parse(row.data) : fallback;
  }
  save(key: string, v: unknown) {
    this.db.runSync('INSERT OR REPLACE INTO preferences VALUES(?,?)', key, JSON.stringify(v));
  }
  all<T>(table: Entity) {
    return this.db
      .getAllSync<{ data: string }>('SELECT data FROM ' + table + ' ORDER BY rowid DESC')
      .map((r) => JSON.parse(r.data) as T);
  }
  put(table: Exclude<Entity, 'items'>, v: Source | Hub | Brief) {
    this.db.runSync('INSERT OR REPLACE INTO ' + table + ' VALUES(?,?)', v.id, JSON.stringify(v));
  }
  by(field: 'url' | 'remote' | 'id', value: string): Item | undefined {
    const r = this.db.getFirstSync<{ data: string }>(
      'SELECT data FROM items WHERE ' + field + '=?' + (field === 'url' ? ' AND remote IS NULL' : ''),
      value,
    );
    return (r && JSON.parse(r.data)) || undefined;
  }
  get(id: string) {
    return this.by('id', id) ?? this.by('remote', id);
  }
  putItem(v: Item) {
    const value = v.sample ? v : repairCachedItemHtml(v).item;
    const url = canonicalUrl(v.url);
    this.db.runSync(
      'INSERT INTO items VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,url=excluded.url,remote=excluded.remote',
      v.id,
      url,
      JSON.stringify(value.digestTag ? { ...value, digestTag: cached(value.digestTag) } : value),
      value.remoteId ?? null,
    );
    this.db.runSync('DELETE FROM items_fts WHERE rowid=(SELECT rowid FROM items WHERE id=?)', value.id);
    this.db.runSync(
      'INSERT INTO items_fts(rowid,id,title,body) SELECT rowid,id,?,? FROM items WHERE id=?',
      value.title,
      (value.sourceTitle || '') + ' ' + content(value),
      value.id,
    );
  }
  search(q: string) {
    const tokens = q.match(/[\p{L}\p{N}]+/gu)?.slice(0, 10) ?? [];
    if (!tokens.length) return [];
    const fts = tokens.map((t) => '"' + t + '"*').join(' AND ');
    return this.db
      .getAllSync<{ id: string }>(
        'SELECT id FROM items_fts WHERE items_fts MATCH ? UNION SELECT id FROM items_fts WHERE instr(title,?) OR instr(body,?) LIMIT 100',
        fts,
        q,
        q,
      )
      .map((r) => this.get(r.id)!);
  }
  enqueue(kind: string, fields: object) {
    const op: Mutation = { ...fields, kind, operationId: this.uuid() };
    // Subscription receipts map desktop IDs to local IDs for incoming deltas.
    // Resolve the inverse for both new writes and replays, even on older installs.
    if (kind === 'hubMembership' && typeof op.sourceId === 'string') {
      const confirmed = this.db.getFirstSync<{ remote: string }>(
        "SELECT substr(id, 8) AS remote FROM preferences WHERE id LIKE 'source:%' AND data=? ORDER BY rowid DESC LIMIT 1",
        JSON.stringify(op.sourceId),
      );
      if (confirmed) op.sourceId = confirmed.remote;
    }
    this.db.runSync(
      'INSERT INTO outbox(operationId,data) VALUES(?,?)',
      op.operationId,
      JSON.stringify(op),
    );
  }
  pending() {
    return this.db
      .getAllSync<{ data: string }>('SELECT data FROM outbox ORDER BY seq')
      .map((r) => JSON.parse(r.data) as Mutation);
  }
  // Rebuild the device-scoped aliases before any dependent writes. The whole
  // transition, including the marker, can be retried after a SecureStore write.
  bindDevice(deviceId: string) {
    if (this.pref('pairedDevice', '') === deviceId) return;
    this.db.withTransactionSync(() => {
      const ops = [...this.failures().map((r) => JSON.parse(r.data) as Mutation), ...this.pending()];
      this.db.execSync(
        "DELETE FROM outbox; DELETE FROM failed_operations; DELETE FROM preferences WHERE id LIKE 'sent:%';",
      );

      for (const op of ops) {
        const item = op.itemId ? this.get(op.itemId) : undefined;
        if (item) {
          if (item.remoteId) {
            if (op.kind === 'captureUrl') continue;
            op.itemId = item.remoteId;
          } else {
            if (!this.canSend(item)) {
              this.putItem({ ...item, localOnly: true });
              continue;
            }
            this.ensureRemote(item);
            if (op.kind === 'captureUrl') continue;
          }
        }
        this.enqueue(op.kind, op);
      }
      this.save('cursor', null);
      this.save('pairedDevice', deviceId);
    });
  }
  private canSend(item: Item) {
    return !!item.remoteId || !!parseStrictPublicHttpsUrl(item.url);
  }
  private ensureRemote(item: Item, queue = false) {
    if (!this.canSend(item) || item.remoteId || this.pref('sent:' + item.id, false)) return;
    const { title, summaryText, contentMd, medium, pdfUrl, mediaUrl } = item;
    this.enqueue('captureUrl', {
      itemId: item.id,
      url: item.url,
      title: title.slice(0, 1000),
      medium,
      summaryText: summaryText?.slice(0, 10000),
      contentMd: contentMd?.slice(0, 120000),
      pdfUrl: pdfUrl && parseStrictPublicHttpsUrl(pdfUrl) ? pdfUrl : undefined,
      mediaUrl: mediaUrl && parseStrictPublicHttpsUrl(mediaUrl) ? mediaUrl : undefined,
      queue,
    });
    this.save('sent:' + item.id, true);
  }
  capture(raw: string, title?: string, body?: string) {
    const url = canonicalUrl(raw);
    const share = this.db.getFirstSync<{ itemId: string }>(
      'SELECT itemId FROM captured_shares WHERE url=?',
      url,
    );
    const existing = share && this.get(share.itemId);
    if (existing) return existing;
    // A share has no desktop ID. Reuse a single existing target only when
    // unambiguous. Incoming desktop rows never bind to each other by URL.
    const matches = this.db.getAllSync<{ id: string }>('SELECT id FROM items WHERE url=? LIMIT 2', url);
    if (matches.length > 1 && !this.by('url', url))
      throw Error('多个条目使用此链接，请在资料库选择要加入稍后再看的条目');
    let item = this.by('url', url) ?? (matches.length === 1 ? this.get(matches[0].id) : undefined);
    const arxiv = url.startsWith('https://arxiv.org/abs/');
    const pdfUrl = arxiv ? url.replace('/abs/', '/pdf/') : /\.pdf(?:\?|$)/i.test(url) ? url : undefined;
    item = {
      ...(item ?? {
        id: this.uuid(),
        url,
        title: title || url,
        summaryText: body || '',
        contentMd: body,
        publishedAt: new Date().toISOString(),
        revision: 1,
        pdfUrl,
        medium: pdfUrl
          ? 'paper'
          : /youtube\.com|bilibili\.com|\.mp4/i.test(url)
            ? 'video'
            : /\.mp3/.test(url)
              ? 'audio'
              : 'article',
      }),
      localOnly: !item?.remoteId && !parseStrictPublicHttpsUrl(url),
      desktopQueueState: 'queued',
      delivered: false,
    };
    const value = item;
    this.db.withTransactionSync(() => {
      this.db.runSync(
        'INSERT OR REPLACE INTO captured_shares VALUES (?,?,?)',
        url,
        value.id,
        value.publishedAt,
      );
      this.putItem(value);
      if (value.localOnly) return;
      this.ensureRemote(value);
      this.enqueue('setDesktopQueue', { itemId: value.remoteId ?? value.id, state: 'queued' });
    });
    return value;
  }
  change(id: string, field: 'isRead' | 'isStarred' | 'desktopQueueState', value: boolean | string) {
    const item = this.get(id);
    if (!item) return;
    this.db.withTransactionSync(() => {
      this.ensureRemote(item);
      const queue = field === 'desktopQueueState';
      this.putItem({
        ...item,
        localOnly: !this.canSend(item),
        [field]: value,
        ...(queue ? { delivered: false } : {}),
      });
      if (!this.canSend(item)) return;
      this.enqueue(queue ? 'setDesktopQueue' : field === 'isRead' ? 'setRead' : 'setStarred', {
        itemId: item.remoteId ?? id,
        [queue ? 'state' : field]: value,
      });
    });
  }
  progress(id: string, part = mediaPartIdentity(this.get(id)?.url ?? '')): Checkpoint | undefined {
    const row = this.db.getFirstSync<{ data: string }>(
      'SELECT data FROM media_playback_progress WHERE itemId=? AND partId=?',
      id,
      part,
    );
    return row ? JSON.parse(row.data) : undefined;
  }
  checkpoint(sample: Checkpoint, remote = false) {
    const { itemId, partId, deviceId = '', sessionId = '', sequence = 0 } = sample;
    // Snapshot collections page independently. Remote progress can precede its item.
    const current = remote ? undefined : this.get(itemId);
    if (!remote && !current) return;
    const old = this.progress(itemId, partId);
    const seen = this.db.getFirstSync<{ sequence: number }>(
      'SELECT sequence FROM sessions WHERE itemId=? AND partId=? AND device=? AND session=?',
      itemId,
      partId,
      deviceId,
      sessionId,
    );
    const action = remote ? 'accept' : orderSample(old ?? null, sample, seen?.sequence);
    if (action === 'ignore') return;
    const value =
      action === 'conflict'
        ? { ...old!, conflict: sample }
        : remote
          ? sample
          : { ...sample, conflict: sample.resolveConflict ? undefined : old?.conflict };
    const apply = () => {
      this.db.runSync(
        'INSERT OR REPLACE INTO media_playback_progress VALUES(?,?,?,?,?)',
        itemId,
        partId,
        value.sessionId || '',
        value.sequence || 0,
        JSON.stringify(value),
      );
      this.db.runSync(
        'INSERT OR REPLACE INTO sessions VALUES(?,?,?,?,?)',
        itemId,
        partId,
        deviceId,
        sessionId,
        Math.max(sequence, seen?.sequence ?? -1),
      );
      if (current && this.canSend(current)) {
        this.ensureRemote(current);
        this.enqueue('playbackCheckpoint', { ...sample, itemId: current.remoteId ?? itemId });
      }
    };
    if (remote) apply();
    else this.db.withTransactionSync(apply);
  }
  translation(item: Item, locale: string, v?: Translation): Translation | undefined {
    const args = [item.id, item.revision, locale, fingerprint(content(item))];
    if (v) {
      const live = this.get(item.id);
      if (!live || live.revision !== item.revision || content(live) !== content(item)) return;
      this.db.runSync(
        'INSERT OR REPLACE INTO item_translations VALUES(?,?,?,?,?)',
        ...args,
        JSON.stringify({ ...v, provenance: cached(v.provenance) }),
      );
      return v;
    }
    const r = this.db.getFirstSync<{ data: string }>(
      'SELECT data FROM item_translations WHERE itemId=? AND revision=? AND targetLocale=? AND fingerprint=?',
      ...args,
    );
    if (!r) return;
    const value: Translation = JSON.parse(r.data);
    return { ...value, provenance: cached(value.provenance) };
  }
  failures() {
    return this.db.getAllSync<{ operationId: string; reason: string; data: string }>(
      'SELECT * FROM failed_operations ORDER BY rowid',
    );
  }
  isolate(op: Mutation, reason: string) {
    this.db.withTransactionSync(() => {
      this.db.runSync(
        'INSERT OR REPLACE INTO failed_operations VALUES(?,?,?)',
        op.operationId,
        JSON.stringify(op),
        reason,
      );
      this.db.runSync('DELETE FROM outbox WHERE operationId=?', op.operationId);
    });
  }
  retry() {
    this.db.withTransactionSync(() => {
      this.db.runSync(
        'INSERT OR IGNORE INTO outbox(operationId,data) SELECT operationId,data FROM failed_operations ORDER BY rowid',
      );
      this.db.runSync('DELETE FROM failed_operations');
    });
  }
  acknowledge(receipts: Receipt[]) {
    this.db.withTransactionSync(() => {
      const latestQueue = new Map<string, string>();
      for (const op of this.pending())
        if (op.kind === 'setDesktopQueue' && op.itemId)
          latestQueue.set(this.get(op.itemId)?.id ?? op.itemId, op.operationId);
      for (const r of receipts) {
        const row = this.db.getFirstSync<{ data: string }>(
          'SELECT data FROM outbox WHERE operationId=?',
          r.operationId,
        );
        if (!row) continue;
        const op: Mutation = JSON.parse(row.data);
        const local = op.itemId && this.get(op.itemId);
        if (local && r.itemId) {
          this.putItem({
            ...local,
            remoteId: r.itemId,
            delivered: latestQueue.get(local.id) === r.operationId || local.delivered,
          });
        }
        if (r.sourceId && op.sourceId) this.save('source:' + r.sourceId, op.sourceId);
        this.db.runSync('DELETE FROM outbox WHERE operationId=?', r.operationId);
      }
    });
  }
  mergeDetail(row: Item) {
    const current = this.get(row.id);
    if (
      !current ||
      row.revision < current.revision ||
      (row.updatedAtSeq ?? -1) < (current.updatedAtSeq ?? -1)
    )
      return;
    // Only the mutation/change stream owns flags. A detail fetch can overlap
    // both a local edit and its receipt, even at the same desktop sequence.
    this.merge(
      {
        items: [
          {
            ...row,
            isRead: current.isRead,
            isStarred: current.isStarred,
            desktopQueueState: current.desktopQueueState,
            delivered: current.delivered,
          },
        ],
        playback: [],
        sources: [],
        briefings: [],
        hubs: [],
        tombstones: [],
        nextCursor: 0,
      },
      undefined,
      true,
    );
  }
  merge(delta: Delta, cursor?: number, detail = false) {
    const removed: string[] = [];
    this.db.withTransactionSync(() => {
      const sourceId = (id: string) => this.pref('source:' + id, id);
      const pending = this.pending();
      for (const s of delta.sources) {
        this.save('remote-source:' + sourceId(s.id), true);
        this.put('sources', {
          ...s,
          id: sourceId(s.id),
          muteFromAll: this.pref('muted:' + sourceId(s.id), !!s.muteFromAll),
        });
      }
      for (const h of delta.hubs) this.put('hubs', { ...h, sourceIds: h.sourceIds.map(sourceId) });
      for (const b of delta.briefings) this.put('briefings', b);
      for (const row of delta.items) {
        if (!/^https?:\/\//i.test(row.url)) continue;
        try {
          canonicalUrl(row.url);
        } catch {
          continue;
        }
        const old =
          this.by('remote', row.id) ?? this.by('id', row.id) ?? this.by('url', canonicalUrl(row.url));
        const next = {
          ...old,
          ...row,
          id: old?.id ?? row.id,
          sourceId: row.sourceId ? sourceId(row.sourceId) : old?.sourceId,
          remoteId: row.id,
          localOnly: false,
          delivered: detail ? old?.delivered : true,
        };
        if (row.aiDigestMd !== undefined && row.aiDigestMd !== old?.aiDigestMd)
          next.digestTag = row.digestTag;
        if (old?.pdfUri && !row.pdfSha256) next.pdfSha256 = old.pdfSha256;
        if (old && !row.contentMd && old.revision === row.revision) {
          next.contentMd = old.contentMd;
          next.transcript = old.transcript;
        }
        if (old && old.pdfSha256 && row.pdfSha256 && row.pdfSha256 !== old.pdfSha256) {
          next.pdfUri = undefined;
          next.pages = row.pages;
        }
        for (const op of pending.filter((p) => p.itemId === next.id || p.itemId === row.id)) {
          if (op.kind === 'setStarred') next.isStarred = !!op.isStarred;
          if (op.kind === 'setRead') next.isRead = !!op.isRead;
          if (op.kind === 'setDesktopQueue') {
            next.desktopQueueState = op.state as Item['desktopQueueState'];
            next.delivered = false;
          }
        }
        this.putItem(next);
        if (row.fullTranslation && row.fullTranslation.revision === next.revision)
          this.translation(next, row.fullTranslation.targetLocale, {
            blocks: row.fullTranslation.blocks,
            provenance: {
              who: '桌面 ' + row.fullTranslation.provenance,
              scope: '正文',
              origin: '桌面实时',
            },
          });
      }
      for (const p of delta.playback) {
        const local = this.get(p.itemId)?.id ?? p.itemId;
        if (
          !pending.some(
            (op) =>
              op.kind === 'playbackCheckpoint' &&
              (op.itemId === local || op.itemId === p.itemId) &&
              op.partId === p.partId,
          )
        )
          this.checkpoint({ ...p, itemId: local }, true);
      }
      for (const t of delta.tombstones) {
        if (t.entity === 'sources') this.db.runSync('DELETE FROM sources WHERE id=?', sourceId(t.id));
        if (t.entity === 'hubs' || t.entity === 'briefings')
          this.db.runSync('DELETE FROM ' + t.entity + ' WHERE id=?', t.id);
        if (t.entity === 'playback')
          this.db.runSync(
            'DELETE FROM media_playback_progress WHERE itemId=?',
            this.get(t.id)?.id ?? t.id,
          );
        if (t.entity === 'items') {
          const i = this.get(t.id);
          if (
            i &&
            !i.isStarred &&
            !i.desktopQueueState?.match(/queued|completed/) &&
            !pending.some((p) => p.itemId === i.id)
          ) {
            this.db.runSync('DELETE FROM items_fts WHERE id=?', i.id);
            this.db.runSync('DELETE FROM items WHERE id=?', i.id);
            removed.push(i.id);
          }
        }
      }
      if (delta.discoverySettings) this.save('discoverySettings', delta.discoverySettings);
      if (cursor !== undefined) this.save('cursor', cursor);
    });
    // Notify the player only after commit, and only for items actually removed.
    for (const id of removed) for (const listener of this.removalListeners) listener(id);
  }
}
