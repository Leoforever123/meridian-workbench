import { mediaPartIdentity } from './mobile.js';
export { mediaPartIdentity };
import type { FeedItem, Locale, SourceRecord } from './types.js';

export const mediumPartition = {
  article: 'newsletter',
  video: 'video',
  audio: 'podcast',
  paper: 'paper',
  document: 'paper',
} as const;

// Only treat a short clip as a pre-roll when there is independent evidence
// that the feature is much longer. Genuine short videos still get checkpoints.
export const MAX_PREROLL_SEC = 90;
export const MIN_FEATURE_SEC = 120;

export function isPrerollDuration(observed: number, expected: number) {
  return expected >= MIN_FEATURE_SEC && observed < expected / 2 && observed <= MAX_PREROLL_SEC;
}

export function isPaper(item: FeedItem) {
  return item.partition === 'paper' || item.medium === 'document' || item.medium === 'paper';
}

export function isGitHubRelease(item: FeedItem) {
  return (
    item.platform === 'github' &&
    item.partition === 'newsletter' &&
    (item.metrics.kind === 'releases' || item.metrics.kind === 'ReleaseEvent')
  );
}

export function skipGreeting(text: string) {
  return text.trim().replace(
    /^(?:(?:hi|hello|hey|howdy|greetings|welcome|hola|你好|您好)(?:[!！。?？]+|\.+(?=\s|$))\s*)+/i,
    ''
  );
}

const terms = [
  'Artificial Analysis',
  'Claude Code',
  'Claude AI',
  'Google DeepMind',
  'Arch Linux',
  'Visual Studio Code',
  ...`Claude Anthropic OpenAI DeepMind Gemini DeepSeek ChatGPT GPT Opus Sonnet Haiku
      Rust eBPF Linux GitHub YouTube Bilibili Spotify arXiv OSDI NSDI SOSP USENIX SIGCOMM
      NeurIPS ICML GPU CPU LLM AI API GPUs CPUs LLMs APIs SQLite Electron Wayland Hyprland
      NVIDIA Meta Google Apple Microsoft Kubernetes Docker PyTorch CUDA MCP TypeScript JavaScript
      Python Node.js PostgreSQL Redis TensorFlow AWS macOS Android iOS AMD Intel OpenSSL Codex
      Qwen Llama RAG BERT JSON SQL HTTP HTTPS TCP DNS`.split(/\s+/),
]
  .sort((a, b) => b.length - a.length)
  .map((s) => s.replaceAll('.', '\\.'));
export const protectedTerm = new RegExp(
  '\\b(?:(?:' +
    terms.join('|') +
    ')(?:[- ]?v?\\d+(?:\\.\\d+)*[a-z]*)?|v\\d+(?:\\.\\d+)*|\\d+(?:\\.\\d+)+|Q\\d{4,})\\b',
  'gi'
);

export function needsChineseTranslation(text: string): boolean {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const prose = han ? text.replace(protectedTerm, ' ').replace(/\b[A-Z]{2,}s?\b/g, ' ') : text;
  const latin = prose.match(/[A-Za-z]{2,}/g)?.length ?? 0;
  return latin >= 2 && han < 4 && (han < 2 || han / (han + latin) < 0.25);
}

export function takeawayBody(text: string) {
  return text.replace(/^(?:看点|Why it matters)\s*[·—:：]\s*/i, '').trim();
}

export function takeawaySentence(text: string, locale: Locale) {
  const body = text.trim().replace(/[.。!?！？]+$/, '').trimEnd();
  if (!body) return '';
  return body + (locale === 'zh-CN' && /\p{Script=Han}/u.test(body) ? '。' : '.');
}

export function sourceDisplayLabels(sources: SourceRecord[]) {
  const titles = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const source of sources) titles.set(source.title, (titles.get(source.title) ?? 0) + 1);
  for (const source of sources) {
    let name = source.title;
    if (titles.get(name)! > 1) {
      const url = source.feedUrl || source.siteUrl;
      const host = URL.canParse(url) ? new URL(url).hostname : source.platform;
      name += ' · ' + host;
    }
    labels.set(source.id, name);
  }
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const name of labels.values()) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  for (const [id, name] of labels) {
    if (duplicates.has(name)) labels.set(id, name + ' · ' + id.slice(-8));
  }
  return labels;
}

export function sourceName(title: string, locale: Locale) {
  if (locale !== 'zh-CN') return title;
  const names: Record<string, string> = {
    releases: '版本发布',
    commits: '提交记录',
    activity: '公开动态',
    organization: '组织动态',
  };
  return title.replace(
    / · (releases|commits|activity|organization)(?= · |$)/,
    (_, mode: string) => ' · ' + names[mode]
  );
}

export function briefingRange(at: Date, period: 'daily' | 'weekly') {
  const day = (date: Date) =>
    [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'),
    ].join('-');
  if (period === 'daily') return day(at);
  const start = new Date(at);
  start.setDate(start.getDate() - 6);
  return day(start) + ' – ' + day(at);
}

export function videoIdentity(rawUrl: string) {
  if (!URL.canParse(rawUrl)) return rawUrl;
  const { hostname, pathname, searchParams } = new URL(rawUrl);
  if (hostname === 'youtu.be') return 'youtube:' + pathname.split('/')[1];
  if (/(^|\.)youtube\.com$/.test(hostname)) {
    const id = searchParams.get('v') ?? pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1];
    if (id) return 'youtube:' + id;
  }
  if (/(^|\.)bilibili\.com$/.test(hostname)) {
    const id = pathname.match(/\/video\/(BV[a-zA-Z0-9]+|av\d+)(?:\/|$)/i)?.[1];
    if (id) {
      const part = mediaPartIdentity(rawUrl);
      return 'bilibili:' + id + (part ? ':' + part : '');
    }
  }
  return rawUrl;
}
