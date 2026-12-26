import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type http from 'node:http';
import type https from 'node:https';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeFetchBytes, safeFetchText, type SafeFetchOptions } from '../src/core/ssrf-fetcher.js';
import { serveMeridianImageRequest } from '../src/electron/image-protocol.js';
import { parseStrictPublicHttpsUrl } from '../src/shared/url-policy.js';

const initial = 'https://news.example.org/chart.png?a=1&b=2';
const image = (url: string) =>
  new Request('meridian-img://remote/?url=' + encodeURIComponent(url), {
    headers: {
      Cookie: 'session=private',
      Referer: 'https://reader.example.org',
      Authorization: 'secret',
    },
  });
const addresses = (ip = '93.184.216.34') => [{ address: ip, family: 4 }];

function transport(
  reply: (response: http.IncomingMessage & PassThrough, hop: number) => void,
  lookup = async (_host: string) => addresses(),
  redirectDelay = 0
) {
  const requests: https.RequestOptions[] = [];
  const streams: PassThrough[] = [];
  const destroy = vi.fn();
  const request = (
    options: https.RequestOptions,
    callback: (res: http.IncomingMessage) => void
  ) => {
    const hop = requests.push(options) - 1;
    return Object.assign(new EventEmitter(), {
      destroy,
      end() {
        const res = Object.assign(new PassThrough(), {
          statusCode: 200,
          headers: { 'content-type': 'image/png; ignored=1', 'set-cookie': ['id=secret'] },
        }) as unknown as http.IncomingMessage & PassThrough;
        streams.push(res);
        reply(res, hop);
        if (redirectDelay && res.headers.location) setTimeout(() => callback(res), redirectDelay);
        else callback(res);
      },
    });
  };
  return {
    requests,
    streams,
    destroy,
    options: {
      lookupImpl: lookup as unknown as SafeFetchOptions['lookupImpl'],
      requestImpl: request as unknown as SafeFetchOptions['requestImpl'],
    },
  };
}

describe('Desktop article image protocol', () => {
  it('allows only the custom scheme, local assets and data for images in the renderer CSP', () => {
    const html = readFileSync('index.html', 'utf8');
    expect(html.match(/img-src [^;]+/g)).toEqual(["img-src 'self' data: meridian-img:"]);
  });

  it('rejects special-use home names, literals, HTTP and credentialed targets before DNS', async () => {
    const lookup = vi.fn(async () => addresses());
    const net = transport(() => {}, lookup);
    for (const url of [
      'https://home.arpa',
      'https://router.HOME.ARPA/path',
      'https://nas.home%2earpa',
      'https://127.0.0.1',
      'http://news.example.org',
      'https://user@news.example.org',
    ]) {
      expect(parseStrictPublicHttpsUrl(url)).toBeNull();
      expect((await serveMeridianImageRequest(image(url), net.options)).ok).toBe(false);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('pins every HTTPS hop, strips cookies and referrers in both directions and returns only image bytes', async () => {
    const net = transport(
      (res, hop) => {
        if (!hop) {
          res.statusCode = 302;
          res.headers.location = '//cdn.example.org/image';
        } else res.end(Buffer.from([1, 2, 3]));
      },
      async (host) => addresses(host === 'news.example.org' ? '93.184.216.34' : '93.184.216.35')
    );
    const response = await serveMeridianImageRequest(image(initial), net.options);
    expect(net.requests).toMatchObject([
      { host: '93.184.216.34', servername: 'news.example.org', path: '/chart.png?a=1&b=2' },
      { host: '93.184.216.35', servername: 'cdn.example.org', path: '/image' },
    ]);
    for (const { headers } of net.requests) {
      expect(Object.keys(headers!).join(' ')).not.toMatch(/cookie|referer|authorization/i);
      expect(headers).toMatchObject({ Accept: 'image/*' });
    }
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('rejects unsafe redirects, mixed public/private DNS, wrong MIME and oversize bodies', async () => {
    for (const location of [
      'http://cdn.example.org',
      '//nas.home.arpa',
      '//cdn.example.org:443',
      'https://@cdn.example.org',
      'https://private.example.org',
    ]) {
      const net = transport(
        (res) => {
          res.statusCode = 302;
          res.headers.location = location;
        },
        async (host) =>
          host === 'private.example.org' ? [...addresses(), ...addresses('10.0.0.1')] : addresses()
      );
      expect((await serveMeridianImageRequest(image(initial), net.options)).ok).toBe(false);
      expect(net.requests).toHaveLength(1);
    }
    for (const bad of ['type', 'length', 'stream']) {
      const net = transport((res) => {
        if (bad === 'type') res.headers['content-type'] = 'text/html';
        if (bad === 'length') res.headers['content-length'] = '10485761';
        res.end(Buffer.alloc(bad === 'stream' ? 10485761 : 5));
      });
      expect((await serveMeridianImageRequest(image(initial), net.options)).ok).toBe(false);
    }
  });
});

describe('one deadline for DNS, redirects and streaming', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('expires during DNS without opening a socket on late resolution', async () => {
    vi.useFakeTimers();
    const net = transport(
      () => {},
      () => new Promise((resolve) => setTimeout(() => resolve(addresses()), 150))
    );
    const check = expect(
      safeFetchText(initial, { ...net.options, timeoutMs: 100 })
    ).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(100);
    await check;
    await vi.advanceTimersByTimeAsync(100);
    expect(net.requests).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('subtracts all lookups and redirects, then destroys even a continuously active stream', async () => {
    vi.useFakeTimers();
    const net = transport(
      (res, hop) => {
        if (hop < 2) {
          res.statusCode = 302;
          res.headers.location = '/hop-' + hop;
        }
      },
      () => new Promise((resolve) => setTimeout(() => resolve(addresses()), 10)),
      15
    );
    const check = expect(
      safeFetchBytes(initial, { ...net.options, timeoutMs: 100 })
    ).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(60);
    expect(net.requests.map((r) => r.timeout)).toEqual([90, 65, 40]);
    const body = net.streams[2];
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(10);
      body.write('active');
    }
    expect(body.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await check;
    expect(body.destroyed).toBe(true);
    expect(net.destroy).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never opens the next redirect socket when its DNS consumes the remaining budget', async () => {
    vi.useFakeTimers();
    const net = transport(
      (res) => {
        res.statusCode = 307;
        res.headers.location = '/next';
      },
      () => new Promise((resolve) => setTimeout(() => resolve(addresses()), 60))
    );
    const check = expect(
      safeFetchText(initial, { ...net.options, timeoutMs: 100 })
    ).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(100);
    await check;
    await vi.advanceTimersByTimeAsync(100);
    expect(net.requests).toHaveLength(1);
  });
});
