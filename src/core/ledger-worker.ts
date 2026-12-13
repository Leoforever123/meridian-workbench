import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import type {
  CopilotMessage,
  DiscoverySettings,
  MessagePlatform,
  PartitionId,
  WorkbenchSettings,
} from '../shared/types.js';
import { MeridianDatabase, type UpsertSourceInput } from './database.js';
import {
  askCopilotWithDsh,
  type DshProgressEvent,
  executeZeroToolDshPrompt,
  getDshRuntimeStatus,
  summarizeFeedItemWithDsh,
  triageMessageWithConsentGate,
} from './dsh-runner.js';
import {
  parseOpmlSubscriptionsWithStats,
  parseYouTubeTakeoutCsvWithStats,
  resolveSpotifyShowToPodcastRss,
} from './pipelines/connectors.js';
import { runDiscoveryRefresh } from './pipelines/discovery.js';
import { downloadAndExtractPaperPdf } from './pipelines/pdf-grounding.js';
import { ensureSeedSourcesAndSync, syncSingleSource } from './pipelines/seeds.js';

const initData = (workerData ?? {}) as {
  dataDir: string;
  dbFilename?: string;
  maintenanceIntervalMs?: number;
};
const db = new MeridianDatabase(initData.dataDir, initData.dbFilename ?? 'meridian.sqlite');

// Periodic background 30-day Copilot retention enforcement during long-running sessions
const maintenanceInterval = setInterval(
  () => {
    try {
      db.pruneOldCopilotThreads();
    } catch {
      // ignore background prune errors after close
    }
  },
  Math.max(1000, initData.maintenanceIntervalMs ?? 10 * 60_000)
);
maintenanceInterval.unref();

// Tracks all in-flight cloud IM operations so revoking `imCloudAiConsent` immediately aborts them!
const activeImCloudAborters = new Set<AbortController>();

type WorkerRequest = {
  id: number;
  method: string;
  params?: Record<string, unknown>;
};

function emitProgress(requestId: number, progress: DshProgressEvent): void {
  parentPort?.postMessage({ type: 'progress', id: requestId, progress });
}

async function syncSourcesBatched(sources: ReturnType<MeridianDatabase['listSources']>): Promise<void> {
  const batchSize = 8;
  for (let i = 0; i < sources.length; i += batchSize) {
    await Promise.allSettled(
      sources.slice(i, i + batchSize).map((s) => syncSingleSource(db, s))
    );
  }
}

