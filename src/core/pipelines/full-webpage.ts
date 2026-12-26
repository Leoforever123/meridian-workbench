import { addsArticleMedia } from '../../shared/article-media.js';
import {
  articleProseLength,
  companionArticle,
  isArticleMediaBlock,
  needsAutomaticWebpageHydration,
} from '../../shared/companion-link.js';
import type { FeedItemDetail } from '../../shared/types.js';
import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';
import type { MeridianDatabase } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import { extractFullWebpageToMarkdown } from './markdown.js';

export { needsAutomaticWebpageHydration };

type PageTransport = Pick<SafeFetchOptions, 'lookupImpl' | 'requestImpl' | 'timeoutMs'>;

async function readPage(db: MeridianDatabase, target: URL | null, transport: PageTransport) {
  if (!target) throw new Error('Public HTTPS article URL required');
  // Never forward feed-specific headers, credentials or request bodies to a linked site.
  const page = await safeFetchText(target.href, {
    lookupImpl: transport.lookupImpl,
    requestImpl: transport.requestImpl,
    publicHttpsOnly: true,
    timeoutMs: transport.timeoutMs ?? 12000,
    maxBytes: 4 * 1024 * 1024,
    accept: 'text/html, application/xhtml+xml',
  }).catch((error) => {
    if (db.isShuttingDown) return null;
    throw error;
  });
  if (!page || db.isShuttingDown) return null;
  if (!/^(text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(page.contentType.trim()))
    throw new Error('Expected an HTML article');

  return extractFullWebpageToMarkdown(page.text, page.finalUrl);
}

function mergeCompanion(note: string, markdown: string) {
  if (!note || markdown.includes(note)) return markdown;
  if (note.includes(markdown)) return note;
  // Both the linkblog and the tutorial can embed the same player with different titles.
  const article = markdown
    .split('\n\n')
    .filter((block) => !isArticleMediaBlock(block) || addsArticleMedia(block, note))
    .join('\n\n');
  return !article || note.endsWith(article) ? note : note + '\n\n---\n\n' + article;
}

async function hydratePage(
  db: MeridianDatabase,
  item: FeedItemDetail,
  targetUrl: string | undefined,
  transport: PageTransport
) {
  const autoCompanion = targetUrl === undefined ? companionArticle(item.contentMd, item.url) : null;
  const source = parseStrictPublicHttpsUrl(item.url);
  const target =
    targetUrl === undefined ? (autoCompanion ?? source) : parseStrictPublicHttpsUrl(targetUrl);
  let companion = target?.href !== source?.href;
  let page;
  try {
    page = await readPage(db, target, transport);
    if (!page) return null;
    if (companion && !page.markdown) throw new Error('No readable article found');
  } catch (error) {
    if (db.isShuttingDown) return null;
    if (!autoCompanion) throw error;
    companion = false;
    page = await readPage(db, source, transport);
  }

  if (!page || db.isShuttingDown) return null;
  let note = item.contentMd.trim() || item.summaryText.trim();
  const { markdown } = page;
  let { mediaUrl } = page;
  if (!markdown && !note) throw new Error('No readable article found');
  if (companion) {
    // Older cached notes can be missing the original post's embeds. If neither
    // page supplies media, recover just those blocks without repeating the post.
    if (
      autoCompanion &&
      !mediaUrl &&
      !addsArticleMedia(note, '') &&
      !addsArticleMedia(markdown, '')
    ) {
      const original = await readPage(db, source, transport).catch(() => null);
      if (db.isShuttingDown) return null;
      if (original) {
        const embeds = original.markdown.split('\n\n').filter(isArticleMediaBlock);
        note = [note, ...embeds].join('\n\n');
        mediaUrl = original.mediaUrl;
      }
    }
    return db.saveItemFullWebpage(item.id, mergeCompanion(note, markdown), mediaUrl, item.revision);
  }

  const pageLength = articleProseLength(markdown);
  const noteLength = articleProseLength(note);
  const richer =
    pageLength > noteLength ||
    (pageLength * 10 >= noteLength * 7 && addsArticleMedia(markdown, note));
  // Keep the stored bytes (including whitespace) so a stub cannot invalidate the digest.
  const body = richer ? markdown : item.contentMd.trim() ? item.contentMd : note;
  return db.saveItemFullWebpage(item.id, body, richer ? mediaUrl : null, item.revision);
}

// Opening an item during sync should await the same extraction and revision check.
const pending = new WeakMap<MeridianDatabase, Map<string, Promise<FeedItemDetail | null>>>();

export async function fetchItemFullWebpage(
  db: MeridianDatabase,
  itemId: string,
  targetUrl?: string,
  transport: PageTransport = {}
) {
  if (db.isShuttingDown) return null;
  const item = db.getItemById(itemId);
  if (!item) return null;
  if (item.fulltextStatus === 'pdf_extracted' || item.pagesCount > 0)
    throw new Error('Cannot replace extracted PDF pages with a webpage');
  if (item.medium !== 'article' && item.partition !== 'newsletter')
    throw new Error('Full webpage extraction requires an article');
  if (targetUrl !== undefined) return hydratePage(db, item, targetUrl, transport);
  if (item.webpageExtracted) return item;

  let requests = pending.get(db);
  if (!requests) {
    requests = new Map();
    pending.set(db, requests);
  }
  const key = item.id + ':' + item.revision;
  const current = requests.get(key);
  if (current) return current;
  const request = hydratePage(db, item, undefined, transport).finally(() => requests.delete(key));
  requests.set(key, request);
  return request;
}

export async function hydrateSourceArticles(
  db: MeridianDatabase,
  sourceId: string,
  transport: PageTransport
) {
  if (db.isShuttingDown) return;
  // Read just the eligibility fields and finish the SQLite cursor before any network I/O.
  const query = db.db.prepare(`
    SELECT i.id, i.medium, i.partition, i.url, i.content_md,
           i.fulltext_status, i.pages_count, i.webpage_extracted
    FROM item_sources m JOIN items i ON i.id = m.item_id
    WHERE m.source_id = ? AND i.webpage_extracted = 0
      AND (i.medium = 'article' OR i.partition = 'newsletter')
      AND i.fulltext_status != 'pdf_extracted' AND i.pages_count = 0
    ORDER BY i.published_at DESC, i.id
  `);
  const ids: string[] = [];
  for (const row of query.iterate(sourceId)) {
    const item = db.mapItemRow(row);
    if (needsAutomaticWebpageHydration(item)) ids.push(item.id);
    if (ids.length === 8) break;
  }

  async function run() {
    while (ids.length && !db.isShuttingDown) {
      const id = ids.shift()!;
      try {
        await fetchItemFullWebpage(db, id, undefined, { ...transport, timeoutMs: 8000 });
      } catch {
        // The RSS entry is already committed. A blocked page can be retried on open.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, ids.length) }, run));
}
