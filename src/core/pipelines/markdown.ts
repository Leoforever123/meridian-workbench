import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

const EMAIL_NOISE_PATTERNS = [
  /unsubscribe from this list/i,
  /manage your preferences/i,
  /view this email in your browser/i,
  /update subscription preferences/i,
];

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
  const { document } = parseHTML(`<!doctype html><html><body>${rawHtml}</body></html>`);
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

export function purifyHtmlToMarkdown(
  rawHtml: string,
  baseUrl?: string
): { markdown: string; plainSummary: string } {
  if (!rawHtml || !rawHtml.trim()) {
    return { markdown: '', plainSummary: '' };
  }

  const wrapped = rawHtml.includes('<html')
    ? rawHtml
    : `<!doctype html><html><head><base href="${
        baseUrl ?? 'https://example.org/'
      }" /></head><body><article>${rawHtml}</article></body></html>`;

  const { document } = parseHTML(wrapped);

  // Evaluate stylesheet rules for 1x1 / hidden tracking images BEFORE stripping <style> tags
  removeStylesheetHiddenOrTinyImages(document as unknown as DomStyleQueryRoot);

  for (const selector of [
    'script',
    'style',
    'noscript',
    'iframe',
    'form',
    'object',
    'embed',
    'input',
    'button',
  ]) {
    for (const node of document.querySelectorAll(selector)) {
      node.remove();
    }
  }

  for (const img of document.querySelectorAll('img')) {
    const wAttr = img.getAttribute('width');
    const hAttr = img.getAttribute('height');
    const style = img.getAttribute('style') ?? '';
    const src = img.getAttribute('src') ?? '';
    if (
      isTinyPixelDimensionAttribute(wAttr) ||
      isTinyPixelDimensionAttribute(hAttr) ||
      isCssHiddenOrTinyImage(style) ||
      /open\.substack\.com\/pub\/.*\/open|pixel|track|beacon|1x1|spacer\.gif/i.test(src) ||
      (!src.startsWith('http') && !baseUrl)
    ) {
      img.remove();
      continue;
    }
    if (baseUrl) {
      try {
        const resolved = new URL(src, baseUrl);
        if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') {
          img.remove();
          continue;
        }
        img.setAttribute('src', resolved.toString());
      } catch {
        img.remove();
      }
    }
  }

  for (const link of document.querySelectorAll('a')) {
    const href = link.getAttribute('href') ?? '';
    if (/^(javascript|data|vbscript|file):/i.test(href.trim())) {
      link.removeAttribute('href');
    } else if (href && baseUrl) {
      try {
        link.setAttribute('href', new URL(href, baseUrl).toString());
      } catch {
        // leave text intact
      }
    }
  }

  // Unwrap layout-only single-column tables common in HTML email newsletters
  for (const table of document.querySelectorAll('table')) {
    const thCount = table.querySelectorAll('th').length;
    const rows = table.querySelectorAll('tr');
    const maxCols = Math.max(
      0,
      ...[...rows].map((tr) => tr.querySelectorAll('td, th').length)
    );
    if (thCount === 0 && maxCols <= 1) {
      const replacement = document.createElement('div');
      replacement.innerHTML = [...table.querySelectorAll('td')]
        .map((td) => td.innerHTML)
        .join('\n');
      table.replaceWith(replacement);
    }
  }

  let candidateHtml = document.body?.innerHTML ?? rawHtml;
  try {
    const { document: readerDoc } = parseHTML(document.toString());
    const article = new Readability(readerDoc as unknown as Document, {
      charThreshold: 120,
    }).parse();
    if (article?.content && article.content.trim().length > 80) {
      candidateHtml = article.content;
    }
  } catch {
    // Fallback to pre-sanitized DOM body
  }

  const td = createTurndown();
  let md = td.turndown(candidateHtml);

  const cleanedLines = md
    .split('\n')
    .filter((line) => !EMAIL_NOISE_PATTERNS.some((rx) => rx.test(line)));

  md = cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const plainSummary = stripHtmlToPlainText(candidateHtml).slice(0, 420);
  return { markdown: md, plainSummary };
}
