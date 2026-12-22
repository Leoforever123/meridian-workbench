import { whatsAppMismatch, whatsAppReplyTarget } from '../shared/messages.js';
import { actions } from '../core/pipelines/actions.js';
import { archiveMarkdown, noteName, renderMarkdown } from '../core/pipelines/notes.js';
import { markdownInput } from '../shared/workbench.js';
import type { Provider, SessionStatus, SyncProgress } from '../shared/ipc-contract.js';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import {
  BrowserWindow,
  type IpcMainInvokeEvent,
  type Session,
  app,
  clipboard,
  dialog,
  ipcMain,
  protocol,
  safeStorage,
  shell,
} from 'electron';
import type { z } from 'zod';
import { BridgeManager } from '../bridges/bridge-manager.js';
import {
  TelegramCredentialVault,
  pollTelegramBotUpdates,
  sendTelegramBotReply,
} from '../bridges/telegram-adapter.js';
import type { UpsertSourceInput } from '../core/database.js';
import type { DshProgressEvent } from '../core/dsh-runner.js';
import { LedgerWorkerClient } from '../core/ledger-client.js';
import { canonicalizeFeedHandleUrl } from '../core/pipelines/connectors.js';
import { verifyRuntimeAndSqliteCapabilities } from '../core/schema.js';
import type { TelegramVaultStatusPayload } from '../shared/ipc-contract.js';
import type {
  BridgeHealth,
  DiscoverySettings,
  DshStatusInfo,
  MessagePlatform,
  MessageRecord,
  PartitionId,
  SeedSyncReport,
  SourceRecord,
  WorkbenchSettings,
} from '../shared/types.js';
import {
  type GlobalShortcutAction,
  MediaViewsManager,
  type StageStateSnapshot,
} from './media-views.js';
import {
  IpcSchemas,
  canDeliverOutboundEventToMainWindow,
  isTrustedWorkbenchFrameUrl,
  isVerifiedMainFrameSenderSnapshot,
  prepareManualSourceAddition,
  resolveTrustedDevServerOrigin,
  serveMeridianPdfRequest,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
  validateExternalHttpsUrl,
} from './security-policy.js';
import {
  cookieNames,
  getSessionStatus,
  providerLoginUrls,
  runAuthenticatedSessionSync,
  discoverSessionSubscriptions,
  importSelectedSessionSubscriptions,
} from './session-sync.js';
import { runVisualGateSuite } from './visual-gate-driver.js';

// Register `meridian-pdf://` before `app.whenReady()` so Chromium's built-in PDFium viewer can stream it cleanly
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'meridian-pdf',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

const currentDir = path.dirname(url.fileURLToPath(import.meta.url));
const projectRootDir = path.resolve(currentDir, '../..');
const distIndexHtmlPath = path.join(projectRootDir, 'dist/index.html');
export const allowedDistIndexFileUrl = url.pathToFileURL(distIndexHtmlPath).toString();
const preloadCjsPath = path.join(currentDir, 'preload.cjs');
const workerJsUrl = url.pathToFileURL(path.join(currentDir, '../core/ledger-worker.js'));

let trustedDevServerOrigin: string | undefined;
let mainWindow: BrowserWindow | null = null;
let mediaViews: MediaViewsManager | null = null;
let ledgerClient: LedgerWorkerClient | null = null;
let bridgeManager: BridgeManager | null = null;
let telegramVault: TelegramCredentialVault | null = null;
type TelegramBotFetchOverride = NonNullable<Parameters<typeof pollTelegramBotUpdates>[2]>;
let telegramBotFetchOptsOverride: TelegramBotFetchOverride | undefined;

// Scopes Telegram Bot polling offsets by `${botId}:${allowedChatId}` and invalidates stale polls on credential replacement (`P1-31`)
let telegramVaultGeneration = 0;
const telegramBotOffsetsByIdentity = new Map<string, number>();
let isShuttingDown = false;

export function configureMainTestOverrides(overrides: {
  telegramBotFetchOpts?: TelegramBotFetchOverride;
  ledgerClient?: LedgerWorkerClient | null;
  bridgeManager?: BridgeManager | null;
}): void {
  if (overrides.telegramBotFetchOpts !== undefined) {
    telegramBotFetchOptsOverride = overrides.telegramBotFetchOpts;
  }
  if (overrides.ledgerClient !== undefined) {
    ledgerClient = overrides.ledgerClient;
  }
  if (overrides.bridgeManager !== undefined) {
    bridgeManager = overrides.bridgeManager;
  }
}

