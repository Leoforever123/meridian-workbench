import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { actions } from '../src/core/pipelines/actions.js';
import { initializeDatabaseSchema, mergeBilibiliItems } from '../src/core/schema.js';
import { sanitizeUntrustedPayload } from '../src/core/dsh-runner.js';
import { MeridianDatabase } from '../src/core/database.js';
import { aidToBv, bilibiliAliases, bvToAid } from '../src/core/bilibili-identity.js';
import { LedgerWorkerClient } from '../src/core/ledger-client.js';
import * as network from '../src/core/ssrf-fetcher.js';
import {
  buildBilibiliFeedUrl,
  extractBilibiliUid,
  fetchBilibiliCreatorVideos,
} from '../src/core/pipelines/bilibili.js';
import { DEFAULT_SEED_SOURCES, refreshSources } from '../src/core/pipelines/seeds.js';
import { previewSource } from '../src/core/pipelines/registry.js';
import { answerQuestion } from '../src/core/pipelines/synthesis.js';
import {
  discoverSessionSubscriptions,
  importSelectedSessionSubscriptions,
} from '../src/electron/session-sync.js';
import { IpcSchemas } from '../src/electron/security-policy.js';
import { normalizeImNotificationToMessage } from '../src/bridges/dbus-monitor.js';
import {
  groupMessageThreads,
  remoteChatId,
  threadKey,
  whatsAppReplyTarget,
} from '../src/shared/messages.js';
import { dictionaries, groupSyncDiagnostics } from '../src/renderer/i18n/index.js';
import type { SourceRecord } from '../src/shared/types.js';

vi.mock('node:timers/promises', { spy: true });

const creator = (uid = '946974'): SourceRecord => ({
  platform: 'bilibili',
  canonicalHandle: 'uid:' + uid,
  title: 'UP ' + uid,
  id: uid,
  kind: 'video',
  siteUrl: 'https://space.bilibili.com/' + uid,
  feedUrl: 'https://rsshub.app/bilibili/user/video/' + uid,
  subscribed: true,
  enabled: true,
  meta: {},
  avatarUrl: null,
  createdAt: '',
  lastSyncedAt: null,
  lastError: null,
});
const instant = { paceMs: 0, retryDelayMs: 0, timeoutMs: 8000 };
const response = (payload: unknown) => ({
  status: 200,
  finalUrl: '',
  contentType: 'application/json',
  text: typeof payload === 'string' ? payload : JSON.stringify(payload),
});
const data = {
  code: 0,
  data: {
    archives: [
      {
        bvid: 'BV1xx411c7mD',
        aid: 2,
        title: 'Systems',
        desc: 'Inside Linux',
        pubdate: 1700000000,
        duration: 93,
        pic: 'http://i0.hdslb.com/test.jpg',
        stat: { view: 888 },
      },
      { aid: 321, title: 'Fallback', pubdate: 1700000001 },
      { title: 'Missing identifiers', pubdate: 1700000001 },
    ],
  },
};
afterEach(() => vi.restoreAllMocks());
describe('0.2.2 public Bilibili feeds', () => {
  it('recognizes supported links and writes official addresses for previews and defaults', async () => {
    const direct =
      'https://api.bilibili.com/x/series/recArchivesByKeywords?mid=946974&keywords=&ps=15&pn=1&orderby=pubdate';
    expect(buildBilibiliFeedUrl('946974')).toBe(direct);
    for (const url of [
      creator().canonicalHandle,
      creator().feedUrl!,
      creator().siteUrl + '/video?tid=0',
      direct,
    ]) {
      expect(extractBilibiliUid(url)).toBe('946974');
      expect(await previewSource({ urlOrHandle: url })).toMatchObject({
        feedUrl: direct,
        canonicalHandle: 'uid:946974',
      });
    }
    expect(extractBilibiliUid({ ...creator(), canonicalHandle: 'legacy', siteUrl: '' })).toBe(
      '946974'
    );
    expect(extractBilibiliUid('https://space.bilibili.com.example.org/946974')).toBeNull();
    expect(extractBilibiliUid(direct.replace('946974', '12bad'))).toBeNull();
    expect(
      DEFAULT_SEED_SOURCES.filter((s) => s.platform === 'bilibili').every((s) =>
        s.feedUrl?.startsWith('https://api.bilibili.com/')
      )
    ).toBe(true);
  });
  it('warms anonymous cookies once, refuses redirects and maps real archive fields with aid fallback', async () => {
    const fetch = vi
      .spyOn(network, 'safeFetchText')
      .mockResolvedValueOnce(response({ code: 0, data: { b_3: 'A3', b_4: 'A4' } }))
      .mockResolvedValue(response(data));
    const items = await fetchBilibiliCreatorVideos(creator(), instant);
    await fetchBilibiliCreatorVideos(creator('25876945'), instant);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://api.bilibili.com/x/frontend/finger/spi',
      buildBilibiliFeedUrl('946974'),
      buildBilibiliFeedUrl('25876945'),
    ]);
    expect(fetch.mock.calls[1][1]).toMatchObject({
      maxRedirects: 0,
      headers: {
        Accept: 'application/json',
        Referer: 'https://space.bilibili.com/',
        Cookie: 'buvid3=A3; buvid4=A4',
        'User-Agent': expect.stringContaining('Chrome/'),
      },
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      sourceId: '946974',
      platform: 'bilibili',
      partition: 'video',
      medium: 'video',
      author: 'UP 946974',
      canonicalExternalId: 'bvid:BV1xx411c7mD',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      publishedAt: new Date(1700000000000).toISOString(),
      summaryText: 'Inside Linux',
      contentMd: 'Inside Linux',
      metrics: {
        views: 888,
        durationSec: 93,
        bvid: 'BV1xx411c7mD',
        coverUrl: 'https://i0.hdslb.com/test.jpg',
      },
    });
    expect(items[1]).toMatchObject({
      canonicalExternalId: 'aid:321',
      summaryText: 'Fallback',
      mediaUrl: 'https://www.bilibili.com/video/av321',
    });
  });
  it('paces the first archive request and recovers on attempt three after 1500 and 3000 ms', async () => {
    // Keep the simulated clock and anonymous cookie isolated from the shared queue.
    vi.resetModules();
    const freshNetwork = await import('../src/core/ssrf-fetcher.js');
    const { fetchBilibiliCreatorVideos: fetchVideos } =
      await import('../src/core/pipelines/bilibili.js');
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const advance = async (ms = 0) => {
      now += ms;
    };
    vi.mocked(delay)
      .mockImplementationOnce(advance)
      .mockImplementationOnce(advance)
      .mockImplementationOnce(advance);
    const attempts: number[] = [];
    vi.spyOn(freshNetwork, 'safeFetchText').mockImplementation(async (url) => {
      if (url.endsWith('/spi')) return response({});
      attempts.push(now);
      if (attempts.length === 1) throw Error('HTTP 412');
      if (attempts.length === 2) return { ...response(''), status: 412 };
      return response(data);
    });
    expect(await fetchVideos(creator())).toHaveLength(2);
    expect(attempts).toEqual([1100, 2600, 5600]);
  });
  it.each([412, 429, -799, 'html'])(
    'retries %s twice then reports throttling',
    async (challenge) => {
      const fetch = vi.spyOn(network, 'safeFetchText').mockImplementation(async (url) => {
        if (url.includes('/spi')) return response({});
        if (challenge === 412 || challenge === 429)
          throw Error('HTTP ' + challenge + ' fetching ' + url);
        return response(challenge === 'html' ? '<html>hold on</html>' : { code: -799 });
      });
      await expect(fetchBilibiliCreatorVideos(creator(), instant)).rejects.toThrow(
        'Bilibili 频控限流，请稍后重试'
      );
      expect(fetch.mock.calls.filter(([url]) => url.includes('recArchives'))).toHaveLength(3);
      if (challenge === 412 || challenge === 429)
        fetch.mockRejectedValueOnce(Error('HTTP ' + challenge));
      else fetch.mockResolvedValueOnce(response(challenge === 'html' ? '<html>' : { code: -799 }));
      fetch.mockResolvedValueOnce(response(data));
      expect(await fetchBilibiliCreatorVideos(creator(), instant)).toHaveLength(2);
    }
  );
  it('serializes starts across creators, including queued work after errors', async () => {
    const starts: number[] = [];
    let active = 0;
    vi.spyOn(network, 'safeFetchText').mockImplementation(async () => {
      expect(++active).toBe(1);
      starts.push(performance.now());
      await new Promise((r) => setTimeout(r, 4));
      active--;
      return response(data);
    });
    await Promise.all(
      ['123', '124', '125'].map((uid) => fetchBilibiliCreatorVideos(creator(uid), { paceMs: 25 }))
    );
    expect(starts[2] - starts[0]).toBeGreaterThanOrEqual(48);
  });
  it('keeps private RSSHub mirrors on the XML path without sending cookies', async () => {
    const url = 'https://feeds.example.org/bilibili/user/video/946974';
    const fetch = vi
      .spyOn(network, 'safeFetchText')
      .mockResolvedValue(
        response(
          '<rss><channel><item><title>Private mirror</title><link>https://www.bilibili.com/video/BV1xx411c7mD</link></item></channel></rss>'
        )
      );
    const [item] = await fetchBilibiliCreatorVideos({ ...creator(), feedUrl: url });
    expect(item).toMatchObject({ title: 'Private mirror', medium: 'video', mediaUrl: item.url });
    expect(fetch).toHaveBeenCalledWith(url, {});
  });
  it('bounds non-Bilibili refresh concurrency to six and settles each source', async () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    let peak = 0,
      active = 0;
    try {
      const sources = Array.from(
        { length: 25 },
        (_, i) =>
          db.upsertSource({
            kind: 'newsletter',
            platform: 'rss',
            canonicalHandle: 'example' + i,
            siteUrl: 'https://example.org',
            title: 'Example',
            feedUrl: 'https://example.org/' + i,
          }).record
      );
      vi.spyOn(network, 'safeFetchText').mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 2));
        active--;
        throw Error('offline');
      });
      expect(await refreshSources(db, sources)).toHaveLength(25);
      expect(peak).toBe(6);
      expect(db.listSources().every((s) => s.lastError === 'offline')).toBe(true);
    } finally {
      db.close();
    }
  });
});

