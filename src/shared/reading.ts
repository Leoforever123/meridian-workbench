import type { FeedItem, Locale, SourceRecord } from './types.js';

export const mediumPartition = {
  article: 'newsletter',
  video: 'video',
  audio: 'podcast',
  paper: 'paper',
  document: 'paper',
} as const;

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
