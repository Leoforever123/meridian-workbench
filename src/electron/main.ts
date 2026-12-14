import fs from 'node:fs';
import os from 'node:os';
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
import { runAuthenticatedSessionSync } from './session-sync.js';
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

function assertTrustedMainFrameSender(event: IpcMainInvokeEvent): void {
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

function registerAllIpcHandlers(): void {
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

  registerVerifiedIpcHandler('meridian:bootstrap', IpcSchemas.bootstrap, async ({ forceSync }) => {
    const ledger = requireLedger();
    const base = await ledger.call<{
      seedReport: SeedSyncReport;
      unreadCounts: Record<PartitionId, number>;
      settings: WorkbenchSettings;
      discoverySettings: DiscoverySettings;
    }>('bootstrap', { forceSync: Boolean(forceSync) });
    const dshStatus = await ledger.call<DshStatusInfo>('getDshStatus', {});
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
      const prepared = prepareManualSourceAddition(kind, urlOrHandle, title);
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
    'meridian:sources:syncSession',
    IpcSchemas.syncSession,
    async ({ platform }) => {
      if (!mediaViews) {
        throw new Error('Media stage manager unavailable');
      }
      return runAuthenticatedSessionSync(platform, mediaViews, requireLedger());
    }
  );

  registerVerifiedIpcHandler(
    'meridian:sources:resolveAmbiguousPodcast',
    IpcSchemas.resolveAmbiguousPodcast,
    async ({ title, feedUrl, siteUrl, artworkUrl }) => {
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
      };
      return requireLedger().call('addSource', { source });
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
    IpcSchemas.messageById,
    async ({ messageId }) => {
      return requireLedger().call('triageMessage', { messageId });
    }
  );

  registerVerifiedIpcHandler('meridian:bridges:health', IpcSchemas.empty, async () => {
    return bridgeManager!.getHealthSnapshot();
  });

  registerVerifiedIpcHandler('meridian:bridges:selfTestDbus', IpcSchemas.empty, async () => {
    return bridgeManager!.triggerDbusSelfTest();
  });

  registerVerifiedIpcHandler(
    'meridian:bridges:copyAndFocus',
    IpcSchemas.copyAndFocus,
    async ({ platform, draftText }) => {
      return bridgeManager!.copyDraftAndSwitchToApp(platform, draftText);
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
      return sendTelegramBotReply(telegramVault!, text, {
        ...telegramBotFetchOptsOverride,
        expectedChatId,
      });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:sendWhatsAppReply',
    IpcSchemas.sendWhatsAppReply,
    async ({ chatId, text }) => {
      return bridgeManager!.whatsappSidecar.sendSingleChatManualReply(chatId, text);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:copilot:getThread',
    IpcSchemas.getCopilotThread,
    async ({ contextKind, contextId }) => {
      return requireLedger().call('getCopilotThread', { contextKind, contextId });
    }
  );

  registerVerifiedIpcHandler(
    'meridian:copilot:ask',
    IpcSchemas.askCopilot,
    async ({ contextKind, contextId, question }) => {
      return requireLedger().call(
        'askCopilot',
        { contextKind, contextId, question },
        forwardDshProgress
      );
    }
  );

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
      const saved = await requireLedger().call<WorkbenchSettings>('saveWorkbenchSettings', {
        settings,
      });
      await bridgeManager?.applySettings(saved);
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
  VISUAL_GATE_DIR_PREFIX,
  VISUAL_GATE_DISPOSABLE_SENTINEL,
  resolveActiveVisualGateOutDir,
  verifyCanonicalDisposableVisualGateDir,
} from '../shared/visual-gate-policy.js';
export {
  VISUAL_GATE_DISPOSABLE_SENTINEL,
  resolveActiveVisualGateOutDir,
  verifyCanonicalDisposableVisualGateDir,
};

let autoAllocatedVisualGateDir: string | null = null;

export function resolveWorkbenchLedgerDataDir(options: {
  envDataDir?: string;
  visualGateOutDir?: string;
  userDataDir: string;
  tmpBaseDir?: string;
}): { dataDir: string; autoAllocatedVisualGateDir: string | null; activeVisualGateOutDir: string | null } {
  const userDataRoot = path.resolve(options.userDataDir);
  const durableLedgerDir = path.join(userDataRoot, 'ledger');
  const activeVisualGateOutDir = resolveActiveVisualGateOutDir(options.visualGateOutDir);

  if (activeVisualGateOutDir !== null) {
    if (options.envDataDir && options.envDataDir.trim().length > 0) {
      const verified = verifyCanonicalDisposableVisualGateDir({
        candidateDir: options.envDataDir,
        durableRoots: [userDataRoot, durableLedgerDir],
      });
      if (verified.ok && verified.canonicalDir) {
        return {
          dataDir: verified.canonicalDir,
          autoAllocatedVisualGateDir: null,
          activeVisualGateOutDir,
        };
      }
    }

    const rawBaseTmp =
      options.tmpBaseDir ??
      process.env.MERIDIAN_TMP_DIR ??
      (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const canonicalBaseTmp = fs.existsSync(rawBaseTmp)
      ? fs.realpathSync(rawBaseTmp)
      : path.resolve(rawBaseTmp);
    const disposableDir = fs.mkdtempSync(
      path.join(canonicalBaseTmp, VISUAL_GATE_DIR_PREFIX)
    );
    fs.writeFileSync(
      path.join(disposableDir, VISUAL_GATE_DISPOSABLE_SENTINEL),
      'disposable-visual-gate\n',
      { mode: 0o600 }
    );
    const allocatedVerify = verifyCanonicalDisposableVisualGateDir({
      candidateDir: disposableDir,
      durableRoots: [userDataRoot, durableLedgerDir],
    });
    if (!allocatedVerify.ok || !allocatedVerify.canonicalDir) {
      fs.rmSync(disposableDir, { recursive: true, force: true });
      throw new Error(
        `Failed to allocate isolated visual-gate ledger directory: ${allocatedVerify.reason ?? 'unknown'}`
      );
    }
    return {
      dataDir: allocatedVerify.canonicalDir,
      autoAllocatedVisualGateDir: allocatedVerify.canonicalDir,
      activeVisualGateOutDir,
    };
  }

  return {
    dataDir:
      options.envDataDir && options.envDataDir.trim().length > 0
        ? path.resolve(options.envDataDir)
        : durableLedgerDir,
    autoAllocatedVisualGateDir: null,
    activeVisualGateOutDir: null,
  };
}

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

  registerAllIpcHandlers();
  const win = await createWorkbenchWindow(pdfCacheDir, activeVisualGateOutDir !== null);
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
