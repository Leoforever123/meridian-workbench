import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { normalizeLinkedImages } from '../../shared/linked-images.js';
import { stageVideo, youtubePoster } from '../../shared/article-media.js';
import { parseStrictPublicHttpsUrl, resolveStrictPublicHttpsUrl } from '../../shared/url-policy.js';

const EMAIL_NOISE_PATTERNS = [
  /unsubscribe from this list/i,
  /manage your preferences/i,
  /view this email in your browser/i,
  /update subscription preferences/i,
];

const PLAIN_TEXT_HTML_TAGS = new Set([
  'html', 'head', 'body', 'div', 'span', 'p', 'a', 'img', 'picture', 'source', 'figure',
  'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col', 'pre',
  'code', 'kbd', 'samp', 'var', 'blockquote', 'q', 'cite', 'strong', 'b', 'em', 'i', 'u', 's',
  'del', 'ins', 'mark', 'small', 'sub', 'sup', 'br', 'hr', 'wbr', 'abbr', 'time', 'address',
  'article', 'section', 'nav', 'aside', 'header', 'footer', 'main', 'hgroup', 'details',
  'summary', 'dialog', 'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea',
  'label', 'fieldset', 'legend', 'script', 'style', 'noscript', 'template', 'iframe', 'video',
  'audio', 'track', 'canvas', 'svg', 'path', 'g', 'circle', 'rect', 'line', 'polyline',
  'polygon', 'object', 'embed', 'param', 'link', 'meta', 'title', 'base', 'area', 'map', 'ruby',
  'rt', 'rp', 'bdi', 'bdo', 'data', 'meter', 'progress', 'output', 'font', 'center', 'nobr',
]);

function createTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '_',
    hr: '---',
  });
  td.use(gfm);
  const blockedTags = new Set([
    'script',
    'style',
    'noscript',
    'iframe',
    'form',
    'object',
    'embed',
    'svg',
  ]);
  td.remove((node: { nodeName?: string }) =>
    blockedTags.has(String(node.nodeName ?? '').toLowerCase())
  );
  return td;
}

