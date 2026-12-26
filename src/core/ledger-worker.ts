import { feedFailure, modelOverride, type SyncFailure } from '../shared/types.js';
import { buildBilibiliFeedUrl } from './pipelines/bilibili.js';
import { mobileBridge } from './mobile-bridge.js';
import { actions } from './pipelines/actions.js';
import { type Upgrade, answerQuestion } from './pipelines/synthesis.js';
import { questionInput } from '../shared/workbench.js';
import { previewOpml } from './pipelines/universal-feed.js';
import { hydrateCover } from './pipelines/translate.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import type {
  CopilotMessage,
  DiscoverySettings,
  FeedItem,
  PartitionId,
  WorkbenchSettings,
} from '../shared/types.js';
import {
  resolveActiveVisualGateOutDir,
  verifyCanonicalDisposableVisualGateDir,
} from '../shared/visual-gate-policy.js';
import {
  MeridianDatabase,
  type UpsertItemInput,
  type UpsertSourceInput,
} from './database.js';
import { type DshProgressEvent } from './dsh-runner.js';
import { aiHarness } from './ai/registry.js';
import { dshProvider } from './ai/providers/dsh.js';
import { askCopilot, summarizeFeedItem, userTaskExecutor } from './ai/tasks.js';
import { parseMarkdownBlocks, translateItemFullText } from './pipelines/full-translate.js';
import {
  parseYouTubeHandleCandidate,
  parseYouTubeTakeoutCsvWithStats,
  resolveSpotifyShowToPodcastRss,
  resolveYouTubeHandleToSource,
} from './pipelines/connectors.js';
import { runDiscoveryRefresh } from './pipelines/discovery.js';
import { fetchItemFullWebpage } from './pipelines/full-webpage.js';
import { downloadAndExtractPaperPdf } from './pipelines/pdf-grounding.js';
import {
  confirmSpotifyCandidate,
  ensureLocalSeeds,
  refreshSources,
  linkSourceToHubs,
  ensureSeedSourcesAndSync,
  syncSingleSource,
} from './pipelines/seeds.js';

const initData = (workerData ?? {}) as {
  dataDir: string;
  dbFilename?: string;
  durableUserDataDir?: string;
  maintenanceIntervalMs?: number;
};

const effectiveDbFilename = initData.dbFilename ?? 'meridian.sqlite';
const isMemoryLedger = effectiveDbFilename === ':memory:';

// Enforce canonical visual-gate ledger isolation UNCONDITIONALLY BEFORE opening SQLite for every file-backed worker
// (`effectiveDbFilename !== ':memory:'`) whenever visual-gate mode is active!
// Preserve the exact untrimmed `durableUserDataDir` path (using `.trim()` only to detect blank metadata).
let effectiveDataDir = initData.dataDir;
if (
  resolveActiveVisualGateOutDir(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR) !== null &&
  !isMemoryLedger
) {
  const rawDurableUserData = initData.durableUserDataDir;
  if (typeof rawDurableUserData !== 'string' || rawDurableUserData.trim().length === 0) {
    throw new Error(
      'Refusing to open file-backed ledger database in visual-gate mode without durableUserDataDir isolation metadata'
    );
  }
  const rawDurableTrimSlash = rawDurableUserData.replace(/\/+$/, '') || '/';
  const preOpenVerify = verifyCanonicalDisposableVisualGateDir({
    candidateDir: initData.dataDir,
    durableRoots: [rawDurableTrimSlash],
    dbFilename: effectiveDbFilename,
  });
  if (!preOpenVerify.ok || !preOpenVerify.canonicalDir) {
    throw new Error(
      `Refusing to open ledger database in visual-gate mode: ${preOpenVerify.reason ?? 'non-disposable directory'}`
    );
  }
  effectiveDataDir = preOpenVerify.canonicalDir;
}

const db = new MeridianDatabase(effectiveDataDir, effectiveDbFilename);

// Periodic background 30-day Copilot retention enforcement during long-running sessions
const bridge = mobileBridge(db);
const bridgeSettings = db.getWorkbenchSettings();
if (!isMemoryLedger && bridgeSettings.mobileBridgeEnabled)
  void bridge.start(bridgeSettings.mobileBridgePort).catch(() => {}); // A stopped port is visible in Settings.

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

// Tracks in-flight Copilot operations + purge generation so `purgeCopilotHistory` cancels & prevents recreation!
const activeCopilotAborters = new Set<AbortController>();
let copilotPurgeGeneration = 0;

type WorkerRequest = {
  id: number;
  method: string;
  params?: Record<string, unknown>;
};

function emitProgress(requestId: number, progress: DshProgressEvent): void {
  parentPort?.postMessage({ type: 'progress', id: requestId, progress });
}

