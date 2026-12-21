import { z } from 'zod';
import { buildSafeFts5Query, CARD_COLUMNS, type MeridianDatabase } from '../database.js';
import type { StreamPage, StreamQuery } from '../../shared/workbench.js';
import { itemTakeaway } from './takeaways.js';

export function midnight(now: Date, offset = 0) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).toISOString();
}

function streamPlan(ledger: MeridianDatabase, query: StreamQuery, now: Date, since?: string) {
  const { scope } = query;
  const groupBy = query.groupBy ?? ledger.getWorkbenchSettings().groupBy;
  const all = scope.kind === 'all' || scope.kind === 'today';
  const saved = scope.kind === 'starred';
  const where = saved ? ['i.is_starred=1'] : ["i.partition!='discovery'"];
  const params: string[] = [];
  let membership = '';
  if (all) membership = 'AND a.mute_from_all=0';
  if (scope.kind === 'hub') {
    membership = 'AND a.source_id IN (SELECT source_id FROM hub_sources WHERE hub_id=?)';
    params.push(scope.hubId);
  }
  if (scope.kind === 'source') {
    membership = 'AND a.source_id=?';
    params.push(scope.sourceId);
  }
  if (!saved)
    where.push(
      scope.kind === 'hub' || scope.kind === 'source'
        ? 's.id IS NOT NULL'
        : '(s.id IS NOT NULL OR i.source_id IS NULL)'
    );
  if (scope.kind === 'medium') {
    where.push(scope.medium === 'paper' ? "i.medium IN (?, 'document')" : 'i.medium=?');
    params.push(scope.medium);
  }
  if (scope.kind === 'venue') {
    where.push('i.venue=? COLLATE NOCASE');
    params.push(scope.venue);
  }
  if (scope.kind === 'today' || since) {
    where.push('i.published_at>=? AND i.published_at<?');
    params.push(since ?? midnight(now), midnight(now, 1));
  }
  if (query.unreadOnly) where.push('i.is_read=0');
  if (query.starredOnly) where.push('i.is_starred=1');
  if (query.searchQuery?.trim()) {
    const fts = buildSafeFts5Query(query.searchQuery);
    where.push(fts ? 'i.rowid IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)' : '0');
    if (fts) params.push(fts);
  }
  const group =
    groupBy === 'timeline'
      ? "'timeline'"
      : groupBy === 'source'
        ? "COALESCE(s.id,'standalone:' || i.platform)"
        : `CASE WHEN i.published_at>='${midnight(now)}' THEN 'today'
        WHEN i.published_at>='${midnight(now, -1)}' THEN 'yesterday'
        WHEN i.published_at>='${midnight(now, -((now.getDay() + 6) % 7))}' THEN 'this_week' ELSE 'earlier' END`;
  if (query.sourceGroup !== undefined && groupBy === 'source') {
    where.push(group + '=?');
    params.push(query.sourceGroup);
  }
  const from = `FROM items i LEFT JOIN sources s ON s.id=${
    saved
      ? 'i.source_id'
      : `(
    SELECT a.source_id FROM subscribed_items a WHERE a.item_id=i.id ${membership}
    ORDER BY a.source_id LIMIT 1)`
  } WHERE ${where.join(' AND ')}`;
  return { group, groupBy, from, params };
}

