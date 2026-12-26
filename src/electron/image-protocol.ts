import { safeFetchBytes, type SafeFetchOptions } from '../core/ssrf-fetcher.js';
import { parseStrictPublicHttpsUrl } from '../shared/url-policy.js';

export async function serveMeridianImageRequest(
  request: Request,
  transport: Pick<SafeFetchOptions, 'lookupImpl' | 'requestImpl'> = {}
): Promise<Response> {
  const source = new URL(request.url);
  const target = parseStrictPublicHttpsUrl(source.searchParams.get('url') ?? '');
  if (
    request.method !== 'GET' ||
    source.protocol !== 'meridian-img:' ||
    source.host !== 'remote' ||
    source.username ||
    source.password ||
    (source.pathname && source.pathname !== '/') ||
    !target
  )
    return new Response(null, { status: 400 });

  try {
    // Start a fresh Node request for each hop. Never forward Chromium's headers,
    // cookies or referrer, or relay Set-Cookie and Location to the renderer.
    const { status, headers, body } = await safeFetchBytes(target.href, {
      ...transport,
      publicHttpsOnly: true,
      accept: 'image/*',
      maxBytes: 10 * 1024 * 1024,
    });
    const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (status !== 200 || !body.length || !type || !/^image\/[a-z0-9.+-]+$/.test(type))
      return new Response(null, { status: 415 });
    return new Response(new Uint8Array(body), {
      headers: {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return new Response(null, { status: 502 });
  }
}
