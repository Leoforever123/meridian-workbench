import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PaperPage } from '../../shared/types.js';
import { safeFetchBytes, type SafeFetchOptions } from '../ssrf-fetcher.js';

const execFileAsync = promisify(execFile);

const PDF_MAGIC = Buffer.from('%PDF-');
const MAX_PDF_BYTES = 40 * 1024 * 1024;

export function assertValidPdfBuffer(buf: Buffer): void {
  if (buf.length < 16 || !buf.subarray(0, 5).equals(PDF_MAGIC)) {
    throw new Error('Downloaded payload does not have a valid %PDF- header');
  }
}

/**
 * Splits `pdftotext -layout <pdf> -` output (WITHOUT `-nopgbrk`) on U+000C form-feed `\f`.
 * Preserves intermediate blank pages so 1-based page numbers always match physical PDF pages,
 * dropping only the trailing empty artifact after the final form-feed.
 */
export function splitFormFeedPages(rawText: string): PaperPage[] {
  if (!rawText) return [];
  const rawPages = rawText.split('\f');
  if (rawPages.length > 1 && rawPages[rawPages.length - 1]!.trim() === '') {
    rawPages.pop();
  }
  return rawPages.map((pageText, idx) => ({
    page: idx + 1,
    text: pageText.replace(/\r\n/g, '\n').trimEnd(),
  }));
}

export async function extractPdfPagesFromFile(pdfPath: string): Promise<PaperPage[]> {
  const resolved = path.resolve(pdfPath);
  const head = Buffer.alloc(5);
  const fd = fs.openSync(resolved, 'r');
  try {
    fs.readSync(fd, head, 0, 5, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (!head.equals(PDF_MAGIC)) {
    throw new Error(`Refusing to extract non-PDF file: ${resolved}`);
  }

  // IMPORTANT: Do NOT pass `-nopgbrk`; `\f` form-feeds are required for accurate 1-based page grounding!
  const pdftotextBin =
    ['/usr/bin/pdftotext', '/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext'].find((p) =>
      fs.existsSync(p)
    ) ?? (process.platform === 'win32' ? 'pdftotext.exe' : '/usr/bin/pdftotext');
  const { stdout } = await execFileAsync(
    pdftotextBin,
    ['-layout', resolved, '-'],
    {
      timeout: 30_000,
      maxBuffer: 25 * 1024 * 1024,
    }
  );

  return splitFormFeedPages(stdout);
}

export async function downloadAndExtractPaperPdf(
  pdfUrl: string,
  pdfCacheDir: string,
  fetchOptions: SafeFetchOptions = {}
): Promise<{ localPdfPath: string; sha256: string; pages: PaperPage[] }> {
  if (
    !pdfCacheDir ||
    pdfCacheDir.trim().length === 0 ||
    pdfCacheDir === ':memory:' ||
    pdfCacheDir.split(/[\\/]/).includes(':memory:')
  ) {
    throw new Error('Filesystem PDF caching is disabled for pure in-memory (:memory:) ledgers');
  }
  fs.mkdirSync(pdfCacheDir, { recursive: true });
  const response = await safeFetchBytes(pdfUrl, {
    maxBytes: MAX_PDF_BYTES,
    timeoutMs: 25_000,
    accept: 'application/pdf,*/*;q=0.8',
    ...fetchOptions,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`PDF download returned HTTP ${response.status} for ${pdfUrl}`);
  }

  assertValidPdfBuffer(response.body);
  const sha256 = crypto.createHash('sha256').update(response.body).digest('hex');
  const localPdfPath = path.join(path.resolve(pdfCacheDir), `${sha256}.pdf`);

  if (!fs.existsSync(localPdfPath)) {
    const tmpPath = `${localPdfPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, response.body);
    fs.renameSync(tmpPath, localPdfPath);
  }

  const pages = await extractPdfPagesFromFile(localPdfPath);
  return { localPdfPath, sha256, pages };
}

/**
 * Post-validates `[p. N]` or `[p. N-M]` citations in an AI paper digest against `1..maxPage`.
 * Any out-of-bounds page citation (e.g. `[p. 99]` on a 12-page paper) is stripped so hallucinated
 * page numbers never reach the user.
 */
export function validatePageCitations(
  markdown: string,
  maxPage: number,
  allowedPages?: ReadonlySet<number> | readonly number[]
): string {
  if (maxPage <= 0) {
    return markdown.replace(/\s*\[p\.\s*\d+(?:\s*[–-]\s*\d+)?\]/gi, '');
  }
  const allowedSet =
    allowedPages === undefined
      ? null
      : allowedPages instanceof Set
        ? (allowedPages as ReadonlySet<number>)
        : new Set(allowedPages);
  if (allowedSet !== null && allowedSet.size === 0) {
    return markdown.replace(/\s*\[p\.\s*\d+(?:\s*[–-]\s*\d+)?\]/gi, '');
  }
  return markdown.replace(/\[p\.\s*(\d+)(?:\s*[–-]\s*(\d+))?\]/gi, (full, p1Str, p2Str) => {
    const p1 = Number(p1Str);
    const p2 = p2Str ? Number(p2Str) : p1;
    if (!Number.isInteger(p1) || !Number.isInteger(p2) || p1 < 1 || p2 < p1 || p2 > maxPage) {
      return '';
    }
    if (allowedSet !== null) {
      for (let p = p1; p <= p2; p += 1) {
        if (!allowedSet.has(p)) {
          return '';
        }
      }
    }
    return full;
  });
}

export function resolveSafeLocalPdfPath(pdfCacheDir: string, requestedFilename: string): string | null {
  if (!/^[a-f0-9]{64}\.pdf$/i.test(requestedFilename)) {
    return null;
  }
  const baseReal = fs.realpathSync(pdfCacheDir);
  const candidate = path.resolve(baseReal, requestedFilename);
  if (!fs.existsSync(candidate)) {
    return null;
  }
  const realCandidate = fs.realpathSync(candidate);
  if (!realCandidate.startsWith(`${baseReal}${path.sep}`)) {
    return null;
  }
  const head = Buffer.alloc(5);
  const fd = fs.openSync(realCandidate, 'r');
  try {
    fs.readSync(fd, head, 0, 5, 0);
  } finally {
    fs.closeSync(fd);
  }
  return head.equals(PDF_MAGIC) ? realCandidate : null;
}