async function syncSourcesBatched(
  sources: ReturnType<MeridianDatabase['listSources']>
): Promise<{
  syncedOk: number;
  syncFailed: number;
  syncErrors: string[];
  failedSourceIds: string[];
  succeededSourceIds: string[];
  failures: SyncFailure[];
}> {
  let syncedOk = 0;
  let syncFailed = 0;
  const syncErrors: string[] = [];
  const failedSourceIds: string[] = [];
  const failures: SyncFailure[] = [];
  const succeededSourceIds: string[] = [];
  const settled = await refreshSources(db, sources);
  for (const [i, res] of settled.entries()) {
    const src = sources[i];
    const error = res.status === 'fulfilled' ? res.value.error : String(res.reason);
    if (error) {
      syncFailed++;
      const failure = feedFailure(src, error);
      failures.push(failure);
      syncErrors.push(failure.raw);
      failedSourceIds.push(src.id);
    } else {
      syncedOk++;
      succeededSourceIds.push(src.id);
    }
  }
  return { syncedOk, syncFailed, syncErrors, failedSourceIds, succeededSourceIds, failures };
}

const runUserTask = userTaskExecutor(aiHarness);
const activeAi = new Map<AbortController, Promise<unknown>>();
// Drain the entire request. A source sync still reads the ledger after its pages finish.
const activeRequests = new Set<Promise<unknown>>();

async function trackAi<T>(work: (signal: AbortSignal) => Promise<T>, upstream?: AbortSignal) {
  if (db.isShuttingDown) throw new Error('Ledger worker is shutting down');
  const controller = new AbortController();
  const signal = upstream ? AbortSignal.any([controller.signal, upstream]) : controller.signal;
  const completion = work(signal);
  activeAi.set(controller, completion);
  try {
    const result = await completion;
    // Do not persist a fallback digest or start another batch during teardown.
    controller.signal.throwIfAborted();
    return result;
  } finally {
    activeAi.delete(controller);
  }
}

const execute: typeof runUserTask = (request) =>
  trackAi((signal) => runUserTask({ ...request, signal }), request.signal);

async function shutdown() {
  db.beginShutdown();
  clearInterval(maintenanceInterval);
  await bridge.stop();
  aiHarness.abortStatusChecks();
  for (const aborter of activeCopilotAborters) aborter.abort();
  for (const controller of activeAi.keys()) controller.abort();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...activeAi.values(), ...activeRequests]),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000); }),
    ]);
  } finally {
    clearTimeout(timer);
    db.close();
  }
  return { closed: true };
}

function upgradeFor(requestId: number): Upgrade | undefined {
  // Screenshot runs must never spend the user's agent quota on fixture highlights.
  if (resolveActiveVisualGateOutDir(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR)) return undefined;
  return async (instruction, untrustedContent, signal) => {
    const result = await execute({
      taskKind: 'synthesis', instruction, untrustedContent, signal,
      settings: db.getWorkbenchSettings(), timeoutMs: 30000,
      onProgress: (ev) => emitProgress(requestId, { ...ev, scope: 'copilot' }),
    });
    return result.ok ? result : null;
  };
}

