import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';
import type { MeridianDatabase } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import { extractFullWebpageToMarkdown } from './markdown.js';

export async function fetchItemFullWebpage(
  db: MeridianDatabase,
  itemId: string,
  targetUrl?: string,
  transport: Pick<SafeFetchOptions, 'lookupImpl' | 'requestImpl'> = {}
) {
  const item = db.getItemById(itemId);
  if (!item) return null;
  if (item.fulltextStatus === 'pdf_extracted' || item.pagesCount > 0)
    throw new Error('Cannot replace extracted PDF pages with a webpage');
  if (item.medium !== 'article' && item.partition !== 'newsletter')
    throw new Error('Full webpage extraction requires an article');
  const target = parseStrictPublicHttpsUrl(targetUrl ?? item.url);
  if (!target) throw new Error('Public HTTPS article URL required');
  const page = await safeFetchText(target.href, {
    ...transport,
    publicHttpsOnly: true,
    timeoutMs: 12000,
    maxBytes: 4 * 1024 * 1024,
    accept: 'text/html, application/xhtml+xml',
  });
  if (!/^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(page.contentType.trim()))
    throw new Error('Expected an HTML article');

  const { markdown, mediaUrl } = extractFullWebpageToMarkdown(page.text, page.finalUrl);
  if (!markdown) throw new Error('No readable article found');
  const companion = target.href !== parseStrictPublicHttpsUrl(item.url)?.href;
  const note = item.contentMd.trim() || item.summaryText.trim();
  const body =
    !companion || !note || markdown.includes(note)
      ? markdown
      : note.endsWith('\n\n---\n\n' + markdown)
        ? note
        : note + '\n\n---\n\n' + markdown;
  return db.saveItemFullWebpage(itemId, body, mediaUrl, item.revision);
}
