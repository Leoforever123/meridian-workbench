import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Nodes } from 'mdast';
import { parseStrictPublicHttpsUrl } from './url-policy.js';
import { articleVideo } from './article-media.js';
import type { FeedItem } from './types.js';

const parser = unified().use(remarkParse).use(remarkGfm);

// Link labels contribute prose, but destinations, bare URLs and images do not.
export function articleProseLength(markdown: string): number {
  function length(node: Nodes): number {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code')
      return node.value.length;
    if (node.type === 'link' && node.children.length === 1 &&
        node.children[0].type === 'text' && node.children[0].value === node.url) return 0;
    if (!('children' in node)) return 0;
    return node.children.reduce((sum, child) => sum + length(child), 0);
  }
  return length(parser.parse(markdown));
}

function firstLink(node: Nodes): string | undefined {
  if (node.type === 'link') return node.url;
  if ('children' in node) {
    for (const child of node.children) {
      const link = firstLink(child);
      if (link) return link;
    }
  }
}

export function companionArticle(markdown: string, sourceUrl: string): URL | null {
  if (!markdown || markdown.length >= 1600) return null;
  const href = firstLink(parser.parse(markdown));
  const target = href && parseStrictPublicHttpsUrl(href);
  if (!target || articleVideo(target.href)) return null;
  const source = parseStrictPublicHttpsUrl(sourceUrl);
  const host = (url: URL) => url.hostname.replace(/^www\./, '');
  if (source && host(target) === host(source)) return null;
  const path = target.pathname;
  if (
    /^\/*$|^\/(?:@[^/]+|~[^/]+)\/?$|\/(?:tags?|categor(?:y|ies)|authors?|users?|profiles?|about|archives?|login|subscribe|feeds?)(?:\/|$)|\.(?:pdf|jpe?g|gif|png|webp|svg|mp3|zip|xml)$/i.test(
      path
    )
  )
    return null;
  return target;
}

// Only whole media blocks can be added or removed without losing surrounding prose.
export function isArticleMediaBlock(block: string): boolean {
  if (!block.startsWith('![') && !block.startsWith('[')) return false;
  const { children } = parser.parse(block);
  const [paragraph] = children;
  if (children.length !== 1 || paragraph.type !== 'paragraph' || paragraph.children.length !== 1)
    return false;
  const [node] = paragraph.children;
  return (
    node.type === 'image' ||
    (node.type === 'link' &&
      (Boolean(articleVideo(node.url)) ||
        (node.children.length === 1 && node.children[0].type === 'image')))
  );
}

export function needsAutomaticWebpageHydration(
  item: Pick<
    FeedItem,
    | 'medium'
    | 'partition'
    | 'webpageExtracted'
    | 'fulltextStatus'
    | 'pagesCount'
    | 'contentMd'
    | 'url'
  >
): boolean {
  return (
    (item.medium === 'article' || item.partition === 'newsletter') &&
    !item.webpageExtracted &&
    item.fulltextStatus !== 'pdf_extracted' &&
    item.pagesCount === 0 &&
    (item.fulltextStatus === 'abstract_only' ||
      (item.contentMd || '').trim().length < 2200 ||
      Boolean(companionArticle(item.contentMd, item.url)))
  );
}
