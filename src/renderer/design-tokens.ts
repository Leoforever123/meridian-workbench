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
  inkTertiary: '#585e6c',
  inkMutedDecorativeOnly: '#8a909e',
  accentSignal: '#c85a28',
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

/**
 * Focus-scoped & CJK IME-safe single-key shortcut guard (`docs/FRONTEND_DESIGN.md` §6).
 * Suppresses `j`/`k`, `1`–`7`, `a`, `b`, `Space` during CJK IME composition (`isComposing` or `keyCode === 229`),
 * inside form inputs / `[contenteditable]`, when an overlay modal/drawer is open (`occlusionCount > 0`),
 * or while keyboard focus resides inside the native `WebContentsView`.
 */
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

const FORBIDDEN_MD_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/u;

/**
 * Strictly permits public domain `https://` URLs inside rendered Markdown (and internal `#meridian-page-N`
 * citation anchors on `href`), blocking `http://`, `file://`, `javascript:`, userinfo, non-default ports,
 * IP literals, `localhost`, and untrimmed control/whitespace characters.
 */
export function safeMarkdownUrlTransform(rawUrl: string, key?: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return '';
  }
  if (rawUrl !== rawUrl.trim() || FORBIDDEN_MD_URL_CHARS_RE.test(rawUrl)) {
    return '';
  }
  if (/^#meridian-page-\d+$/.test(rawUrl)) {
    return key === 'src' ? '' : rawUrl;
  }
  if (!/^https:\/\//i.test(rawUrl)) {
    return '';
  }
  const rest = rawUrl.slice('https://'.length);
  if (!rest || rest.startsWith('/') || rest.includes('\\')) {
    return '';
  }
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (
    !authority ||
    authority.includes('@') ||
    authority.includes(':') ||
    authority.includes('[') ||
    authority.includes(']') ||
    authority.endsWith('.')
  ) {
    return '';
  }
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const tld = host.split('.').pop() ?? '';
    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== '' ||
      !host.includes('.') ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+$/.test(tld) ||
      /^\d+(?:\.\d+){0,3}$/.test(host) ||
      /^0x[0-9a-f]+$/i.test(host)
    ) {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function linkifyVerifiedPageCitations(markdown: string, enabled: boolean): string {
  if (!enabled || !markdown) {
    return markdown;
  }
  // Preserve fenced code blocks and inline code spans untouched; escape inner brackets for CommonMark
  return markdown.replace(
    /(```[\s\S]*?```|`[^`\n]+`)|\[p\.\s*(\d+)(?:\s*([–-])\s*(\d+))?\]/g,
    (
      fullMatch,
      codeBlock: string | undefined,
      firstPage: string | undefined,
      dash: string | undefined,
      secondPage: string | undefined
    ) => {
      if (codeBlock !== undefined) {
        return codeBlock;
      }
      const label = secondPage ? `p. ${firstPage}${dash ?? '-'}${secondPage}` : `p. ${firstPage}`;
      return `[\\[${label}\\]](#meridian-page-${firstPage})`;
    }
  );
}