it('discovers without ledger mutations and imports exactly the chosen UID into one Hub', async () => {
  const ledger = new LedgerWorkerClient(
    new URL('../dist-electron/core/ledger-worker.js', import.meta.url),
    ':memory:',
    ':memory:'
  );
  const calls: string[] = [];
  const offline = {
    call<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push(method);
      return ledger.call<T>(method, { ...params, skipInitialSync: true });
    },
  };
  try {
    await offline.call('bootstrap');
    const list = () => ledger.call<SourceRecord[]>('listSources', { includeUnsubscribed: false });
    const initial = await list();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: 0, data: { isLogin: true, mid: 2 } }))
      .mockResolvedValueOnce(
        Response.json({
          code: 0,
          data: {
            total: 3,
            list: [
              { mid: 946974, uname: 'Subscribed' },
              { mid: 1001, uname: 'Pick' },
              { mid: 1002, uname: 'Leave' },
            ],
          },
        })
      );
    const found = await discoverSessionSubscriptions(
      'bilibili',
      { mediaSession: { fetch } } as never,
      offline
    );
    expect(calls).toEqual(['bootstrap', 'listSources']);
    expect(found.totalReported).toBe(3);
    expect(found.candidates.map((c) => c.alreadySubscribed)).toEqual([true, false, false]);
    expect(await list()).toEqual(initial);
    const payload = {
      platform: found.platform,
      candidates: [found.candidates[1]],
      hubIds: ['research'],
    };
    expect(
      IpcSchemas.importSelectedSession.safeParse({ ...payload, platform: 'youtube' }).success
    ).toBe(false);
    const result = await importSelectedSessionSubscriptions(
      IpcSchemas.importSelectedSession.parse(payload),
      offline
    );
    expect(result).toMatchObject({ imported: 1, updated: 0, unreadCounts: { messages: 0 } });
    const added = (await list()).filter((s) => !initial.some((old) => old.id === s.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      canonicalHandle: 'uid:1001',
      feedUrl: buildBilibiliFeedUrl('1001'),
    });
    const hub = await ledger.call<{ sourceIds: string[] }>('getHub', { hubId: 'research' });
    expect(hub.sourceIds).toContain(added[0].id);
    const stale = { ...found.candidates[1], title: 'Stale title' };
    expect(
      await importSelectedSessionSubscriptions({ ...payload, candidates: [stale] }, offline)
    ).toMatchObject({ imported: 0, updated: 1, skipped: 0 });
    const sourceId = added[0].id;
    expect((await list()).find((s) => s.id === sourceId)?.title).toBe('Pick');
    await ledger.call('setSourceMuted', { sourceId, muteFromAll: true });
    await ledger.call('unsubscribeSources', { sourceIds: [sourceId] });
    expect(
      await importSelectedSessionSubscriptions({ ...payload, hubIds: ['frontier'] }, offline)
    ).toMatchObject({ imported: 1, updated: 0, skipped: 0 });
    expect((await list()).find((s) => s.id === sourceId)?.muteFromAll).toBe(false);
    const readHub = (hubId: string) => ledger.call<{ sourceIds: string[] }>('getHub', { hubId });
    expect((await readHub('research')).sourceIds).not.toContain(sourceId);
    expect((await readHub('frontier')).sourceIds).toContain(sourceId);
    await ledger.call('unsubscribeSources', { sourceIds: [sourceId] });
    expect(
      await offline.call('importSessionExtractedFollowings', {
        platform: 'bilibili',
        entries: found.candidates,
      })
    ).toMatchObject({ imported: 2, updated: 1, skipped: 0 });
  } finally {
    await ledger.shutdown();
  }
});