export function stripHtmlToPlainText(rawHtml: string): string {
  if (!rawHtml) return '';
  const safeHtml = rawHtml.replace(/<\/?([a-zA-Z][\w:-]*)>/g, (full, name: string) =>
    PLAIN_TEXT_HTML_TAGS.has(name.toLowerCase())
      ? full
      : `&lt;${full.slice(1, -1)}&gt;`
  );
  const { document } = parseHTML(`<!doctype html><html><body>${safeHtml}</body></html>`);
  for (const selector of ['script', 'style', 'noscript', 'iframe', 'svg']) {
    for (const el of document.querySelectorAll(selector)) {
      el.remove();
    }
  }
  return (document.body?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function isCssHiddenOrTinyImage(styleAttr: string): boolean {
  if (!styleAttr) return false;
  const s = styleAttr.toLowerCase();
  if (
    /(?:^|;|\s)display\s*:\s*none\s*(?:!important)?\s*(?:;|$)/.test(s) ||
    /(?:^|;|\s)visibility\s*:\s*hidden\s*(?:!important)?\s*(?:;|$)/.test(s) ||
    /(?:^|;|\s)opacity\s*:\s*0(?:\.0+)?\s*(?:!important)?\s*(?:;|$)/.test(s)
  ) {
    return true;
  }
  if (
    /(?:^|;|\s)(?:max-)?(?:width|height)\s*:\s*(?:0(?:\.0+)?(?:px|pt|em|rem|%)?|(?:1|2)(?:\.0+)?(?:px|pt)?)\s*(?:!important)?\s*(?:;|$)/.test(
      s
    )
  ) {
    return true;
  }
  return false;
}

function isTinyPixelDimensionAttribute(attrVal: string | null): boolean {
  if (attrVal === null) return false;
  const trimmed = attrVal.trim();
  if (!trimmed) return false;
  return /^(?:0(?:\.0+)?|(?:1|2)(?:\.0+)?)\s*(?:px)?$/i.test(trimmed);
}

interface DomStyleQueryRoot {
  querySelectorAll(selector: string): Iterable<{
    textContent?: string | null;
    tagName?: string;
    remove(): void;
  }>;
}

function splitCssSelectors(selectorGroup: string): string[] {
  const out: string[] = [];
  let cur = '';
  let bracketDepth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < selectorGroup.length; i++) {
    const ch = selectorGroup[i]!;
    if (inSingle) {
      if (ch === "'" && selectorGroup[i - 1] !== '\\') inSingle = false;
      cur += ch;
    } else if (inDouble) {
      if (ch === '"' && selectorGroup[i - 1] !== '\\') inDouble = false;
      cur += ch;
    } else if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === '[') {
      bracketDepth++;
      cur += ch;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === ',' && bracketDepth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function removeStylesheetHiddenOrTinyImages(document: DomStyleQueryRoot): void {
  for (const styleEl of document.querySelectorAll('style')) {
    const cssText = (styleEl.textContent ?? '').replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleRx = /([^{}]+)\{([^{}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = ruleRx.exec(cssText)) !== null) {
      const selectorGroup = match[1]?.trim() ?? '';
      const declarations = match[2]?.trim() ?? '';
      if (!selectorGroup || !declarations || !isCssHiddenOrTinyImage(declarations)) {
        continue;
      }
      for (const sel of splitCssSelectors(selectorGroup)) {
        const outsideAttrs = sel.replace(/\[[^\]]*\]/g, '');
        if (!sel || outsideAttrs.includes(':') || sel.length > 2048) continue;
        try {
          for (const target of document.querySelectorAll(sel)) {
            if (target.tagName?.toLowerCase() === 'img') {
              target.remove();
            }
          }
        } catch {
          // Ignore unsupported CSS selector syntax in linkedom
        }
      }
    }
  }
}

type HtmlDocument = ReturnType<typeof parseHTML>['document'];
type HtmlElement = Pick<
  HtmlDocument['documentElement'],
  'localName' | 'getAttribute' | 'querySelectorAll' | 'closest'
>;

function webUrl(raw: string | null, base?: string): string | null {
  return raw ? resolveStrictPublicHttpsUrl(raw, base)?.href ?? null : null;
}

function videoEmbed(el: HtmlElement, base?: string) {
  const tag = el.localName;
  const id = el.getAttribute('videoid')?.trim();
  const youtube = (key: string) => ({
    url: 'https://www.youtube.com/watch?v=' + key,
    poster: youtubePoster(key),
    label: 'YouTube Video',
  });
  const vimeo = (key: string) => ({ url: 'https://vimeo.com/' + key, label: 'Vimeo Video' });
  if (tag.startsWith('lite-')) {
    if (!id || !/^[\w-]{6,20}$/.test(id)) return null;
    return tag === 'lite-youtube' ? youtube(id) : vimeo(id);
  }
  const sources = tag === 'video' ? [el, ...el.querySelectorAll('source')] : [el];
  for (const source of sources) {
    for (const attr of ['src', 'data-src']) {
      const url = webUrl(source.getAttribute(attr), base);
      if (!url) continue;
      if (tag === 'video')
        return { url, label: 'Video', poster: webUrl(el.getAttribute('poster'), base) };
      const { hostname, pathname, searchParams } = new URL(url);
      const host = hostname.replace(/^www\./, '');
      const embed = /^\/embed\/([\w-]+)\/?$/.exec(pathname)?.[1];
      if (embed && /^(youtube|youtube-nocookie)\.com$/.test(host) && /^[\w-]{6,20}$/.test(embed))
        return youtube(embed);
      if (embed && host === 'loom.com')
        return { url: 'https://www.loom.com/share/' + embed, label: 'Loom Video' };
      const key = /^\/video\/(\d+)\/?$/.exec(pathname)?.[1];
      if (key && hostname === 'player.vimeo.com') return vimeo(key);
      if (hostname === 'player.bilibili.com' && pathname === '/player.html') {
        const bv = searchParams.get('bvid') ?? '';
        const aid = searchParams.get('aid') ?? '';
        const code = /^BV\w+$/.test(bv) ? bv : /^\d+$/.test(aid) ? 'av' + aid : null;
        if (code) return { url: 'https://www.bilibili.com/video/' + code, label: 'Bilibili Video' };
      }
    }
  }
  return null;
}

const embeds = 'lite-youtube, lite-vimeo, iframe, video';
function parseArticle(raw: string) {
  // XML feeds may self-close custom tags. In HTML they otherwise swallow
  // every following sibling as fallback text.
  raw = raw.replace(/<(lite-youtube|lite-vimeo|iframe|video)\b([^<>]*?)\/>/gi, '<$1$2></$1>');
  // Linkedom doesn't insert an implicit body around a bare <html><main>.
  if (/<html[\s>]/i.test(raw) && /<body[\s>]/i.test(raw)) return parseHTML(raw).document;
  return parseHTML(`<html><body>${raw}</body></html>`).document;
}

export function extractPrimaryEmbeddedMediaUrl(rawHtml: string, baseUrl?: string): string | null {
  if (!/<(?:lite-youtube|iframe|video)\b/i.test(rawHtml)) return null;
  return purifyHtmlToMarkdown(rawHtml, baseUrl).mediaUrl;
}

function normalizeVideos(document: HtmlDocument, base?: string) {
  const playable = new Set<string>();
  for (const el of document.querySelectorAll(embeds)) {
    const video = videoEmbed(el, base);
    if (!video || !parseStrictPublicHttpsUrl(video.url)) {
      el.remove();
      continue;
    }
    if (stageVideo(video.url)) playable.add(video.url);
    const title = (
      el.getAttribute('title')?.trim() ||
      el.getAttribute('playlabel')?.trim() ||
      el.textContent?.trim() ||
      video.label
    ).replace(/\s+/g, ' ');
    const block = document.createElement('div');
    block.className = 'meridian-video-embed';
    const link = document.createElement('a');
    link.setAttribute('href', video.url);
    if ('poster' in video && video.poster && parseStrictPublicHttpsUrl(video.poster)) {
      const image = document.createElement('img');
      image.setAttribute('src', video.poster);
      image.setAttribute('alt', '▶ ' + title);
      link.append(image);
    } else link.textContent = '▶ ' + title;
    block.append(link);
    el.replaceWith(block);
  }
  return playable;
}

function imageSource(img: HtmlElement, base?: string) {
  function valid(raw: string | null) {
    if (!raw || raw.trim().startsWith('#')) return null;
    const url = webUrl(raw, base);
    if (url && /^https?:\/\/(?:via\.)?(?:placehold\.(?:co|it)|placeholder\.com)\//i.test(url))
      return null;
    return url &&
      !/(?:^|\/)(?:placeholder|blank|empty|transparent|spacer|pixel|1x1)(?:[._?-]|$)/i.test(url)
      ? url
      : null;
  }
  for (const key of [
    'src',
    'data-src',
    'data-original',
    'data-lazy-src',
    'data-actualsrc',
    'data-url',
  ]) {
    const url = valid(img.getAttribute(key));
    if (url) return url;
  }
  // Commas can be part of CDN paths. A width/density descriptor ends each URL.
  const sets = [img.getAttribute('srcset'), img.getAttribute('data-srcset')];
  for (const source of img.closest('picture')?.querySelectorAll('source') ?? []) {
    sets.push(source.getAttribute('srcset'), source.getAttribute('data-srcset'));
  }
  let best: string | null = null;
  let score = 0;
  for (const set of sets) {
    if (!set) continue;
    for (const m of set
      .trim()
      .matchAll(/(?:^|,\s*)(\S+?)(?:\s+([\d.]+)[wx]\s*(?=,|$)|(?=,\s|$|,(?:https?:|\/)))/g)) {
      const url = valid(m[1]);
      const resolution = Number(m[2] ?? 1);
      if (url && resolution > score) {
        best = url;
        score = resolution;
      }
    }
  }
  return best;
}

function sanitize(document: HtmlDocument, baseUrl?: string) {
  removeStylesheetHiddenOrTinyImages(document as unknown as DomStyleQueryRoot);
  const playable = normalizeVideos(document, baseUrl);
  for (const node of document.querySelectorAll(
    'script,style,noscript,iframe,form,object,embed,input,button,svg,template,base'
  ))
    node.remove();

  for (const picture of document.querySelectorAll('picture')) {
    if (!picture.querySelector('img')) picture.append(document.createElement('img'));
  }
  for (const img of document.querySelectorAll('img')) {
    const src = imageSource(img, baseUrl);
    if (
      !src ||
      isTinyPixelDimensionAttribute(img.getAttribute('width')) ||
      isTinyPixelDimensionAttribute(img.getAttribute('height')) ||
      isCssHiddenOrTinyImage(img.getAttribute('style') ?? '') ||
      /open\.substack\.com\/pub\/.*\/open|pixel|track|beacon|1x1|spacer\.gif/i.test(src)
    ) {
      const parent = img.parentElement;
      if (parent?.parentElement?.classList.contains('meridian-video-embed'))
        parent.textContent = img.getAttribute('alt');
      img.remove();
      continue;
    }
    img.setAttribute('src', src);
    img.removeAttribute('srcset');
  }

  for (const link of document.querySelectorAll('a')) {
    const href = webUrl(link.getAttribute('href'), baseUrl);
    if (href) link.setAttribute('href', href);
    else link.removeAttribute('href');
    if (!link.querySelector('img')) continue;
    for (const caption of link.querySelectorAll('figcaption')) link.after(caption);
    for (const wrapper of link.querySelectorAll('figure, div, picture, p')) {
      wrapper.replaceWith(...wrapper.childNodes);
    }
  }

  // Unwrap layout-only single-column tables common in HTML email newsletters.
  for (const table of document.querySelectorAll('table')) {
    if (
      !table.querySelector('th') &&
      [...table.querySelectorAll('tr')].every((tr) => tr.querySelectorAll('td').length <= 1)
    ) {
      const replacement = document.createElement('div');
      replacement.innerHTML = [...table.querySelectorAll('td')]
        .map((td) => td.innerHTML)
        .join('\n');
      table.replaceWith(replacement);
      continue;
    }

    // Blog and Cloudflare tables often use paragraphs and divs for cell layout.
    // Flatten those wrappers before Turndown sees the cells so GFM receives text.
    for (const cell of table.querySelectorAll('td, th')) {
      const blocks = [...cell.querySelectorAll('p, div')].reverse();
      for (const block of blocks) {
        const parent = block.parentElement;
        if (!parent) continue;
        const previous = block.previousElementSibling;
        if (previous && /^(?:P|DIV)$/i.test(previous.tagName))
          parent.insertBefore(document.createElement('br'), block);
        while (block.firstChild) parent.insertBefore(block.firstChild, block);
        block.remove();
      }
    }

    // Headerless data tables are still tables. Promote their first row so the
    // GFM plugin emits a pipe table instead of preserving raw HTML.
    if (!table.querySelector('th')) {
      const firstRow = table.querySelector('tr');
      if (firstRow) {
        let thead = table.querySelector('thead');
        if (!thead) {
          thead = document.createElement('thead');
          table.insertBefore(thead, table.firstChild);
        }
        firstRow.remove();
        thead.insertBefore(firstRow, thead.firstChild);
        for (const cell of [...firstRow.querySelectorAll('td')]) {
          const header = document.createElement('th');
          for (const attr of [...cell.attributes]) header.setAttribute(attr.name, attr.value);
          header.append(...cell.childNodes);
          cell.replaceWith(header);
        }
      }
    }
  }
  return playable;
}

function mainContent(document: HtmlDocument, baseUrl?: string) {
  for (const node of document.querySelectorAll('nav, aside, footer, [role="navigation"], .sidebar'))
    node.remove();
  const body = document.body;
  const main = body.querySelector('main, [role="main"]');
  const article = (main ?? body).querySelector('article');
  const container = article ?? main ?? body.querySelector('.post-content, .entry-content');
  // Prefer explicit publisher boundaries. Readability is intentionally lossy:
  // even charThreshold=0 can remove screenshots and short video-only blocks.
  if (container && (container.textContent?.trim() || container.querySelector('img'))) {
    if (
      main &&
      article &&
      [...main.querySelectorAll('img, .meridian-video-embed')].some((el) => !article.contains(el))
    )
      return main;
    return container;
  }
  try {
    const copy = parseHTML(document.toString()).document;
    const article = new Readability(copy as unknown as Document, { charThreshold: 120 }).parse();
    if (article?.content) {
      // Readability can synthesize images from arbitrary lazy attributes on figures.
      // Its output must pass the same checks as the original publisher markup.
      const extracted = parseArticle(article.content);
      sanitize(extracted, baseUrl);
      const result = extracted.body;
      const urls = new Set(
        [...result.querySelectorAll('img, a')].map(
          (el) => el.getAttribute('src') || el.getAttribute('href')
        )
      );
      if (
        [...body.querySelectorAll('img, .meridian-video-embed a')].every((el) =>
          urls.has(el.getAttribute('src') || el.getAttribute('href'))
        )
      )
        return result;
    }
  } catch {
    // Use the sanitized page when the publisher markup cannot be scored.
  }
  return body;
}

function convertHtml(rawHtml: string, baseUrl: string | undefined, fullPage: boolean) {
  const document = parseArticle(rawHtml);
  const playable = sanitize(document, baseUrl);
  // RSS/Atom entries already have a content boundary. Keep every paragraph,
  // including media that Readability would classify as page furniture.
  const root = fullPage ? mainContent(document, baseUrl) : document.body;
  const html = root.innerHTML;
  const markdown = normalizeLinkedImages(createTurndown().turndown(html))
    .split('\n')
    .filter((line) => !EMAIL_NOISE_PATTERNS.some((rx) => rx.test(line)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const plainSummary = stripHtmlToPlainText(html).slice(0, 420);
  // Readability can remove class names while retaining the actual link.
  const mediaUrl = playable.size
    ? ([...root.querySelectorAll('a[href]')]
        .map((a) => a.getAttribute('href')!)
        .find((href) => playable.has(href)) ?? null)
    : null;
  return { markdown, plainSummary, mediaUrl };
}

export function purifyHtmlToMarkdown(rawHtml: string, baseUrl?: string) {
  return convertHtml(rawHtml, baseUrl, /<html[\s>]/i.test(rawHtml));
}

export function extractFullWebpageToMarkdown(rawHtml: string, pageUrl: string) {
  return convertHtml(rawHtml, pageUrl, true);
}
