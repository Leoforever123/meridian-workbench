import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import type { Medium, SourceRecord } from '../../shared/types.js';
import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';
import type { UpsertItemInput, UpsertSourceInput } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import {
  canonicalizeFeedHandleUrl,
  parseOpmlSubscriptionsWithStats,
  resolveCasePreservingFeedScope,
} from './connectors.js';
import { purifyHtmlToMarkdown, stripHtmlToPlainText } from './markdown.js';

type FeedSource = Pick<
  SourceRecord,
  'id' | 'platform' | 'title' | 'siteUrl' | 'canonicalHandle' | 'feedUrl'
>;
const xml = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: true });
const array = <T>(value: T | T[] | undefined): T[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];
const text = (v: unknown): string =>
  typeof v === 'string'
    ? v.trim()
    : v && typeof v === 'object' && '#text' in v
      ? text(v['#text'])
      : '';

function resolveLink(value: unknown, base: string) {
  if (!text(value)) return null;
  try {
    const url = new URL(text(value), base);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function discoverFeedLinks(html: string, url: string): string[] {
  const { document } = parseHTML(html);
  const base = resolveLink(document.querySelector('base[href]')?.getAttribute('href'), url) ?? url;
  const links = new Set<string>();
  for (const el of document.querySelectorAll('link[rel][href]')) {
    if (
      !el.getAttribute('rel')?.toLowerCase().split(/\s+/).includes('alternate') ||
      !/^application\/(?:(?:rss|atom)\+xml|feed\+json|json|xml)(?:;|$)/i.test(
        el.getAttribute('type') ?? ''
      )
    )
      continue;
    const link = resolveLink(el.getAttribute('href'), base);
    if (link && parseStrictPublicHttpsUrl(link)) links.add(link);
  }
  return [...links];
}

const jsonFeed = z.object({
  version: z.string().regex(/^https:\/\/jsonfeed\.org\/version\/1(?:\.1)?$/),
  title: z.string(),
  items: z.array(
    z.object({
      id: z.string(),
      title: z.string().optional(),
      url: z.string().optional(),
      external_url: z.string().optional(),
      content_html: z.string().optional(),
      content_text: z.string().optional(),
      summary: z.string().optional(),
      date_published: z.string().optional(),
      date_modified: z.string().optional(),
      authors: z.array(z.object({ name: z.string().optional() })).optional(),
      tags: z.array(z.string()).optional(),
      attachments: z
        .array(
          z.object({
            url: z.string(),
            mime_type: z.string(),
            duration_in_seconds: z.number().optional(),
          })
        )
        .optional(),
    })
  ),
});

function detectMedium(mime: string, enclosure: string, url: string): Medium {
  if (/^audio\//i.test(mime) || /\.(mp3|m4a|ogg|opus|wav)(?:[?#]|$)/i.test(enclosure))
    return 'audio';
  if (
    /^video\//i.test(mime) ||
    /\.(mp4|webm|mov)(?:[?#]|$)/i.test(enclosure) ||
    /^https?:\/\/(?:(?:www\.)?(?:youtube\.com\/watch|bilibili\.com\/video)|youtu\.be\/)/i.test(url)
  )
    return 'video';
  if (/application\/pdf/i.test(mime) || /\.pdf(?:[?#]|$)/i.test(enclosure || url))
    return 'document';
  return 'article';
}

export function parseUniversalFeed(
  raw: string,
  source: FeedSource
): { title: string; items: UpsertItemInput[] } {
  const base = source.feedUrl ?? source.siteUrl;
  const feedScope = resolveCasePreservingFeedScope(source);
  const items: UpsertItemInput[] = [];
  let title = source.title;
  function add(e: {
    format: string;
    guid: string;
    title: string;
    link?: string;
    date?: string;
    html?: string;
    author?: string;
    enclosure?: string;
    mime?: string;
    duration?: number;
    tags?: string[];
  }) {
    const enclosure = resolveLink(e.enclosure, base);
    const url = resolveLink(e.link, base) ?? enclosure ?? source.siteUrl;
    const medium = detectMedium(e.mime ?? '', enclosure ?? '', url);
    const { markdown, plainSummary, mediaUrl } = purifyHtmlToMarkdown(e.html ?? '', url);
    const headline = stripHtmlToPlainText(e.title).trim() || plainSummary.slice(0, 100);
    if (!headline) return;
    const audio = medium === 'audio';
    const guid = e.guid || (audio ? enclosure : e.link) || headline;
    items.push({
      sourceId: source.id,
      platform: audio ? 'podcast' : source.platform,
      canonicalExternalId: `${audio ? 'pod' : e.format}:${feedScope}::${guid}`,
      medium,
      partition: audio
        ? 'podcast'
        : medium === 'video'
          ? 'video'
          : medium === 'document'
            ? 'paper'
            : 'newsletter',
      url,
      title: headline,
      author: e.author || title,
      summaryText: plainSummary,
      contentMd: markdown,
      mediaUrl: audio || medium === 'video' ? (enclosure ?? url) : medium === 'article' ? mediaUrl : null,
      pdfUrl: medium === 'document' ? (enclosure ?? url) : null,
      durationSec: e.duration,
      tags: e.tags,
      publishedAt:
        e.date && Number.isFinite(Date.parse(e.date)) ? new Date(e.date).toISOString() : '',
    });
  }
  if (raw.trimStart().startsWith('{')) {
    const feed = jsonFeed.parse(JSON.parse(raw));
    title = feed.title;
    for (const entry of feed.items.slice(0, 100)) {
      const file = entry.attachments?.[0];
      add({
        format: 'json',
        guid: entry.id,
        title: entry.title ?? '',
        link: entry.url ?? entry.external_url,
        html: entry.content_html ?? entry.content_text ?? entry.summary,
        date: entry.date_published ?? entry.date_modified,
        author: entry.authors?.[0]?.name,
        enclosure: file?.url,
        mime: file?.mime_type,
        duration: file?.duration_in_seconds,
        tags: entry.tags,
      });
    }
  } else {
    if (/<!DOCTYPE/i.test(raw) || XMLValidator.validate(raw) !== true)
      throw new Error('Invalid feed XML');
    const doc = xml.parse(raw);
    const feed = doc.rss?.channel ?? doc.feed;
    if (!feed) throw new Error('Expected RSS, Atom or JSON Feed');
    title = text(feed.title) || source.title;
    for (const entry of array(feed.item ?? feed.entry).slice(0, 100)) {
      const links = array(entry.link);
      const alternate = links.find(
        (l) => typeof l === 'string' || !l['@_rel'] || l['@_rel'] === 'alternate'
      );
      const file =
        array(entry.enclosure)[0] ??
        links.find((l) => l['@_rel'] === 'enclosure') ??
        array(entry['media:content'])[0];
      add({
        format: doc.feed ? 'atom' : 'rss',
        guid: text(entry.guid ?? entry.id),
        title: text(entry.title),
        link: text(alternate) || text(alternate?.['@_href']),
        date: text(entry.pubDate ?? entry.published ?? entry.updated ?? entry['dc:date']),
        html: text(entry['content:encoded'] ?? entry.content ?? entry.description ?? entry.summary),
        author: text(
          entry['dc:creator'] ?? entry.author?.name ?? entry.author ?? entry['itunes:author']
        ),
        enclosure: text(file?.['@_url'] ?? file?.['@_href']),
        mime: text(file?.['@_type']),
      });
    }
  }
  return { title, items };
}

export async function discoverUniversalFeed(
  input: string,
  opts: SafeFetchOptions = {},
  onPreview?: (items: UpsertItemInput[]) => void
): Promise<UpsertSourceInput> {
  const url = input.replace(/^rsshub:\/\//i, 'https://rsshub.app/');
  if (!parseStrictPublicHttpsUrl(url)) throw new Error('Public HTTPS feed required');
  const page = await safeFetchText(url, opts);
  const links =
    !page.text.trimStart().startsWith('{') &&
    /<html\b|<link\b[^>]*\brel=["']alternate/i.test(page.text) &&
    !/<(?:feed|rss)\b/i.test(page.text)
      ? discoverFeedLinks(page.text, page.finalUrl)
      : [];
  for (const target of links.length ? links.slice(0, 4) : [url]) {
    try {
      const response = target === url ? page : await safeFetchText(target, opts);
      const feedUrl = canonicalizeFeedHandleUrl(response.finalUrl);
      const canonicalHandle = `rss:${feedUrl}`;
      const siteUrl = links.length ? page.finalUrl : new URL(feedUrl).origin;
      const parsed = parseUniversalFeed(response.text, {
        id: 'preview',
        siteUrl,
        feedUrl,
        canonicalHandle,
        platform: 'rss',
        title: new URL(siteUrl).hostname,
      });
      onPreview?.(parsed.items);
      const audio = parsed.items.length && parsed.items.every((i) => i.medium === 'audio');
      const video = parsed.items.length && parsed.items.every((i) => i.medium === 'video');
      const paper = /^(?:export\.|rss\.)?arxiv\.org$/i.test(new URL(feedUrl).hostname);
      return {
        title: parsed.title,
        siteUrl,
        feedUrl,
        canonicalHandle,
        kind: paper ? 'paper' : audio ? 'podcast' : video ? 'video' : 'newsletter',
        platform: paper ? 'paper_rss' : audio ? 'podcast' : 'rss',
        connectorId: 'universal',
      };
    } catch (error) {
      if (!links.length) throw error;
    }
  }
  throw new Error('No supported alternate feed found');
}

export function previewOpml(content: string) {
  if (/<!DOCTYPE/i.test(content)) throw new Error('Unsupported OPML document');
  const parsed = parseOpmlSubscriptionsWithStats(content);
  const unique = new Map<string, UpsertSourceInput>();
  for (const source of parsed.sources) {
    if (!source.feedUrl || !parseStrictPublicHttpsUrl(source.feedUrl)) continue;
    if (!unique.has(source.canonicalHandle)) unique.set(source.canonicalHandle, source);
  }
  return {
    sources: [...unique.values()],
    skipped: parsed.skipped + parsed.sources.length - unique.size,
  };
}
