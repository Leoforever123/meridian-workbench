import type { FeedItem, Locale } from './types.js';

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
