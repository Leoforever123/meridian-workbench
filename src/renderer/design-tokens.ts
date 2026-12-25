import { parseStrictPublicHttpsUrl } from '../shared/url-policy.js';

export interface MeridianColorTokens {
  bgCanvas: string;
  bgSurface1: string;
  bgSurface2: string;
  bgInset: string;
  inkPrimary: string;
  inkSecondary: string;
  inkTertiary: string;
  /** Strictly for disabled controls & decorative hairlines — never for readable metadata */
  inkMutedDecorativeOnly: string;
  accentSignal: string;
  accentSignalText: string;
  accentOnSolid: string;
  semanticVerified: string;
  semanticCaution: string;
  semanticDanger: string;
  semanticInfo: string;
}

export const OBSIDIAN_DARK_TOKENS: MeridianColorTokens = {
  bgCanvas: '#0c0d10',
  bgSurface1: '#121419',
  bgSurface2: '#181b22',
  bgInset: '#08090c',
  inkPrimary: '#f0f2f7',
  inkSecondary: '#b8becb',
  inkTertiary: '#8e96a6',
  inkMutedDecorativeOnly: '#5b6270',
  accentSignal: '#e07a47',
  accentSignalText: '#e58656',
  accentOnSolid: '#0c0d10',
  semanticVerified: '#52b788',
  semanticCaution: '#eab308',
  semanticDanger: '#f87171',
  semanticInfo: '#60a5fa',
};

export const ARCHIVAL_PAPER_TOKENS: MeridianColorTokens = {
  bgCanvas: '#f5f3ed',
  bgSurface1: '#fcfbf8',
  bgSurface2: '#ffffff',
  bgInset: '#ebe8df',
  inkPrimary: '#15161a',
  inkSecondary: '#3b3f4a',
  inkTertiary: '#505664',
  inkMutedDecorativeOnly: '#8a909e',
  accentSignal: '#943a14',
  accentSignalText: '#a9471b',
  accentOnSolid: '#ffffff',
  semanticVerified: '#166534',
  semanticCaution: '#854d0e',
  semanticDanger: '#991b1b',
  semanticInfo: '#1d4ed8',
};

function parseHexRgb(hex: string): [number, number, number] {
  const cleaned = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    throw new Error(`Expected 6-digit hex color, received "${hex}"`);
  }
  return [
    Number.parseInt(cleaned.slice(0, 2), 16),
    Number.parseInt(cleaned.slice(2, 4), 16),
    Number.parseInt(cleaned.slice(4, 6), 16),
  ];
}

function srgbChannelToLinear(channel8Bit: number): number {
  const c = channel8Bit / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function computeRelativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

/**
 * Computes WCAG 2.1 contrast ratio `(L_lighter + 0.05) / (L_darker + 0.05)`.
 */
export function computeWcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = computeRelativeLuminance(fgHex);
  const l2 = computeRelativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Exact unit-simplex normalization matching `docs/ARCHITECTURE.md` §6 (`Σ w_k = 1`).
 */
export function computeSimplexWeights(
  depthSlider: number,
  recencySlider: number,
  noveltySlider: number
): { depth: number; recency: number; novelty: number } {
  const d = Number.isFinite(depthSlider) ? Math.max(0, Math.min(100, Math.round(depthSlider))) : 0;
  const r = Number.isFinite(recencySlider)
    ? Math.max(0, Math.min(100, Math.round(recencySlider)))
    : 0;
  const n = Number.isFinite(noveltySlider)
    ? Math.max(0, Math.min(100, Math.round(noveltySlider)))
    : 0;
  const sum = d + r + n;
  if (sum <= 0) {
    return { depth: 1 / 3, recency: 1 / 3, novelty: 1 / 3 };
  }
  return {
    depth: d / sum,
    recency: r / sum,
    novelty: n / sum,
  };
}

/**
 * Largest-remainder 2-decimal formatter so displayed simplex weights always sum to exact `1.00` (`P2-03`).
 */
export function formatSimplexWeightStrings(weights: {
  depth: number;
  recency: number;
  novelty: number;
}): { depth: string; recency: string; novelty: string } {
  const raw = [weights.depth * 100, weights.recency * 100, weights.novelty * 100];
  const floors = raw.map((v) => Math.floor(v + 1e-9));
  let remainder = 100 - (floors[0]! + floors[1]! + floors[2]!);
  const order = [0, 1, 2].sort((a, b) => raw[b]! - floors[b]! - (raw[a]! - floors[a]!));
  for (const idx of order) {
    if (remainder <= 0) break;
    floors[idx]! += 1;
    remainder -= 1;
  }
  return {
    depth: (floors[0]! / 100).toFixed(2),
    recency: (floors[1]! / 100).toFixed(2),
    novelty: (floors[2]! / 100).toFixed(2),
  };
}

export interface ShortcutGuardContext {
  key: string;
  keyCode?: number;
  isComposing?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  occlusionCount: number;
  embeddedStageFocused: boolean;
  activeTagName?: string | null;
  activeRole?: string | null;
  isContentEditable?: boolean;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const SPACE_INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'SUMMARY', 'DETAILS']);
const SPACE_INTERACTIVE_ROLES = new Set([
  'button',
  'tab',
  'menuitem',
  'switch',
  'checkbox',
  'radio',
  'slider',
  'option',
]);

