import { useEffect, useState } from 'react';
import { fromByteArray } from 'base64-js';
import { publicGet } from './sync/feeds';

const limit = 2 * 1024 * 1024;
const cache = new Map<string, Promise<string | undefined>>();

// Give the native decoder only the bytes we checked. A preflight followed by
// a native GET would let a different redirect bypass the public URL policy.
async function download(url: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await publicGet(url, controller.signal);
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (
      !response.ok ||
      !mime ||
      !/^image\/(png|jpeg|webp|gif|avif|bmp|heic)$/.test(mime) ||
      Number(response.headers.get('content-length')) > limit
    )
      return;
    const reader = response.body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return;
      chunks.push(value);
    }
    if (!size) return;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return 'data:' + mime + ';base64,' + fromByteArray(bytes);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function safeThumbnail(url: string) {
  const existing = cache.get(url);
  const result = existing ?? download(url).catch(() => undefined);
  cache.delete(url);
  cache.set(url, result);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  if (!existing)
    void result.then((uri) => {
      if (!uri && cache.get(url) === result) cache.delete(url);
    });
  return result;
}

export function useSafeThumbnail(url?: string) {
  const [image, setImage] = useState<{ url: string; uri?: string }>();
  useEffect(() => {
    if (!url) return;
    let current = true;
    void safeThumbnail(url).then((uri) => {
      if (current) setImage({ url, uri });
    });
    return () => {
      current = false;
    };
  }, [url]);
  return image?.url === url ? image?.uri : undefined;
}
