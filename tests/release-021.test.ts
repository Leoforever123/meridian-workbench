import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WORKBENCH_SETTINGS, MeridianDatabase } from '../src/core/database.js';
import { actions } from '../src/core/pipelines/actions.js';
import { queryStream } from '../src/core/pipelines/streams.js';
import { highlights } from '../src/core/pipelines/synthesis.js';
import { coverExcerpt, itemTakeaway } from '../src/core/pipelines/takeaways.js';
import {
  createTranslator,
  maskProtectedTerms,
  needsChineseTranslation,
  translateVisibleItems,
  unmaskProtectedTerms,
} from '../src/core/pipelines/translate.js';
import {
  fetchSessionBoundedText,
  signBilibiliWbiParams,
  syncBilibiliFollowings,
} from '../src/electron/session-sync.js';
import { paneWidths } from '../src/renderer/components/PaneResizers.js';
import { WorkbenchSettingsSchema } from '../src/shared/types.js';

describe('0.2.1 Bilibili sync', () => {
  const img = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png';
  const sub = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png';
  const space = 'https://space.bilibili.com/';
  const nav = () =>
    Response.json({
      code: 0,
      data: {
        mid: 123,
        isLogin: true,
        wbi_img: { img_url: img, sub_url: sub },
      },
    });
  const page = (start: number, n: number) =>
    Response.json({
      code: 0,
      data: {
        list: Array.from({ length: n }, (_, i) => ({ mid: start + i, uname: 'creator ' + i })),
      },
    });
  const ledger = () => ({
    call: vi.fn(async (_, { entries }) => ({
      imported: entries.length,
      skipped: 0,
      warnings: [],
    })),
  });

  it('normalizes foreign referrers without mutating options or losing same-origin paths or explicit policy', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('ok'));
    const headers = { referer: space + '123/fans/follow?query=private' };
    await fetchSessionBoundedText({ fetch }, 'https://api.bilibili.com/', { headers });
    expect(fetch.mock.calls[0][1]?.headers).toEqual({ referer: space });
    expect(headers.referer).toContain('fans/follow');
    const yt = 'https://www.youtube.com/feed/channels';
    await fetchSessionBoundedText({ fetch }, 'https://www.youtube.com/youtubei/v1/browse', {
      headers: { Referer: yt },
    });
    expect(fetch.mock.calls[1][1]?.headers).toEqual({ Referer: yt });
    await fetchSessionBoundedText({ fetch }, 'https://api.bilibili.com/', {
      headers,
      referrerPolicy: 'unsafe-url',
    });
    expect(fetch.mock.calls[2][1]).toMatchObject({ headers, referrerPolicy: 'unsafe-url' });
  });

  it('matches a deterministic WBI signature with sorted, sanitized parameters', () => {
    expect(
      signBilibiliWbiParams({ foo: "1!1'4()", bar: 514, baz: 1919810 }, img, sub, 1702204169)
    ).toEqual({
      wts: 1702204169,
      w_rid: '6149fdadf571698ca7e6a567265cd0ee',
    });
  });

  it('keeps the space origin on every page and retries only the challenged page with WBI', async () => {
    const fetch = vi
      .fn<(...args: [string, RequestInit]) => Promise<Response>>()
      .mockResolvedValueOnce(nav())
      .mockResolvedValueOnce(page(1, 50))
      .mockResolvedValueOnce(Response.json({ code: -352, data: null }))
      .mockResolvedValueOnce(page(51, 2));
    const report = await syncBilibiliFollowings(
      { mediaSession: { fetch } } as never,
      ledger() as never
    );
    expect(report).toMatchObject({ imported: 52, warnings: [] });
    const calls = fetch.mock.calls.slice(1);
    expect(calls.map(([url]) => new URL(url).searchParams.get('pn'))).toEqual(['1', '2', '2']);
    for (const [, init] of calls) expect(init.headers).toMatchObject({ Referer: space });
    expect(calls[2][0]).toMatch(/vmid=123&pn=2&ps=50&wts=\d+&w_rid=[a-f0-9]{32}$/);
  });

  it.each(['ERR_BLOCKED_BY_CLIENT', '-412'])(
    'falls back once on %s and validates page-context entries',
    async (reason) => {
      const fetch = vi
        .fn(async () => {
          if (reason === 'ERR_BLOCKED_BY_CLIENT') throw Error('net::ERR_BLOCKED_BY_CLIENT');
          return Response.json({ code: -412 });
        })
        .mockResolvedValueOnce(nav());
      const browser = vi
        .fn<(...args: [string, RequestInit]) => Promise<Response>>()
        .mockResolvedValueOnce(page(1, 50))
        .mockResolvedValueOnce(
          Response.json({
            code: 0,
            data: {
              list: [
                { mid: 1, uname: 'duplicate' },
                { mid: 'bad', uname: 'invalid' },
                { mid: 51, uname: ' ' },
                { mid: 52, uname: ' new ' },
              ],
            },
          })
        );
      const withBackgroundMediaDocument = vi.fn(async (_url, collect) =>
        collect({
          executeJavaScript: (source: string) =>
            runInNewContext(source, {
              location: { origin: 'https://space.bilibili.com' },
              fetch: browser,
              TextDecoder,
              AbortSignal,
            }),
        })
      );
      const target = ledger();
      const report = await syncBilibiliFollowings(
        { mediaSession: { fetch }, withBackgroundMediaDocument } as never,
        target as never
      );
      expect(withBackgroundMediaDocument).toHaveBeenCalledTimes(1);
      expect(withBackgroundMediaDocument.mock.calls[0][0]).toBe(space + '123/relation/follow');
      expect(fetch).toHaveBeenCalledTimes(reason === '-412' ? 3 : 2);
      expect(browser).toHaveBeenCalledTimes(2);
      expect(browser.mock.calls[0][1]).toMatchObject({ credentials: 'include', redirect: 'error' });
      expect(report).toMatchObject({ imported: 51, skipped: 2 });
      expect(target.call.mock.calls[0][1].entries.at(-1)).toEqual({ uid: '52', title: 'new' });
    }
  );

  it('caps background pagination at ten pages and accounts for overflow above 500', async () => {
    const fetch = vi
      .fn(async (): Promise<Response> => {
        throw Error('net::ERR_BLOCKED_BY_CLIENT');
      })
      .mockResolvedValueOnce(nav());
    let pages = 0;
    const executeJavaScript = async () => {
      const response = page(++pages * 100, 51);
      return { status: 200, ok: true, text: await response.text() };
    };
    const withBackgroundMediaDocument = vi.fn(async (_url, collect) =>
      collect({ executeJavaScript })
    );
    const report = await syncBilibiliFollowings(
      { mediaSession: { fetch }, withBackgroundMediaDocument } as never,
      ledger() as never
    );
    expect(pages).toBe(10);
    expect(report).toMatchObject({ imported: 500, skipped: 10 });
  });

  it.each([null, {}, { list: null }, { list: 'unavailable' }])(
    'reports a malformed success page %j and retains earlier followings',
    async (data) => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(nav())
        .mockResolvedValueOnce(page(1, 50))
        .mockResolvedValueOnce(Response.json({ code: 0, data }));
      const report = await syncBilibiliFollowings(
        { mediaSession: { fetch } } as never,
        ledger() as never
      );
      expect(report.imported).toBe(50);
      expect(report.warnings).toEqual([expect.stringMatching(/第 2 页.*格式异常.*50/)]);
    }
  );

  it('accepts a confirmed empty list and rejects only malformed individual records', async () => {
    const collect = async (list: unknown[]) => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(nav())
        .mockResolvedValueOnce(Response.json({ code: 0, data: { list } }));
      const target = ledger();
      const report = await syncBilibiliFollowings(
        { mediaSession: { fetch } } as never,
        target as never
      );
      return { report, entries: target.call.mock.calls[0][1].entries };
    };
    expect((await collect([])).report).toMatchObject({ imported: 0, skipped: 0, warnings: [] });
    const { report, entries } = await collect([
      { mid: 1, uname: 'first' },
      { mid: 2 },
      { mid: {}, uname: 'bad' },
      null,
      { mid: 0, uname: 'zero' },
      { mid: '3', uname: 'third' },
    ]);
    expect(entries).toEqual([
      { uid: '1', title: 'first' },
      { uid: '3', title: 'third' },
    ]);
    expect(report).toMatchObject({ imported: 2, skipped: 4 });
    expect(report.warnings.join(' ')).toMatch(/4 条.*UID/);
  });

  it('keeps HTTP rate limits terminal without opening a hidden view', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 429 })).mockResolvedValueOnce(nav());
    const background = vi.fn();
    const report = await syncBilibiliFollowings(
      { mediaSession: { fetch }, withBackgroundMediaDocument: background } as never,
      ledger() as never
    );
    expect(report.warnings.join(' ')).toContain('HTTP 429');
    expect(background).not.toHaveBeenCalled();
  });
});