export function queryStream(
  ledger: MeridianDatabase,
  query: StreamQuery,
  now = new Date()
): StreamPage {
  const { group, groupBy, from, params } = streamPlan(ledger, query, now);
  const counts = ledger.db
    .prepare(
      `SELECT ${group} AS key,COUNT(*) AS total,SUM(1-i.is_read) AS unread
    ${from} GROUP BY 1`
    )
    .all(...params);
  let after = '';
  if (query.cursor) {
    const [date, id] = z
      .tuple([z.string(), z.string()])
      .parse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString()));
    after = ' AND (i.published_at,i.id)<(?,?)';
    params.push(date, id);
  }
  const limit = query.limit ?? 60;
  const rows = ledger.db
    .prepare(
      `SELECT ${CARD_COLUMNS},${group} AS group_key ${from}${after}
    ORDER BY i.published_at DESC,i.id DESC LIMIT ?`
    )
    .all(...params, limit + 1);
  const groups = new Map<string, StreamPage['groups'][number]>();
  const locale = query.locale ?? ledger.locale;
  for (const row of rows.slice(0, limit)) {
    const key = String(row.group_key);
    if (!groups.has(key)) {
      const count = counts.find((c) => c.key === key)!;
      groups.set(key, { key, total: Number(count.total), unread: Number(count.unread), items: [] });
    }
    const item = ledger.mapItemRow(row);
    item.takeaway = itemTakeaway(ledger, item, locale);
    groups.get(key)!.items.push(item);
  }
  const last = rows[limit - 1];
  const sourceLabels: Record<string, string> = {};
  if (groupBy === 'source') {
    const sources = ledger.listSources(query.scope.kind === 'starred');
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
    for (const { key } of counts) {
      const id = String(key);
      const name = labels.get(id) ?? id.replace(/^standalone:/, '');
      sourceLabels[id] = duplicates.has(name) ? name + ' · ' + id.slice(-8) : name;
    }
  }
  return {
    ...(groupBy === 'source'
      ? { sourceLabels, sourceGroups: counts.map((c) => String(c.key)) }
      : {}),
    groups: [...groups.values()],
    total: counts.reduce((s, c) => s + Number(c.total), 0),
    unread: counts.reduce((s, c) => s + Number(c.unread), 0),
    ...(query.scope.kind === 'hub'
      ? {
          messageUnread: Number(
            ledger.db
              .prepare(
                `SELECT COUNT(*) AS n FROM messages m
        JOIN hub_bridge_sources b ON b.bridge_source_id=m.bridge_source_id
        WHERE b.hub_id=? AND m.is_unread=1`
              )
              .get(query.scope.hubId)?.n ?? 0
          ),
        }
      : {}),
    nextCursor:
      rows.length > limit
        ? Buffer.from(JSON.stringify([last.published_at, last.id])).toString('base64url')
        : null,
  };
}

export function markGroupRead(
  ledger: MeridianDatabase,
  query: StreamQuery,
  key: string,
  now = new Date()
) {
  return ledger.transaction(() => {
    const { group, from, params } = streamPlan(ledger, query, now);
    const result = ledger.db
      .prepare(
        `UPDATE items SET is_read=1 WHERE is_read=0 AND id IN
      (SELECT i.id ${from} AND ${group}=?)`
      )
      .run(...params, key);
    return { changed: Number(result.changes), unreadCounts: ledger.getUnreadCounts() };
  });
}

// Rank across the full membership first, so a high-volume feed cannot crowd out a quieter channel.
export function streamEvidence(
  ledger: MeridianDatabase,
  query: StreamQuery,
  now = new Date(),
  since?: string,
  limit = 40
) {
  const { from, params } = streamPlan(ledger, query, now, since);
  const rows = ledger.db
    .prepare(
      `SELECT * FROM (SELECT ${CARD_COLUMNS},
    ROW_NUMBER() OVER(PARTITION BY COALESCE(s.id,i.author,i.platform) ORDER BY i.published_at DESC,i.id) AS rank
    ${from}) ORDER BY rank,published_at DESC,id LIMIT ?`
    )
    .all(...params, limit);
  if (!query.searchQuery?.trim()) return rows.map((r) => ledger.mapItemRow(r));

  // Fetch a bounded passage for each ranked hit. A term may occur well beyond
  // the card summary, so truncating the start of content_md would lose it.
  const snippet = ledger.db.prepare(
    `SELECT snippet(items_fts, 3, '', '', ' … ', 36) AS passage FROM items_fts
     WHERE rowid=(SELECT rowid FROM items WHERE id=?) AND items_fts MATCH ?`
  );
  const match = buildSafeFts5Query(query.searchQuery);
  return rows.map((row) => {
    const item = ledger.mapItemRow(row);
    const passage = String(snippet.get(item.id, match)?.passage ?? '');
    if (passage) item.contentMd = passage.slice(0, 1200);
    return item;
  });
}
