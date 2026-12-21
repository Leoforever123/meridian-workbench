import type { SourceRecord } from '../../shared/types.js';
import type { UpsertItemInput, UpsertSourceInput } from '../database.js';
import { safeFetchText, type SafeFetchOptions } from '../ssrf-fetcher.js';
import { parseUniversalFeed } from './universal-feed.js';

export type GitHubMode = 'releases' | 'commits' | 'activity' | 'organization';
export function githubSource(input: string, mode?: GitHubMode): UpsertSourceInput {
  const raw = input
    .trim()
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\/$/, '')
    .replace(/^@/, '');
  const match =
    /^([a-z0-9][a-z0-9-]{0,38})(?:\/([\w.-]+)(?:\/(releases|commits)(?:\/([\w.-]+))?(?:\.atom)?)?)?$/i.exec(
      raw
    );
  if (!match || ['.', '..'].includes(match[2])) throw new Error('Expected @owner or owner/repository');
  const [, owner, repo, route, branch] = match;
  const kind = mode ?? (repo ? (route === 'commits' ? 'commits' : 'releases') : 'activity');
  if (Boolean(repo) !== ['releases', 'commits'].includes(kind))
    throw new Error('GitHub mode does not match input');
  const name = repo ? `${owner}/${repo}` : owner;
  const siteUrl = `https://github.com/${name}`;
  const ref = branch?.replace(/\.atom$/, '');
  const feedUrl = repo
    ? `${siteUrl}/${kind}${ref ? '/' + ref : ''}.atom`
    : `https://api.github.com/${kind === 'organization' ? 'orgs' : 'users'}/${owner}/events${kind === 'activity' ? '/public' : ''}`;
  return {
    kind: 'newsletter',
    platform: 'github',
    connectorId: 'github',
    title: `${name} · ${kind}`,
    canonicalHandle: `github:${name.toLowerCase()}:${kind}${ref ? ':' + ref : ''}`,
    siteUrl,
    feedUrl,
    config: { kind, name },
  };
}

export function parseGitHubFeed(raw: string, source: SourceRecord): UpsertItemInput[] {
  const kind = String(source.config?.kind ?? 'releases');
  const repository = String(source.config?.name ?? source.title);
  if (raw.trimStart().startsWith('<')) {
    return parseUniversalFeed(raw, source).items.map((item) => ({
      ...item,
      medium: 'article',
      partition: 'newsletter',
      canonicalExternalId: `github:${item.url}`,
      tags: ['GitHub', kind, repository],
      metrics: { repository, kind },
    }));
  }
  const entries = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error('Invalid GitHub response');
  return entries.slice(0, 100).map((e) => {
    const name = e.repo?.name ?? repository;
    const detail = e.payload?.release ?? e.payload?.pull_request ?? e.payload?.issue ?? e;
    const url = detail.html_url ?? `https://github.com/${name}`;
    const event = e.type ?? kind;
    const summary = String(detail.body ?? detail.commit?.message ?? e.payload?.ref ?? '').trim();
    return {
      sourceId: source.id,
      platform: 'github',
      partition: 'newsletter',
      medium: 'article',
      canonicalExternalId: `github:${detail.html_url ?? e.id ?? e.sha}`,
      title:
        detail.title ??
        detail.name ??
        detail.tag_name ??
        (summary.split('\n')[0] || `${event} · ${name}`),
      url,
      author: e.actor?.login ?? e.author?.login ?? repository,
      publishedAt: detail.published_at ?? e.created_at ?? e.commit?.author?.date ?? '',
      summaryText: summary.slice(0, 500),
      contentMd: summary,
      tags: ['GitHub', event, name],
      metrics: { repository: name, kind: event },
    };
  });
}

export async function fetchGitHub(source: SourceRecord, opts: SafeFetchOptions) {
  try {
    return parseGitHubFeed((await safeFetchText(source.feedUrl!, opts)).text, source);
  } catch (error) {
    if (/HTTP (403|429)|rate limit/i.test(String(error)))
      throw new Error('GitHub rate limit reached. Retry after the public API quota resets.');
    throw error;
  }
}
