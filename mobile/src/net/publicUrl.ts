import { parseStrictPublicHttpsUrl, resolveStrictPublicHttpsUrl } from '../../../src/shared/url-policy';

// Use the shared policy for both original URLs and relative redirect targets.
export function assertPublicUrl(raw: string, base?: string) {
  const url = base ? resolveStrictPublicHttpsUrl(raw, base) : parseStrictPublicHttpsUrl(raw);
  if (!url) throw Error('公开源仅支持 HTTPS 域名');
  return url.href;
}
