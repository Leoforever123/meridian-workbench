import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { type Delta } from '../src/db/store';
import { Bridge, parseInvitation } from '../src/sync/client';
import {
  canonicalUrl,
  citePage,
  CitationStack,
  contextKey,
  mediaPartIdentity,
  normalize,
  provenance,
  resume,
  weights,
  link,
} from '../src/model';
import { imports, feedCandidate, parseFeed, publicUrl } from '../src/sync/feeds';
import { bundled } from '../src/theme/bundled';
import { themes } from '../src/theme/tokens';
import { createHash } from 'node:crypto';
import { local } from './local';
const empty: Delta = {
  items: [],
  sources: [],
  briefings: [],
  hubs: [],
  playback: [],
  tombstones: [],
  nextCursor: 0,
};
test('duplicate shares survive store recreation, use canonical identities and share one FTS row', () => {
  const db = new DatabaseSync(':memory:');
  const item = local(db).capture(
    'https://example.com/post?utm_source=chat',
    'Research notes',
    'Content',
  );
  const store = local(db);
  assert.equal(store.capture('https://example.com/post#section').id, item.id);
  assert.equal(store.pending().length, 2);
  assert.equal(store.search('Resear')[0].id, item.id);
  assert.equal(store.search('Content').length, 1);
  assert.equal(store.all('items').length, 1);
  assert.equal(link('2026'), '');
  assert.equal(link('@handle'), '');
  assert.equal(link('arXiv:1706.03762'), 'https://arxiv.org/abs/1706.03762');
  assert.throws(() => store.capture('file:///etc/passwd'));
});
test('sharing a feed item merged by URL queues the desktop identity until its receipt arrives', () => {
  const s = local();
  const row = parseFeed(
    JSON.stringify({ items: [{ url: 'https://example.com/merged', title: 'Shared' }] }),
    { id: 'feed', title: 'Example', feedUrl: 'https://example.com/rss' },
  )[0];
  s.putItem(row);
  s.merge({ ...empty, items: [{ ...row, id: 'desktop-id' }] });
  const item = s.capture(row.url);
  assert.equal(item.id, row.id);
  assert.equal(item.delivered, false);
  assert.equal(s.pending().length, 1);
  const [operation] = s.pending();
  assert.equal(operation.itemId, 'desktop-id');
  s.acknowledge([{ operationId: operation.operationId, itemId: operation.itemId }]);
  assert.equal(s.get(row.id)?.delivered, true);
  assert.equal(s.pending().length, 0);
});
test('local write rolls back when outbox insert fails', () => {
  const s = local();
  s.db.execSync("CREATE TRIGGER reject BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'full');END;");
  assert.throws(() => s.capture('https://example.com/b'));
  assert.deepEqual(s.all('items'), []);
});
test('lost acknowledgement retries identical operations, drains a paginated snapshot then deltas from its initial cursor', async () => {
  const s = local(),
    item = s.capture('https://example.com/paper');
  s.change(item.id, 'isStarred', true);
  const applied = new Set<string>();
  let lost = true;
  class Client extends Bridge {
    override async api<T>(path: string, data?: any): Promise<T> {
      if (path === 'status') return { protocolVersion: 2 } as T;
      if (path === 'mutations') {
        for (const op of data.mutations) applied.add(op.operationId);
        if (lost) {
          lost = false;
          throw Error('connection lost');
        }
        return {
          receipts: data.mutations.map((op: any) => ({ operationId: op.operationId, itemId: 'remote' })),
          cursor: 30,
        } as T;
      }
      if (path === 'snapshot?limit=100')
        return { ...empty, nextPage: { snapshotSeq: 12, after: { items: 'a' } }, nextCursor: 12 } as T;
      if (path.includes('&page=')) return { ...empty, nextCursor: 23 } as T;
      assert.equal(path, 'changes?limit=100&cursor=12');
      return {
        ...empty,
        items: [{ ...item, id: 'remote', isStarred: true, desktopQueueState: 'completed' }],
        nextCursor: 31,
      } as T;
    }
  }
  const client = new Client(s, {
    host: 'http://127.0.0.1',
    deviceId: '1',
    sessionKey: 'secret',
    desktopId: 'desktop',
    desktopName: 'Desktop',
  });
  await assert.rejects(client.synchronize());
  assert.equal(s.pending().length, 3);
  await client.synchronize();
  assert.equal(applied.size, 3);
  assert.equal(s.pending().length, 0);
  assert.equal(s.pref('cursor', 0), 31);
  assert.equal(s.all('items').length, 1);
  assert.equal(s.get('remote')?.id, item.id);
  assert.equal(s.get(item.id)?.desktopQueueState, 'completed');
});
test('same-revision text change invalidates translation, pending field beats incoming snapshot', () => {
  const s = local(),
    i = s.capture('https://example.com/article', 'title', 'first');
  s.change(i.id, 'isStarred', true);
  const translation = {
    blocks: [{ source: 'first', translated: '第一' }],
    provenance: { who: 'demo', scope: 'text', origin: '本机缓存' },
  };
  s.translation(i, 'zh-CN', translation);
  assert.deepEqual(s.translation(i, 'zh-CN'), translation);
  s.merge({ ...empty, items: [{ ...i, isStarred: false, contentMd: 'second' }] });
  assert.equal(s.get(i.id)?.isStarred, true);
  assert.equal(s.translation(s.get(i.id)!, 'zh-CN'), undefined);
});
test('Bilibili parts, stale samples, older sessions, rewind and conflict retention', () => {
  const url = 'https://www.bilibili.com/video/BV1xx411c7mD';
  assert.equal(canonicalUrl(url + '?p=1'), canonicalUrl(url));
  assert.equal(mediaPartIdentity(url + '?p=2'), 'p2');
  const store = local(),
    itemId = store.capture(url).id;
  const p = {
    itemId,
    partId: 'p2',
    sessionId: 's',
    deviceId: 'a',
    sequence: 1,
    positionSec: 900,
    durationSec: 2100,
  };
  store.checkpoint(p);
  store.checkpoint({ ...p, sequence: 3, positionSec: 480 });
  store.checkpoint({ ...p, sequence: 2 });
  assert.equal(store.progress(itemId, 'p2')?.positionSec, 480);
  assert.equal(store.progress(itemId, 'p3'), undefined);
  store.checkpoint({ ...p, sessionId: 'new', positionSec: 420 });
  store.checkpoint({ ...p, sequence: 5 });
  store.checkpoint({ ...p, deviceId: 'b' });
  const q = store.progress(itemId, 'p2');
  assert.equal(q?.positionSec, 420);
  assert.equal(q?.conflict?.positionSec, 900);
  assert.equal(resume({ ...p, positionSec: 2094 }), 0);
});
test('simplex and provenance are explicit even at zero, draft identity includes frozen media time', () => {
  assert.deepEqual(normalize([0, 0, 0]), [1 / 3, 1 / 3, 1 / 3]);
  assert.equal(weights([0, 0, 0]), '等权，各 ⅓');
  assert.equal(weights([45, 30, 25]), '深 .45 · 新 .30 · 异 .25');
  assert.equal(
    provenance({ who: '桌面 Codex', scope: '仅摘要', origin: '本机缓存' }),
    '桌面 Codex · 仅摘要 · 本机缓存',
  );
  const ctx = { ids: ['a'], label: 'video', timestampSec: 32 };
  assert.notEqual(contextKey(ctx), contextKey({ ...ctx, timestampSec: 42 }));
});
test('reversible citation stack snapshots paragraph, mode, source tab and context, rejects stale page claims', () => {
  const stack = new CitationStack();
  const anchor = { index: 2, offsetRatio: 0.5, mode: '双语对照' as const };
  stack.push({ sourceTab: 1, queryScope: 'brief' });
  stack.push({
    sourceTab: 1,
    queryScope: 'paper',
    itemId: 'p',
    blockAnchor: anchor,
    assistantState: 'draft',
  });
  anchor.index = 4;
  const paper = { ...local().capture('https://example.org/doc'), pdfSha256: bundled.hash };
  assert.equal(citePage(bundled.hash, paper, 6, [6]), 6);
  assert.throws(() => citePage('stale', paper, 6, [6]));
  assert.throws(() => citePage(bundled.hash, paper, 3, [6]));
  assert.deepEqual(stack.back()?.blockAnchor, { index: 2, offsetRatio: 0.5, mode: '双语对照' });
  assert.equal(stack.back()?.queryScope, 'brief');
  assert.equal(createHash('sha256').update(bundled.pdf).digest('hex'), bundled.hash);
  assert.equal(bundled.pages.length, 14);
  assert.equal(themes.paper.signal, '#943a14');
});
test('public feed parsing, OPML, CSV, LAN pairing boundary and public URL policy', () => {
  assert.throws(() => publicUrl('http://127.0.0.1'));
  assert.throws(() => publicUrl('https://192.168.1.1/'));
  assert.throws(() => parseInvitation('8.8.8.8:43120#secret'));
  assert.equal(
    parseInvitation('192.168.3.26:43120#' + [randomUUID(), 'a'.repeat(64), 'b'.repeat(64)].join('.'))
      .host,
    'http://192.168.3.26:43120',
  );
  const s = { id: 's', title: 'feed', feedUrl: 'https://example.com/feed' };
  assert.equal(
    parseFeed(
      '<rss><channel><item><title>Audio</title><link>https://example.com/1</link><enclosure url="https://example.com/file.mp3"/></item></channel></rss>',
      s,
    )[0].medium,
    'audio',
  );
  assert.equal(
    parseFeed(
      '<feed><entry><title>Paper</title><link href="https://arxiv.org/abs/1706.03762"/></entry></feed>',
      s,
    )[0].medium,
    'paper',
  );
  assert.equal(
    parseFeed('{"items":[{"title":"JSON","url":"https://example.com/item"}]}', s)[0].title,
    'JSON',
  );
  assert.deepEqual(imports('<opml><body><outline xmlUrl="https://example.com/rss"/></body></opml>'), [
    'https://example.com/rss',
  ]);
  assert.equal(feedCandidate('electron/electron'), 'https://github.com/electron/electron/releases.atom');
});