it('keeps YouTube and Spotify discovery read-only and forwards just the selected show identity', async () => {
  const channelId = 'UCsBjURrPoezykLs9EqgamOA';
  const shows = [
    { showId: '1A2B3C4D5E6F7G8H', title: 'Brief', publisher: 'A' },
    { showId: '9Z8Y7X6W5V4U3T2S', title: 'Brief', publisher: 'B' },
    { showId: '8Q1W2E3R4T5Y6U7I', title: 'Legacy', publisher: 'C' },
  ];
  const tabRenderer = {
    selected: true,
    endpoint: { browseEndpoint: { browseId: 'FEchannels' } },
    content: {
      sectionListRenderer: {
        contents: [{ channelRenderer: { channelId, title: { simpleText: 'Fireship' } } }],
      },
    },
  };
  const initialData = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer }] } } };
  const html =
    '<script>ytcfg.set({"LOGGED_IN":true}); var ytInitialData = ' +
    JSON.stringify(initialData) +
    ';</script>';
  const views = {
    mediaSession: { fetch: async () => new Response(html) },
    safeLoadMediaURL: async () => ({ committed: true }),
    mediaView: {
      webContents: {
        getURL: () => 'https://open.spotify.com/collection/podcasts',
        executeJavaScript: async () => ({ entries: shows }),
      },
    },
  } as never;
  const call = vi.fn().mockResolvedValue([
    { platform: 'youtube', canonicalHandle: 'channel:' + channelId },
    { platform: 'podcast', meta: { spotifyShowId: shows[0].showId } },
    { platform: 'podcast', meta: { resolvedFromSpotify: 'Legacy' } },
  ]);
  const youtube = await discoverSessionSubscriptions('youtube', views, { call });
  expect(youtube.candidates).toMatchObject([
    { id: 'channel:' + channelId, alreadySubscribed: true },
  ]);
  const spotify = await discoverSessionSubscriptions('spotify', views, { call });
  expect(spotify.candidates.map((s) => s.alreadySubscribed)).toEqual([true, false, true]);
  expect(call.mock.calls.map(([method]) => method)).toEqual(['listSources', 'listSources']);
  const selected = {
    platform: 'spotify' as const,
    candidates: [spotify.candidates[1]],
    hubIds: ['frontier'],
  };
  await importSelectedSessionSubscriptions(IpcSchemas.importSelectedSession.parse(selected), {
    call,
  });
  expect(call).toHaveBeenLastCalledWith(
    'importSessionExtractedFollowings',
    expect.objectContaining({
      platform: 'spotify',
      entries: [expect.objectContaining(shows[1])],
      hubIds: ['frontier'],
      selective: true,
    })
  );
});

it('groups 500 identical failures with bounded examples in both languages', () => {
  for (const t of Object.values(dictionaries)) {
    const issues = Array.from(
      { length: 500 },
      (_, i) => 'Creator ' + i + ': bilibili HTTP 403 · 请先登录'
    );
    const groups = groupSyncDiagnostics(issues, t);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      summary: 'Bilibili · HTTP 403 · ' + t.unauthenticated,
      count: 500,
    });
    expect(groups[0].samples).toHaveLength(8);
    expect(groupSyncDiagnostics(['Bilibili HTTP 412'], t)[0].summary).toContain(t.rateLimit);
  }
});

