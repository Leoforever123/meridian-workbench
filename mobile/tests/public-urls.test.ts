import assert from 'node:assert/strict';
import test from 'node:test';
import { safeThumbnail } from '../src/thumbnail';
import { loadSource, parseFeed, resolveSafeMediaUrl } from '../src/sync/feeds';

const source = { id: 'news', title: 'News', feedUrl: 'https://news.example.com/rss' };
const unsafe = [
  'http://127.0.0.1/audio.mp3',
  'http://example.com/audio.mp3',
  'https://192.168.1.2/audio.mp3',
  'https://10.0.0.4/audio.mp3',
  'https://[::1]/audio.mp3',
  'https://host.lan/audio.mp3',
  'https://home.arpa/audio.mp3',
  'https://device.Home.ArPa/audio.mp3',
  'https://phone.home%2Earpa/audio.mp3',
  'https://example.com:443/audio.mp3',
  'file:///tmp/audio.mp3',
];

test('feeds drop unsafe RSS enclosures, JSON attachments, PDFs and item URLs', () => {
  for (const bad of unsafe) {
    const [rss] = parseFeed(
      `<rss><channel><item><link>https://example.com/post</link><enclosure url="${bad}"/></item></channel></rss>`,
      source,
    );
    assert.equal(rss.mediaUrl, undefined, bad);
    assert.equal(rss.medium, 'article');
    const rows = parseFeed(
      JSON.stringify({
        items: [{ url: bad }, { url: '/post', attachments: [{ url: bad }], pdfUrl: bad }],
      }),
      source,
    );
    assert.equal(rows.length, 1, bad);
    assert.equal(rows[0].url, 'https://news.example.com/post');
    assert.equal(rows[0].pdfUrl, undefined);
    assert.equal(rows[0].mediaUrl, undefined);
  }
});

test('private feeds and redirect targets are blocked before a request to them', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'manual');
    calls.push(url);
    return Response.redirect(
      calls.length === 1 ? 'https://feeds.example.com/rss' : 'https://10.0.0.1/rss',
    );
  });
  for (const feedUrl of unsafe) await assert.rejects(loadSource({ ...source, feedUrl }), /HTTPS/);
  assert.deepEqual(calls, []);
  await assert.rejects(loadSource(source), /HTTPS/);
  assert.deepEqual(calls, [source.feedUrl, 'https://feeds.example.com/rss']);
});

const media = 'https://cdn1.example/ep.mp3';
const destination = 'https://cdn2.example/ep.mp3';

test('media preflight returns the final HTTPS URL and stops each transfer', async (t) => {
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.method, 'HEAD');
    signals.push(init.signal!);
    calls.push(url);
    return url === media ? Response.redirect(destination, 302) : new Response();
  });
  assert.equal(await resolveSafeMediaUrl(media), destination);
  assert.deepEqual(calls, [media, destination]);
  assert.ok(signals.every((signal) => signal.aborted));
});

test('media preflight rejects unsafe initial URLs and intermediate hops before playback', async (t) => {
  const calls: string[] = [];
  let location = '';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return url === media
      ? Response.redirect(destination, 301)
      : new Response(null, { status: 307, headers: { location } });
  });
  for (location of [
    ...unsafe,
    'https://192.168.1.1/a',
    '//100.64.0.1/a',
    'https://169.254.1.1/a',
  ]) {
    calls.length = 0;
    await assert.rejects(resolveSafeMediaUrl(location), /HTTPS/);
    assert.deepEqual(calls, []);
    await assert.rejects(resolveSafeMediaUrl(media), /HTTPS/);
    assert.deepEqual(calls, [media, destination]);
  }
});

test('405 retries with a one-byte GET and validates its redirect', async (t) => {
  const methods: string[] = [];
  let location = '/final';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual');
    methods.push(init.method!);
    if (url !== media) return new Response();
    if (init.method === 'HEAD') return new Response(null, { status: 405 });
    assert.deepEqual(init.headers, { Range: 'bytes=0-0' });
    return new Response(null, { status: 303, headers: { location } });
  });
  assert.equal(await resolveSafeMediaUrl(media), 'https://cdn1.example/final');
  assert.deepEqual(methods, ['HEAD', 'GET', 'HEAD']);
  location = 'http://example.com/a';
  await assert.rejects(resolveSafeMediaUrl(media), /HTTPS/);
});

test('media preflight allows five redirects and never requests a sixth target', async (t) => {
  let calls = 0;
  let redirects = 5;
  t.mock.method(globalThis, 'fetch', async () =>
    ++calls <= redirects ? Response.redirect(destination, 308) : new Response(),
  );
  assert.equal(await resolveSafeMediaUrl(media), destination);
  assert.equal(calls, 6);
  calls = 0;
  redirects = 6;
  await assert.rejects(resolveSafeMediaUrl(media));
  assert.equal(calls, 6);
});

test('feed thumbnails use the public HTTPS policy and retain duration metadata', () => {
  const [youtube] = parseFeed(
    '<feed><entry><link href="https://example.com/watch"/><media:group><media:thumbnail url="https://example.com/watch.png"/></media:group><itunes:duration>1:02:03</itunes:duration></entry></feed>',
    source,
  );
  assert.equal(youtube.thumbnailUrl, 'https://example.com/watch.png');
  assert.equal(youtube.durationSec, 3723);
  for (const image of unsafe) {
    const [post] = parseFeed(JSON.stringify({ items: [{ url: '/post', image }] }), source);
    assert.equal(post.thumbnailUrl, undefined);
  }
});

test('thumbnail bytes follow only public hops and native loaders receive local data', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    calls.push(url);
    if (url.endsWith('/private')) return Response.redirect('https://10.0.0.1/pixel');
    if (url.endsWith('/image')) return Response.redirect('https://cdn.example/image.png');
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } });
  });
  for (const url of unsafe) assert.equal(await safeThumbnail(url), undefined);
  assert.equal(await safeThumbnail('https://news.example/private'), undefined);
  const url = 'https://news.example/image';
  const a = safeThumbnail(url);
  assert.equal(safeThumbnail(url), a);
  assert.equal(await a, 'data:image/png;base64,AQID');
  assert.equal(await safeThumbnail(url), await a);
  assert.deepEqual(calls, ['https://news.example/private', url, 'https://cdn.example/image.png']);
});

test('thumbnails reject excessive hops, wrong types and oversized bodies even without a length', async (t) => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    count++;
    if (url.endsWith('/loop')) return Response.redirect(url);
    if (url.endsWith('/html'))
      return new Response('<html/>', { headers: { 'content-type': 'text/html' } });
    const headers = new Headers({ 'content-type': 'image/jpeg' });
    if (url.endsWith('/large')) headers.set('content-length', '2097153');
    return new Response(url.endsWith('/large') ? 'x' : new Uint8Array(2097153), { headers });
  });
  for (const path of ['loop', 'html', 'large', 'chunked'])
    assert.equal(await safeThumbnail('https://news.example/' + path), undefined);
  assert.equal(count, 9);
});

test('standalone feeds preserve public article images in order without tiny or private pixels', () => {
  const [post] = parseFeed(
    JSON.stringify({
      items: [
        {
          url: 'https://news.example/story',
          content_html:
            '<p>First</p><img data-src="/diagram.jpg" alt="Diagram"><p>Last</p>' +
            '<img src="https://127.0.0.1/a"><img width="1" src="/x">',
        },
      ],
    }),
    source,
  );
  assert.equal(post.contentMd, 'First\n\n![Diagram](https://news.example/diagram.jpg)\n\nLast');
});
