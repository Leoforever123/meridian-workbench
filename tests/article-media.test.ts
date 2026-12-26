import { EventEmitter } from 'node:events';
import type http from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeridianDatabase, type UpsertItemInput } from '../src/core/database.js';
import { initializeDatabaseSchema } from '../src/core/schema.js';
import { parseNewsletterFeedXml } from '../src/core/pipelines/connectors.js';
import {
  fetchItemFullWebpage,
  needsAutomaticWebpageHydration,
} from '../src/core/pipelines/full-webpage.js';
import { syncSingleSource } from '../src/core/pipelines/seeds.js';
import {
  extractFullWebpageToMarkdown,
  extractPrimaryEmbeddedMediaUrl,
  purifyHtmlToMarkdown,
} from '../src/core/pipelines/markdown.js';
import { parseUniversalFeed } from '../src/core/pipelines/universal-feed.js';
import type { SafeFetchOptions } from '../src/core/ssrf-fetcher.js';
import { IpcSchemas } from '../src/electron/security-policy.js';
import { companionArticle } from '../src/shared/companion-link.js';
import { normalizeLinkedImages } from '../src/shared/linked-images.js';

const watch = 'https://www.youtube.com/watch?v=28nDezBQD38';
const post = 'https://simon.example.org/blog/day-25';
const tutorial = 'https://datasette.io/videos/day-25-building-datasette-plugins';
const embed = '<lite-youtube videoid="28nDezBQD38" title="Building plugins"></lite-youtube>';
const note = '**[Day 25](' + tutorial + ')**\n\nMy note.';
const frames = Array.from({ length: 36 }, (_, i) => 'frame-' + i + '.jpg');
const webpage = `<html><body><nav>Skip this</nav><main><h1>Guide</h1>${embed}
  ${frames.map((f) => '<figure><img data-src="/shots/' + f + '"></figure>').join('')}
  <p>Final step</p></main><aside>Other articles</aside></body></html>`;

