import { local } from '../mobile/tests/local.js';
import { DatabaseSync } from 'node:sqlite';
import { pairingInvitation } from '../src/shared/mobile.js';
import { beginPairing, rpc } from '../mobile/src/sync/transport.js';
function invitation(v: ReturnType<MobileBridgeServer['createMobilePairingInvite']>) {
  return '127.0.0.1:' + v.port + '#' + [v.inviteId, v.secret, v.desktopId].join('.');
}
import { describe, it, expect, vi } from 'vitest';
import { MeridianDatabase } from '../src/core/database.js';
import { initializeDatabaseSchema } from '../src/core/schema.js';
import { MobileBridgeServer } from '../src/core/mobile-bridge.js';
import { queryStream } from '../src/core/pipelines/streams.js';
import { mediaPartIdentity, videoIdentity } from '../src/shared/reading.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
describe('mobile v2', () => {
  it('upgrades v27, retains legacy playback, isolates parts, stale sessions, rewinds and concurrent devices', () => {
    const db = new MeridianDatabase('', ':memory:');
    try {
      const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
      expect(videoIdentity(url + '?p=1')).toBe(videoIdentity(url));
      expect(mediaPartIdentity(url + '?p=2')).toBe('p2');
      expect(videoIdentity(url + '?p=2')).not.toBe(videoIdentity(url + '?p=3'));
      const itemId = db.captureItem({ url }).id;
      db.db.exec(`DELETE FROM schema_migrations WHERE version=28;
       DROP TABLE media_playback_progress;
       CREATE TABLE media_playback_progress(item_id TEXT PRIMARY KEY,position_sec REAL,duration_sec REAL,updated_at TEXT);
       DROP INDEX idx_queue;
       ALTER TABLE items DROP COLUMN desktop_queue_state;
       ALTER TABLE items DROP COLUMN desktop_completed_at;
       ALTER TABLE items DROP COLUMN desktop_queued_at;
       ALTER TABLE items DROP COLUMN playback_part;`);
      db.db
        .prepare('INSERT INTO media_playback_progress VALUES(?,?,?,?)')
        .run(itemId, 300, 2000, '2025-12-01T00:00:00Z');
      initializeDatabaseSchema(db.db, true);
      expect(db.getMediaProgress(itemId)?.positionSec).toBe(300);
      expect(db.getItemById(itemId)?.desktopQueueState).toBe('none');
      const checkpoint = {
        itemId,
        partId: 'p2',
        positionSec: 900,
        durationSec: 2000,
        sessionId: 'a',
        sequence: 1,
      };
      db.saveMediaProgress(checkpoint);
      db.saveMediaProgress({ ...checkpoint, sequence: 3, positionSec: 480 });
      db.saveMediaProgress({ ...checkpoint, sequence: 2 });
      expect(db.getMediaProgress(itemId, 'p2')?.positionSec).toBe(480);
      db.saveMediaProgress({ ...checkpoint, sessionId: 'b', positionSec: 460 });
      db.saveMediaProgress({ ...checkpoint, sequence: 4 });
      db.saveMediaProgress({ ...checkpoint, deviceId: 'phone', sessionId: 'c' });
      expect(db.getMediaProgress(itemId, 'p2')).toMatchObject({
        positionSec: 460,
        conflict: { positionSec: 900 },
      });
      expect(db.getMediaProgress(itemId)?.positionSec).toBe(300);
    } finally {
      db.close();
    }
  });
  it('expires invitations, enforces rate limits, rejects devices and rolls back a failed batch', async () => {
    const db = new MeridianDatabase('', ':memory:');
    const server = new MobileBridgeServer(db);
    try {
      await server.start(0);
      const request = (v: ReturnType<typeof server.createMobilePairingInvite>) =>
        beginPairing(invitation(v), 'test', 'ios');
      const expired = server.createMobilePairingInvite();
      const date = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expired.expiresAt) + 1);
      await expect(request(expired)).rejects.toThrow('过期');
      date.mockRestore();
      const pending = await request(server.createMobilePairingInvite());
      server.approve(server.state().pendingApproval!.requestId, false);
      await expect(pending.poll()).rejects.toThrow('拒绝');
      expect(server.state().devices).toEqual([]);
      const invite = server.createMobilePairingInvite();
      for (let i = 0; i < 3; i++)
        await expect(request({ ...invite, desktopId: '0'.repeat(64) })).rejects.toThrow('验证');
      await expect(request(invite)).rejects.toThrow('过多');
      expect(() =>
        server.sync.apply('test', [
          { kind: 'captureUrl', operationId: 'a', url: 'https://example.org' },
          { kind: 'setRead', operationId: 'b', itemId: 'missing', isRead: true },
        ]),
      ).toThrow();
      expect(db.countVisibleLedgerItems()).toBe(0);
      expect(db.db.prepare('SELECT * FROM mobile_operation_receipts').all()).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await server.stop();
      db.close();
    }
  });
  it('adds a synced source to a new hub after re-pairing without the old device alias', () => {
    const db = new MeridianDatabase('', ':memory:');
    const phone = new DatabaseSync(':memory:');
    try {
      const { sync } = new MobileBridgeServer(db);
      const store = local(phone);
      store.bindDevice('first');
      const source = { id: 'phone-source', title: 'News', feedUrl: 'https://example.org/rss' };
      store.put('sources', source);
      store.enqueue('subscribeSource', { sourceId: source.id, url: source.feedUrl });
      const { receipts } = sync.apply('first', store.pending());
      if (!('sourceId' in receipts[0])) throw Error('Missing subscription receipt');
      store.acknowledge([receipts[0]]);
      const remote = sync.alias('first', 'sources', source.id);
      expect(remote).not.toBe(source.id);
      store.merge({
        sources: [{ ...source, id: remote }], hubs: [], items: [], briefings: [],
        playback: [], tombstones: [], nextCursor: sync.cursor,
      });
      const paired = local(phone);
      paired.bindDevice('second');
      expect(paired.pending()).toEqual([]);
      expect(sync.alias('second', 'sources', source.id)).toBe(source.id);
      expect(paired.pref('remote-source:' + source.id, false)).toBe(true);
      const start = sync.cursor;
      paired.enqueue('hubMembership', {
        sourceId: source.id, hubId: 'new-hub', title: 'News', action: 'add',
      });
      sync.apply('second', paired.pending());
      expect(sync.read(start, 100).hubs?.[0].sourceIds).toEqual([remote]);
      expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      phone.close();
      db.close();
    }
  });
  it('includes source, hub and membership tombstones in cursor deltas', () => {
    const db = new MeridianDatabase('', ':memory:');
    try {
      const { sync } = new MobileBridgeServer(db);
      const start = sync.cursor;
      const ops = [
        {
          kind: 'subscribeSource',
          operationId: 'source',
          url: 'https://example.org/feed',
          sourceId: 's',
        },
        {
          kind: 'hubMembership',
          operationId: 'hub',
          action: 'add',
          sourceId: 's',
          hubId: 'h',
          title: 'Test',
        },
      ];
      sync.apply('test', ops);
      const page = sync.read(start, 100);
      expect(page.sources).toHaveLength(1);
      expect(page.hubs?.[0].sourceIds).toEqual([page.sources?.[0].id]);
      db.db.exec("DELETE FROM interest_hubs WHERE id='h'");
      expect(sync.read(page.nextCursor, 100).tombstones).toContainEqual({ entity: 'hubs', id: 'h' });
    } finally {
      db.close();
    }
  });
  it('pairs once, gates sync, replays receipts, tracks deltas, serves verified PDFs and delegates bounded AI', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'meridian-sync-'));
    const db = new MeridianDatabase(dir);
    const ai = vi.fn(async () => ({
      ok: true as const,
      text: 'answer',
      provenance: 'codex' as const,
      modelId: null,
    }));
    let bridge = new MobileBridgeServer(db, ai);
    try {
      const port = await bridge.start(0);
      const host = 'http://127.0.0.1:' + port + '/api/mobile/v2/';
      expect((await fetch(host + 'status')).status).toBe(403);
      const invite = bridge.createMobilePairingInvite();
      const nativeFetch = globalThis.fetch;
      const wire: string[] = [];
      const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, opts) => {
        const r = await nativeFetch(url, opts);
        wire.push(
          String(url),
          JSON.stringify(opts?.headers),
          String(opts?.body),
          await r.clone().text(),
        );
        return r;
      });
      const pending = await beginPairing(
        pairingInvitation('127.0.0.1', invite).url,
        'test-device-vivo',
        'android',
      );
      expect(pending.code).toMatch(/^\d{6}$/);
      expect(bridge.state().pendingApproval?.code).toBe(pending.code);
      await expect(beginPairing(invitation(invite), 'test-device-vivo', 'android')).rejects.toThrow(
        '过期',
      );
      expect(await pending.poll()).toBeUndefined();
      bridge.approve(bridge.state().pendingApproval!.requestId);
      const auth = (await pending.poll())!;
      const json = (path: string, data?: unknown) => rpc<any>(auth, path, data);
      expect(db.db.prepare('SELECT token_hash FROM mobile_paired_devices').get()?.token_hash).toBe(
        createHash('sha256').update(Buffer.from(auth.sessionKey, 'hex')).digest('hex'),
      );
      expect((await json('status')).protocolVersion).toBe(2);
      const [, opts] = calls.mock.calls.at(-1)!;
      const staleResponse = wire.at(-1)!;
      calls.mockResolvedValueOnce(new Response(staleResponse));
      await expect(json('status')).rejects.toThrow();
      await bridge.stop();
      bridge = new MobileBridgeServer(db, ai);
      auth.host = 'http://127.0.0.1:' + (await bridge.start(0));
      const endpoint = auth.host + '/api/mobile/v2/rpc';
      expect(bridge.createMobilePairingInvite().desktopId).toBe(invite.desktopId);
      expect((await nativeFetch(endpoint, opts)).status).toBe(403);
      const damaged = JSON.parse(String(opts!.body));
      damaged.box = (damaged.box[0] === 'A' ? 'B' : 'A') + damaged.box.slice(1);
      expect((await nativeFetch(endpoint, { ...opts, body: JSON.stringify(damaged) })).status).toBe(403);
      const start = (await json('snapshot')).nextCursor;
      const mutations = [
        {
          operationId: '1',
          kind: 'captureUrl',
          itemId: 'a',
          url: 'https://example.org/one',
          contentMd: 'Full text',
        },
        { operationId: '2', kind: 'setStarred', itemId: 'a', isStarred: true },
        { operationId: '3', kind: 'setRead', itemId: 'a', isRead: true },
      ];
      const first = await json('mutations', { mutations });
      expect(await json('mutations', { mutations })).toEqual(first);
      const itemId = first.receipts[0].itemId;
      expect(queryStream(db, { scope: { kind: 'desktop-queue' } }).total).toBe(1);
      expect(await json('items/' + itemId)).toMatchObject({
        sourceId: null,
        isRead: true,
        isStarred: true,
        contentMd: 'Full text',
      });
      const delta = await json('changes?cursor=' + start);
      expect(delta.items).toHaveLength(1);
      expect((await json('changes?cursor=' + delta.nextCursor)).items).toHaveLength(0);
      db.setDesktopQueueState({ itemId, state: 'completed', operationId: 'complete' });
      db.setDesktopQueueState({ itemId, state: 'queued' });
      db.setDesktopQueueState({ itemId, state: 'completed', operationId: 'complete' });
      expect(bridge.queueCount).toBe(1);
      const pdf = Buffer.from('%PDF-1.4 sample paper');
      const file = path.join(dir, 'pdfs', 'test.pdf');
      writeFileSync(file, pdf);
      db.savePaperExtraction(itemId, file, [{ page: 1, text: 'test' }]);
      const result = await json('pdf/' + itemId);
      expect(result.sha).toBe(createHash('sha256').update(pdf).digest('hex'));
      expect(Buffer.from(result.bytes).toString()).toBe(pdf.toString());
      expect(JSON.stringify(await json('items/' + itemId))).not.toContain(dir);
      for (const kind of ['ask', 'summarize', 'translate'])
        expect((await json('ai/' + kind, { itemId, question: 'Why?' })).text).toBe('answer');
      await expect(json('ai/ask', { text: 'x'.repeat(25000) })).rejects.toThrow('400');
      expect(ai).toHaveBeenCalledTimes(3);
      bridge.revoke(auth.deviceId);
      await expect(json('status')).rejects.toThrow('撤销');
      for (const value of [
        invite.secret,
        auth.sessionKey,
        'Why?',
        'Full text',
        '%PDF',
        'Bearer ',
        'test-device-vivo',
        'example.org',
      ])
        expect(wire.join(' ')).not.toContain(value);
    } finally {
      vi.restoreAllMocks();
      await bridge.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('mobile snapshot and playback regressions', () => {
  it('retains unchanged items after deletion and reordering between keyset pages', () => {
    const db = new MeridianDatabase('', ':memory:');
    try {
      const { sync } = new MobileBridgeServer(db);
      for (let i = 0; i < 101; i++) db.captureItem({ url: 'https://example.org/' + i });
      const first = sync.read(null, 100);
      expect(first.items).toHaveLength(100);
      const deleted = first.items![0].id;
      db.db.prepare('DELETE FROM items WHERE id=?').run(deleted);
      db.setStarred({ itemId: first.items![1].id, isStarred: true });
      const last = sync.read(null, 100, first.nextPage!);
      expect(last.nextCursor).toBe(first.nextCursor);
      expect(last.items).toHaveLength(1);
      const delta = sync.read(last.nextCursor, 100);
      const ids = new Set([...first.items!, ...last.items!].map((r) => r.id));
      for (const t of delta.tombstones!) if (t.entity === 'items') ids.delete(t.id);
      expect(ids).toEqual(
        new Set(
          db.db
            .prepare('SELECT id FROM items')
            .all()
            .map((r) => r.id),
        ),
      );
    } finally {
      db.close();
    }
  });
  it('rejects stale takeovers and resolutions without rolling back the session maximum', () => {
    const db = new MeridianDatabase('', ':memory:');
    try {
      const itemId = db.captureItem({ url: 'https://example.org/watch.mp4' }).id;
      const mobile = {
        itemId,
        deviceId: 'phone',
        sessionId: 'm',
        sequence: 8,
        positionSec: 900,
        durationSec: 1500,
      };
      db.saveMediaProgress(mobile);
      db.saveMediaProgress({
        ...mobile,
        deviceId: 'desktop',
        sessionId: 'd',
        sequence: 1,
        baseUpdatedAt: db.getMediaProgress(itemId)!.updatedAt,
        positionSec: 950,
      });
      for (const resolveConflict of [true, false])
        db.saveMediaProgress({
          ...mobile,
          resolveConflict,
          sequence: 7,
          baseUpdatedAt: db.getMediaProgress(itemId)!.updatedAt,
        });
      expect(db.getMediaProgress(itemId)).toMatchObject({ positionSec: 950, deviceId: 'desktop' });
      expect(
        db.db.prepare("SELECT sequence FROM playback_sessions WHERE session_id='m'").get()?.sequence,
      ).toBe(8);
    } finally {
      db.close();
    }
  });
});