test('bad input cannot strand later mutations, failures stay available for retry', async () => {
  const { InvalidMutation } = await import('../src/sync/client');
  const s = local();
  s.enqueue('captureUrl', { url: 'invalid' });
  s.enqueue('setRead', { itemId: 'ok', isRead: true });
  const [bad] = s.pending();
  class Client extends Bridge {
    override async api<T>(path: string, data?: { mutations: { operationId: string }[] }): Promise<T> {
      if (path === 'status') return { protocolVersion: 2 } as T;
      if (data?.mutations.some((op) => op.operationId === bad.operationId))
        throw new InvalidMutation('invalid');
      if (path === 'mutations') return { receipts: data?.mutations } as T;
      return empty as T;
    }
  }
  await new Client(s, {
    host: 'http://127.0.0.1',
    deviceId: '1',
    sessionKey: 'secret',
    desktopId: 'desktop',
    desktopName: 'Desktop',
  }).synchronize();
  assert.equal(s.pending().length, 0);
  assert.equal(s.failures().length, 1);
  s.retry();
  assert.deepEqual(s.pending(), [bad]);
});

test('v1 migration keeps FTS rowids and two remote identities at the same URL', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE items(id TEXT PRIMARY KEY,url TEXT UNIQUE NOT NULL,data TEXT NOT NULL,remote TEXT UNIQUE); PRAGMA user_version=1',
  );
  const row = {
    ...local().capture('https://example.org/a', 'Shared headline'),
    id: 'a',
    remoteId: 'a',
    isStarred: true,
  };
  db.prepare('INSERT INTO items VALUES(?,?,?,?)').run(row.id, row.url, JSON.stringify(row), 'a');
  db.exec(
    "CREATE VIRTUAL TABLE items_fts USING fts5(id UNINDEXED,title,body); INSERT INTO items_fts VALUES('a','Shared headline','')",
  );
  const s = local(db);
  s.merge({ ...empty, items: [{ ...row, id: 'b', remoteId: 'b', isStarred: false }] });
  s.change('a', 'isRead', true);
  assert.equal(s.search('Shared').length, 2);
  assert.equal(s.get('a')?.isStarred, true);
  assert.equal(s.get('b')?.isStarred, false);
  assert.equal(s.pending()[0].itemId, 'a');
});
test('detail arriving after acknowledged flags cannot overwrite them', async () => {
  const s = local();
  const row = {
    ...local().capture('https://example.org/detail'),
    isRead: false,
    isStarred: false,
    updatedAtSeq: 2,
  };
  s.merge({ ...empty, items: [row] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  class Delayed extends Bridge {
    override async api<T>() {
      await gate;
      return { ...row, contentMd: 'late' } as T;
    }
  }
  const fetch = new Delayed(s, {
    deviceId: 'd',
    host: '',
    sessionKey: '',
    desktopId: '',
    desktopName: '',
  }).detail(row);
  s.change(row.id, 'isRead', true);
  s.change(row.id, 'isStarred', true);
  s.change(row.id, 'desktopQueueState', 'completed');
  s.acknowledge(s.pending().map((op) => ({ operationId: op.operationId, itemId: row.id })));
  release();
  await fetch;
  assert.equal(s.get(row.id)?.contentMd, 'late');
  assert.equal(s.get(row.id)?.isRead, true);
  assert.equal(s.get(row.id)?.isStarred, true);
  assert.equal(s.get(row.id)?.desktopQueueState, 'completed');
  s.merge({ ...empty, items: [{ ...row, updatedAtSeq: 8, contentMd: 'fresh' }] });
  s.mergeDetail({ ...row, contentMd: 'obsolete' });
  assert.equal(s.get(row.id)?.contentMd, 'fresh');
});
test('re-pair rebuilds unacknowledged aliases and rewrites partially acknowledged dependencies', () => {
  const s = local(),
    i = s.capture('https://example.org/alias');
  const ids = new Set(s.pending().map((o) => o.operationId));
  s.bindDevice('second');
  assert.deepEqual(
    s.pending().map((o) => o.kind),
    ['captureUrl', 'setDesktopQueue'],
  );
  assert.ok(s.pending().every((o) => !ids.has(o.operationId)));
  s.acknowledge([{ operationId: s.pending()[0].operationId, itemId: 'desktop' }]);
  s.change(i.id, 'isRead', true);
  s.bindDevice('third');
  assert.deepEqual(
    s.pending().map((o) => o.itemId),
    ['desktop', 'desktop'],
  );
  const ops = s.pending();
  s.bindDevice('third');
  assert.deepEqual(s.pending(), ops);
});
test('only latest queue receipt confirms delivery and unsupported captures stay local', () => {
  const s = local();
  for (const url of ['http://example.org/n', 'https://127.0.0.1/n', 'https://dev.local/x']) {
    const entry = s.capture(url);
    assert.equal(entry.localOnly, true);
    s.change(entry.id, 'isStarred', true);
    s.change(entry.id, 'desktopQueueState', 'queued');
    s.checkpoint({ itemId: entry.id, partId: '', positionSec: 1, durationSec: 200 });
  }
  assert.equal(s.pending().length, 0);
  const i = s.capture('https://example.org/b');
  s.acknowledge(s.pending().map((o) => ({ operationId: o.operationId, itemId: 'remote' })));
  s.change(i.id, 'desktopQueueState', 'none');
  s.change(i.id, 'desktopQueueState', 'queued');
  for (const expected of [false, true]) {
    s.acknowledge([{ operationId: s.pending()[0].operationId, itemId: 'remote' }]);
    assert.equal(s.get(i.id)?.delivered, expected);
  }
});
test('pairing checks exact numeric network boundaries', () => {
  const invite = (ip: string) =>
    parseInvitation(ip + ':43120#' + [randomUUID(), 'a'.repeat(64), 'b'.repeat(64)].join('.'));
  for (const ip of ['100.64.0.0', '100.127.255.255', '127.1.1.1', '172.31.255.255', '10.0.0.1'])
    assert.ok(invite(ip));
  for (const ip of ['100.128.0.1', '100.63.255.255', '172.32.0.1', '10.0.0.256', '010.1.1.1'])
    assert.throws(() => invite(ip));
});
test('reader document isolation, keyboard budget and evidence provenance', async () => {
  const { readerEvent, shouldFoldVideo, videoEvidence, batchProvenance, cached } =
    await import('../src/model');
  const event = (kind: string, n: number, y = 0, token = 'doc') =>
    readerEvent(JSON.stringify({ kind, n, y, token }), 'doc', 4);
  for (const kind of ['select', 'tap', 'anchor']) {
    assert.equal(event(kind, -1), undefined);
    assert.equal(event(kind, 1, 0, 'old'), undefined);
    assert.equal(event(kind, 4), undefined);
  }
  assert.equal(event('anchor', 1, 1.1), undefined);
  assert.equal(event('anchor', 1, 0.65)?.y, 0.65);
  assert.ok(shouldFoldVideo(430, 202.5, 48, 48, 122, 22));
  assert.ok(!shouldFoldVideo(430, 202.5, 48, 48, 60, 22));
  const i = local().capture('https://example.org/watch.mp4');
  assert.equal(videoEvidence(i).scope, '视频简介');
  assert.equal(
    videoEvidence({ ...i, transcriptKind: 'timed', transcript: [{ text: 'words', startSec: 1 }] }).scope,
    '字幕与简介',
  );
  const result = batchProvenance([
    { who: '桌面', scope: '正文', origin: '桌面实时' },
    { who: 'Google Translate', scope: '正文', origin: '直连生成' },
  ]);
  assert.equal(result.who, '桌面 + Google Translate');
  assert.equal(result.origin, '桌面实时 + 直连生成');
  assert.equal(cached(result).origin, '本机缓存');
});

test('citation return follows the nested route and restores its frozen assistant scope', async () => {
  const { activeRouteKey } = await import('../src/model');
  const routes = [{ key: 'detail-a' }, { key: 'detail-b' }];
  const route = (index: number) =>
    activeRouteKey({ index: 0, routes: [{ key: 'slot', state: { index, routes } }] });
  const stack = new CitationStack();
  const scope = { ids: ['a'], label: '第 6 页', page: 6 };
  stack.push({
    routeKey: route(0),
    sourceTab: 0,
    queryScope: scope.label,
    assistantOpen: true,
    assistantScope: scope,
  });
  scope.page = 10;
  assert.notEqual(stack.peek()?.routeKey, route(1));
  assert.equal(stack.peek()?.routeKey, route(0));
  const restored = stack.back();
  assert.equal(restored?.assistantOpen, true);
  assert.equal(restored?.assistantScope?.page, 6);
});

test('desktop QR URL and clipboard code round-trip the same validated invitation', async () => {
  const { pairingInvitation } = await import('../../src/shared/mobile');
  const { redirectSystemPath } = await import('../app/+native-intent');
  const data = {
    port: 43120,
    inviteId: randomUUID(),
    secret: 'a'.repeat(64),
    desktopId: 'b'.repeat(64),
  };
  const { code, url } = pairingInvitation('100.64.2.5', data);
  assert.match(code, /^100\.64\.2\.5:43120#/);
  assert.deepEqual(parseInvitation(' ' + url + '\n'), parseInvitation(code));
  assert.deepEqual(parseInvitation(url.replaceAll('.', '%2E')), parseInvitation(code));
  for (const invalid of [
    url.replace('100.64.2.5', '8.8.8.8'),
    url.replace('43120', '65536'),
    url.replace('43120', '0'),
    url.replace('invite=', 'id='),
    url + '&host=10.0.0.2',
    url + '#fragment',
    url.slice(0, -1),
    url.replace('pair?', 'pairing?'),
    url.replace(data.inviteId, '-'.repeat(36)),
  ])
    assert.throws(() => parseInvitation(invalid));
  for (const path of [url, 'meridian://share?text=Hello', 'meridian://expo-sharing']) {
    assert.equal(redirectSystemPath({ path }), '/');
  }
  assert.equal(redirectSystemPath({ path: '/detail?id=12' }), '/detail?id=12');
});

test('cold and warm shares preserve UTF-8 captions, URL queries and exact note identity across launches', async () => {
  const { sharedText, receiveShare } = await import('../src/intake');
  const db = new DatabaseSync(':memory:');
  const send = (value: string) => 'meridian://share?text=' + encodeURIComponent(value);
  const url = 'https://example.org/watch?q=a%2Bb&part=2';
  const caption = '实验 + test & review';
  const cold = receiveShare(local(db), sharedText(send(caption + '\n' + url + '#section')));
  assert.equal(cold?.title, caption);
  assert.equal(cold?.contentMd, caption);
  assert.equal(cold?.url, url);
  const s = local(db);
  assert.equal(
    receiveShare(s, sharedText('meridian://share?url=' + encodeURIComponent(url)))?.id,
    cold?.id,
  );
  assert.equal(receiveShare(s, sharedText(send(caption + '\n' + url)))?.id, cold?.id);
  assert.equal(s.pending().length, 2);
  assert.equal(s.all('items').length, 1);
  assert.equal(sharedText('meridian://pair?text=ignore'), '');
  assert.equal(receiveShare(s, '   '), undefined);
  const note = 'No URL\n随手记录 & +';
  receiveShare(s, sharedText(send(note)));
  receiveShare(local(db), note);
  receiveShare(s, note + '2');
  const { notes } = await import('../src/library');
  assert.deepEqual(
    notes(s).map((n) => JSON.parse(n.data)),
    [note + '2', note],
  );
  assert.equal(s.pending().length, 2);
});

test('starter upgrades keep edits, shelf counts match the contents, empty notes do not count', async () => {
  const { upgradeStarterHubs, hubTitle, shelves, notes, shelfLabels } = await import('../src/library');
  const { translator } = await import('../src/i18n');
  const s = local();
  s.save('seeded', true);
  s.put('hubs', {
    id: 'systems',
    title: '系统与基础设施',
    sourceIds: ['starter0', 'starter1', 'starter3', 'starter4'],
  });
  upgradeStarterHubs(s);
  const names = () =>
    s
      .all<import('../src/model').Hub>('hubs')
      .map((h) => hubTitle(h, translator('en-US')))
      .sort();
  assert.deepEqual(names(), ['Developer & Open Source', 'Systems & AI Research']);
  s.put('hubs', { id: 'systems', title: 'Custom hub', sourceIds: ['mine'] });
  upgradeStarterHubs(s);
  assert.ok(names().includes('Custom hub'));
  const i = s.capture('https://example.org/1');
  assert.equal(shelfLabels((zh) => zh).desktop, '稍后再看');
  assert.equal(shelfLabels((_, en) => en).desktop, 'Read Later');
  const groups = shelves([
    i,
    { ...i, id: '2', isStarred: true, pdfUri: 'file:///tmp/paper.pdf', desktopQueueState: 'completed' },
    { ...i, id: '3', contentMd: 'Offline article', desktopQueueState: 'none' },
  ]);
  assert.deepEqual(
    groups.starred.map((i) => i.id),
    ['2'],
  );
  assert.deepEqual(
    groups.desktop.map((i) => i.id),
    [i.id, '2'],
  );
  assert.deepEqual(
    groups.pdf.map((i) => i.id),
    ['2'],
  );
  s.save('note:2', ' ');
  s.save('note:3', 'Video note');
  assert.equal(notes(s).length, 1);
});