describe('mixed-media articles', () => {
  it('rejects insecure media before serialization and selects only public HTTPS fallbacks', () => {
    for (const bad of [
      'http://cdn.example.org',
      'https://home.arpa',
      '//nas.home.arpa',
      'https://127.0.0.1',
      'https://cdn.example.org:443',
      'https://@cdn.example.org',
      'https://printer.local',
    ]) {
      const raw = `<article><img src="${bad}/bad.jpg"><img data-src="${bad}/bad-lazy">
        <img data-original="${bad}/bad-original"><img srcset="${bad}/bad-set 2x, /ok.jpg 1x">
        <picture><source data-srcset="${bad}/bad-picture 500w"></picture>
        <video src="${bad}/bad.mp4"><source data-src="${bad}/bad.webm"></video>
        <video poster="${bad}/bad-poster" src="/ok.mp4"></video>
        <a href="${bad}/bad-figure"><img src="/safe.jpg"></a>
        <iframe data-src="http://www.youtube.com/embed/28nDezBQD38"></iframe>
        <iframe src="https://www.youtube.com:443/embed/28nDezBQD38"></iframe>
        <lite-youtube videoid="${bad}/bad-id"></lite-youtube></article>`;
      for (const convert of [purifyHtmlToMarkdown, extractFullWebpageToMarkdown]) {
        const { markdown, mediaUrl } = convert(raw, post);
        expect(markdown).not.toMatch(/bad|youtube|ytimg|http:|home\.arpa|\.local|127\.0/);
        expect(markdown).toContain('https://simon.example.org/ok.jpg');
        expect(markdown).toContain('https://simon.example.org/ok.mp4');
        expect(markdown).toContain('https://simon.example.org/safe.jpg');
        expect(mediaUrl).toBeNull();
      }
    }
  });

  it('checks images synthesized by Readability from lazy figure attributes', () => {
    const paragraph = '<p>' + 'Article contents, long enough for extraction. '.repeat(20) + '</p>';
    const raw = `<html><body><div>${paragraph}
      <figure data-src="http://cdn.example.org/bad.jpg"></figure>
      <figure data-src="https://nas.home.arpa/bad.png"></figure>
      <figure data-src="https://cdn.example.org/good.jpg"></figure>
      ${paragraph}</div></body></html>`;
    const { markdown } = extractFullWebpageToMarkdown(raw, post);
    expect(markdown).toContain('![](https://cdn.example.org/good.jpg)');
    expect(markdown).not.toMatch(/bad|http:|home\.arpa/);
  });

  it('keeps short fragments, canonical video links, and the best picture fallback in order', () => {
    const html = `<p>Brief.</p>${embed}
      <iframe src="about:blank" data-src="//www.youtube-nocookie.com/embed/ABCDEF12345?start=1"></iframe>
      <iframe src="//player.bilibili.com/player.html?aid=123&amp;bvid=BV123456"></iframe>
      <iframe src="https://player.bilibili.com/player.html?aid=123"></iframe>
      <iframe src="https://player.vimeo.com/video/9876"></iframe>
      <lite-vimeo videoid="1234567"></lite-vimeo>
      <iframe src="https://www.loom.com/embed/abc-xyz"></iframe>
      <video src="/movie.webm"></video><video poster="thumb.jpg"><source src="clip.mp4"></video>
      <picture><source srcset="/small.jpg 180w, //images.example.org/big.jpg 1280w"><img src="data:,"></picture>
      <img srcset="low.png 1x, high.png 2x"><img src="/placeholder.gif" data-src="/real.png">
      <a href="../full"><figure><div><picture><img data-original="//cdn.example.org/p.png"></picture></div></figure></a>
      <img width="1" data-src="/hidden"><video src="https://localhost/test.mp4"></video>
      <iframe src="https://notyoutube.com/embed/HIJKLM12345"></iframe><lite-youtube videoid="bad!"></lite-youtube>`;
    const { markdown, mediaUrl } = purifyHtmlToMarkdown(html, post);
    expect(extractPrimaryEmbeddedMediaUrl(html, post)).toBe(watch);
    expect(mediaUrl).toBe(watch);
    expect(markdown).toContain(
      'Brief.\n\n[![▶ Building plugins](https://i.ytimg.com/vi/28nDezBQD38/hqdefault.jpg)](' +
        watch +
        ')'
    );
    for (const link of [
      'https://www.youtube.com/watch?v=ABCDEF12345',
      'https://www.bilibili.com/video/BV123456',
      'https://www.bilibili.com/video/av123',
      'https://vimeo.com/9876',
      'https://vimeo.com/1234567',
      'https://www.loom.com/share/abc-xyz',
      'https://simon.example.org/movie.webm',
      'https://simon.example.org/blog/clip.mp4',
      'https://images.example.org/big.jpg',
      'https://simon.example.org/blog/high.png',
      'https://simon.example.org/real.png',
      '[![](https://cdn.example.org/p.png)](https://simon.example.org/full)',
    ])
      expect(markdown).toContain(link);
    expect(markdown).not.toMatch(
      /hidden|placeholder|localhost|notyoutube|HIJKLM|bad!|small\.jpg|low\.png/
    );
    expect(
      normalizeLinkedImages('[\n\n![A](https://cdn.example.org/a)\n\n](https://example.org/page)')
    ).toBe('[![A](https://cdn.example.org/a)](https://example.org/page)');
  });

  it('keeps captions, self-closing XML embeds, and pages with implicit article boundaries', () => {
    const raw =
      '<lite-youtube videoid="28nDezBQD38" playlabel="Demo"/>' +
      '<a href="/view"><figure><img src="#" data-lazy-src="/pic.jpg"><figcaption>Caption</figcaption></figure></a>';
    const { markdown } = purifyHtmlToMarkdown(raw, post);
    expect(markdown).toContain('▶ Demo');
    expect(markdown).toContain(
      '[![](https://simon.example.org/pic.jpg)](https://simon.example.org/view)\n\nCaption'
    );
    const page = '<html><body><div><p>Introduction</p>' + embed + '</div></body></html>';
    expect(extractFullWebpageToMarkdown(page, post).mediaUrl).toBe(watch);
    expect(
      extractFullWebpageToMarkdown('<html><main>' + embed + '</main></html>', post).mediaUrl
    ).toBe(watch);
  });

  it('keeps RSS and Atom items as articles and respects enclosures', () => {
    const source = {
      id: 'src',
      platform: 'rss',
      title: 'Blog',
      siteUrl: post,
      canonicalHandle: post,
      feedUrl: post,
    };
    const rss = `<rss><channel><item><title>Day 25</title><link>${post}</link><description><![CDATA[<p>Note</p>${embed}]]></description></item></channel></rss>`;
    const atom = `<feed><entry><title>Day 25</title><link href="${post}"/><content type="html"><![CDATA[<p>Note</p>${embed}]]></content></entry></feed>`;
    for (const xml of [rss, atom]) {
      for (const item of [
        parseNewsletterFeedXml(xml, source)[0],
        parseUniversalFeed(xml, source).items[0],
      ]) {
        expect(item).toMatchObject({ medium: 'article', partition: 'newsletter', mediaUrl: watch });
        expect(item.contentMd).toContain(watch);
      }
    }
    const audio = rss.replace('</item>', '<enclosure type="audio/mpeg" url="/show.mp3"/></item>');
    expect(parseNewsletterFeedXml(audio, source)[0].mediaUrl).toBe(
      'https://simon.example.org/show.mp3'
    );
    expect(parseUniversalFeed(audio, source).items[0]).toMatchObject({
      medium: 'audio',
      mediaUrl: 'https://simon.example.org/show.mp3',
    });
  });

  it('uses the first article link only, excluding metadata, internal pages and videos', () => {
    expect(companionArticle(note, post)?.href).toBe(tutorial);
    for (const href of [
      post,
      watch,
      'https://other.org/',
      'https://other.org/author/a',
      'https://other.org/tags/c',
      'https://other.org/category/1',
      'https://127.0.0.1/p',
    ]) {
      expect(companionArticle('[skip](' + href + ') ' + note, post)).toBeNull();
    }
    expect(companionArticle(note.padEnd(1600), post)).toBeNull();
  });
});