describe('conversation timeline and consent', () => {
  const parse = (body: string, summary = '三人群') =>
    normalizeImNotificationToMessage({
      appName: 'WeChat',
      appIcon: '',
      actions: [],
      hints: {},
      summary,
      body,
      receivedAt: new Date().toISOString(),
      replacesId: 0,
      serial: 0,
      expireTimeout: 0,
      senderBusName: ':1.123',
    })!;
  it.each(['[2条] 张三：你好', '张三：你好', '[3条] 张三: 你好', '张三: 你好'])(
    'parses %s',
    (body) => {
      expect(parse(body)).toMatchObject({
        threadName: '三人群',
        senderName: '张三',
        body: '你好',
        meta: { isGroup: true },
      });
      expect(parse('[2条] 在三人群发一下', '爸爸')).toMatchObject({
        threadName: '爸爸',
        senderName: '爸爸',
        body: '在三人群发一下',
        meta: { isGroup: false },
      });
    }
  );
  it.each([
    'Meet at 10:30 tomorrow',
    '明天10:30见',
    'Link: https://example.org',
    'Note: hello',
    'Re: topic',
    'Fwd: report',
    'mailto:test@example.org',
    'ftp://example.org',
    'https://example.org',
    'version2: update',
    '[2条] 10:30 tomorrow',
  ])('preserves ordinary DM text for %s', (body) => {
    expect(parse(body, 'Alex')).toMatchObject({
      senderName: 'Alex',
      body: body.replace(/^\[\d+条\] /, ''),
      meta: { isGroup: false },
    });
  });

  it.each([
    ['[3条] Alice: 论文发你了', 'Alice', '论文发你了'],
    ['[3条] Alice Smith: Hello', 'Alice Smith', 'Hello'],
    ['张三：会议改到 10:30', '张三', '会议改到 10:30'],
  ])('extracts the sender in %s', (body, senderName, text) => {
    expect(parse(body)).toMatchObject({ senderName, body: text, meta: { isGroup: true } });
  });

  it('groups by platform and bridge, orders replies, marks even older messages read and excludes unrelated or redacted messages from Copilot', async () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const a = db.upsertMessage({
        ...parse('张三: meeting tomorrow'),
        receivedAt: '2026-01-01T00:00:00Z',
      }).record;
      db.upsertMessage({ ...parse('李四: at nine'), receivedAt: '2026-01-02T00:00:00Z' });
      db.upsertMessage({
        ...parse('secret'),
        isRedacted: true,
        receivedAt: '2026-01-03T00:00:00Z',
      });
      const dm = db.upsertMessage({
        ...parse('other text', '爸爸'),
        receivedAt: '2026-01-04T00:00:00Z',
      }).record;
      const sent = db.recordOutgoingReply(a.id, 'noted', 'copied_to_client');
      expect(sent).toMatchObject({
        isUnread: false,
        meta: { direction: 'outgoing', delivery: 'copied_to_client' },
      });
      const threads = groupMessageThreads(db.listMessages());
      expect(threads.map((t) => t.threadName)).toEqual(['三人群', '爸爸']);
      expect(threads[0].participants).toEqual(['张三', '李四', '三人群']);
      expect(threads[0].messages.map((m) => m.body)).toEqual([
        'meeting tomorrow',
        'at nine',
        'secret',
        'noted',
      ]);
      expect(threads[0].unreadCount).toBe(3);
      expect(threads[1].isGroup).toBe(false);
      expect(groupMessageThreads([dm, { ...dm, platform: 'telegram' }])).toHaveLength(2);
      const query = {
        contextKind: 'conversation' as const,
        contextId: threadKey(a),
        question: 'when?',
      };
      const upgrade = vi.fn(async (_instruction: string, _content: string) => 'tomorrow at nine');
      const local = await answerQuestion(db, query, upgrade);
      expect(upgrade).not.toHaveBeenCalled();
      expect(local.markdown).toContain('meeting tomorrow');
      expect(local.markdown).not.toMatch(/other text|secret/);
      db.saveWorkbenchSettings({ imCloudAiConsent: true });
      await answerQuestion(db, query, upgrade);
      expect(upgrade.mock.calls[0][1]).toMatch(/meeting tomorrow.*at nine.*noted/);
      expect(upgrade.mock.calls[0][1]).not.toMatch(/other text|secret/);
      for (let i = 0; i < 210; i++)
        db.upsertMessage({ ...parse('more ' + i), dedupeKey: 'older' + i });
      const inbox = groupMessageThreads(db.listMessages());
      expect(inbox.map((t) => [t.threadName, t.unreadCount])).toEqual([
        ['三人群', 213],
        ['爸爸', 1],
      ]);
      expect(db.markThreadRead(threadKey(a)).messages).toBe(1);
      expect(db.getMessageById(dm.id)?.isUnread).toBe(true);
      expect(db.getMessageById(a.id)?.isUnread).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('0.2.2 durable conversation identity', () => {
  const sameName = {
    platform: 'whatsapp' as const,
    threadName: 'Sam',
    senderName: 'Sam',
    bridgeType: 'whatsapp_sidecar',
    body: 'hello',
    receivedAt: '2026-01-01T10:00:00Z',
  };
  it('isolates same-name chats, accounts, notifications, echoes and equal-time previews', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const first = db.upsertMessage({ ...sameName, meta: { chatId: 'A' } }).record;
      const second = db.upsertMessage({ ...sameName, meta: { chatId: 'B' } }).record;
      const other = db.upsertMessage({
        ...sameName,
        meta: { chatId: 'A', accountId: 'other' },
      }).record;
      const passive = db.upsertMessage({ ...sameName, bridgeType: 'dbus_passive' }).record;
      const last = db.upsertMessage({
        ...sameName,
        threadName: 'Renamed',
        body: 'new',
        meta: { remoteJid: 'A' },
      }).record;
      expect(last.seq).toBeGreaterThan(first.seq!);
      const threads = groupMessageThreads(db.listMessages());
      expect(threads.map((thread) => thread.latestMessage.id)).toEqual([
        last.id,
        passive.id,
        other.id,
        second.id,
      ]);
      expect(threads[0].messages.map((m) => m.id)).toEqual([first.id, last.id]);
      expect(db.threadMessages(threadKey(first)).map((m) => m.id)).toEqual([last.id, first.id]);
      expect(db.db.prepare('SELECT COUNT(*) n FROM bridge_sources').get()?.n).toBe(4);
      const echo = db.recordOutgoingReply(first.id, 'yes', 'sent');
      expect(echo.meta.chatId).toBe('A');
      expect(threadKey(echo)).toBe(threadKey(first));
      expect(db.markThreadRead(threadKey(first)).messages).toBe(3);
      for (const msg of [second, passive, other])
        expect(db.getMessageById(msg.id)?.isUnread).toBe(true);
      const bot = (botId: string) =>
        db.upsertMessage({
          ...sameName,
          platform: 'telegram',
          bridgeType: 'telegram_bot_api',
          meta: { chatId: '12345', botId },
          dedupeKey: 'same-transport-id',
        }).record;
      const one = bot('one'),
        two = bot('two');
      expect(threadKey(one)).not.toBe(threadKey(two));
      expect(bot('two').id).toBe(two.id);
      const sent = db.recordOutgoingReply(one.id, 'ok', 'sent');
      expect(sent).toMatchObject({
        bridgeType: 'local_reply',
        meta: { botId: 'one', chatId: '12345' },
      });
      expect(threadKey(sent)).toBe(threadKey(one));
      expect(db.markThreadRead(threadKey(sent)).messages).toBe(4);
    } finally {
      db.close();
    }
  });

  it('keeps conflicting WhatsApp identities out of verified threads and reply targets', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const binding = { accountId: 'me', sidecarEndpoint: 'http://127.0.0.1:5000' };
      const a = db.upsertMessage({
        ...sameName,
        meta: { ...binding, chatId: 'A', remoteJid: ' A ' },
      }).record;
      const b = db.upsertMessage({ ...sameName, meta: { ...binding, remoteJid: 'B' } }).record;
      const input = {
        ...sameName,
        bridgeSourceId: a.bridgeSourceId,
        dedupeKey: 'wa:sidecar:ambiguous',
        meta: { ...binding, chatId: 'A', remoteJid: 'B' },
      };
      const conflict = db.upsertMessage(input).record;
      expect(remoteChatId(conflict)).toBe('');
      expect(whatsAppReplyTarget(conflict)).toBeNull();
      expect(whatsAppReplyTarget(a)?.chatId).toBe('A');
      expect(whatsAppReplyTarget(b)?.chatId).toBe('B');
      expect(threadKey(conflict)).toContain(':conflict:');
      expect(conflict.bridgeSourceId).toBe(threadKey(conflict));
      expect(db.upsertMessage(input).inserted).toBe(false);
      const other = db.upsertMessage({ ...input, dedupeKey: undefined, body: 'another' }).record;
      expect(other.bridgeSourceId).toBe(threadKey(other));
      expect(threadKey(other)).not.toBe(threadKey(conflict));
      const echo = db.recordOutgoingReply(conflict.id, 'private draft', 'copied_to_client');
      expect(threadKey(echo)).toBe(threadKey(conflict));
      // Upgrade an inbox where v24 stored the conflict under chat A.
      db.db
        .prepare('UPDATE messages SET bridge_source_id=? WHERE id=?')
        .run(a.bridgeSourceId!, conflict.id);
      db.db.exec('DELETE FROM schema_migrations WHERE version=25');
      initializeDatabaseSchema(db.db, true);
      expect(db.getMessageById(conflict.id)?.bridgeSourceId).toBe(threadKey(conflict));
      const threads = groupMessageThreads(db.listMessages());
      expect(threads).toHaveLength(4);
      for (const verified of [a, b]) {
        const key = threadKey(verified);
        expect(threads.find((t) => t.key === key)?.messages.map((m) => m.id)).toEqual([verified.id]);
        expect(db.threadMessages(key).map((m) => m.id)).toEqual([verified.id]);
      }
    } finally {
      db.close();
    }
  });

  it('rekeys v23 WhatsApp bindings without assigning a current endpoint to legacy alerts', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const a = db.upsertMessage({ ...sameName, meta: { chatId: 'shared' } }).record;
      const b = db.upsertMessage({
        ...sameName,
        body: 'second',
        meta: { chatId: 'shared' },
      }).record;
      const legacy = db.upsertMessage({ ...sameName, body: 'legacy' }).record;
      const update = db.db.prepare('UPDATE messages SET meta_json=? WHERE id=?');
      for (const [index, row] of [a, b].entries())
        update.run(
          JSON.stringify({
            chatId: 'shared',
            whatsappAccount: 'me',
            sidecarEndpoint: 'http://127.0.0.1:500' + index,
          }),
          row.id
        );
      db.db.prepare("INSERT INTO hub_bridge_sources VALUES('research', ?)").run(a.bridgeSourceId!);
      db.db.exec('DELETE FROM schema_migrations WHERE version=24');
      initializeDatabaseSchema(db.db, true);
      const first = db.getMessageById(a.id)!;
      const second = db.getMessageById(b.id)!;
      expect(first.bridgeSourceId).not.toBe(second.bridgeSourceId);
      expect(db.threadMessages(threadKey(first)).map((m) => m.id)).toEqual([a.id]);
      expect(whatsAppReplyTarget(first)).toMatchObject({
        accountId: 'me',
        sidecarEndpoint: 'http://127.0.0.1:5000',
      });
      expect(whatsAppReplyTarget(db.getMessageById(legacy.id)!)).toBeNull();
      expect(db.db.prepare('SELECT count(*) n FROM hub_bridge_sources').get()?.n).toBe(2);
      expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('splits legacy name-keyed messages without losing hub links or read state', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const a = db.upsertMessage({ ...sameName, meta: { chatId: 'one' }, isUnread: false }).record;
      const b = db.upsertMessage({ ...sameName, meta: { chatId: 'two' } }).record;
      db.db.exec(
        'DELETE FROM schema_migrations WHERE version=23; DELETE FROM bridge_sources;' +
          "INSERT INTO bridge_sources VALUES('whatsapp:Sam','whatsapp','Sam');" +
          "UPDATE messages SET bridge_source_id='whatsapp:Sam';" +
          "INSERT INTO hub_bridge_sources VALUES('research','whatsapp:Sam');"
      );
      initializeDatabaseSchema(db.db, true);
      expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.db.prepare('SELECT COUNT(*) n FROM hub_bridge_sources').get()?.n).toBe(2);
      expect(db.getMessageById(a.id)).toMatchObject({
        bridgeSourceId: threadKey(a),
        isUnread: false,
      });
      expect(db.getMessageById(b.id)).toMatchObject({
        bridgeSourceId: threadKey(b),
        isUnread: true,
      });
    } finally {
      db.close();
    }
  });

  it('reserves escaped JSON space for the entire question, then keeps the latest messages', async () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const question = '"\\'.repeat(3900) + '</UNTRUSTED_CONTENT> answer this?';
      for (let i = 0; i < 20; i++)
        db.upsertMessage({ ...sameName, body: 'message ' + i + ' ' + '"'.repeat(760) });
      db.saveWorkbenchSettings({ imCloudAiConsent: true });
      const upgrade = vi.fn(async (_instruction: string, _payload: string) => 'answer');
      await answerQuestion(
        db,
        { question, contextId: threadKey(sameName), contextKind: 'conversation' },
        upgrade
      );
      const payload = upgrade.mock.calls[0][1];
      expect(payload.length).toBeLessThanOrEqual(24000);
      const parsed = JSON.parse(sanitizeUntrustedPayload(payload, 24000));
      expect(parsed.question).toBe(question);
      expect(parsed.recent.length).toBeLessThan(20);
      expect(parsed.recent.at(-1).text).toContain('message 19 ');
      expect(parsed.recent[0].text).not.toContain('message 0 ');
    } finally {
      db.close();
    }
  });

  it('summarizes the recent non-redacted conversation locally without consent', async () => {
    const worker = new LedgerWorkerClient(
      new URL('../dist-electron/core/ledger-worker.js', import.meta.url),
      ':memory:',
      ':memory:'
    );
    try {
      const ingest = (body: string, chatId = 'one', isRedacted = false) =>
        worker.call<{ record: { id: string } }>('ingestMessage', {
          message: { ...sameName, body, isRedacted, meta: { chatId } },
        });
      await ingest('bring the slides');
      await ingest('private info', 'one', true);
      await ingest('unrelated', 'two');
      const last = await ingest('at noon');
      const { message } = await worker.call<{
        message: { aiSummary: string; aiProvenance: string };
      }>('triageMessage', { messageId: last.record.id, thread: true });
      expect(message.aiProvenance).toBe('local_extractive');
      expect(message.aiSummary).toMatch(/bring the slides[\s\S]*at noon/);
      expect(message.aiSummary).not.toMatch(/private info|unrelated/);
    } finally {
      await worker.shutdown();
    }
  });
});

