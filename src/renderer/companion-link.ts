import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Nodes } from 'mdast';
import { parseStrictPublicHttpsUrl } from '../shared/url-policy.js';
import { articleVideo } from '../shared/article-media.js';

const parser = unified().use(remarkParse).use(remarkGfm);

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