export function shouldSuppressWorkbenchSingleKeyShortcut(
  ctx: ShortcutGuardContext
): boolean {
  if (ctx.isComposing || ctx.keyCode === 229) {
    return true;
  }
  if (ctx.ctrlKey || ctx.metaKey || ctx.altKey) {
    return true;
  }
  if (ctx.occlusionCount > 0 || ctx.embeddedStageFocused) {
    return true;
  }
  const tag = (ctx.activeTagName ?? '').toUpperCase();
  if (EDITABLE_TAGS.has(tag) || ctx.isContentEditable) {
    return true;
  }
  if (ctx.key === ' ') {
    if (SPACE_INTERACTIVE_TAGS.has(tag)) {
      return true;
    }
    const role = (ctx.activeRole ?? '').toLowerCase();
    if (SPACE_INTERACTIVE_ROLES.has(role)) {
      return true;
    }
  }
  return false;
}

/**
 * Shared public-HTTPS URL policy across Main & Renderer (`P2-04`, `P1-22`).
 * Internal `#meridian-page-*` anchors are NEVER accepted via `urlTransform` (preventing HTML character-reference
 * or percent-encoded forged citation links such as `[p. 999](&#35;meridian-page-1)`). Verified page citations
 * are synthesized strictly at the parsed Markdown AST `text`-node level in `MarkdownArticle.tsx`.
 */
export function safeMarkdownUrlTransform(rawUrl: string, _key?: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return '';
  }
  const parsed = parseStrictPublicHttpsUrl(rawUrl, 2048);
  return parsed ? parsed.toString() : '';
}

export type CitationTextPart =
  | { kind: 'text'; value: string }
  | { kind: 'citation'; page: number; label: string };

/**
 * Splits a plain AST `text` node into range-verified `[p. N]` / `[p. N–M]` citation tokens (`1 <= N <= M <= maxVerifiedPage`).
 * Out-of-range citations stay inert plain text (`P1-22`).
 */
export function splitVerifiedPageCitationText(
  plainText: string,
  maxVerifiedPage: number,
  allowedPages?: ReadonlySet<number> | readonly number[]
): CitationTextPart[] {
  if (!plainText || !Number.isInteger(maxVerifiedPage) || maxVerifiedPage <= 0) {
    return [{ kind: 'text', value: plainText }];
  }
  const allowedSet =
    allowedPages === undefined
      ? null
      : allowedPages instanceof Set
        ? (allowedPages as ReadonlySet<number>)
        : new Set(allowedPages);
  if (allowedSet !== null && allowedSet.size === 0) {
    return [{ kind: 'text', value: plainText }];
  }
  const re = /\[p\.\s*(\d+)(?:\s*([–-])\s*(\d+))?\]/g;
  const parts: CitationTextPart[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(plainText)) !== null) {
    const p1 = Number(match[1]);
    const p2 = match[3] !== undefined ? Number(match[3]) : p1;
    if (
      !Number.isInteger(p1) ||
      !Number.isInteger(p2) ||
      p1 < 1 ||
      p2 < p1 ||
      p2 > maxVerifiedPage
    ) {
      continue;
    }
    if (allowedSet !== null) {
      let allAllowed = true;
      for (let p = p1; p <= p2; p += 1) {
        if (!allowedSet.has(p)) {
          allAllowed = false;
          break;
        }
      }
      if (!allAllowed) {
        continue;
      }
    }
    if (match.index > lastIdx) {
      parts.push({ kind: 'text', value: plainText.slice(lastIdx, match.index) });
    }
    const label =
      match[3] !== undefined
        ? `[p. ${match[1]}${match[2] ?? '-'}${match[3]}]`
        : `[p. ${match[1]}]`;
    parts.push({ kind: 'citation', page: p1, label });
    lastIdx = match.index + match[0].length;
  }

  if (parts.length === 0) {
    return [{ kind: 'text', value: plainText }];
  }
  if (lastIdx < plainText.length) {
    parts.push({ kind: 'text', value: plainText.slice(lastIdx) });
  }
  return parts;
}

export function linkifyVerifiedPageCitations(
  markdown: string,
  maxVerifiedPage: number
): string {
  if (!markdown) {
    return '';
  }
  // Defang raw, HTML-entity (`&#35;`, `&#x23;`), and percent-encoded (`%23`) `#meridian-page-*` fragments
  const sanitized = markdown.replace(
    /(?:#|&#0*35;|&#x0*23;|%23)meridian-page-\d+/gi,
    '#untrusted-citation-anchor'
  );
  if (!Number.isInteger(maxVerifiedPage) || maxVerifiedPage <= 0) {
    return sanitized;
  }

  return sanitized.replace(
    /(```[\s\S]*?```|`[^`\n]+`)|(\[[^\]]*\]\([^)]*\))|\[p\.\s*(\d+)(?:\s*([–-])\s*(\d+))?\]/g,
    (
      fullMatch,
      codeBlock: string | undefined,
      existingLink: string | undefined,
      firstPageStr: string | undefined,
      dash: string | undefined,
      secondPageStr: string | undefined
    ) => {
      if (codeBlock !== undefined) {
        return codeBlock;
      }
      if (existingLink !== undefined) {
        return existingLink;
      }
      const p1 = Number(firstPageStr);
      const p2 = secondPageStr !== undefined ? Number(secondPageStr) : p1;
      if (
        !Number.isInteger(p1) ||
        !Number.isInteger(p2) ||
        p1 < 1 ||
        p2 < p1 ||
        p2 > maxVerifiedPage
      ) {
        return fullMatch;
      }
      const label =
        secondPageStr !== undefined ? `p. ${firstPageStr}${dash ?? '-'}${secondPageStr}` : `p. ${firstPageStr}`;
      return `[\\[${label}\\]](#meridian-page-${p1})`;
    }
  );
}