const input: UpsertItemInput = {
  medium: 'article',
  partition: 'newsletter',
  url: post,
  title: 'Day 25',
  publishedAt: '2026-12-25T00:00:00Z',
  contentMd: note,
  platform: 'rss',
  sourceId: null,
  canonicalExternalId: 'day25',
};

function transport(
  contentType = 'text/html; charset=utf-8',
  redirect?: string,
  address = '93.184.216.34',
  html:
    | string
    | ((options: http.RequestOptions) => { body: string; status?: number; type?: string }) = webpage
) {
  const request = vi.fn(
    (options: http.RequestOptions, cb: (response: http.IncomingMessage) => void) => {
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(12000);
      const req = new EventEmitter() as http.ClientRequest;
      req.destroy = vi.fn().mockReturnValue(req);
      req.end = (() => {
        const reply = typeof html === 'string' ? { body: html } : html(options);
        const res = Readable.from([Buffer.from(reply.body)]) as http.IncomingMessage;
        res.statusCode = reply.status ?? (redirect ? 302 : 200);
        res.headers = { 'content-type': reply.type ?? contentType, location: redirect };
        cb(res);
      }) as http.ClientRequest['end'];
      return req;
    }
  );
  return {
    lookupImpl: (async () => [{ address, family: 4 }]) as unknown as SafeFetchOptions['lookupImpl'],
    requestImpl: request as unknown as SafeFetchOptions['requestImpl'],
  };
}

