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
  td.remove(['script', 'style', 'noscript', 'iframe', 'form', 'object', 'embed', 'svg']);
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
  return (document.body?.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim();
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
    : `<!doctype html><html><head><base href="${baseUrl ?? 'https://example.org/'}" /></head><body><article>${rawHtml}</article></body></html>`;

  const { document } = parseHTML(wrapped);

  // Strip dangerous nodes, tracking pixels (1x1 images), and newsletter boilerplate links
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
    const w = Number(img.getAttribute('width') ?? '');
    const h = Number(img.getAttribute('height') ?? '');
    const src = img.getAttribute('src') ?? '';
    if (
      (w > 0 && w <= 2) ||
      (h > 0 && h <= 2) ||
      /open\.substack\.com\/pub\/.*\/open|pixel|track|beacon/i.test(src) ||
      !src.startsWith('http')
    ) {
      img.remove();
      continue;
    }
    if (baseUrl) {
      try {
        img.setAttribute('src', new URL(src, baseUrl).toString());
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

  // Unwrap layout-only single-column tables common in HTML email newsletters before Readability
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
    // Clone via fresh parse so Readability mutations don't destroy fallback DOM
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

  // Clean excessive blank lines and trailing email unsubscribe noise lines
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