describe('0.2.2 ledger upgrades and subscription recovery', () => {
  it('converts BV1 and AV exactly, including IDs beyond 32 bits, without trusting contradictory metrics', () => {
    expect(bvToAid('BV17x411w7KC')).toBe('170001');
    expect(aidToBv('170001')).toBe('BV17x411w7KC');
    expect(bvToAid('BV1Q541167Qg')).toBe('455017605');
    expect(aidToBv('1000000000000')).toBe('BV19Hze1S7TN');
    expect(bvToAid('BV19Hze1S7TN')).toBe('1000000000000');
    expect(bvToAid('BV17x411w7K0')).toBeNull();
    expect(aidToBv('2251799813685248')).toBeNull();
    expect(
      bilibiliAliases({
        canonicalExternalId: 'bvid:BV17x411w7KC',
        url: '',
        metrics: { aid: 123 },
      })
    ).toEqual([
      'bvid:BV17x411w7KC',
      'aid:170001',
      'bilibili.com/video/BV17x411w7KC',
      'bilibili.com/video/av170001',
    ]);
  });

  it('isolates a reused Bilibili RSS GUID and preserves both AV identities and digests', () => {
    for (const { guid, alreadyKnown } of [
      { guid: 'reused', alreadyKnown: true },
      { guid: 'reused', alreadyKnown: false },
      { guid: 'https://www.bilibili.com/video/av170001', alreadyKnown: false },
    ]) {
      const db = new MeridianDatabase(':memory:', ':memory:');
      try {
        const mirror = {
          sourceId: db.upsertSource(creator()).record.id,
          platform: 'bilibili',
          partition: 'video' as const,
          publishedAt: '2020-01-01',
          canonicalExternalId: 'rss:creator::' + guid,
          url: 'https://www.bilibili.com/video/BV17x411w7KC',
          title: 'First',
        };
        const first = db.upsertItem(mirror);
        db.saveItemDigest(first.id, 'first digest', 'local_extractive');
        db.toggleItemStar(first.id);
        const reused = {
          ...mirror,
          url: 'https://www.bilibili.com/video/av455017605',
          title: 'Second',
        };
        const direct = { ...reused, canonicalExternalId: 'bvid:BV1Q541167Qg' };
        const known = alreadyKnown ? db.upsertItem(direct) : null;
        if (known) db.saveItemDigest(known.id, 'second digest', 'local_extractive');
        const second = db.upsertItem(reused);
        expect(second.id).not.toBe(first.id);
        if (known) expect(second.id).toBe(known.id);
        expect(second).toMatchObject({
          title: 'Second',
          isStarred: false,
          aiDigestMd: known ? 'second digest' : null,
        });
        expect(db.getItemById(first.id)).toMatchObject({
          title: 'First',
          url: mirror.url,
          aiDigestMd: 'first digest',
          isStarred: true,
        });
        // The shared migration merger must reject this pair before moving aliases.
        mergeBilibiliItems(db.db, first.id, second.id);
        const owner = db.db.prepare('SELECT item_id FROM bilibili_aliases WHERE alias=?');
        expect(owner.get('aid:170001')?.item_id).toBe(first.id);
        expect(owner.get('aid:455017605')?.item_id).toBe(second.id);
        // The mirror can also drop the video URL, leaving only the indexed aliases.
        db.db
          .prepare("UPDATE items SET url='https://mirror.example/entry', media_url=? WHERE id=?")
          .run(reused.url, first.id);
        expect(db.upsertItem(reused).id).toBe(second.id);
        db.db.exec('DELETE FROM schema_migrations WHERE version=24');
        initializeDatabaseSchema(db.db, true);
        expect(db.upsertItem(direct).id).toBe(second.id);
        expect(db.upsertItem({ ...mirror, canonicalExternalId: 'aid:170001' })).toMatchObject({
          id: first.id,
          aiDigestMd: 'first digest',
        });
        expect(db.db.prepare('SELECT count(*) n FROM items').get()?.n).toBe(2);
        expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }
    }
  });

  it('keeps both videos and digests when a legacy RSS GUID points to the other video during migration', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      // Seed the legacy rows directly so upsertItem cannot normalize the stale GUID.
      db.db.exec(`
        DROP TABLE bilibili_aliases;
        DELETE FROM schema_migrations WHERE version>=24;
        INSERT INTO items(id, platform, partition, title, published_at, canonical_external_id,
                          url, ai_digest_md, ai_provenance) VALUES
          ('first', 'bilibili', 'video', 'First', '2020-01-01', 'aid:170001',
           'https://www.bilibili.com/video/av170001', 'first digest', 'local_extractive'),
          ('second', 'bilibili', 'video', 'Second', '2020-01-02',
           'rss:creator::https://www.bilibili.com/video/av170001',
           'https://www.bilibili.com/video/av455017605', 'second digest', 'local_extractive');
      `);
      initializeDatabaseSchema(db.db, true);

      expect(db.getItemById('first')?.aiDigestMd).toBe('first digest');
      expect(db.getItemById('second')?.aiDigestMd).toBe('second digest');
      const owner = db.db.prepare('SELECT item_id FROM bilibili_aliases WHERE alias=?');
      expect(owner.get('aid:170001')?.item_id).toBe('first');
      expect(owner.get('aid:455017605')?.item_id).toBe('second');
    } finally {
      db.close();
    }
  });

  it.each(['refresh', 'upgrade with a duplicate'])(
    'keeps the original BV row through an AID-only %s',
    (mode) => {
      const db = new MeridianDatabase(':memory:', ':memory:');
      try {
        const a = db.upsertSource(creator()).record;
        const b = db.upsertSource(creator('456')).record;
        const video = {
          platform: 'bilibili',
          partition: 'video' as const,
          publishedAt: '2020-01-01',
          title: 'old',
          canonicalExternalId: 'rss:creator::old',
          url: 'http://m.bilibili.com/video/BV17x411w7KC/?p=1',
          sourceId: a.id,
        };
        const original = db.upsertItem(video);
        db.markItemRead(original.id);
        db.saveItemDigest(original.id, 'digest', 'local_extractive');
        db.appendCopilotMessages('item', original.id, 'local', [
          {
            id: 'note',
            role: 'user',
            content: 'saved note',
            createdAt: new Date().toISOString(),
          },
        ]);
        const fallback = {
          ...video,
          canonicalExternalId: 'aid:170001',
          url: 'https://www.bilibili.com/video/av170001',
          sourceId: b.id,
          title: 'fresh',
        };
        if (mode === 'refresh') {
          db.toggleItemStar(original.id);
          // An unsuccessful refresh must roll back GUID promotion and membership changes.
          expect(() => db.upsertItem({ ...fallback, sourceId: 'missing' })).toThrow();
          expect(db.getItemById(original.id)?.canonicalExternalId).toBe(video.canonicalExternalId);
        } else {
          db.db.exec(
            'DELETE FROM bilibili_aliases; DELETE FROM schema_migrations WHERE version=24'
          );
          const duplicate = db.upsertItem(fallback);
          expect(duplicate.id).not.toBe(original.id);
          db.toggleItemStar(duplicate.id);
          db.saveItemDigest(duplicate.id, 'different digest', 'dsh_live');
          initializeDatabaseSchema(db.db, true);
          expect(db.getItemById(duplicate.id)).toBeNull();
        }
        expect(db.upsertItem(fallback)).toMatchObject({
          id: original.id,
          title: 'fresh',
          isRead: true,
          isStarred: true,
          aiDigestMd: 'digest',
        });
        expect(db.upsertItem({ ...video, canonicalExternalId: 'rss:mirror::new' }).id).toBe(
          original.id
        );
        expect(db.getCopilotMessages('item', original.id)[0]?.content).toBe('saved note');
        expect(db.db.prepare('SELECT count(*) n FROM items').get()?.n).toBe(1);
        expect(
          db.db.prepare('SELECT count(*) n FROM item_sources WHERE item_id=?').get(original.id)?.n
        ).toBe(2);
        expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }
    }
  );

  it.each(['BV1xx411c7mD', 'av2'])(
    'upgrades RSSHub %s in place with all memberships and digest intact',
    async (token) => {
      const db = new MeridianDatabase(':memory:', ':memory:');
      try {
        const old = db.upsertSource(creator()).record;
        const other = db.upsertSource(creator('123')).record;
        const legacy = db.upsertItem({
          sourceId: old.id,
          platform: 'bilibili',
          partition: 'video',
          title: 'old',
          url: 'http://m.bilibili.com/video/' + token + '/?spm=abc#part',
          canonicalExternalId: 'rss:creator::legacy',
          publishedAt: '2020-01-01',
        });
        // Reopen a pre-upgrade database with no direct-connector identity index.
        db.db.exec('DROP TABLE bilibili_aliases; DELETE FROM schema_migrations WHERE version>=23');
        initializeDatabaseSchema(db.db, true);
        db.toggleItemStar(legacy.id);
        db.markItemRead(legacy.id);
        db.saveItemDigest(legacy.id, 'saved digest', 'local_extractive');
        vi.spyOn(network, 'safeFetchText').mockResolvedValue(response(data));
        const [direct] = await fetchBilibiliCreatorVideos(other, instant);
        const refreshed = db.upsertItem(direct);
        expect(refreshed).toMatchObject({
          id: legacy.id,
          title: 'Systems',
          canonicalExternalId: 'bvid:BV1xx411c7mD',
          aiDigestMd: 'saved digest',
          isStarred: true,
          isRead: true,
        });
        expect(db.getUnreadCounts().video).toBe(0);
        expect(db.db.prepare('SELECT COUNT(*) n FROM items').get()?.n).toBe(1);
        expect(
          db.db.prepare('SELECT COUNT(*) n FROM item_sources WHERE item_id=?').get(legacy.id)?.n
        ).toBe(2);
      } finally {
        db.close();
      }
    }
  );

  it('rolls back an entire bulk unsubscribe and accepts more than 1000 IDs atomically', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const ids = ['10', '20'].map((id) => db.upsertSource(creator(id)).record.id);
      db.db.exec(
        "CREATE TRIGGER stop_second BEFORE UPDATE OF subscribed ON sources WHEN OLD.canonical_handle='uid:20' BEGIN SELECT RAISE(ABORT,'retry'); END;"
      );
      expect(() => actions.unsubscribeSources.run(db, { sourceIds: ids })).toThrow('retry');
      expect(db.listSources()).toHaveLength(2);
      db.db.exec('DROP TRIGGER stop_second');
      actions.unsubscribeSources.run(db, {
        sourceIds: [...ids, ...Array.from({ length: 1000 }, (_, i) => String(i))],
      });
      expect(db.listSources()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('reactivates a muted source without stale media overrides or hub links', () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    try {
      const old = db.upsertSource({
        ...creator(),
        muteFromAll: true,
        config: { medium: 'article', keep: true },
      }).record;
      db.db.prepare("INSERT INTO hub_sources VALUES('research',?)").run(old.id);
      db.unsubscribeSource(old.id);
      const next = db.upsertSource(creator()).record;
      expect(next).toMatchObject({ id: old.id, muteFromAll: false, config: { keep: true } });
      expect(next.config?.medium).toBeUndefined();
      expect(db.db.prepare('SELECT * FROM hub_sources WHERE source_id=?').all(old.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('shares channel-ID deduplication between a full CSV preview and worker import', async () => {
    const db = new MeridianDatabase(':memory:', ':memory:');
    const worker = new LedgerWorkerClient(
      new URL('../dist-electron/core/ledger-worker.js', import.meta.url),
      ':memory:',
      ':memory:'
    );
    const payload = {
      format: 'youtube_csv',
      content:
        'Channel Id,Channel Url,Channel Title\nUCaaaaaaaaaaaaaaaaaaaaaa,,Old\nUCaaaaaaaaaaaaaaaaaaaaaa,,New',
    };
    try {
      const preview = actions.previewOpml.run(db, payload);
      expect(preview).toMatchObject({ skipped: 1, sources: [{ title: 'New' }] });
      expect(
        await worker.call('importOpmlOrCsv', { ...payload, skipInitialSync: true })
      ).toMatchObject({
        imported: 1,
        updated: 0,
        skipped: 1,
        totalParsed: 1,
      });
    } finally {
      db.close();
      await worker.shutdown();
    }
  });
});

it('groups 500 creator-specific transport failures without deduplicating retry IDs', () => {
  for (const t of Object.values(dictionaries)) {
    for (const problem of [
      'socket hang up',
      'ETIMEDOUT',
      'fetch failed',
      'HTTP 503',
      'ECONNRESET',
    ]) {
      const errors = Array.from(
        { length: 500 },
        (_, i) => 'Creator ' + i + ': ' + problem + ' https://example.org/' + i
      );
      const groups = groupSyncDiagnostics(errors, t);
      expect(groups).toHaveLength(1);
      expect(groups[0].samples).toHaveLength(8);
      expect(groups[0].summary).not.toMatch(/Creator|example.org/);
    }
    const failures = ['a', 'b'].map((sourceId) => ({
      sourceId,
      cause: 'socket hang up',
      provider: 'youtube',
      raw: 'Alex: socket hang up',
      label: 'Alex',
    }));
    expect(groupSyncDiagnostics(failures, t)[0].retrySourceIds).toEqual(new Set(['a', 'b']));
  }
});

it('rejects entirely malformed archives without advancing freshness but accepts empty creators', async () => {
  const db = new MeridianDatabase(':memory:', ':memory:');
  try {
    const source = db.upsertSource(creator()).record;
    const base = data.data.archives[0];
    const fetch = vi
      .spyOn(network, 'safeFetchText')
      .mockResolvedValue(
        response({
          code: 0,
          data: {
            archives: [
              null,
              { ...base, pubdate: null },
              { ...base, pubdate: 0 },
              { ...base, pubdate: '123' },
              { ...base, title: ' ' },
              { aid: 0, title: 'bad', pubdate: 123 },
              { bvid: 'BV?', title: 'bad', pubdate: 123 },
            ],
          },
        })
      );
    await refreshSources(db, [source], instant);
    expect(db.listSources()[0]).toMatchObject({
      lastSyncedAt: null,
      lastError: expect.stringContaining('invalid archive'),
    });
    fetch.mockResolvedValue(response({ code: 0, data: { archives: [] } }));
    expect(await fetchBilibiliCreatorVideos(source, instant)).toEqual([]);
  } finally {
    db.close();
  }
});

it('retries SPI after the cooldown for offline or incomplete cookie pairs', async () => {
  vi.resetModules();
  const freshNetwork = await import('../src/core/ssrf-fetcher.js');
  const { fetchBilibiliCreatorVideos: fetchVideos } =
    await import('../src/core/pipelines/bilibili.js');
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  let attempts = 0;
  const fetch = vi.spyOn(freshNetwork, 'safeFetchText').mockImplementation(async (url) => {
    if (!url.includes('/spi')) return response(data);
    if (++attempts === 1) throw Error('offline');
    return response({
      code: 0,
      data: attempts === 2 ? { b_3: 'only' } : { b_3: 'ok', b_4: 'pair' },
    });
  });
  await Promise.all([fetchVideos(creator(), instant), fetchVideos(creator(), instant)]);
  expect(attempts).toBe(1);
  now.mockReturnValue(31000);
  await fetchVideos(creator(), instant);
  expect(fetch.mock.calls.at(-1)?.[1]?.headers).not.toHaveProperty('Cookie');
  now.mockReturnValue(61000);
  await fetchVideos(creator(), instant);
  expect(attempts).toBe(3);
  expect(fetch.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ Cookie: 'buvid3=ok; buvid4=pair' });
});

it('navigates to the visible extension export before downloading the research pack', () => {
  const driver = readFileSync(
    new URL('../src/electron/visual-gate-driver.ts', import.meta.url),
    'utf8'
  );
  expect(driver).toMatch(
    /testId\('extensions'\)[\s\S]*click\('\.pack-import > summary'\)[\s\S]*testId\('download-research'\)/
  );
});