function blogSource(db: MeridianDatabase) {
  return db.upsertSource({
    kind: 'newsletter',
    platform: 'rss',
    title: 'Blog',
    canonicalHandle: 'rss:https://simonwillison.net/feed',
    siteUrl: 'https://simonwillison.net',
    feedUrl: 'https://simonwillison.net/feed',
  }).record;
}

describe('full webpage retrieval', () => {
  let db: MeridianDatabase;
  afterEach(() => {
    if (db.db.isOpen) db.close();
  });

  it('ignores delayed webpage responses and new requests after SQLite closes', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const net = transport();
    const save = vi.spyOn(db, 'saveItemFullWebpage');
    const pending = fetchItemFullWebpage(db, item.id, undefined, net);
    db.close();
    await expect(pending).resolves.toBeNull();
    expect(save).not.toHaveBeenCalled();
    await expect(fetchItemFullWebpage(db, item.id, undefined, net)).resolves.toBeNull();
    expect(db.saveItemFullWebpage(item.id, 'late', null, item.revision)).toBeNull();
  });

  it('selects only short or abstract articles and newsletters without a saved page or PDF', () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem({ ...input, fulltextStatus: 'markdown_full' });
    const long = { ...item, contentMd: 'x'.repeat(2200) };
    expect(needsAutomaticWebpageHydration(long)).toBe(false);
    expect(needsAutomaticWebpageHydration({ ...long, fulltextStatus: 'abstract_only' })).toBe(true);
    expect(needsAutomaticWebpageHydration({ ...item, contentMd: ' ' + 'x'.repeat(2199) })).toBe(
      true
    );
    expect(needsAutomaticWebpageHydration({ ...item, medium: undefined })).toBe(true);
    expect(needsAutomaticWebpageHydration({ ...item, partition: 'discovery' })).toBe(true);
    expect(needsAutomaticWebpageHydration({ ...item, medium: 'audio', partition: 'podcast' })).toBe(
      false
    );
    expect(needsAutomaticWebpageHydration({ ...item, webpageExtracted: true })).toBe(false);
    expect(needsAutomaticWebpageHydration({ ...item, fulltextStatus: 'pdf_extracted' })).toBe(
      false
    );
    expect(needsAutomaticWebpageHydration({ ...item, pagesCount: 1 })).toBe(false);
  });

  it('shares automatic requests and falls back once to the original post when the companion is blocked', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const requests: string[] = [];
    const net = transport('text/html', undefined, undefined, ({ path }) => {
      requests.push(path!);
      return path === new URL(tutorial).pathname
        ? { body: 'Forbidden', status: 403 }
        : { body: '<article><p>Original author</p>' + embed + '</article>' };
    });
    const fetch = () => fetchItemFullWebpage(db, item.id, undefined, net);
    const [opened, synced] = await Promise.all([fetch(), fetch()]);
    expect(opened).toEqual(synced);
    expect(requests).toEqual([new URL(tutorial).pathname, new URL(post).pathname]);
    expect(opened).toMatchObject({ webpageExtracted: true, mediaUrl: watch });
    expect(opened?.contentMd).toContain('Original author');
    expect(opened?.contentMd).not.toContain('---');
  });

  it('recovers missing source-only embeds for a legacy note without duplicating its prose', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const net = transport('text/html', undefined, undefined, ({ path }) => ({
      body:
        path === new URL(tutorial).pathname
          ? '<article>Longer linked tutorial</article>'
          : '<article><p>My note.</p>' + embed + '<p><img src="/original.jpg"></p></article>',
    }));
    const saved = await fetchItemFullWebpage(db, item.id, undefined, net);
    expect(saved).toMatchObject({ mediaUrl: watch, webpageExtracted: true });
    expect(saved?.contentMd).toContain('![](https://simon.example.org/original.jpg)');
    expect(saved?.contentMd).toContain(watch);
    expect(saved?.contentMd.split('My note.')).toHaveLength(2);
    expect(saved?.contentMd).toContain('\n\n---\n\nLonger linked tutorial');
  });

  it('keeps the RSS bytes, revision and digest for stubs and requires 70% length for new media', async () => {
    db = new MeridianDatabase('', ':memory:');
    const contentMd = '  ' + 'x'.repeat(400) + '\n';
    for (const length of [100, 279, 280]) {
      const item = db.upsertItem({ ...input, contentMd, canonicalExternalId: String(length) });
      const saved = db.saveItemDigest(item.id, 'original digest', 'local_extractive')!;
      const image = '![](https://simon.example.org/pic.jpg)';
      const prose = 'y'.repeat(length);
      const net = transport(
        'text/html',
        undefined,
        undefined,
        '<article>' + prose + '<img src="/pic.jpg"></article>'
      );
      const updated = await fetchItemFullWebpage(db, item.id, undefined, net);
      expect(updated?.webpageExtracted).toBe(true);
      if (length === 280) {
        expect(updated?.contentMd).toBe(prose + image);
        expect(updated?.aiDigestMd).toBeNull();
      } else {
        expect(updated).toMatchObject({
          contentMd,
          revision: saved.revision,
          aiDigestMd: 'original digest',
        });
      }
    }
  });

  it('excludes image and link destinations from both webpage upgrade comparisons', async () => {
    db = new MeridianDatabase('', ':memory:');
    const contentMd = 'x'.repeat(479);
    const url = 'https://cdn.example.org/'.padEnd(246, 'a') + '.jpg';
    const stub = 'Subscribe to continue'.padEnd(100, '.');
    for (const [id, html] of [
      ['image', stub + '<img src="' + url + '">'],
      ['link', stub + '<a href="' + url.padEnd(500, 'a') + '">Sign in</a>'],
    ]) {
      const item = db.upsertItem({ ...input, canonicalExternalId: id, contentMd });
      const saved = db.saveItemDigest(item.id, 'RSS digest', 'local_extractive')!;
      const net = transport('text/html', undefined, undefined, '<article>' + html + '</article>');
      expect(await fetchItemFullWebpage(db, item.id, undefined, net)).toMatchObject({
        webpageExtracted: true, contentMd, revision: saved.revision, aiDigestMd: 'RSS digest',
      });
    }
  });

  it('counts visible link labels on both sides of the media threshold', async () => {
    db = new MeridianDatabase('', ':memory:');
    const contentMd = '[' + 'x'.repeat(400) + '](' + post.padEnd(700, 'a') + ')';
    const item = db.upsertItem({ ...input, contentMd });
    const label = 'y'.repeat(280);
    const html = '<article><a href="/details">' + label + '</a><img src="/photo.jpg"></article>';
    const net = transport('text/html', undefined, undefined, html);
    const updated = await fetchItemFullWebpage(db, item.id, undefined, net);
    expect(updated?.contentMd).toContain(label);
    expect(updated?.contentMd).toContain('/photo.jpg');
  });

  it('hydrates an Atom linkblog after commit with all 36 screenshots and just one copy of the player', async () => {
    db = new MeridianDatabase('', ':memory:');
    const source = blogSource(db);
    const feed = `<feed><entry><title>Datasette Advent Day 25</title><link href="${post}"/>
      <content type="html"><![CDATA[<p><a href="${tutorial}">Day 25</a></p>
      <p>My note.</p><lite-youtube videoid="28nDezBQD38" title="Watch"></lite-youtube>]]></content>
      </entry></feed>`;
    const calls: Array<{ path: string; timeout?: number; inTransaction: boolean; stored: number }> =
      [];
    const net = transport('text/html', undefined, undefined, ({ path, timeout }) => {
      calls.push({
        path: path!,
        timeout,
        inTransaction: db.db.isTransaction,
        stored: db.countVisibleLedgerItems(),
      });
      if (path === '/feed') return { body: feed, type: 'application/atom+xml' };
      return { body: webpage };
    });
    expect(await syncSingleSource(db, source, net)).toMatchObject({ count: 1, error: null });
    expect(calls).toMatchObject([
      { path: '/feed', inTransaction: false, stored: 0 },
      { path: new URL(tutorial).pathname, inTransaction: false, stored: 1 },
    ]);
    expect(calls[1].timeout).toBeLessThanOrEqual(8000);
    const card = db.listItems()[0];
    expect(card).toMatchObject({ webpageExtracted: true, mediaUrl: watch, contentMd: '' });
    const body = db.getItemById(card.id)!.contentMd;
    expect(body).toContain('My note.');
    expect(body).toContain('\n\n---\n\n# Guide');
    expect(body.split(watch)).toHaveLength(2);
    for (const frame of frames) expect(body).toContain('https://datasette.io/shots/' + frame);
    await syncSingleSource(db, source, net);
    expect(calls.map((c) => c.path)).toEqual(['/feed', new URL(tutorial).pathname, '/feed']);
    expect(db.getItemById(card.id)?.contentMd).toBe(body);
  });

  it('expands RSS summaries without downgrading prose or failing sync on a blocked page', async () => {
    db = new MeridianDatabase('', ':memory:');
    const source = blogSource(db);
    const prose = 'Good RSS prose. '.repeat(55).trim();
    const feed =
      '<rss><channel>' +
      ['short', 'stub', 'blocked']
        .map(
          (name) =>
            `<item><title>${name}</title><link>https://simonwillison.net/${name}</link>
       <description>${name === 'stub' ? prose : 'Excerpt'}</description></item>`
        )
        .join('') +
      '</channel></rss>';
    const calls: string[] = [];
    const net = transport('text/html', undefined, undefined, ({ path }) => {
      calls.push(path!);
      if (path === '/feed') return { body: feed, type: 'application/rss+xml' };
      if (path === '/blocked') return { status: 403, body: 'Forbidden' };
      if (path === '/stub') return { body: '<article>Subscribe now</article>' };
      return { body: '<article>Full article with details</article>' };
    });
    const sync = () => syncSingleSource(db, source, net);
    expect(await sync()).toMatchObject({ count: 3, error: null });
    expect(db.listSources()[0].lastError).toBeNull();
    const items = Object.fromEntries(db.listItems().map((c) => [c.title, db.getItemById(c.id)]));
    expect(items.short).toMatchObject({
      contentMd: 'Full article with details',
      webpageExtracted: true,
    });
    expect(items.stub).toMatchObject({ contentMd: prose, webpageExtracted: true });
    expect(items.blocked).toMatchObject({ contentMd: 'Excerpt', webpageExtracted: false });
    calls.length = 0;
    expect(await sync()).toMatchObject({ count: 3, error: null });
    expect(calls).toEqual(['/feed', '/blocked']);
  });

  it('limits each sync to the latest eight eligible articles, three at a time, without forwarding feed headers', async () => {
    db = new MeridianDatabase('', ':memory:');
    const source = blogSource(db);
    const feed =
      '<rss><channel>' +
      Array.from({ length: 11 }, (_, index) => {
        const date = new Date(Date.UTC(2026, 11, index + 1)).toUTCString();
        return `<item><title>Day ${index}</title><link>https://simonwillison.net/${index}</link>
        <pubDate>${date}</pubDate><description>${index === 10 ? 'a'.repeat(2300) : 'Excerpt'}</description></item>`;
      }).join('') +
      '</channel></rss>';
    const pages: string[] = [];
    const headers: unknown[] = [];
    const net = transport('text/html', undefined, undefined, (options) => {
      if (options.path === '/feed') return { body: feed, type: 'application/rss+xml' };
      pages.push(options.path!);
      headers.push(options.headers);
      return { body: '<article>Complete article</article>' };
    });
    let active = 0,
      peak = 0;
    const lookupImpl = (async () => {
      peak = Math.max(++active, peak);
      await Promise.resolve();
      active--;
      return [{ address: '93.184.216.34', family: 4 }];
    }) as unknown as SafeFetchOptions['lookupImpl'];
    const sync = () =>
      syncSingleSource(db, source, { ...net, lookupImpl, headers: { Authorization: 'feed-only' } });
    expect(await sync()).toMatchObject({ count: 11, error: null });
    expect(pages).toEqual(['/9', '/8', '/7', '/6', '/5', '/4', '/3', '/2']);
    expect(peak).toBe(3);
    for (const h of headers) expect(h).not.toHaveProperty('Authorization');
    pages.length = 0;
    await sync();
    expect(pages).toEqual(['/1', '/0']);
  });

  it('refuses PDF articles before DNS and at commit, even for inconsistent older rows', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const pages = [{ page: 1, text: 'PDF text' }];
    const pdf = db.savePaperExtraction(item.id, '/cache/item.pdf', pages)!;
    const net = transport();
    const lookupImpl = vi.fn(async () => {
      throw new Error('Unexpected DNS lookup');
    });
    for (const [status, stored] of [
      ['pdf_extracted', pages],
      ['markdown_full', pages],
      ['pdf_extracted', []],
    ] as const) {
      db.db
        .prepare('UPDATE items SET fulltext_status=?, pages_json=? WHERE id=?')
        .run(status, JSON.stringify(stored), item.id);
      const before = db.getItemById(item.id)!;
      await expect(
        fetchItemFullWebpage(db, item.id, undefined, { ...net, lookupImpl })
      ).rejects.toThrow(/PDF/);
      expect(db.saveItemFullWebpage(item.id, 'replacement', null, before.revision)).toBeNull();
      expect(db.getItemById(item.id)).toEqual(before);
      expect(before.contentMd).toBe(pdf.contentMd);
      expect(db.getItemPages(item.id)).toEqual(stored);
    }
    expect(lookupImpl).not.toHaveBeenCalled();
    expect(net.requestImpl).not.toHaveBeenCalled();
  });

  it('migrates existing feeds and protects short fetched pages from both media and length upgrades', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    db.db.exec(
      'ALTER TABLE items DROP COLUMN webpage_extracted; DELETE FROM schema_migrations WHERE version=30'
    );
    initializeDatabaseSchema(db.db, true);
    expect(db.getItemById(item.id)?.webpageExtracted).toBe(false);
    const body = 'x'.repeat(199);
    const net = transport('text/html', undefined, undefined, '<article>' + body + '</article>');
    const fetched = await fetchItemFullWebpage(db, item.id, post, net);
    expect(fetched?.contentMd).toBe(body);
    expect(fetched?.webpageExtracted).toBe(true);
    for (const contentMd of [
      '![](https://cdn.example.org/new.png)'.padEnd(51, 'y'),
      'z'.repeat(500),
    ]) {
      const fresh = db.upsertItem({ ...input, title: 'Updated title', contentMd });
      expect(fresh).toMatchObject({
        title: 'Updated title',
        contentMd: body,
        fulltextStatus: 'markdown_full',
      });
    }
  });

  it('clears outdated digests on content change and rejects older digest completions atomically', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const prior = db.saveItemDigest(item.id, 'excerpt digest', 'local_extractive')!;
    const fetched = await fetchItemFullWebpage(db, item.id, undefined, transport());
    expect(fetched).toMatchObject({
      aiDigestMd: null,
      aiGrounding: null,
      aiModelId: null,
      aiProvenance: 'none',
    });
    const save = (text: string, revision?: number) =>
      db.saveItemDigest(item.id, text, 'local_extractive', undefined, undefined, revision);
    expect(save('fresh', fetched!.revision)?.aiDigestMd).toBe('fresh');
    expect(save('stale', prior.revision)).toBeNull();
    expect((await fetchItemFullWebpage(db, item.id, undefined, transport()))?.aiDigestMd).toBe(
      'fresh'
    );
  });

  it('validates URLs at both boundaries, rejects private DNS and insecure redirects, and leaves failed fetches untouched', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const net = transport();
    for (const targetUrl of [
      'http://example.org/a',
      'https://localhost/a',
      'https://home.arpa/a',
      'https://router.home.arpa/a',
      'https://127.0.0.1/a',
      'https://user@example.org/a',
      'file:///etc/passwd',
    ]) {
      expect(
        IpcSchemas.fetchItemFullWebpage.safeParse({ itemId: item.id, targetUrl }).success
      ).toBe(false);
      await expect(fetchItemFullWebpage(db, item.id, targetUrl, net)).rejects.toThrow(/HTTPS/);
    }
    expect(net.requestImpl).not.toHaveBeenCalled();
    const local = transport('text/html', undefined, '10.0.0.1');
    await expect(fetchItemFullWebpage(db, item.id, undefined, local)).rejects.toThrow();
    expect(local.requestImpl).not.toHaveBeenCalled();
    const redirect = transport('text/html', 'http://example.org/plain');
    await expect(fetchItemFullWebpage(db, item.id, tutorial, redirect)).rejects.toThrow(/HTTPS/);
    expect(redirect.requestImpl).toHaveBeenCalledOnce();
    await expect(
      fetchItemFullWebpage(db, item.id, tutorial, transport('application/pdf'))
    ).rejects.toThrow(/HTML/);
    expect(db.getItemById(item.id)?.contentMd).toBe(note);
  });

  it('merges commentary once, preserves all 36 frames and protects full articles during sync', async () => {
    db = new MeridianDatabase('', ':memory:');
    const item = db.upsertItem(input);
    const result = await fetchItemFullWebpage(db, item.id, tutorial, transport());
    expect(result).toMatchObject({
      mediaUrl: watch,
      fulltextStatus: 'markdown_full',
      partition: 'newsletter',
      medium: 'article',
      url: post,
    });
    expect(result?.contentMd.startsWith(note + '\n\n---\n\n# Guide')).toBe(true);
    expect(result?.contentMd).not.toMatch(/Skip this|Other articles/);
    for (const frame of frames)
      expect(result?.contentMd).toContain('![](https://datasette.io/shots/' + frame + ')');
    const again = await fetchItemFullWebpage(db, item.id, tutorial, transport());
    expect(again?.contentMd).toBe(result?.contentMd);
    expect(
      db.upsertItem({ ...input, contentMd: '![](https://cdn.example.org/new.jpg)' })
    ).toMatchObject({
      contentMd: result?.contentMd,
      mediaUrl: watch,
    });
    const cached = transport();
    expect((await fetchItemFullWebpage(db, item.id, undefined, cached))?.contentMd).toBe(
      result?.contentMd
    );
    expect(cached.requestImpl).not.toHaveBeenCalled();
  });

  it('allows shorter media upgrades, including a different image on an illustrated item', () => {
    db = new MeridianDatabase('', ':memory:');
    expect(db.getWorkbenchSettings().allowRemoteImages).toBe(true);
    expect(db.saveWorkbenchSettings({ allowRemoteImages: false }).allowRemoteImages).toBe(false);
    const sync = (contentMd: string) => db.upsertItem({ ...input, contentMd }).contentMd;
    const img = '![](https://images.example.org/current.jpg)';
    sync('a'.repeat(120) + img);
    expect(sync(img + ' [video](' + watch + ')')).toContain(watch);
    expect(sync('![](https://images.example.org/new.jpg)')).toContain('new.jpg');
    expect(sync('short')).toContain('new.jpg');
  });
});