async function dispatch(
  requestId: number,
  method: string,
  params: Record<string, unknown> = {}
): Promise<unknown> {
  if (db.isShuttingDown) throw new Error('Ledger worker is shutting down');
  if (Object.hasOwn(actions, method)) {
    return actions[method as keyof typeof actions].run(db, params, upgradeFor(requestId));
  }
  switch (method) {
    case 'bootstrap': {
      const seedReport = {
        seededSources: ensureLocalSeeds(db),
        syncedSources: 0,
        totalItems: db.countVisibleLedgerItems(),
        upsertedItems: 0,
        errors: [],
      };
      return {
        seedReport,
        unreadCounts: db.getUnreadCounts(),
        settings: db.getWorkbenchSettings(),
        discoverySettings: db.getDiscoverySettings(),
      };
    }

    case 'listSources':
      return db.listSources(Boolean(params.includeUnsubscribed));

    case 'confirmSpotifyCandidate':
      return confirmSpotifyCandidate(
        db,
        params.source as UpsertSourceInput,
        {},
        params.hubIds as string[]
      );

    case 'addSource': {
      let input = params.source as UpsertSourceInput;
      if (typeof params.youtubeHandleToResolve === 'string' && params.youtubeHandleToResolve) {
        input = await resolveYouTubeHandleToSource(
          params.youtubeHandleToResolve,
          typeof params.customTitle === 'string' ? params.customTitle : undefined
        );
      } else if (
        input.siteUrl &&
        parseYouTubeHandleCandidate(input.siteUrl) &&
        !input.canonicalHandle.startsWith('channel:UC')
      ) {
        input = await resolveYouTubeHandleToSource(input.siteUrl, input.title);
      }
      const { record } = db.upsertSource({ ...input, subscribed: true, enabled: true });
      const syncRes = await syncSingleSource(db, record);
      if (db.isShuttingDown) return null;
      return { source: record, syncRes, unreadCounts: db.getUnreadCounts() };
    }

    case 'unsubscribeSource': {
      db.unsubscribeSource(String(params.sourceId));
      return { ok: true, unreadCounts: db.getUnreadCounts() };
    }

    case 'syncAllSources': {
      const report = await ensureSeedSourcesAndSync(db, { forceSync: true });
      if (db.isShuttingDown) return null;
      return { report, unreadCounts: db.getUnreadCounts() };
    }

    case 'syncSources': {
      const ids = Array.isArray(params.sourceIds)
        ? params.sourceIds.map((x) => String(x)).filter(Boolean)
        : [];
      const wanted = new Set(ids);
      const matching = db.listSources(false).filter((s) => wanted.has(s.id));
      const batchRes = await syncSourcesBatched(matching);
      if (db.isShuttingDown) return null;
      return {
        ...batchRes,
        unreadCounts: db.getUnreadCounts(),
      };
    }

    case 'importOpmlOrCsv': {
      const format = String(params.format);
      const content = String(params.content ?? '');
      const { sources: parsed, skipped } =
        format === 'youtube_csv'
          ? parseYouTubeTakeoutCsvWithStats(content)
          : previewOpml(content);
      if (parsed.length === 0) {
        throw new Error(
          `未解析到任何有效订阅源（共跳过 ${skipped} 项无效输入），请核对 OPML XML 或 YouTube Takeout CSV 格式`
        );
      }
      let imported = 0;
      let updated = 0;
      const upsertedRecords = [];
      for (const src of parsed) {
        const res = db.upsertSource(src);
        if (res.created || res.reactivated) imported++;
        else updated++;
        upsertedRecords.push(res.record);
      }
      let syncedOk = 0;
      let syncFailed = 0;
      let syncErrors: string[] = [];
      let failedSourceIds: string[] = [];
      let succeededSourceIds: string[] = [];
      let failures: SyncFailure[] = [];
      if (params.skipInitialSync !== true) {
        const batchRes = await syncSourcesBatched(upsertedRecords);
        if (db.isShuttingDown) return null;
        syncedOk = batchRes.syncedOk;
        syncFailed = batchRes.syncFailed;
        syncErrors = batchRes.syncErrors;
        failedSourceIds = batchRes.failedSourceIds;
        succeededSourceIds = batchRes.succeededSourceIds;
        failures = batchRes.failures;
      }
      return {
        imported,
        updated,
        skipped,
        totalParsed: parsed.length,
        syncedOk,
        syncFailed,
        syncErrors,
        failedSourceIds,
        succeededSourceIds,
        failures,
        unreadCounts: db.getUnreadCounts(),
      };
    }

    case 'importSessionExtractedFollowings': {
      const platform = params.platform as 'bilibili' | 'youtube' | 'spotify';
      const entries = (params.entries ?? []) as Array<Record<string, string>>;
      let imported = 0;
      let updated = 0;
      let skipped = 0;
      let failed = 0;
      const ambiguous = [];
      const warnings: string[] = [];
      const hubIds = params.hubIds as string[] | undefined;
      const toSync: ReturnType<MeridianDatabase['listSources']> = [];
      function include(input: UpsertSourceInput) {
        db.transaction(() => {
          // Selection is a snapshot. Recheck membership here in case a second
          // operation subscribed or edited this source during discovery.
          const existing =
            params.selective === true &&
            db.db
              .prepare(
                'SELECT id FROM sources WHERE subscribed=1 AND platform=? AND canonical_handle=?'
              )
              .get(input.platform, input.canonicalHandle);
          if (existing) {
            linkSourceToHubs(db, String(existing.id), hubIds);
            // Keep the current source settings if discovery raced another subscription.
            updated++;
            return;
          }
          const res = db.upsertSource(input);
          linkSourceToHubs(db, res.record.id, hubIds);
          if (res.created || res.reactivated) imported++;
          else updated++;
          toSync.push(res.record);
        });
      }
      const failedSourceIds: string[] = [];
      const succeededSourceIds: string[] = [];
      const feedErrors: string[] = [];
      const failures: SyncFailure[] = [];

      if (platform === 'bilibili') {
        for (const e of entries) {
          const uid = String(e.uid ?? '').trim();
          const title = String(e.title ?? '').trim();
          if (!/^\d+$/.test(uid) || !title) {
            skipped++;
            continue;
          }
          include({
            kind: 'video',
            platform: 'bilibili',
            canonicalHandle: `uid:${uid}`,
            title,
            feedUrl: buildBilibiliFeedUrl(uid),
            siteUrl: `https://space.bilibili.com/${uid}`,
          });
        }
      } else if (platform === 'youtube') {
        for (const e of entries) {
          const channelId = String(e.channelId ?? '').trim();
          const title = String(e.title ?? '').trim();
          if (!/^UC[a-zA-Z0-9_-]{20,28}$/.test(channelId)) {
            skipped++;
            continue;
          }
          include({
            kind: 'video',
            platform: 'youtube',
            canonicalHandle: `channel:${channelId}`,
            title: title || channelId,
            feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
            siteUrl: `https://www.youtube.com/channel/${channelId}`,
          });
        }
      } else if (platform === 'spotify') {
        for (const e of entries) {
          const title = String(e.title ?? '').trim();
          const publisher = String(e.publisher ?? '').trim();
          const showId = String(e.showId ?? '').trim() || undefined;
          if (!title) {
            skipped++;
            continue;
          }
          try {
            const match = await resolveSpotifyShowToPodcastRss(title, publisher, {
              spotifyShowId: showId,
            });
            if (match.status === 'matched') {
              include({ ...match.source, meta: { ...match.source.meta, spotifyShowId: showId } });
            } else if (match.status === 'ambiguous') {
              ambiguous.push({ ...match.candidate, hubIds });
            } else {
              skipped++;
              warnings.push(`未找到高置信度公开 RSS（可能为 Spotify 独占节目）：${title}`);
            }
          } catch (err) {
            failed++;
            warnings.push(`${title}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      if (params.skipInitialSync !== true) {
        const batchRes = await syncSourcesBatched(toSync);
        if (db.isShuttingDown) return null;
        failed += batchRes.syncErrors.length;
        failedSourceIds.push(...batchRes.failedSourceIds);
        succeededSourceIds.push(...batchRes.succeededSourceIds);
        feedErrors.push(...batchRes.syncErrors);
        failures.push(...batchRes.failures);
        warnings.push(...feedErrors);
      }
      return {
        platform,
        authenticated: true,
        imported,
        updated,
        skipped,
        failed,
        failedSourceIds,
        succeededSourceIds,
        feedErrors,
        failures,
        ambiguous,
        warnings,
        unreadCounts: db.getUnreadCounts(),
      };
    }

    case 'listItems': {
      const { autoTranslateCover = true, locale = 'zh-CN' } = db.getWorkbenchSettings();
      return db
        .listItems({
          partition: params.partition as PartitionId | undefined,
          venue: params.venue as string | undefined,
          unreadOnly: Boolean(params.unreadOnly),
          starredOnly: Boolean(params.starredOnly),
          includeFilteredDiscovery: Boolean(params.includeFilteredDiscovery),
          searchQuery: params.searchQuery as string | undefined,
          limit: params.limit as number | undefined,
        })
        .map((item) => hydrateCover(db, item, locale, autoTranslateCover));
    }

    case 'saveMediaProgress':
      return db.saveMediaProgress(params as unknown as import('../shared/types.js').MediaProgressInput);

    case 'getMediaProgress':
      return db.getMediaProgress(params.itemId as string, params.partId as string | undefined);

    case 'getItem': {
      const item = db.getItemById(String(params.itemId));
      const { locale = 'zh-CN', autoTranslateCover = true } = db.getWorkbenchSettings();
      return item && hydrateCover(db, item, locale, autoTranslateCover);
    }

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
      const nonBlankPages = pages.filter((p) => p.text.trim().length > 0);
      const effectiveStatus =
        item.fulltextStatus === 'pdf_extracted' && nonBlankPages.length > 0
          ? 'pdf_extracted'
          : item.fulltextStatus === 'markdown_full'
            ? 'markdown_full'
            : 'abstract_only';
      const result = await summarizeFeedItem(execute, item, pages, settings, (ev) =>
        emitProgress(requestId, { ...ev, scope: 'digest', targetId: itemId })
      );
      const modelId = result.modelId;
      const updated = db.saveItemDigest(itemId, result.digestMd, result.provenance, modelId, {
        locale: settings.locale,
        fulltextStatus: effectiveStatus,
        pagesCount: effectiveStatus === 'pdf_extracted' ? pages.length : 0,
        nonBlankPagesCount: effectiveStatus === 'pdf_extracted' ? result.nonBlankPagesCount : 0,
        suppliedPagesCount:
          effectiveStatus === 'pdf_extracted' ? result.suppliedPageNumbers.length : 0,
        suppliedPageNumbers:
          effectiveStatus === 'pdf_extracted' ? result.suppliedPageNumbers : [],
        samplingMode: effectiveStatus === 'pdf_extracted' ? result.samplingMode : 'none',
        localPdfPath: effectiveStatus === 'pdf_extracted' ? item.localPdfPath : null,
        generatedAt: new Date().toISOString(),
      }, item.revision);
      if (!updated) throw new Error('Article changed during digest generation');
      return { item: updated, fallbackReason: result.fallbackReason };
    }

    case 'fetchItemFullWebpage':
      if (resolveActiveVisualGateOutDir(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR)) return null;
      return fetchItemFullWebpage(db, String(params.itemId), params.targetUrl as string | undefined);

    case 'fetchAndExtractPaperPdf': {
      if (isMemoryLedger || db.dbPath === ':memory:' || db.dataDir === ':memory:') {
        throw new Error('纯内存账本 (:memory:) 已禁用本地磁盘 PDF 缓存与全文提取');
      }
      const itemId = String(params.itemId);
      const item = db.getItemById(itemId);
      if (!item) throw new Error(`Paper item not found: ${itemId}`);
      const pdfUrl = item.pdfUrl || (/\.pdf(?:[?#]|$)/i.test(item.url) ? item.url : null);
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
        const filterRes = await execute({
          taskKind: 'discovery',
          instruction:
            '你是用户的自主推荐过滤器。审查下方候选技术/学术条目，剔除标题党或低信息量内容，为保留项写一句≤28字的推荐依据，为剔除项写一句剔除原因。严格输出 JSON 数组：`[{"id":"...","verdict":"kept"|"filtered_out","rationale":"..."}]`。',
          untrustedContent: batchSummary,
          settings: wbSettings,
          reasoningEffort: 'low',
          timeoutMs: 30_000,
          onProgress: (ev) =>
            emitProgress(requestId, { ...ev, scope: 'discovery', targetId: 'discovery' }),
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
                    provenance: filterRes.provenance, modelId: filterRes.modelId,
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

    case 'getCopilotThread':
      return db.getCopilotMessages(String(params.contextKind), String(params.contextId));

    case 'askCopilot': {
      const contextKind = String(params.contextKind ?? 'global');
      const contextId = String(params.contextId ?? 'global');
      const question = String(params.question ?? '').trim();
      if (!question) throw new Error('Question cannot be empty');

      const startPurgeGen = copilotPurgeGeneration;
      const aborter = new AbortController();
      activeCopilotAborters.add(aborter);

      try {
        const settings = db.getWorkbenchSettings();
        const query = questionInput.parse(params);
        const userMsg: CopilotMessage = {
          id: `u_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
          role: 'user',
          content: question,
          createdAt: new Date().toISOString(),
        };

        // Preserve the bounded PDF page and timed transcript context for item questions.
        const item = contextKind === 'item' ? db.getItemById(contextId) : null;
        const result = await answerQuestion(
          db,
          query,
          item ? undefined : upgradeFor(requestId),
          aborter.signal
        );
        const grounded = item
          ? await askCopilot(execute, {
              item,
              question,
              pages: db.getItemPages(item.id),
              history: db.getCopilotMessages(contextKind, contextId),
              settings: { ...settings, locale: query.locale ?? db.locale },
              signal: aborter.signal,
              onProgress: (ev) =>
                emitProgress(requestId, {
                  ...ev,
                  scope: 'copilot',
                  targetId: `${contextKind}:${contextId}`,
                }),
            })
          : undefined;
        const res = grounded ?? { answer: result.markdown, provenance: result.provenance, modelId: result.modelId };

        // Never recreate purged Copilot threads if `purgeCopilotHistory` ran while analysis was in flight!
        if (aborter.signal.aborted || copilotPurgeGeneration !== startPurgeGen) {
          return {
            thread: [],
            provenance: 'none',
            fallbackReason: '对话历史已在请求执行期间被清空',
          };
        }

        const assistantMsg: CopilotMessage = {
          id: `a_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
          role: 'assistant',
          content: res.answer,
          locale: query.locale ?? settings.locale,
          pdfPath: item?.localPdfPath,
          suppliedPages: grounded?.suppliedPages,
          citations: result.citations,
          provenance: res.provenance,
          modelId: res.modelId,
          createdAt: new Date().toISOString(),
        };

        const thread = db.appendCopilotMessages(contextKind, contextId, res.modelId ?? res.provenance, [
          userMsg,
          assistantMsg,
        ]);
        return {
          thread,
          provenance: res.provenance, modelId: res.modelId,
          citations: result.citations,
          fallbackReason: grounded?.fallbackReason,
        };
      } finally {
        activeCopilotAborters.delete(aborter);
      }
    }

    case 'purgeCopilotHistory':
      copilotPurgeGeneration += 1;
      for (const aborter of activeCopilotAborters) {
        aborter.abort();
      }
      activeCopilotAborters.clear();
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
      if ('mobileBridgeEnabled' in patch || 'mobileBridgePort' in patch) {
        const before=db.getWorkbenchSettings();
        if (patch.mobileBridgeEnabled ?? before.mobileBridgeEnabled) {
          try { await bridge.start(patch.mobileBridgePort ?? before.mobileBridgePort); }
          catch(error) {
            if (before.mobileBridgeEnabled) await bridge.start(before.mobileBridgePort).catch(()=>{});
            throw error;
          }
        } else await bridge.stop();
      }
      return db.saveWorkbenchSettings(patch);
    }

    case 'listEngines':
      return trackAi(() => aiHarness.listEngineStatuses(db.getWorkbenchSettings(), {
        forceRefresh: params.forceRefresh === true,
      }));

    case 'translateItemFullText':
      // Track the whole document, including gaps between batches and fast fallback.
      return trackAi((signal) => translateItemFullText(db, {
        itemId: String(params.itemId),
        targetLocale: params.targetLocale === 'en-US' || params.targetLocale === 'zh-CN' ? params.targetLocale : db.locale,
        force: params.force === true,
        signal,
      }, { execute: runUserTask }));

    case 'saveDiscoverySettings':
      return db.saveDiscoverySettings(params.settings as Partial<DiscoverySettings>);

    case 'getDshStatus': {
      const settings = db.getWorkbenchSettings();
      const status = await trackAi(() => aiHarness.getStatus(dshProvider, settings));
      return {
        available: status.available, version: status.version, zeroToolVerified: status.available,
        provider: settings.dshProvider,
        model: modelOverride(settings, 'dsh', status.models) ?? settings.dshModel,
        accountReady: status.accountReady, detail: status.detail,
      };
    }

    case 'seedVisualGateFixtures': {
      if (resolveActiveVisualGateOutDir(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR) === null) {
        throw new Error('seedVisualGateFixtures is disabled outside MERIDIAN_VISUAL_GATE_OUT_DIR');
      }
      if (isMemoryLedger) {
        throw new Error(
          'seedVisualGateFixtures refused: active ledger is in-memory rather than a verified disposable visual-gate directory'
        );
      }
      const rawDurableRoot = initData.durableUserDataDir;
      if (typeof rawDurableRoot !== 'string' || rawDurableRoot.trim().length === 0) {
        throw new Error(
          'seedVisualGateFixtures refused: missing durableUserDataDir isolation metadata'
        );
      }
      const durableRoots = [rawDurableRoot];
      const dirVerification = verifyCanonicalDisposableVisualGateDir({
        candidateDir: initData.dataDir,
        durableRoots,
        dbFilename: effectiveDbFilename,
      });
      if (!dirVerification.ok) {
        throw new Error(
          `seedVisualGateFixtures refused: active ledger is not an isolated disposable visual-gate directory (${dirVerification.reason ?? 'invalid'})`
        );
      }
      const localPdfPath = String(params.localPdfPath ?? '');
      const nowIso = new Date().toISOString();
      const seedIds = new Map(db.listSources().map((s) => [s.canonicalHandle, s.id]));

      // Guard helper: never overwrite an existing starred or AI-digested item record even on identity or URL collision
      const isProtectedItemConflict = (input: UpsertItemInput): boolean => {
        const hit = db.db
          .prepare(
            `SELECT 1 FROM items
             WHERE ((platform = ? AND canonical_external_id = ?) OR url = ?)
               AND (is_starred = 1 OR (ai_digest_md IS NOT NULL AND trim(ai_digest_md) != ''))
             LIMIT 1`
          )
          .get(input.platform.trim().toLowerCase(), input.canonicalExternalId.trim(), input.url);
        return Boolean(hit);
      };
      const upsertVisualFixtureIfUnprotected = (input: UpsertItemInput): FeedItem | null => {
        if (isProtectedItemConflict(input)) {
          return null;
        }
        return db.upsertItem(input);
      };

      const video = upsertVisualFixtureIfUnprotected({
        sourceId: seedIds.get('uid:25876945') ?? null,
        platform: 'bilibili',
        canonicalExternalId: 'vg-fixture:bili:BV1MeridianVisual01',
        partition: 'video',
        title: '【内核架构】Linux 6.14 eBPF 零拷贝调度器与 Wayland Hyprland 渲染管线深度剖析',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        mediaUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
        author: 'Arch Systems Lab',
        publishedAt: nowIso,
        durationSec: 1480,
        summaryText: '深入解析 CachyOS BORE 调度器、eBPF sched_ext 与 Electron 40 原生持久化登录视图联动。',
        contentMd:
          '## 视频技术要点\n\n- **零拷贝环形缓冲**：通过 `BPF_MAP_TYPE_RINGBUF` 降低内核态到用户态切换开销。\n- **视频画质**：保留登录状态后，可继续使用会员高清画质。',
      });

      if (video) db.saveMediaProgress({ itemId: video.id, positionSec: 592, durationSec: 1480 });

      const wsjPod = upsertVisualFixtureIfUnprotected({
        sourceId: seedIds.get('rss:https://video-api.wsj.com/podcast/rss/wsj/the-journal') ?? null,
        platform: 'podcast',
        canonicalExternalId: 'vg-fixture:wsj:visual-gate-ep1',
        partition: 'podcast',
        title: 'The Journal. · Sovereign Local-First AI & Next-Gen Silicon Supply Chains',
        url: 'https://www.wsj.com/podcasts/the-journal',
        mediaUrl: 'https://video-api.wsj.com/podcast/audio/the-journal/ep-sovereign-ai.mp3',
        author: 'The Wall Street Journal',
        publishedAt: nowIso,
        durationSec: 1625,
        summaryText: 'Exploring why researchers and systems engineers are moving back to local SQLite ledgers and open-weights harnesses.',
        contentMd:
          '### Episode Overview\n\nLocal-first software pairs sovereign data storage (`SQLite WAL + FTS5`) with zero-tool sandboxed inference.',
        transcriptKind: 'timed',
        transcript: [
          { startSec: 0, endSec: 28, text: 'Welcome to The Journal. Today: why sovereign local-first desktop workbenches are replacing browser tab sprawl.' },
          { startSec: 28, endSec: 74, text: 'By separating subscription RSS ingestion from cookie-persistent media playback, users keep both high-bitrate playback and local Markdown ownership.' },
          { startSec: 74, endSec: 132, text: 'Every AI summary carries immutable provenance badges distinguishing live DeepSeek Harness turns from deterministic local extractive fallbacks.' },
        ],
      });
      if (wsjPod) {
        db.saveItemDigest(
          wsjPod.id,
          '- **核心论点**：本地优先架构将订阅元数据主权归还给用户本地 SQLite 账本。\n- **安全边界**：零工具 Cordis 微内核彻底阻断被动信息流的 Prompt Injection 工具越权。',
          'dsh_live',
          'deepseek-flash'
        );
      }

      upsertVisualFixtureIfUnprotected({
        sourceId: null,
        platform: 'github',
        canonicalExternalId: 'vg-fixture:github:release',
        partition: 'newsletter',
        metrics: { kind: 'releases' },
        title: 'MeridianFS 2.0 · Snapshot migration',
        url: 'https://github.com/meridian-lab/meridianfs/releases/tag/v2.0.0',
        author: 'Meridian Lab',
        publishedAt: new Date(Date.now() - 60_000).toISOString(),
        summaryText: 'Version 2 removes the legacy index. Export snapshots before upgrading.',
      });

      const nlItem = upsertVisualFixtureIfUnprotected({
        sourceId: seedIds.get('rss:https://blog.bytebytego.com/feed') ?? null,
        platform: 'rss',
        canonicalExternalId: 'vg-fixture:nl:visual-gate-monograph',
        partition: 'newsletter',
        title: 'Editorial Monograph: Designing Deterministic Simplex Ranking & Offline Typography',
        url: 'https://systems-monograph.org/posts/simplex-ranking',
        author: 'Dr. Lin & Meridian Collective',
        publishedAt: nowIso,
        summaryText: 'How unit-simplex discovery weights, Readability + Turndown GFM purification, and KaTeX math elevation create calm research reading.',
        contentMd: [
          '## 1. Unit-Simplex User-Owned Discovery',
          '',
          'Unlike opaque engagement feeds, every candidate item $x$ is scored transparently over the unit simplex $\\Delta^2 = \\{(w_d, w_r, w_n) \\in \\mathbb{R}_{\\ge 0}^3 : w_d + w_r + w_n = 1\\}$:',
          '',
          '$$S(x) = w_d \\cdot D(x) + w_r \\cdot R(x) + w_n \\cdot N(x)$$',
          '',
          '![Architecture Figure](https://images.systems-monograph.org/figures/sovereign-ledger.png)',
          '',
          '| Dimension | Weight Symbol | Signal Definition | Verification |',
          '| :--- | :---: | :--- | :--- |',
          '| Technical Depth | $w_d$ | Code, math & long-form structural density | Deterministic |',
          '| Recency | $w_r$ | Exponential half-life decay from publication | Timestamped |',
          '| Novelty | $w_n$ | Inverse overlap against existing subscriptions | FTS5 Lexical |',
          '',
          '```ts',
          'export function projectSimplex(d: number, r: number, n: number): [number, number, number] {',
          '  const sum = d + r + n;',
          '  return sum <= 0 ? [1 / 3, 1 / 3, 1 / 3] : [d / sum, r / sum, n / sum];',
          '}',
          '```',
        ].join('\n'),
      });
      if (nlItem) {
        const blocks = parseMarkdownBlocks(nlItem.contentMd);
        for (const block of blocks) {
          if (block.kind === 'heading') block.translated = '## 1. 自主设置推荐权重';
          else if (block.source.startsWith('Unlike')) {
            block.translated = '每条候选内容 $x$ 都按公开的公式评分。深度、时效与新颖度的权重之和为 1。';
          } else if (block.translatable) {
            block.translated = block.source.replace('Dimension', '维度').replace('Technical Depth', '技术深度')
              .replace('Weight Symbol', '权重符号').replace('Signal Definition', '信号定义').replace('Verification', '验证方式')
              .replace('Code, math & long-form structural density', '代码、公式与长文的结构密度')
              .replace('Deterministic', '确定性计算').replace('Exponential half-life decay from publication', '按发布时间计算半衰期')
              .replace('Timestamped', '时间戳').replace('Inverse overlap against existing subscriptions', '与已有订阅的差异程度')
              .replace('FTS5 Lexical', 'FTS5 词汇匹配').replace('Recency', '时效').replace('Novelty', '新颖度');
          }
        }
        db.saveItemTranslation({
          itemId: nlItem.id, revision: nlItem.revision!, targetLocale: 'zh-CN', blocks,
          translatedMd: blocks.map(b => b.translated ?? b.source).join('\n\n'),
          provenance: 'fast-translate', modelId: null, updatedAt: nowIso,
        });
        db.saveItemDigest(
          nlItem.id,
          '- **推荐偏好**：深度、时效与新颖度的权重合计为 100%。\n- **图片隐私**：外部图片默认按需懒加载，可在通用设置中关闭自动加载。',
          'dsh_live',
          'deepseek-flash'
        );
      }

      const osdiItem = upsertVisualFixtureIfUnprotected({
        sourceId: seedIds.get('venue:osdi') ?? null,
        platform: 'usenix',
        canonicalExternalId: 'vg-fixture:osdi26:meridian-ebpf',
        partition: 'paper',
        venue: 'OSDI',
        title: 'MeridianFS: Page-Grounded Local Research Ledgers with Ephemeral Cookie-Free PDF Sandboxes',
        url: 'https://www.usenix.org/conference/osdi26/presentation/meridianfs-vg',
        pdfUrl: 'https://www.usenix.org/system/files/osdi26-meridianfs-vg.pdf',
        author: 'Q. Chen, L. Zhang, H. Sato (USENIX OSDI)',
        publishedAt: nowIso,
        summaryText: 'We present MeridianFS, an Arch Linux desktop research workbench combining SQLite WAL+FTS5 ledgers with ephemeral PDFium isolation and page-verified digests.',
        contentMd:
          '### Abstract\n\nModern research workflows suffer from fragmented web tabs and ungrounded LLM hallucinations. MeridianFS enforces `O_NOFOLLOW` descriptor-verified local PDF streaming and 1-based `pdftotext` page grounding.',
      });
      if (osdiItem) {
        if (localPdfPath && fs.existsSync(localPdfPath)) {
          db.savePaperExtraction(osdiItem.id, localPdfPath, [
            {
              page: 1,
              text: 'USENIX OSDI Systems Monograph - Page 1\nZero-Copy eBPF Scheduler & Local-First Sovereign Ledger\nVerified by Meridian Ephemeral Cookie-Free PDFium Sandbox.',
            },
            {
              page: 2,
              text: 'USENIX OSDI Systems Monograph - Page 2\nSection 4: Evaluation - 99th Percentile Tail Latency < 1.2 ms',
            },
          ]);
        }
        db.saveItemDigest(
          osdiItem.id,
          '### 核心贡献拆解\n\n1. **无痕 PDFium 隔离沙箱**：通过独立 `meridian-pdf-ephemeral` 会话与 `O_NOFOLLOW` 流式协议消除追踪 Cookie [p. 1]。\n2. **尾延迟实证评估**：在 Arch Linux / Wayland 环境下第 99 百分位检索与渲染延迟低于 `1.2 ms` [p. 2]。',
          'dsh_live',
          'deepseek-v4-pro'
        );
      }

      upsertVisualFixtureIfUnprotected({
        sourceId: seedIds.get('query:cs.os+cs.ni+cs.dc+cs.ai') ?? null,
        platform: 'arxiv',
        canonicalExternalId: 'vg-fixture:arxiv:2612.04096',
        partition: 'paper',
        venue: 'arXiv Systems',
        title: 'sched_ext in Production: Deterministic Latency Isolation on Arch & CachyOS Workstations',
        url: 'https://arxiv.org/abs/vg-fixture-2612.04096',
        pdfUrl: 'https://arxiv.org/pdf/vg-fixture-2612.04096.pdf',
        author: 'M. Lindqvist et al.',
        publishedAt: nowIso,
        summaryText: 'Empirical analysis of pluggable eBPF kernel schedulers under mixed interactive Wayland compositor and compilation workloads.',
      });

      // Deterministic 21-result Discovery fixture inside isolated disposable visual-gate ledger (never deleting or overwriting starred/digested rows)
      db.db
        .prepare(
          "DELETE FROM items WHERE partition = 'discovery' AND is_starred = 0 AND (ai_digest_md IS NULL OR trim(ai_digest_md) = '')"
        )
        .run();
      upsertVisualFixtureIfUnprotected({
        sourceId: null,
        platform: 'arxiv',
        canonicalExternalId: 'vg-fixture:arxiv:2612.08192',
        partition: 'discovery',
        venue: 'arXiv AI',
        title: 'Zero-Tool Harnesses: Provable Prompt-Injection Containment for Passive Feed Summarizers',
        url: 'https://arxiv.org/abs/vg-fixture-2612.08192',
        pdfUrl: 'https://arxiv.org/pdf/vg-fixture-2612.08192.pdf',
        author: 'S. Narayan, E. Kowalski',
        publishedAt: nowIso,
        summaryText: 'Formal verification of Cordis microkernel plugin isolation when summarizing untrusted RSS feeds and research papers.',
        discovery: {
          mode: 'topic_guided',
          matchedTopics: ['Operating Systems', 'eBPF'],
          scores: { depth: 0.92, recency: 0.96, novelty: 0.88, composite: 0.92 },
          weights: { depth: 0.45, recency: 0.3, novelty: 0.25 },
          dshVerdict: 'kept',
          dshRationale: '高技术密度系统安全论文，命中已选话题 Operating Systems / eBPF，且不在现有已订阅频道中。',
        },
      });
      for (let idx = 1; idx <= 20; idx += 1) {
        const padded = String(idx).padStart(2, '0');
        const score = Number((0.91 - idx * 0.01).toFixed(2));
        const itemTs = new Date(Date.parse(nowIso) - idx * 60_000).toISOString();
        upsertVisualFixtureIfUnprotected({
          sourceId: null,
          platform: 'arxiv',
          canonicalExternalId: `vg-fixture:arxiv:2612.090${padded}`,
          partition: 'discovery',
          venue: idx % 2 === 0 ? 'arXiv Systems' : 'arXiv AI',
          title: `Deterministic Systems & AI Discovery Monograph #${padded}: eBPF, RDMA & Local-First Ledgers`,
          url: `https://arxiv.org/abs/vg-fixture-2612.090${padded}`,
          pdfUrl: `https://arxiv.org/pdf/vg-fixture-2612.090${padded}.pdf`,
          author: `Systems Research Group ${padded}`,
          publishedAt: itemTs,
          summaryText: `Deterministic Discovery evaluation fixture #${padded} verifying scrollable 21-card stream reachability under 200% text zoom.`,
          discovery: {
            mode: 'topic_guided',
            matchedTopics: ['eBPF & Kernel Scheduling'],
            scores: { depth: score, recency: score, novelty: score, composite: score },
            weights: { depth: 0.45, recency: 0.3, novelty: 0.25 },
            dshVerdict: 'kept',
            dshRationale: `确定性系统前沿推荐候选 #${padded}，通过零工具相关性阈值校验。`,
          },
        });
      }

      return { ok: true, unreadCounts: db.getUnreadCounts() };
    }

    case 'shutdown':
      return shutdown();

    default:
      throw new Error(`Unknown ledger-worker method: ${method}`);
  }
}

parentPort?.on('message', async (req: WorkerRequest) => {
  const request = dispatch(req.id, req.method, req.params);
  if (req.method !== 'shutdown') activeRequests.add(request);
  try {
    const result = await request;
    parentPort?.postMessage({ id: req.id, ok: true, result });
  } catch (err) {
    parentPort?.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    activeRequests.delete(request);
  }
});