async function dispatch(
  requestId: number,
  method: string,
  params: Record<string, unknown> = {}
): Promise<unknown> {
  switch (method) {
    case 'bootstrap': {
      const seedReport = await ensureSeedSourcesAndSync(db, {
        forceSync: Boolean(params.forceSync),
      });
      return {
        seedReport,
        unreadCounts: db.getUnreadCounts(),
        settings: db.getWorkbenchSettings(),
        discoverySettings: db.getDiscoverySettings(),
      };
    }

    case 'listSources':
      return db.listSources(Boolean(params.includeUnsubscribed));

    case 'addSource': {
      const input = params.source as UpsertSourceInput;
      const { record } = db.upsertSource(input);
      const syncRes = await syncSingleSource(db, record);
      return { source: record, syncRes, unreadCounts: db.getUnreadCounts() };
    }

    case 'unsubscribeSource': {
      db.unsubscribeSource(String(params.sourceId));
      return { ok: true, unreadCounts: db.getUnreadCounts() };
    }

    case 'syncAllSources': {
      const report = await ensureSeedSourcesAndSync(db, { forceSync: true });
      return { report, unreadCounts: db.getUnreadCounts() };
    }

    case 'importOpmlOrCsv': {
      const format = String(params.format);
      const content = String(params.content ?? '');
      const { sources: parsed, skipped } =
        format === 'youtube_csv'
          ? parseYouTubeTakeoutCsvWithStats(content)
          : parseOpmlSubscriptionsWithStats(content);
      let imported = 0;
      let updated = 0;
      const upsertedRecords = [];
      for (const src of parsed) {
        const res = db.upsertSource(src);
        if (res.created) imported++;
        else updated++;
        upsertedRecords.push(res.record);
      }
      if (params.skipInitialSync !== true) {
        await syncSourcesBatched(upsertedRecords);
      }
      return {
        imported,
        updated,
        skipped,
        totalParsed: parsed.length,
        unreadCounts: db.getUnreadCounts(),
      };
    }

    case 'importSessionExtractedFollowings': {
      const platform = params.platform as 'bilibili' | 'youtube' | 'spotify';
      const entries = (params.entries ?? []) as Array<Record<string, string>>;
      let imported = 0;
      let updated = 0;
      let skipped = 0;
      const ambiguous = [];
      const warnings: string[] = [];
      const toSync = [];

      if (platform === 'bilibili') {
        for (const e of entries) {
          const uid = String(e.uid ?? '').trim();
          const title = String(e.title ?? '').trim();
          if (!/^\d+$/.test(uid) || !title) {
            skipped++;
            continue;
          }
          const res = db.upsertSource({
            kind: 'video',
            platform: 'bilibili',
            canonicalHandle: `uid:${uid}`,
            title,
            feedUrl: `https://rsshub.app/bilibili/user/video/${uid}`,
            siteUrl: `https://space.bilibili.com/${uid}`,
          });
          if (res.created) imported++;
          else updated++;
          toSync.push(res.record);
        }
      } else if (platform === 'youtube') {
        for (const e of entries) {
          const channelId = String(e.channelId ?? '').trim();
          const title = String(e.title ?? '').trim();
          if (!/^UC[a-zA-Z0-9_-]{20,28}$/.test(channelId)) {
            skipped++;
            continue;
          }
          const res = db.upsertSource({
            kind: 'video',
            platform: 'youtube',
            canonicalHandle: `channel:${channelId}`,
            title: title || channelId,
            feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
            siteUrl: `https://www.youtube.com/channel/${channelId}`,
          });
          if (res.created) imported++;
          else updated++;
          toSync.push(res.record);
        }
      } else if (platform === 'spotify') {
        for (const e of entries) {
          const title = String(e.title ?? '').trim();
          const publisher = String(e.publisher ?? '').trim();
          if (!title) {
            skipped++;
            continue;
          }
          try {
            const match = await resolveSpotifyShowToPodcastRss(title, publisher);
            if (match.status === 'matched') {
              const res = db.upsertSource(match.source);
              if (res.created) imported++;
              else updated++;
              toSync.push(res.record);
            } else if (match.status === 'ambiguous') {
              ambiguous.push(match.candidate);
            } else {
              skipped++;
              warnings.push(`未找到高置信度公开 RSS（可能为 Spotify 独占节目）：${title}`);
            }
          } catch (err) {
            skipped++;
            warnings.push(`${title}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      if (params.skipInitialSync !== true) {
        await syncSourcesBatched(toSync);
      }
      return {
        platform,
        authenticated: true,
        imported,
        updated,
        skipped,
        ambiguous,
        warnings,
      };
    }

    case 'listItems':
      return db.listItems({
        partition: params.partition as PartitionId | undefined,
        venue: params.venue as string | undefined,
        unreadOnly: Boolean(params.unreadOnly),
        starredOnly: Boolean(params.starredOnly),
        includeFilteredDiscovery: Boolean(params.includeFilteredDiscovery),
        searchQuery: params.searchQuery as string | undefined,
        limit: params.limit as number | undefined,
      });

    case 'getItem':
      return db.getItemById(String(params.itemId));

    case 'markItemRead': {
      const item = db.markItemRead(String(params.itemId), params.isRead !== false);
      return { item, unreadCounts: db.getUnreadCounts() };
    }

    case 'toggleItemStar': {
      const item = db.toggleItemStar(String(params.itemId));
      return { item };
    }

    case 'summarizeItem': {
      const itemId = String(params.itemId);
      const item = db.getItemById(itemId);
      if (!item) throw new Error(`Item not found: ${itemId}`);
      const pages = db.getItemPages(itemId);
      const settings = db.getWorkbenchSettings();
      const result = await summarizeFeedItemWithDsh(item, pages, settings, (ev) =>
        emitProgress(requestId, ev)
      );
      const updated = db.saveItemDigest(itemId, result.digestMd, result.provenance);
      return { item: updated, fallbackReason: result.fallbackReason };
    }

    case 'fetchAndExtractPaperPdf': {
      const itemId = String(params.itemId);
      const item = db.getItemById(itemId);
      if (!item) throw new Error(`Paper item not found: ${itemId}`);
      const pdfUrl = item.pdfUrl || (item.url.endsWith('.pdf') ? item.url : null);
      if (!pdfUrl) {
        throw new Error('该论文记录暂无直链 PDF，可切换至「内嵌阅读原版」在会议论文页查看或下载');
      }
      const pdfCacheDir = path.join(db.dataDir, 'pdfs');
      const extracted = await downloadAndExtractPaperPdf(pdfUrl, pdfCacheDir);
      const updated = db.savePaperExtraction(itemId, extracted.localPdfPath, extracted.pages);
      return {
        item: updated,
        sha256: extracted.sha256,
        pagesCount: extracted.pages.length,
        meridianPdfUrl: `meridian-pdf://local/${extracted.sha256}.pdf`,
      };
    }

    case 'refreshDiscovery': {
      if (params.settings) {
        db.saveDiscoverySettings(params.settings as Partial<DiscoverySettings>);
      }
      const settings = db.getDiscoverySettings();
      const wbSettings = db.getWorkbenchSettings();
      const refreshedInputs = await runDiscoveryRefresh(db);
      if (refreshedInputs.length === 0) {
        const preservedItems = db.listItems({
          partition: 'discovery',
          includeFilteredDiscovery: Boolean(params.includeFilteredDiscovery),
          limit: 30,
        });
        return { items: preservedItems, settings, unreadCounts: db.getUnreadCounts() };
      }

      const refreshedExtIds = new Set(refreshedInputs.map((r) => r.canonicalExternalId));
      let items = db
        .listItems({
          partition: 'discovery',
          includeFilteredDiscovery: true,
          limit: 30,
        })
        .filter((it) => refreshedExtIds.has(it.canonicalExternalId));

      if (settings.runDshFilter && items.length > 0) {
        const batchSummary = items
          .slice(0, 10)
          .map(
            (it, idx) =>
              `[${idx}] id=${it.id} | title=${it.title} | venue=${
                it.venue ?? it.platform
              } | summary=${it.summaryText.slice(0, 180)}`
          )
          .join('\n');
        const filterRes = await executeZeroToolDshPrompt({
          instruction:
            '你是用户的自主推荐过滤器。审查下方候选技术/学术条目，剔除标题党或低信息量内容，为保留项写一句≤28字的推荐依据，为剔除项写一句剔除原因。严格输出 JSON 数组：`[{"id":"...","verdict":"kept"|"filtered_out","rationale":"..."}]`。',
          untrustedContent: batchSummary,
          settings: wbSettings,
          reasoningEffort: 'low',
          timeoutMs: 30_000,
          onProgress: (ev) => emitProgress(requestId, ev),
        });
        if (filterRes.ok) {
          const arrMatch = filterRes.text.match(/\[[\s\S]*\]/);
          if (arrMatch) {
            try {
              const verdicts = JSON.parse(arrMatch[0]) as Array<{
                id?: string;
                verdict?: 'kept' | 'filtered_out';
                rationale?: string;
              }>;
              for (const v of verdicts) {
                if (!v.id) continue;
                const found = items.find((x) => x.id === v.id);
                if (found?.discovery && (v.verdict === 'kept' || v.verdict === 'filtered_out')) {
                  const nextDisc = {
                    ...found.discovery,
                    dshVerdict: v.verdict,
                    dshRationale: v.rationale?.trim() || found.discovery.dshRationale,
                  };
                  db.db
                    .prepare('UPDATE items SET discovery_json = ? WHERE id = ?')
                    .run(JSON.stringify(nextDisc), found.id);
                }
              }
            } catch {
              // Preserve deterministic pre-filter scores intact
            }
          }
        }
      }

      items = db.listItems({
        partition: 'discovery',
        includeFilteredDiscovery: Boolean(params.includeFilteredDiscovery),
        limit: 30,
      });
      return { items, settings, unreadCounts: db.getUnreadCounts() };
    }

    case 'ingestMessage': {
      const res = db.upsertMessage(
        params.message as Parameters<MeridianDatabase['upsertMessage']>[0]
      );
      return { ...res, unreadCounts: db.getUnreadCounts() };
    }

    case 'listMessages':
      return db.listMessages(params.platform as MessagePlatform | undefined);

    case 'markMessageRead': {
      const message = db.markMessageRead(String(params.messageId));
      return { message, unreadCounts: db.getUnreadCounts() };
    }

    case 'triageMessage': {
      const msgId = String(params.messageId);
      const all = db.listMessages();
      const target = all.find((m) => m.id === msgId);
      if (!target) throw new Error(`Message not found: ${msgId}`);

      const aborter = new AbortController();
      activeImCloudAborters.add(aborter);
      try {
        const snapshotSettings = db.getWorkbenchSettings();
        const triaged = await triageMessageWithConsentGate(target, snapshotSettings, {
          signal: aborter.signal,
          isConsentStillGranted: () => db.getWorkbenchSettings().imCloudAiConsent === true,
        });
        const updated = db.saveMessageTriage(
          msgId,
          triaged.summary,
          triaged.draftReply,
          triaged.provenance
        );
        return { message: updated, unreadCounts: db.getUnreadCounts() };
      } finally {
        activeImCloudAborters.delete(aborter);
      }
    }

    case 'getCopilotThread':
      return db.getCopilotMessages(String(params.contextKind), String(params.contextId));

    case 'askCopilot': {
      const contextKind = String(params.contextKind ?? 'global');
      const contextId = String(params.contextId ?? 'global');
      const question = String(params.question ?? '').trim();
      if (!question) throw new Error('Question cannot be empty');

      const settings = db.getWorkbenchSettings();
      const item = contextKind === 'item' ? db.getItemById(contextId) : null;
      const pages = item ? db.getItemPages(item.id) : [];
      const history = db.getCopilotMessages(contextKind, contextId);

      const userMsg: CopilotMessage = {
        id: `u_${Date.now()}`,
        role: 'user',
        content: question,
        createdAt: new Date().toISOString(),
      };

      const res = await askCopilotWithDsh({
        question,
        item,
        pages,
        history,
        settings,
        onProgress: (ev) => emitProgress(requestId, ev),
      });

      const assistantMsg: CopilotMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: res.answer,
        provenance: res.provenance,
        modelId: res.provenance === 'dsh_live' ? settings.dshModel : 'local-extractive',
        createdAt: new Date().toISOString(),
      };

      const thread = db.appendCopilotMessages(contextKind, contextId, settings.dshModel, [
        userMsg,
        assistantMsg,
      ]);
      return { thread, provenance: res.provenance, fallbackReason: res.fallbackReason };
    }

    case 'purgeCopilotHistory':
      db.purgeCopilotHistory();
      return { ok: true };

    case 'getUnreadCounts':
      return db.getUnreadCounts();

    case 'getSettings':
      return {
        workbench: db.getWorkbenchSettings(),
        discovery: db.getDiscoverySettings(),
      };

    case 'saveWorkbenchSettings': {
      const patch = (params.settings ?? {}) as Partial<WorkbenchSettings>;
      const saved = db.saveWorkbenchSettings(patch);
      // Immediately cancel any in-flight cloud IM operations when consent is turned off!
      if (!saved.imCloudAiConsent) {
        for (const aborter of activeImCloudAborters) {
          aborter.abort();
        }
        activeImCloudAborters.clear();
      }
      return saved;
    }

    case 'saveDiscoverySettings':
      return db.saveDiscoverySettings(params.settings as Partial<DiscoverySettings>);

    case 'getDshStatus':
      return getDshRuntimeStatus(db.getWorkbenchSettings());

    case 'shutdown':
      clearInterval(maintenanceInterval);
      for (const aborter of activeImCloudAborters) {
        aborter.abort();
      }
      activeImCloudAborters.clear();
      db.close();
      return { closed: true };

    default:
      throw new Error(`Unknown ledger-worker method: ${method}`);
  }
}

parentPort?.on('message', async (req: WorkerRequest) => {
  try {
    const result = await dispatch(req.id, req.method, req.params);
    parentPort?.postMessage({ id: req.id, ok: true, result });
  } catch (err) {
    parentPort?.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