export function resetMainStateForTesting(): void {
  trustedDevServerOrigin = undefined;
  mainWindow = null;
  mediaViews = null;
  ledgerClient = null;
  bridgeManager = null;
  telegramVault = null;
  telegramBotFetchOptsOverride = undefined;
  telegramVaultGeneration = 0;
  telegramBotOffsetsByIdentity.clear();
  isShuttingDown = false;
  if (autoAllocatedVisualGateDir) {
    try {
      fs.rmSync(autoAllocatedVisualGateDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
    autoAllocatedVisualGateDir = null;
  }
}

function buildTelegramVaultPayload(vault: TelegramCredentialVault): TelegramVaultStatusPayload {
  const base = vault.getStatus();
  const dest = vault.getPublicDestinationInfo();
  return {
    ...base,
    allowedChatId: dest.allowedChatId,
    botId: dest.botId,
  };
}

/**
 * Authorizes outbound renderer push events against the live main-frame document URL (`P0-01`).
 */
export function sendToMainWindow(channel: string, payload: unknown): void {
  const win = mainWindow;
  if (!win) {
    return;
  }
  const windowDestroyed = win.isDestroyed();
  const wcDestroyed = windowDestroyed || win.webContents.isDestroyed();
  const mainFrame = !wcDestroyed ? win.webContents.mainFrame : null;
  if (
    !canDeliverOutboundEventToMainWindow({
      windowDestroyed,
      webContentsDestroyed: wcDestroyed,
      hasMainFrame: Boolean(mainFrame),
      mainFrameUrl: mainFrame?.url ?? '',
      allowedDistIndexFileUrl,
      devServerOrigin: trustedDevServerOrigin,
    })
  ) {
    return;
  }
  win.webContents.send(channel, payload);
}

export function registerMeridianPdfProtocol(pdfSession: Session, pdfCacheDir: string): void {
  pdfSession.protocol.handle('meridian-pdf', (request) =>
    serveMeridianPdfRequest(request, pdfCacheDir)
  );
}

function assertTrustedMainFrameSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): void {
  const win = mainWindow;
  const ok = isVerifiedMainFrameSenderSnapshot({
    windowDestroyed: !win || win.isDestroyed(),
    isSameWebContents: Boolean(win && event.sender === win.webContents),
    hasSenderFrame: Boolean(event.senderFrame),
    isMainFrame: Boolean(win && event.senderFrame === win.webContents.mainFrame),
    senderFrameUrl: event.senderFrame?.url ?? '',
    allowedDistIndexFileUrl,
    devServerOrigin: trustedDevServerOrigin,
  });
  if (!ok) {
    throw new Error('IPC rejected: untrusted sender frame or origin');
  }
}

function registerVerifiedIpcHandler<TSchema extends z.ZodTypeAny, TResult>(
  channel: string,
  schema: TSchema,
  handler: (payload: z.infer<TSchema>) => Promise<TResult> | TResult
): void {
  ipcMain.handle(channel, async (event, rawPayload) => {
    assertTrustedMainFrameSender(event);
    const parsed = schema.parse(rawPayload ?? {});
    return handler(parsed);
  });
}

function registerAllIpcHandlers(isVisualGate: boolean): void {
  const requireLedger = (): LedgerWorkerClient => {
    if (!ledgerClient) {
      throw new Error('Ledger worker not initialized');
    }
    return ledgerClient;
  };

  const forwardDshProgress = (ev: DshProgressEvent) => {
    sendToMainWindow('meridian:event:dshProgress', {
      phase: ev.phase,
      snippet: ev.detail?.slice(0, 180),
      scope: ev.scope,
      targetId: ev.targetId,
    });
  };

  for (const [name, { schema }] of Object.entries(actions)) {
    registerVerifiedIpcHandler(`meridian:v2:${name}`, schema, (payload) =>
      requireLedger().call(name, payload, forwardDshProgress)
    );
  }

  ipcMain.on?.('meridian:stage:occlusion', (event, raw) => {
    try {
      assertTrustedMainFrameSender(event);
      const { occlusionCount, revision } = IpcSchemas.stageOcclusion.parse(raw);
      event.returnValue = mediaViews?.setStageOcclusion(occlusionCount, revision) ?? null;
    } catch {
      event.returnValue = null;
    }
  });

  registerVerifiedIpcHandler('meridian:notes:copy', markdownInput, (input) => {
    clipboard.writeText(renderMarkdown(input));
    return true;
  });
  registerVerifiedIpcHandler('meridian:notes:save', markdownInput, async (input) => {
    const result = await dialog.showSaveDialog({
      defaultPath: noteName(input.title) + '.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (result.canceled || !result.filePath) return null;
    if (!/\.md$/i.test(result.filePath)) throw new Error('Choose a Markdown file');
    await fs.promises.writeFile(result.filePath, renderMarkdown(input), 'utf8');
    return result.filePath;
  });
  registerVerifiedIpcHandler('meridian:notes:choose', IpcSchemas.empty, async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths.length) return null;
    const notesDirectory = await fs.promises.realpath(result.filePaths[0]);
    await requireLedger().call('saveWorkbenchSettings', { settings: { notesDirectory } });
    return notesDirectory;
  });
  registerVerifiedIpcHandler('meridian:notes:archive', markdownInput, async (input) => {
    const { workbench } = await requireLedger().call<{ workbench: WorkbenchSettings }>('getSettings');
    return archiveMarkdown(workbench.notesDirectory ?? null, input);
  });

  const statuses = new Map<Provider, SessionStatus['verification']>();
  let watchedCookies: Electron.Cookies | undefined;
  const onCookieChange = (_event: Electron.Event, cookie: Electron.Cookie) => {
    for (const platform of Object.keys(cookieNames) as Provider[]) {
      if (!cookieNames[platform].includes(cookie.name)) continue;
      const host = new URL(providerLoginUrls[platform]).hostname;
      const domain = cookie.domain?.replace(/^\./, '');
      if (!domain || !(host === domain || host.endsWith('.' + domain))) continue;
      if (statuses.get(platform) !== 'checking')
        void publishStatus(platform, 'unknown').catch(() => undefined);
    }
  };
  const status = (platform: Provider) => {
    if (!mediaViews) throw new Error('Media stage manager unavailable');
    const cookies = mediaViews.mediaSession.cookies;
    if (cookies && watchedCookies !== cookies) {
      watchedCookies?.removeListener('changed', onCookieChange);
      watchedCookies = cookies;
      watchedCookies.on('changed', onCookieChange);
      mainWindow?.once('closed', () => cookies.removeListener('changed', onCookieChange));
    }
    return getSessionStatus(platform, mediaViews.mediaSession, statuses.get(platform));
  };
  const publishStatus = async (platform: Provider, state: SessionStatus['verification']) => {
    statuses.set(platform, state);
    const snapshot = await status(platform);
    if (statuses.get(platform) === state) sendToMainWindow('meridian:event:sessionStatus', snapshot);
  };
  registerVerifiedIpcHandler('meridian:session:status', IpcSchemas.syncSession, ({ platform }) =>
    status(platform)
  );
  registerVerifiedIpcHandler('meridian:session:login', IpcSchemas.syncSession, async ({ platform }) => {
    if (!mediaViews) throw new Error('Media stage manager unavailable');
    try {
      const snap = await mediaViews.safeLoadMediaURL(providerLoginUrls[platform], {
        allowGoogleAuth: platform === 'youtube',
        timeoutMs: 25000,
      });
      if (snap.committed) await publishStatus(platform, 'unknown').catch(() => {});
      return { ...snap, superseded: !snap.committed };
    } catch (error) {
      // Error properties are discarded by Electron's rejected invoke serialization.
      return {
        ...mediaViews.getSnapshot(),
        committed: false,
        stageResetToReader: !!(error as { stageResetToReader?: boolean })?.stageResetToReader,
      };
    }
  });
  const progress = (event: SyncProgress) => sendToMainWindow('meridian:event:syncProgress', event);
  let startupSync: Promise<void> | undefined;
  let dshSnapshot: DshStatusInfo | undefined;
  let checkGeneration = 0;
  function backgroundHealth() {
    const generation = ++checkGeneration;
    void requireLedger()
      .call<DshStatusInfo>('getDshStatus')
      .then((info) => {
        if (generation !== checkGeneration) return;
        dshSnapshot = info;
        sendToMainWindow('meridian:event:dshStatus', info);
      })
      .catch((error) => console.warn('[Meridian DSH]', error));
  }

  registerVerifiedIpcHandler('meridian:bootstrap', IpcSchemas.bootstrap, async ({ forceSync }) => {
    const ledger = requireLedger();
    const base = await ledger.call<{
      seedReport: SeedSyncReport;
      unreadCounts: Record<PartitionId, number>;
      settings: WorkbenchSettings;
      discoverySettings: DiscoverySettings;
    }>('bootstrap', { forceSync: Boolean(forceSync) });
    const dshStatus = dshSnapshot ?? {
      available: false,
      version: null,
      zeroToolVerified: false,
      provider: base.settings.dshProvider,
      model: base.settings.dshModel,
      accountReady: false,
      detail: 'Checking DSH…',
    };
    if (!dshSnapshot) backgroundHealth();
    // The disposable visual ledger has its own discovery fixtures. A background
    // refresh can otherwise replace them midway through the zoom audit.
    if ((!isVisualGate && !startupSync) || forceSync) {
      progress({ platform: 'feeds', phase: 'starting' });
      startupSync = ledger
        .call<{ report: SeedSyncReport; unreadCounts: Record<PartitionId, number> }>('syncAllSources')
        .then((result) => progress({ platform: 'feeds', phase: 'completed', ...result }))
        .catch(() => progress({ platform: 'feeds', phase: 'failed' }));
    }
    return {
      ...base,
      bridgeHealth: bridgeManager!.getHealthSnapshot(),
      telegramVault: buildTelegramVaultPayload(telegramVault!),
      dshStatus,
    };
  });

  registerVerifiedIpcHandler(
    'meridian:sources:list',
    IpcSchemas.listSources,
    async ({ includeUnsubscribed }) => {
      return requireLedger().call<SourceRecord[]>('listSources', {
        includeUnsubscribed: Boolean(includeUnsubscribed),
      });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:add',
    IpcSchemas.addSource,
    async ({ kind, urlOrHandle, title }) => {
      if (/^(?:https:\/\/github\.com\/|[\w-]+\/[\w.-]+$|rsshub:\/\/)/i.test(urlOrHandle)) {
        return requireLedger().call('subscribeSource', { urlOrHandle, title });
      }
      const prepared = prepareManualSourceAddition(kind, urlOrHandle, title);
      if (prepared.source?.platform === 'rss') {
        return requireLedger().call('subscribeSource', { urlOrHandle, title });
      }
      return requireLedger().call('addSource', prepared);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:unsubscribe',
    IpcSchemas.unsubscribeSource,
    async ({ sourceId }) => {
      return requireLedger().call('unsubscribeSource', { sourceId });
    }
  );

  registerVerifiedIpcHandler('meridian:sources:syncAll', IpcSchemas.empty, async () => {
    return requireLedger().call('syncAllSources', {});
  });

  registerVerifiedIpcHandler(
    'meridian:sources:syncBatch',
    IpcSchemas.syncSourcesBatch,
    async ({ sourceIds }) => {
      return requireLedger().call('syncSources', { sourceIds });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:importOpmlOrCsv',
    IpcSchemas.importOpmlOrCsv,
    async ({ format, content }) => {
      return requireLedger().call('importOpmlOrCsv', { format, content });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:discoverSession',
    IpcSchemas.discoverSession,
    async ({ platform, autoLogin }) => {
      if (!mediaViews) throw Error('Media stage manager unavailable');
      await publishStatus(platform, 'checking');
      progress({ platform, phase: 'fetching' });
      try {
        const report = await discoverSessionSubscriptions(platform, mediaViews, requireLedger(), {
          autoLogin,
        });
        await publishStatus(
          platform,
          report.authenticated
            ? 'verified'
            : report.failureKind === 'unauthenticated'
              ? 'unauthenticated'
              : 'failed'
        );
        progress({
          platform,
          phase: report.authenticated ? 'completed' : 'failed',
          count: report.candidates.length,
        });
        return report;
      } catch (error) {
        await publishStatus(platform, 'failed');
        progress({ platform, phase: 'failed' });
        throw error;
      }
    }
  );
  registerVerifiedIpcHandler(
    'meridian:sources:importSelectedSession',
    IpcSchemas.importSelectedSession,
    async (payload) => {
      const { platform } = payload;
      progress({ platform, phase: 'importing', count: payload.candidates.length });
      try {
        const report = await importSelectedSessionSubscriptions(payload, requireLedger());
        progress({
          platform,
          phase: report.failed ? 'failed' : 'completed',
          count: report.imported + report.updated,
          unreadCounts: report.unreadCounts,
        });
        return report;
      } catch (error) {
        progress({ platform, phase: 'failed' });
        throw error;
      }
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:syncSession',
    IpcSchemas.syncSession,
    async ({ platform }) => {
      if (!mediaViews) {
        throw new Error('Media stage manager unavailable');
      }
      progress({ platform, phase: 'starting' });
      await publishStatus(platform, 'checking');
      try {
        progress({ platform, phase: 'fetching' });
        const report = await runAuthenticatedSessionSync(
          platform,
          mediaViews,
          requireLedger(),
          (count) => progress({ platform, phase: 'importing', count })
        );
        await publishStatus(
          platform,
          report.authenticated
            ? 'verified'
            : report.failureKind === 'unauthenticated'
              ? 'unauthenticated'
              : 'failed'
        );
        progress({
          platform,
          phase: report.authenticated && !report.failed ? 'completed' : 'failed',
          count: report.imported + report.updated,
          unreadCounts: report.unreadCounts,
        });
        return report;
      } catch (error) {
        await publishStatus(platform, 'failed');
        progress({ platform, phase: 'failed' });
        throw error;
      }
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:resolveAmbiguousPodcast',
    IpcSchemas.resolveAmbiguousPodcast,
    async ({ title, feedUrl, siteUrl, artworkUrl, spotifyShowId, hubIds }) => {
      const cleanFeed = validateExternalHttpsUrl(feedUrl);
      const cleanSite = validateExternalHttpsUrl(siteUrl);
      const cleanArt = artworkUrl ? validateExternalHttpsUrl(artworkUrl) : null;
      const source: UpsertSourceInput = {
        kind: 'podcast',
        platform: 'podcast',
        canonicalHandle: `rss:${canonicalizeFeedHandleUrl(cleanFeed)}`,
        title: title.trim(),
        feedUrl: cleanFeed,
        siteUrl: cleanSite,
        avatarUrl: cleanArt,
        meta: spotifyShowId ? { spotifyShowId } : undefined,
      };
      return requireLedger().call('confirmSpotifyCandidate', { source, hubIds });
    }
  );

  registerVerifiedIpcHandler('meridian:items:list', IpcSchemas.listItems, async (filter) => {
    return requireLedger().call('listItems', filter);
  });

  registerVerifiedIpcHandler('meridian:items:get', IpcSchemas.itemById, async ({ itemId }) => {
    return requireLedger().call('getItem', { itemId });
  });

  registerVerifiedIpcHandler(
    'meridian:items:markRead',
    IpcSchemas.markItemRead,
    async ({ itemId, isRead }) => {
      return requireLedger().call('markItemRead', { itemId, isRead });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:items:toggleStar',
    IpcSchemas.itemById,
    async ({ itemId }) => {
      return requireLedger().call('toggleItemStar', { itemId });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:items:summarize',
    IpcSchemas.itemById,
    async ({ itemId }) => {
      return requireLedger().call('summarizeItem', { itemId }, forwardDshProgress);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:papers:fetchPdf',
    IpcSchemas.itemById,
    async ({ itemId }) => {
      return requireLedger().call('fetchAndExtractPaperPdf', { itemId });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:discovery:refresh',
    IpcSchemas.refreshDiscovery,
    async (payload) => {
      return requireLedger().call('refreshDiscovery', payload, forwardDshProgress);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:discovery:saveSettings',
    IpcSchemas.saveDiscoverySettings,
    async ({ settings }) => {
      return requireLedger().call('saveDiscoverySettings', { settings });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:messages:list',
    IpcSchemas.listMessages,
    async ({ platform }) => {
      return requireLedger().call('listMessages', { platform });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:messages:markRead',
    IpcSchemas.messageById,
    async ({ messageId }) => {
      return requireLedger().call('markMessageRead', { messageId });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:messages:triage',
    IpcSchemas.triageMessage,
    async (payload) => {
      return requireLedger().call('triageMessage', payload);
    }
  );

  registerVerifiedIpcHandler('meridian:bridges:health', IpcSchemas.empty, async () => {
    return bridgeManager!.getHealthSnapshot();
  });

  registerVerifiedIpcHandler('meridian:bridges:selfTestDbus', IpcSchemas.empty, async () => {
    return bridgeManager!.triggerDbusSelfTest();
  });

  // A successful transport must never be sent twice because local persistence failed.
  async function echoReply(
    messageId: string,
    body: string,
    delivery: 'copied_to_client' | 'sent' | 'submitted'
  ) {
    try {
      const echo = await requireLedger().call<MessageRecord>('recordOutgoingReply', {
        messageId,
        body,
        delivery,
      });
      return echo ? { echo } : {};
    } catch {
      return { echo: null };
    }
  }
  registerVerifiedIpcHandler('meridian:bridges:syncWhatsApp', IpcSchemas.empty, () =>
    bridgeManager!.pollWhatsAppSidecarOnce()
  );
  registerVerifiedIpcHandler(
    'meridian:bridges:copyAndFocus',
    IpcSchemas.copyAndFocus,
    async ({ platform, draftText, messageId }) => {
      if (
        messageId &&
        (await requireLedger().call<MessageRecord | null>('getMessage', { messageId }))
          ?.platform !== platform
      )
        throw Error('Conversation mismatch');
      const result = await bridgeManager!.copyDraftAndSwitchToApp(platform, draftText);
      if (!messageId || !result.copied) return result;
      return { ...result, ...(await echoReply(messageId, draftText, 'copied_to_client')) };
    }
  );

  registerVerifiedIpcHandler('meridian:bridges:syncTelegram', IpcSchemas.empty, async () => {
    const ledger = requireLedger();
    const publicRes = await bridgeManager!.syncTelegramChannelsNow();
    let botIngested = 0;
    const errors = [...publicRes.errors];
    const vaultPayload = buildTelegramVaultPayload(telegramVault!);
    if (
      vaultPayload.configured &&
      vaultPayload.mode === 'bot' &&
      vaultPayload.botId &&
      vaultPayload.allowedChatId
    ) {
      const startGen = telegramVaultGeneration;
      const identityKey = `${vaultPayload.botId}:${vaultPayload.allowedChatId}`;
      const currentOffset = telegramBotOffsetsByIdentity.get(identityKey) ?? 0;
      try {
        const botPoll = await pollTelegramBotUpdates(
          telegramVault!,
          currentOffset,
          telegramBotFetchOptsOverride
        );
        if (telegramVaultGeneration === startGen) {
          let batchCompletedWithoutAbort = true;
          let hasPriorUncommittedUpdate = false;
          const sortedBotMessages = [...botPoll.messages].sort((a, b) => {
            const ua =
              typeof a.meta?.telegramUpdateId === 'number' &&
              Number.isSafeInteger(a.meta.telegramUpdateId)
                ? a.meta.telegramUpdateId
                : Number.MAX_SAFE_INTEGER;
            const ub =
              typeof b.meta?.telegramUpdateId === 'number' &&
              Number.isSafeInteger(b.meta.telegramUpdateId)
                ? b.meta.telegramUpdateId
                : Number.MAX_SAFE_INTEGER;
            return ua - ub;
          });
          for (const msg of sortedBotMessages) {
            if (telegramVaultGeneration !== startGen) {
              batchCompletedWithoutAbort = false;
              break;
            }
            let saved: {
              record: MessageRecord;
              inserted: boolean;
              unreadCounts?: Record<PartitionId, number>;
            };
            try {
              saved = await ledger.call<{
                record: MessageRecord;
                inserted: boolean;
                unreadCounts?: Record<PartitionId, number>;
              }>('ingestMessage', { message: msg });
            } catch (ingErr) {
              // Never advance offset beyond any uncommitted update (`P1-31`)
              hasPriorUncommittedUpdate = true;
              errors.push(ingErr instanceof Error ? ingErr.message : String(ingErr));
              continue;
            }
            // Re-check vault generation AFTER awaited ledger write (`P1-31`):
            // if credentials were cleared or replaced mid-write, roll back and never advance offset or publish stale push events!
            if (telegramVaultGeneration !== startGen) {
              batchCompletedWithoutAbort = false;
              if (saved.inserted) {
                let rolledBack = false;
                let lastRollbackErr: unknown = null;
                for (let attempt = 0; attempt < 2 && !rolledBack; attempt += 1) {
                  try {
                    await ledger.call('deleteMessage', { messageId: saved.record.id });
                    rolledBack = true;
                  } catch (rbErr) {
                    lastRollbackErr = rbErr;
                  }
                }
                if (!rolledBack) {
                  errors.push(
                    `Telegram 凭据变更回滚失败 (${saved.record.id}): ${
                      lastRollbackErr instanceof Error
                        ? lastRollbackErr.message
                        : String(lastRollbackErr)
                    }`
                  );
                }
              }
              break;
            }

            // Advance offset ONLY AFTER durable ledger persistence AND ONLY while no lower update failed (`P1-31`)
            const msgUpdId =
              typeof msg.meta?.telegramUpdateId === 'number' &&
              Number.isSafeInteger(msg.meta.telegramUpdateId)
                ? msg.meta.telegramUpdateId
                : null;
            if (!hasPriorUncommittedUpdate && msgUpdId !== null) {
              const prevOff = telegramBotOffsetsByIdentity.get(identityKey) ?? currentOffset;
              telegramBotOffsetsByIdentity.set(identityKey, Math.max(prevOff, msgUpdId + 1));
            }
            if (saved.inserted) {
              botIngested += 1;
              sendToMainWindow('meridian:event:incomingMessage', saved);
            }
          }
          if (
            !hasPriorUncommittedUpdate &&
            batchCompletedWithoutAbort &&
            telegramVaultGeneration === startGen
          ) {
            const prevOff = telegramBotOffsetsByIdentity.get(identityKey) ?? currentOffset;
            telegramBotOffsetsByIdentity.set(identityKey, Math.max(prevOff, botPoll.nextOffset));
          }
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return {
      syncedChannels: publicRes.syncedChannels,
      ingestedMessages: publicRes.ingestedMessages + botIngested,
      errors,
    };
  });

  registerVerifiedIpcHandler(
    'meridian:bridges:telegramVaultStatus',
    IpcSchemas.empty,
    async () => {
      return buildTelegramVaultPayload(telegramVault!);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:saveTelegramVault',
    IpcSchemas.saveTelegramVault,
    async ({ credentials }) => {
      telegramVaultGeneration += 1;
      telegramBotOffsetsByIdentity.clear();
      telegramVault!.saveCredentials(credentials);
      return buildTelegramVaultPayload(telegramVault!);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:clearTelegramVault',
    IpcSchemas.empty,
    async () => {
      telegramVaultGeneration += 1;
      telegramBotOffsetsByIdentity.clear();
      telegramVault!.clearCredentials();
      return buildTelegramVaultPayload(telegramVault!);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:sendTelegramBotReply',
    IpcSchemas.sendTelegramBotReply,
    async ({ messageId, expectedChatId, text }) => {
      // Enforce verified bot-originated message & chat destination binding in Main (`P0-02`)
      const targetMsg = await requireLedger().call<MessageRecord | null>('getMessage', {
        messageId,
      });
      if (!targetMsg || targetMsg.platform !== 'telegram') {
        throw new Error('找不到目标 Telegram 消息记录，已拒绝发送');
      }
      if (targetMsg.bridgeType !== 'telegram_bot_api') {
        throw new Error(
          '公开频道或桌面通知消息无受验证 Bot 会话绑定，请使用「复制草稿并唤起客户端」'
        );
      }
      const recordedChatId =
        typeof targetMsg.meta?.chatId === 'string' ? targetMsg.meta.chatId : '';
      if (!recordedChatId || recordedChatId !== expectedChatId) {
        throw new Error('所选消息的会话 ID 与目标 Bot 会话不匹配，已拦截跨会话发送');
      }
      const currentDest = telegramVault!.getPublicDestinationInfo();
      const recordedBotId =
        typeof targetMsg.meta?.botId === 'string' ? targetMsg.meta.botId.trim() : '';
      if (!recordedBotId || !currentDest.botId || recordedBotId !== currentDest.botId) {
        throw new Error(
          '所选消息缺少受验证 Bot ID 或与当前已配置 Bot 不一致，已拦截发送（请改用剪贴板复制草稿）'
        );
      }
      const sent = await sendTelegramBotReply(telegramVault!, text, {
        ...telegramBotFetchOptsOverride,
        expectedChatId,
      });
      return { ...sent, ...(await echoReply(messageId, text, 'sent')) };
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:sendWhatsAppReply',
    IpcSchemas.sendWhatsAppReply,
    async ({ chatId, text, messageId }) => {
      const message = await requireLedger().call<MessageRecord | null>('getMessage', { messageId });
      const target = message && whatsAppReplyTarget(message);
      if (!target || target.chatId !== chatId) throw Error(whatsAppMismatch);
      const { workbench } = await requireLedger().call<{ workbench: WorkbenchSettings }>(
        'getSettings'
      );
      if (
        !workbench.whatsappSidecarEnabled ||
        target.sidecarEndpoint !== workbench.whatsappSidecarUrl
      )
        throw Error(whatsAppMismatch);
      const sent = await bridgeManager!.whatsappSidecar.sendSingleChatManualReply(chatId, text, {
        accountId: target.accountId,
        sidecarEndpoint: target.sidecarEndpoint,
        configuredEndpoint: workbench.whatsappSidecarUrl,
      });
      return {
        ...sent,
        ...(await echoReply(messageId, text, sent.remoteConfirmed ? 'sent' : 'submitted')),
      };
    }
  );

  registerVerifiedIpcHandler(
    'meridian:copilot:getThread',
    IpcSchemas.getCopilotThread,
    async ({ contextKind, contextId }) => {
      return requireLedger().call('getCopilotThread', { contextKind, contextId });
    }
  );

  registerVerifiedIpcHandler('meridian:copilot:ask', IpcSchemas.askCopilot, async (payload) => {
    return requireLedger().call('askCopilot', payload, forwardDshProgress);
  });

  registerVerifiedIpcHandler('meridian:copilot:purgeHistory', IpcSchemas.empty, async () => {
    return requireLedger().call('purgeCopilotHistory', {});
  });

  registerVerifiedIpcHandler('meridian:settings:get', IpcSchemas.empty, async () => {
    return requireLedger().call('getSettings', {});
  });

  registerVerifiedIpcHandler(
    'meridian:settings:saveWorkbench',
    IpcSchemas.saveWorkbenchSettings,
    async ({ settings }) => {
      const { workbench: before } = await requireLedger().call<{ workbench: WorkbenchSettings }>(
        'getSettings'
      );
      if (settings.notesDirectory && settings.notesDirectory !== before.notesDirectory)
        throw new Error('Choose the notes directory using the native dialog');
      const saved = await requireLedger().call<WorkbenchSettings>('saveWorkbenchSettings', {
        settings,
      });
      if (
        before.whatsappSidecarEnabled !== saved.whatsappSidecarEnabled ||
        before.whatsappSidecarUrl !== saved.whatsappSidecarUrl ||
        JSON.stringify(before.telegramPublicChannels) !== JSON.stringify(saved.telegramPublicChannels)
      ) {
        await bridgeManager?.applySettings(saved);
      }
      if (before.dshModel !== saved.dshModel || before.dshProvider !== saved.dshProvider) {
        dshSnapshot = undefined;
        backgroundHealth();
      }
      return saved;
    }
  );

  registerVerifiedIpcHandler('meridian:dsh:status', IpcSchemas.empty, async () => {
    return requireLedger().call('getDshStatus', {});
  });

  registerVerifiedIpcHandler(
    'meridian:stage:loadEmbedded',
    IpcSchemas.loadEmbeddedStage,
    async ({ target, url: targetUrl }) => {
      if (!mediaViews) {
        throw new Error('Media stage manager unavailable');
      }
      if (target === 'media') {
        return mediaViews.safeLoadMediaURL(targetUrl, { timeoutMs: 25_000 });
      }
      return mediaViews.safeLoadPdfURL(targetUrl);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:stage:syncGeometry',
    IpcSchemas.syncStageGeometry,
    async (payload) => {
      if (isShuttingDown || !mediaViews) {
        return {
          activeTarget: null,
          currentUrl: null,
          isLoading: false,
          lastBlockedUrl: null,
          visible: false,
          embeddedFocused: false,
        };
      }
      return mediaViews.syncGeometry(payload);
    }
  );

  registerVerifiedIpcHandler('meridian:stage:exitFullscreen', IpcSchemas.empty, async () => {
    if (!mediaViews || isShuttingDown) throw new Error('Stage unavailable');
    return mediaViews.exitEmbeddedFullscreen();
  });

  registerVerifiedIpcHandler('meridian:stage:closeEmbedded', IpcSchemas.empty, async () => {
    if (isShuttingDown || !mediaViews) {
      return {
        activeTarget: null,
        currentUrl: null,
        isLoading: false,
        lastBlockedUrl: null,
        visible: false,
        embeddedFocused: false,
      };
    }
    return mediaViews.closeEmbeddedStage();
  });

  registerVerifiedIpcHandler(
    'meridian:shell:openExternal',
    IpcSchemas.openExternal,
    async ({ url: targetUrl }) => {
      const validated = validateExternalHttpsUrl(targetUrl);
      await shell.openExternal(validated);
      return { opened: true };
    }
  );
}

async function createWorkbenchWindow(
  pdfCacheDir: string,
  isVisualGate: boolean
): Promise<BrowserWindow> {
  const authorizedDocTarget = trustedDevServerOrigin ?? allowedDistIndexFileUrl;
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 860,
    minHeight: 620,
    title: 'Meridian Workbench · 子午线个人工作台',
    backgroundColor: '#0c0d10',
    autoHideMenuBar: true,
    show: false,
    // Electron 40 requires `paintWhenInitiallyHidden: true` (the default) whenever `show: false` so initial
    // painting proceeds and `ready-to-show` fires reliably on desktop startup!
    paintWhenInitiallyHidden: true,
    webPreferences: {
      preload: preloadCjsPath,
      additionalArguments: [`--meridian-trusted-doc=${authorizedDocTarget}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      offscreen: isVisualGate,
    },
  });

  win.webContents.session.setPermissionCheckHandler(() => false);
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false);
  });
  win.webContents.session.setDevicePermissionHandler(() => false);
  win.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
    callback({
      cancel: false,
      requestHeaders: stripPdfRequestAuthHeaders(details.requestHeaders),
    });
  });
  win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      cancel: false,
      responseHeaders: stripPdfResponseCookieHeaders(details.responseHeaders),
    });
  });

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (
      !isTrustedWorkbenchFrameUrl(targetUrl, allowedDistIndexFileUrl, trustedDevServerOrigin)
    ) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (
      !isTrustedWorkbenchFrameUrl(targetUrl, allowedDistIndexFileUrl, trustedDevServerOrigin)
    ) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-frame-navigate', (details) => {
    if (
      !isTrustedWorkbenchFrameUrl(
        details.url,
        allowedDistIndexFileUrl,
        trustedDevServerOrigin
      )
    ) {
      details.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(({ url: popupUrl }) => {
    try {
      const cleanUrl = validateExternalHttpsUrl(popupUrl);
      void shell.openExternal(cleanUrl);
    } catch {
      // Blocked non-HTTPS or unsafe popup URL
    }
    return { action: 'deny' };
  });

  // Assign `mainWindow` BEFORE initiating `loadFile()` / `loadURL()` so early renderer mount IPC
  // never fails the trusted mainWindow sender guard (`P1-02`)!
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  mediaViews = new MediaViewsManager(
    win,
    pdfCacheDir,
    (shortcutAction: GlobalShortcutAction) => {
      sendToMainWindow('meridian:event:globalShortcut', shortcutAction);
    },
    (stageSnapshot: StageStateSnapshot) => {
      sendToMainWindow('meridian:event:stageState', stageSnapshot);
    },
    { isOffscreenGate: isVisualGate }
  );

  registerMeridianPdfProtocol(mediaViews.pdfSession, pdfCacheDir);

  let hasRevealedWindow = false;
  const revealWindowIfDesktopMode = () => {
    if (isVisualGate || hasRevealedWindow || win.isDestroyed()) {
      return;
    }
    if (typeof win.isVisible === 'function' && win.isVisible()) {
      hasRevealedWindow = true;
      return;
    }
    hasRevealedWindow = true;
    win.show();
  };

  win.once('ready-to-show', () => {
    revealWindowIfDesktopMode();
  });

  try {
    if (trustedDevServerOrigin) {
      await win.loadURL(trustedDevServerOrigin);
    } else {
      await win.loadFile(distIndexHtmlPath);
    }
  } catch (loadErr) {
    if (mainWindow === win) {
      mainWindow = null;
    }
    throw loadErr;
  }

  // Guarantee ordinary desktop window visibility immediately upon trusted document load completion,
  // even if `ready-to-show` fired synchronously or was deferred by a Wayland compositor.
  revealWindowIfDesktopMode();

  return win;
}

export async function shutdownGracefully(): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  try {
    mediaViews?.destroy();
    mediaViews = null;
  } catch {
    // ignore view cleanup error
  }
  try {
    await bridgeManager?.stop();
  } catch {
    // ignore bridge stop error
  }
  try {
    await ledgerClient?.shutdown();
  } catch {
    // ignore worker shutdown error
  }
  if (autoAllocatedVisualGateDir) {
    const dirToClean = autoAllocatedVisualGateDir;
    autoAllocatedVisualGateDir = null;
    try {
      fs.rmSync(dirToClean, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

import {
  VISUAL_GATE_DISPOSABLE_SENTINEL,
  resolveActiveVisualGateOutDir,
  resolveCanonicalPathAllowingNonExistentLeaf,
  resolveWorkbenchLedgerDataDir,
  verifyCanonicalDisposableVisualGateDir,
} from '../shared/visual-gate-policy.js';
export {
  VISUAL_GATE_DISPOSABLE_SENTINEL,
  resolveActiveVisualGateOutDir,
  resolveCanonicalPathAllowingNonExistentLeaf,
  resolveWorkbenchLedgerDataDir,
  verifyCanonicalDisposableVisualGateDir,
};

let autoAllocatedVisualGateDir: string | null = null;

export async function bootMeridianApp(): Promise<void> {
  isShuttingDown = false;
  const userDataDir = app.getPath('userData');
  let resolvedLedgerDir: ReturnType<typeof resolveWorkbenchLedgerDataDir>;
  try {
    resolvedLedgerDir = resolveWorkbenchLedgerDataDir({
      envDataDir: process.env.MERIDIAN_DATA_DIR,
      visualGateOutDir: process.env.MERIDIAN_VISUAL_GATE_OUT_DIR,
      userDataDir,
    });
  } catch (err) {
    const diagnostic = err instanceof Error ? err.message : String(err);
    console.error('[Meridian Fatal Visual-Gate Isolation Gate]', diagnostic);
    app.exit(1);
    return;
  }
  const dataDir = resolvedLedgerDir.dataDir;
  const activeVisualGateOutDir = resolvedLedgerDir.activeVisualGateOutDir;
  autoAllocatedVisualGateDir = resolvedLedgerDir.autoAllocatedVisualGateDir;
  const pdfCacheDir = path.join(dataDir, 'pdfs');
  fs.mkdirSync(pdfCacheDir, { recursive: true, mode: 0o700 });

  // Validate startup origin and SQLite WAL + FTS5 capabilities BEFORE opening any window (`P0-01`, §2.1)
  try {
    trustedDevServerOrigin = resolveTrustedDevServerOrigin(
      process.env.MERIDIAN_DEV_SERVER_URL,
      app.isPackaged
    );
    verifyRuntimeAndSqliteCapabilities(path.join(dataDir, 'meridian.sqlite'));
  } catch (err) {
    const diagnostic = err instanceof Error ? err.message : String(err);
    if (process.env.MERIDIAN_HEADLESS_TEST !== '1') {
      dialog.showErrorBox(
        'Meridian Workbench 启动安全/运行时自检失败',
        `当前启动配置或 Electron / SQLite 环境未通过安全校验：\n\n${diagnostic}`
      );
    }
    console.error('[Meridian Fatal Startup Gate]', diagnostic);
    app.exit(1);
    return;
  }

  if (!ledgerClient) {
    ledgerClient = new LedgerWorkerClient(workerJsUrl, dataDir, 'meridian.sqlite', {
      durableUserDataDir: userDataDir,
    });
  }
  telegramVault = new TelegramCredentialVault(dataDir, {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    getSelectedStorageBackend: () =>
      typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unknown',
    encryptString: (plain) => safeStorage.encryptString(plain),
    decryptString: (cipher) => safeStorage.decryptString(cipher),
  });

  if (!bridgeManager) {
    bridgeManager = new BridgeManager({
      dataDir,
      ledger: {
        ingestMessage: (message) =>
          ledgerClient!.call<{
            record: MessageRecord;
            inserted: boolean;
            unreadCounts?: Record<PartitionId, number>;
          }>('ingestMessage', { message }),
        getWorkbenchSettings: async () => {
          const res = await ledgerClient!.call<{ workbench: WorkbenchSettings }>('getSettings', {});
          return res.workbench;
        },
      },
      writeClipboard: (text) => {
        clipboard.writeText(text);
      },
    });
  }

  bridgeManager.on('health', (health: Record<MessagePlatform, BridgeHealth>) => {
    sendToMainWindow('meridian:event:bridgeHealth', health);
  });
  bridgeManager.on(
    'message',
    (ingested: { record: MessageRecord; unreadCounts?: Record<PartitionId, number> }) => {
      sendToMainWindow('meridian:event:incomingMessage', ingested);
    }
  );

  registerAllIpcHandlers(activeVisualGateOutDir !== null);
  const offscreen = activeVisualGateOutDir !== null && process.env.MERIDIAN_GRAPHICAL_GATE !== '1';
  const win = await createWorkbenchWindow(pdfCacheDir, offscreen);
  await bridgeManager.start().catch((err) => {
    console.warn('[Meridian BridgeManager startup warning]', err);
  });

  if (activeVisualGateOutDir !== null) {
    void runVisualGateSuite({
      win,
      mediaViews: mediaViews!,
      ledgerClient: ledgerClient!,
      bridgeManager: bridgeManager!,
      dataDir,
      pdfCacheDir,
      outDir: activeVisualGateOutDir,
    }).catch((err) => {
      console.error('[Meridian Visual Gate Failed]', err);
      app.exit(1);
    });
  }
}

if (process.env.MERIDIAN_IMPORT_ONLY !== '1') {
  if (resolveActiveVisualGateOutDir(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR) !== null) {
    app.disableHardwareAcceleration();
  }
  app.on('before-quit', (event) => {
    if (!isShuttingDown) {
      event.preventDefault();
      void shutdownGracefully().finally(() => {
        app.exit(0);
      });
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  void app.whenReady().then(bootMeridianApp);
}