describe('0.2.1 bilingual covers', () => {
  let db: MeridianDatabase, dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mw-covers-'));
    db = new MeridianDatabase(dir, ':memory:');
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const add = (id: string, title: string, summaryText: string) => {
    const sourceId = db.upsertSource({
      kind: 'newsletter',
      platform: 'rss',
      title: id,
      canonicalHandle: id,
      siteUrl: 'https://example.org',
      feedUrl: 'https://example.org/' + id,
    }).record.id;
    return db.upsertItem({
      sourceId,
      platform: 'rss',
      canonicalExternalId: id,
      partition: 'newsletter',
      title,
      url: 'https://example.org/' + id,
      publishedAt: new Date().toISOString(),
      summaryText,
    });
  };
  const response = (text: string) => Response.json([[[text]]]);
  it('protects Artificial Analysis as one name through translation', async () => {
    const title = 'Artificial Analysis released benchmarks';
    const transport = vi.fn(async (_url: string) => response('Q9001发布了基准测试'));
    const translate = createTranslator(transport);
    const item = add('benchmarks', title, 'The results were published yesterday.');
    const input = { itemIds: [item.id], locale: 'zh-CN' as const };
    const result = await translateVisibleItems(db, input, translate);
    expect(result[item.id].title).toBe('Artificial Analysis 发布了基准测试');
    expect(new URL(transport.mock.calls[0][0]).searchParams.get('q')).toBe(
      'Q9001 released benchmarks'
    );
    db.db.prepare("UPDATE syntheses SET result_json=? WHERE kind='zh_cover' AND scope_id=?")
      .run(JSON.stringify({ title: '人工分析发布了基准测试', takeaway: '昨天公布了结果。' }), item.id);
    transport.mockClear();
    expect((await translateVisibleItems(db, input, translate))[item.id]).toMatchObject({
      title: 'Artificial Analysis 发布了基准测试',
      takeaway: '昨天公布了结果。',
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('distinguishes Chinese technical titles and preserves term boundaries, versions and case', () => {
    for (const text of [
      '用 Claude Code 写 eBPF 内核模块',
      'DeepSeek V4 发布体验',
      '用 Rust 写 API',
      'Claude 与 OpenAI',
      'Rust 和 eBPF',
      '用 Claude Code',
      '用 Claude Code tools',
      'Solo',
    ])
      expect(needsChineseTranslation(text)).toBe(false);
    expect(needsChineseTranslation('Claude AI Solved The Secret Of Black Holes')).toBe(true);
    const { masked, tokens } = maskProtectedTerms(
      'Claude AI tests eBPF on Arch Linux v1.2 with OpenAI and Rusty'
    );
    expect(masked).toBe('Q9001 tests Q9002 on Q9003 with Q9004 and Rusty');
    expect(unmaskProtectedTerms('Q9001解决了黑洞的秘密', tokens)).toBe(
      'Claude AI 解决了黑洞的秘密'
    );
    expect(unmaskProtectedTerms(masked, tokens)).toBe(
      'Claude AI tests eBPF on Arch Linux v1.2 with OpenAI and Rusty'
    );
  });
  it('restores adjacent placeholders without conflating literal source tokens', async () => {
    const { tokens } = maskProtectedTerms('Claude GPU acceleration');
    expect(unmaskProtectedTerms('Q9001Q9002加速', tokens)).toBe('Claude GPU 加速');
    const translate = createTranslator(async () => response('Q9001q 9002加速'));
    expect(await translate('Claude GPU acceleration')).toBe('Claude GPU 加速');
    const original = 'Claude Q9001 q9002 GPU acceleration';
    const masked = maskProtectedTerms(original);
    expect(masked.masked).toBe('Q9003 Q9004 Q9005 Q9006 acceleration');
    expect(unmaskProtectedTerms(masked.masked, masked.tokens)).toBe(original);
    const damaged = createTranslator(async () => response('Q9001Q9001加速'));
    expect(await damaged('Claude GPU acceleration')).toBeUndefined();
  });

  it('keeps code generation prose while excluding actual coupon offers', () => {
    const line = 'This patch will use code generation to reduce boilerplate';
    const item = add(
      'code',
      'Release notes',
      [
        'Use code SAVE20 to reduce your bill.',
        'Use promo code summer for faster access.',
        'Use code meridian for 20% off and reduce costs.',
        line + '.',
      ].join('\n')
    );
    expect(coverExcerpt(item)).toBe(line);
  });

  it('filters ads, timestamps, URLs, greetings and short fragments without splitting abbreviations', () => {
    const summaryText = [
      '❤️ Check out Lambda here and sign up for their GPU credits.',
      'Start a free 14-day CodeRabbit Explain trial, no credit card required.',
      'Use all your coding agents side by side in one IDE.',
      'Use code EXAMPLE.',
      'Sponsored by Foo.',
      'Get $50 in free GPU credits.',
      'Join me on Patreon.',
      'Affiliate links below.',
      '00:00 Getting started',
      'https://example.org/changes',
      'Let’s break it down.',
      'Short.',
      'P.M. Edition reports U.S. prices rose 3.14 percent after v1.2.',
    ].join('\n');
    const item = add('daily', 'Daily report', summaryText);
    expect(itemTakeaway(db, item, 'en-US')).toBe(
      'Why it matters — P.M. Edition reports U.S. prices rose 3.14 percent after v1.2.'
    );
    expect(coverExcerpt({ ...item, summaryText: 'P.M.\nTiny.' })).toBe(item.title);
    const line = 'Dr. Smith vs. Mr. Jones in the U.K. at 8 A.M. for Fig. No. 23';
    expect(coverExcerpt({ ...item, summaryText: line + '.' })).toBe(line);
    expect(
      db.db.prepare("SELECT input_hash FROM syntheses WHERE kind='takeaway'").get()?.input_hash
    ).toMatch(/^v4:/);
  });
  it('skips sponsor intros and short editions before choosing a sentence or the clean title', () => {
    const title = 'What happened to the web';
    const item = add('video', '**' + title + '**', 'Yes. December edition. 是。十二月版。');
    expect(coverExcerpt(item)).toBe(title);
    const content = 'Cloudflare explained the outage';
    for (const intro of [
      'Free and unlimited pull requests.',
      'Code reviews now come included with the plan.',
      'Get results in your ChatGPT workspace.',
      'Try it free with this link.',
      'Try it for free today.',
      'Connect all your coding agents.',
      'Give your coding agent a design canvas.',
      'Run coding agents side by side.',
      'Built on open models.',
    ]) {
      const summaryText = intro + ' ' + item.summaryText + content;
      expect(coverExcerpt({ ...item, summaryText })).toBe(content);
      expect(coverExcerpt({ ...item, summaryText: intro })).toBe(title);
    }
    for (const sentence of ['网络中断原因公布', 'New kernel release']) {
      expect(coverExcerpt({ ...item, summaryText: item.summaryText + sentence })).toBe(sentence);
    }
  });
  it('bounds transport concurrency, coalesces identical work and sends only masked text without credentials', async () => {
    let active = 0,
      peak = 0;
    const transport = vi.fn(async (_url: string, _init: RequestInit) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return response('Q9001解决问题');
    });
    const translate = createTranslator(transport);
    const titles = Array.from({ length: 9 }, (_, i) => 'Claude AI solves problem ' + i);
    const out = await Promise.all([...titles, titles[0]].map(translate));
    expect(peak).toBe(3);
    expect(transport).toHaveBeenCalledTimes(9);
    expect(out[0]).toBe('Claude AI 解决问题');
    const [url, init] = transport.mock.calls[0];
    expect(new URL(url).origin).toBe('https://translate.googleapis.com');
    expect(new URL(url).searchParams.get('q')).toBe('Q9001 solves problem 0');
    expect(init).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      signal: expect.any(AbortSignal),
    });
    expect(init.headers).toBeUndefined();
  });
  it('stops queued translations when the user opts out', async () => {
    let enabled = true;
    const transport = vi.fn(async () => {
      await Promise.resolve();
      enabled = false;
      return response('答案');
    });
    const translate = createTranslator(transport, () => enabled);
    await Promise.all(Array.from({ length: 12 }, (_, i) => translate('Research paper ' + i)));
    expect(transport).toHaveBeenCalledTimes(3);
  });
  it.each([{ locale: 'en-US' as const }, { autoTranslateCover: false }])(
    'aborts active translations, drains waiters and invalidates cached batches on %j',
    async (patch) => {
      const items = Array.from({ length: 6 }, (_, i) =>
        add('item' + i, 'Research title ' + i, 'Research abstract number ' + i)
      );
      const input = { itemIds: items.map((item) => item.id), locale: 'zh-CN' as const };
      const replies: Array<() => void> = [];
      const transport = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
          () => new Promise<Response>((resolve) => replies.push(() => resolve(response('旧翻译'))))
        );
      try {
        const pending = translateVisibleItems(db, input);
        await Promise.resolve();
        expect(transport).toHaveBeenCalledTimes(3);
        const signals = transport.mock.calls.map(([, init]) => init!.signal!);
        db.saveWorkbenchSettings(patch);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        // Even a transport which ignores AbortSignal cannot hold up cancellation.
        expect(await pending).toEqual({});
        expect(await translateVisibleItems(db, input)).toEqual({});
        expect(transport).toHaveBeenCalledTimes(3);
        db.saveWorkbenchSettings({ locale: 'zh-CN', autoTranslateCover: true });
        replies.forEach((reply) => reply());
        await new Promise((resolve) => setImmediate(resolve));
        expect(
          db.db.prepare("SELECT 1 FROM syntheses WHERE kind='zh_cover'").get()
        ).toBeUndefined();
        transport.mockImplementation(async () => response('新翻译'));
        const result = await translateVisibleItems(db, input);
        expect(result[items[0].id]).toMatchObject({ revision: items[0].revision, title: '新翻译' });
        const cached = translateVisibleItems(db, input);
        db.saveWorkbenchSettings(patch);
        db.saveWorkbenchSettings({ locale: 'zh-CN', autoTranslateCover: true });
        expect(await cached).toEqual({});
      } finally {
        transport.mockRestore();
      }
    }
  );

  it('drops translations if the ledger revision changes during the request', async () => {
    const item = add('changed', 'Original title', 'Initial summary text.');
    const input = { itemIds: [item.id], locale: 'zh-CN' as const };
    const pending = translateVisibleItems(
      db,
      input,
      createTranslator(async () => response('过时内容'))
    );
    await Promise.resolve();
    db.db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(item.id);
    expect(await pending).toEqual({});
    expect(db.db.prepare("SELECT 1 FROM syntheses WHERE kind='zh_cover'").get()).toBeUndefined();
  });

  it('degrades offline, rejects oversized streams, missing terms, injected citations and invalid JSON', async () => {
    for (const res of [
      new Response('invalid'),
      response('丢失术语'),
      response('Q9001 [3]'),
      response('Q9001' + '中'.repeat(45000)),
      new Response(null, { status: 503 }),
      null,
    ]) {
      const translate = createTranslator(async () => {
        if (!res) throw Error('offline');
        return res;
      });
      expect(await translate('Claude AI solves problems')).toBeUndefined();
    }
  });
  it('hydrates cached cards by revision and hash, honors opt-out and rejects oversized IPC batches', async () => {
    const item = add('one', 'Claude AI solves problems', 'AI models improve scientific computing.');
    const transport = vi.fn(async () => response('Q9001找到了解法'));
    const translate = createTranslator(transport);
    const input = { itemIds: [item.id, item.id], locale: 'zh-CN' as const };
    await translateVisibleItems(db, input, translate);
    await translateVisibleItems(db, input, translate);
    expect(transport).toHaveBeenCalledTimes(2);
    const hash = createHash('sha256')
      .update(item.title + '\n' + item.summaryText)
      .digest('hex');
    expect(
      db.db.prepare("SELECT input_hash FROM syntheses WHERE kind='zh_cover'").get()?.input_hash
    ).toBe('v1:' + item.revision + ':' + hash);
    const card = (locale: 'zh-CN' | 'en-US') =>
      queryStream(db, { scope: { kind: 'all' }, locale }).groups[0].items[0];
    expect(card('zh-CN')).toMatchObject({
      translatedTitle: 'Claude AI 找到了解法',
      translatedTakeaway: 'AI 找到了解法',
    });
    expect(card('en-US').translatedTitle).toBeUndefined();
    db.saveWorkbenchSettings({ locale: 'en-US' });
    expect(card('zh-CN').translatedTitle).toBeUndefined();
    expect(await translateVisibleItems(db, input, translate)).toEqual({});
    db.saveWorkbenchSettings({ locale: 'zh-CN' });
    db.saveWorkbenchSettings({ autoTranslateCover: false });
    expect(card('zh-CN').translatedTitle).toBeUndefined();
    expect(await translateVisibleItems(db, input, translate)).toEqual({});
    db.saveWorkbenchSettings({ autoTranslateCover: true });
    add('one', 'Different title', item.summaryText);
    expect(card('zh-CN').translatedTitle).toBeUndefined();
    expect(() =>
      actions.translateVisibleItems.run(db, { ...input, itemIds: Array(41).fill(item.id) })
    ).toThrow();
  });
  it('uses cached covers and local evidence offline without attempting network translation', async () => {
    const item = add('cached', 'Original title', 'A previously translated excerpt.');
    await translateVisibleItems(
      db,
      { itemIds: [item.id], locale: 'zh-CN' },
      createTranslator(async () => response('已有翻译'))
    );
    add('local', 'Another title', 'Uncached evidence remains visible.');
    const query = {
      scope: { kind: 'today' as const },
      locale: 'zh-CN' as const,
      allowTranslate: false,
    };
    const network = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => response('在线翻译'));
    try {
      const result = await actions.getHighlights.run(db, query);
      expect(result.markdown).toContain('已有翻译');
      expect(result.markdown).toContain('Uncached evidence remains visible');
      const upgrade = vi.fn(async () => null);
      await actions.refreshHighlights.run(db, query, upgrade);
      expect(upgrade).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      const online = await actions.getHighlights.run(db, { ...query, allowTranslate: true });
      expect(online.markdown).toContain('在线翻译');
    } finally {
      network.mockRestore();
    }
  });

  it('translates local Highlights once while keeping shared topics and citations intact', async () => {
    add(
      'one',
      'Less Lambda research scheduling',
      'Check out Lambda today.\nKernel scheduling improves latency.'
    );
    add(
      'two',
      'Less CodeRabbit research scheduling',
      'Start a free trial.\nKernel scheduling reduces overhead.'
    );
    const transport = vi.fn(async () => response('调度改进了性能'));
    const translate = createTranslator(transport);
    const query = { scope: { kind: 'today' as const }, locale: 'zh-CN' as const };
    const result = await highlights(db, query, undefined, new Date(), translate);
    expect(result.markdown).toContain('**Scheduling** ·');
    expect(result.markdown).toContain('调度改进了性能');
    expect(result.markdown).toContain('。对照 two ·');
    expect(result.markdown).toContain('[1][2]');
    expect(result.markdown).not.toMatch(/\*\*(Less|Lambda|CodeRabbit)\*\*|improves|reduces/);
    expect(await highlights(db, query, undefined, new Date(), translate)).toEqual(result);
    expect(transport).toHaveBeenCalledTimes(4);
    db.saveWorkbenchSettings({ autoTranslateCover: false });
    expect((await highlights(db, query)).markdown).toContain('Kernel scheduling');
  });
});

it('preserves a 320px stage at desktop breakpoints and validates saved pane limits', () => {
  const settings = {
    ...DEFAULT_WORKBENCH_SETTINGS,
    sidebarWidth: 340,
    streamWidth: 620,
    assistantWidth: 540,
  };
  for (const width of [980, 1024, 1359, 1360, 1440, 1920]) {
    const { rail, list, aside } = paneWidths(width, settings, width >= 1360);
    expect(width - rail - list - aside).toBeGreaterThanOrEqual(320);
    expect(list).toBeGreaterThanOrEqual(260);
  }
  expect(WorkbenchSettingsSchema.safeParse({ ...settings, streamWidth: 621 }).success).toBe(false);
});
