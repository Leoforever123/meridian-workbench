import path from 'node:path';
import { z } from 'zod';
import { LocaleSchema, MediumSchema, type SourceRecord } from '../../shared/types.js';
import { id, ids, highlightQuery, hubInput, streamQuery } from '../../shared/workbench.js';
import type { MeridianDatabase, UpsertItemInput } from '../database.js';
import { connectors, previewSource, fetchSource } from './registry.js';
import { previewOpml } from './universal-feed.js';
import { syncSingleSource } from './seeds.js';
import { deleteHub, getHub, hubMessages, listHubs, reorderHubs, saveHub } from './hubs.js';
import { markGroupRead, queryStream } from './streams.js';
import { listVenues } from './venues.js';
import {
  compareItems,
  generateBriefing,
  getBriefing,
  highlights,
  listBriefings,
  runDomainAction,
  selectItems,
  type Upgrade,
} from './synthesis.js';
import { itemTakeaway } from './takeaways.js';
import { downloadAndExtractPaperPdf } from './pdf-grounding.js';
import * as plugins from './plugins.js';

const empty = z.object({}).strict();
const hub = z.object({ hubId: id }).strict();
const source = z
  .object({
    urlOrHandle: z.string().trim().min(1).max(2048),
    title: id.optional(),
    githubMode: z.enum(['releases', 'commits', 'activity', 'organization']).optional(),
  })
  .strict();
const selection = z
  .object({ itemIds: z.array(id).min(1).max(50), locale: LocaleSchema.optional() })
  .strict();
const byId = z.object({ id }).strict();
const manifest = z
  .object({ manifest: z.union([z.string().max(1000000), z.record(z.unknown())]) })
  .strict();

function action<S extends z.ZodTypeAny, T>(
  schema: S,
  fn: (db: MeridianDatabase, p: z.output<S>, upgrade?: Upgrade) => T
) {
  return {
    schema,
    run: (db: MeridianDatabase, raw: unknown, upgrade?: Upgrade) =>
      fn(db, schema.parse(raw), upgrade),
  };
}

export const actions = {
  listConnectors: action(empty, () => Object.keys(connectors)),
  previewSource: action(source, async (_, p) => {
    // Website discovery has already parsed the feed. Only platform handles need a sample fetch.
    let entries: UpsertItemInput[] | undefined;
    const input = await previewSource(p, {}, (items) => {
      entries = items;
    });
    const temporary: SourceRecord = {
      id: 'preview',
      feedUrl: null,
      avatarUrl: null,
      meta: {},
      createdAt: '',
      lastSyncedAt: null,
      lastError: null,
      subscribed: false,
      enabled: false,
      ...input,
    };
    const samples: UpsertItemInput[] =
      entries ?? (await fetchSource(temporary, { timeoutMs: 8000 }).catch(() => []));
    const documents = !!samples.length && samples.every((item) => item.medium === 'document');
    return { ...input, documents, sampleItems: samples.slice(0, 3).map(({ title }) => title) };
  }),
  subscribeSource: action(
    source.extend({
      medium: MediumSchema.optional(),
      hubIds: ids.optional(),
      muteFromAll: z.boolean().optional(),
    }),
    async (db, p) => {
      const stored =
        !p.githubMode &&
        db.listSources(true).find((s) => s.feedUrl === p.urlOrHandle && !s.subscribed);
      const input = stored ? { ...stored, title: p.title || stored.title } : await previewSource(p);
      const old = input.feedUrl
        ? db.listSources(true).find((s) => s.feedUrl === input.feedUrl)
        : undefined;
      const record = db.transaction(() => {
        const { record } = db.upsertSource({
          ...input,
          ...(p.medium ? { config: { ...old?.config, ...input.config, medium: p.medium } } : {}),
          muteFromAll: p.muteFromAll ?? input.muteFromAll,
          platform: old?.platform ?? input.platform,
          canonicalHandle: old?.canonicalHandle ?? input.canonicalHandle,
          subscribed: true,
          enabled: true,
        });
        for (const hubId of p.hubIds ?? []) {
          db.db
            .prepare('INSERT OR IGNORE INTO hub_sources(hub_id,source_id) VALUES(?,?)')
            .run(hubId, record.id);
        }
        return record;
      });
      const syncRes = await syncSingleSource(db, record);
      return {
        source: db.listSources().find((s) => s.id === record.id)!,
        syncRes,
        unreadCounts: db.getUnreadCounts(),
      };
    }
  ),
  previewOpml: action(z.object({ content: z.string().max(5000000) }).strict(), (_, p) =>
    previewOpml(p.content)
  ),
  setSourceMuted: action(z.object({ sourceId: id, muteFromAll: z.boolean() }).strict(), (db, p) => {
    if (
      !db.db
        .prepare('UPDATE sources SET mute_from_all=? WHERE id=?')
        .run(Number(p.muteFromAll), p.sourceId).changes
    )
      throw new Error('Unknown source');
    return db.getUnreadCounts();
  }),
  listHubs: action(empty, listHubs),
  getHub: action(hub, (db, p) => getHub(db, p.hubId)),
  createHub: action(hubInput, (db, p) => saveHub(db, p)),
  updateHub: action(hubInput.partial().extend({ hubId: id }), (db, { hubId, ...patch }) =>
    saveHub(db, patch, hubId)
  ),
  setHubSources: action(
    hub.extend({ sourceIds: ids, bridgeSourceIds: ids.optional() }),
    (db, { hubId, ...patch }) => saveHub(db, patch, hubId)
  ),
  deleteHub: action(hub, (db, p) => deleteHub(db, p.hubId)),
  reorderHubs: action(z.object({ hubIds: ids }).strict(), (db, p) => reorderHubs(db, p.hubIds)),
  listBridgeSources: action(
    empty,
    (db) =>
      db.db
        .prepare(
          'SELECT id,platform,thread_name AS threadName FROM bridge_sources ORDER BY thread_name'
        )
        .all() as Array<{ id: string; platform: string; threadName: string }>
  ),
  listHubMessages: action(hub, (db, p) => hubMessages(db, p.hubId)),
  listVenues: action(empty, listVenues),
  queryStream: action(streamQuery, (db, p) => queryStream(db, p)),
  markGroupRead: action(
    z.object({ query: streamQuery, groupKey: z.string().max(4096) }).strict(),
    (db, p) => markGroupRead(db, p.query, p.groupKey)
  ),
  getHighlights: action(highlightQuery, (db, p) => highlights(db, p)),
  refreshHighlights: action(highlightQuery, (db, p, upgrade) => highlights(db, p, upgrade)),
  getItemTakeaways: action(selection, (db, p) => {
    const locale = p.locale ?? db.locale;
    return selectItems(db, p.itemIds, 'card').map((item) => ({
      itemId: item.id,
      takeaway: itemTakeaway(db, item, locale),
    }));
  }),
  compareItems: action(selection, (db, p, upgrade) =>
    compareItems(db, p.itemIds, p.locale ?? db.locale, upgrade)
  ),
  generateBriefing: action(
    hub.extend({ period: z.enum(['daily', 'weekly']), locale: LocaleSchema.optional() }),
    (db, p, upgrade) => generateBriefing(db, p.hubId, p.period, p.locale ?? db.locale, upgrade)
  ),
  listBriefings: action(hub, (db, p) => listBriefings(db, p.hubId)),
  getBriefing: action(byId, (db, p) => getBriefing(db, p.id)),
  deleteBriefing: action(byId, (db, p) =>
    Boolean(db.db.prepare('DELETE FROM briefings WHERE id=?').run(p.id).changes)
  ),
  runDomainAction: action(selection.extend({ action: id }), (db, p, upgrade) =>
    runDomainAction(db, p.action, p.itemIds, p.locale ?? db.locale, upgrade)
  ),
  extractPaperBatch: action(selection, async (db, p) => {
    const results: Array<{ itemId: string; pagesCount: number; error?: string }> = [];
    for (const itemId of new Set<string>(p.itemIds)) {
      try {
        if (db.dataDir === ':memory:') throw new Error('PDF extraction requires disk storage');
        const item = db.getItemById(itemId);
        const url = item?.pdfUrl || (item?.url.endsWith('.pdf') ? item.url : null);
        if (!url) throw new Error('No PDF URL');
        const result = await downloadAndExtractPaperPdf(url, path.join(db.dataDir, 'pdfs'));
        db.savePaperExtraction(itemId, result.localPdfPath, result.pages);
        results.push({ itemId, pagesCount: result.pages.length });
      } catch (error) {
        results.push({ itemId, pagesCount: 0, error: String(error) });
      }
    }
    return results;
  }),
  previewPlugin: action(manifest, (_, p) => plugins.previewPlugin(p.manifest)),
  installPlugin: action(manifest, (db, p) => plugins.installPlugin(db, p.manifest)),
  listPlugins: action(empty, plugins.listPlugins),
  setPluginEnabled: action(z.object({ id, enabled: z.boolean() }).strict(), (db, p) =>
    plugins.setPluginEnabled(db, p.id, p.enabled)
  ),
  removePlugin: action(byId, (db, p) => plugins.removePlugin(db, p.id)),
  exportInterestPack: action(z.union([hub, z.object({ pluginId: id }).strict()]), (db, p) =>
    plugins.exportInterestPack(db, p)
  ),
  importTheme: action(manifest, (db, p) => plugins.importTheme(db, p.manifest)),
  listThemes: action(empty, plugins.listThemes),
};

type ActionMap = typeof actions;
export type LedgerApi = {
  [K in keyof ActionMap]: (
    ...args: {} extends z.input<ActionMap[K]['schema']>
      ? []
      : [payload: z.input<ActionMap[K]['schema']>]
  ) => Promise<Awaited<ReturnType<ActionMap[K]['run']>>>;
};
