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
import type {
  BridgeHealth,
  DiscoverySettings,
  DshStatusInfo,
  MessagePlatform,
  MessageRecord,
  PartitionId,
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
  buildManualUpsertSourceInput,
  hasForbiddenUrlChars,
  isTrustedWorkbenchFrameUrl,
  isVerifiedMainFrameSenderSnapshot,
  serveMeridianPdfRequest,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
  validateExternalHttpsUrl,
} from './security-policy.js';
import { runAuthenticatedSessionSync } from './session-sync.js';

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
const allowedDistIndexFileUrl = url.pathToFileURL(distIndexHtmlPath).toString();
const preloadCjsPath = path.join(currentDir, 'preload.cjs');
const workerJsUrl = url.pathToFileURL(path.join(currentDir, '../core/ledger-worker.js'));

const devServerOrigin =
  process.env.MERIDIAN_DEV_SERVER_URL && !hasForbiddenUrlChars(process.env.MERIDIAN_DEV_SERVER_URL)
    ? process.env.MERIDIAN_DEV_SERVER_URL
    : undefined;

let mainWindow: BrowserWindow | null = null;
let mediaViews: MediaViewsManager | null = null;
let ledgerClient: LedgerWorkerClient | null = null;
let bridgeManager: BridgeManager | null = null;
let telegramVault: TelegramCredentialVault | null = null;
let telegramBotOffset = 0;
let isShuttingDown = false;

function sendToMainWindow(channel: string, payload: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return;
  }
  mainWindow.webContents.send(channel, payload);
}

/**
 * Serves cached local PDFs strictly inside `pdfCacheDir` over `meridian-pdf://local/<sha256>.pdf`
 * from a single `O_NOFOLLOW` file descriptor (verifying `isFile()`, `%PDF-` magic header, and
 * supporting HTTP `Range: bytes=start-end` for Chromium PDFium without TOCTOU).
 */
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
    devServerOrigin,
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
    });
  };

  registerVerifiedIpcHandler('meridian:bootstrap', IpcSchemas.bootstrap, async ({ forceSync }) => {
    const ledger = requireLedger();
    const base = await ledger.call<{
      seedReport: {
        seededSources: number;
        syncedSources: number;
        upsertedItems: number;
        errors: string[];
      };
      unreadCounts: Record<PartitionId, number>;
      settings: WorkbenchSettings;
      discoverySettings: DiscoverySettings;
    }>('bootstrap', { forceSync: Boolean(forceSync) });
    const dshStatus = await ledger.call<DshStatusInfo>('getDshStatus', {});
    return {
      ...base,
      bridgeHealth: bridgeManager!.getHealthSnapshot(),
      telegramVault: telegramVault!.getStatus(),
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
      const sourceInput = buildManualUpsertSourceInput(kind, urlOrHandle, title);
      return requireLedger().call('addSource', { source: sourceInput });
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
        platform: 'podcast_rss',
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
    const vaultStatus = telegramVault!.getStatus();
    if (vaultStatus.configured && vaultStatus.mode === 'bot') {
      try {
        const botPoll = await pollTelegramBotUpdates(telegramVault!, telegramBotOffset);
        telegramBotOffset = botPoll.nextOffset;
        for (const msg of botPoll.messages) {
          const saved = await ledger.call<{
            record: MessageRecord;
            inserted: boolean;
            unreadCounts?: Record<PartitionId, number>;
          }>('ingestMessage', { message: msg });
          if (saved.inserted) {
            botIngested += 1;
            sendToMainWindow('meridian:event:incomingMessage', saved);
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
      return telegramVault!.getStatus();
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:saveTelegramVault',
    IpcSchemas.saveTelegramVault,
    async ({ credentials }) => {
      return telegramVault!.saveCredentials(credentials);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:clearTelegramVault',
    IpcSchemas.empty,
    async () => {
      telegramVault!.clearCredentials();
      telegramBotOffset = 0;
      return telegramVault!.getStatus();
    }
  );

  registerVerifiedIpcHandler(
    'meridian:bridges:sendTelegramBotReply',
    IpcSchemas.sendTelegramBotReply,
    async ({ text }) => {
      return sendTelegramBotReply(telegramVault!, text);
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
        return mediaViews.safeLoadMediaURL(targetUrl);
      }
      return mediaViews.safeLoadPdfURL(targetUrl);
    }
  );

  registerVerifiedIpcHandler(
    'meridian:stage:syncGeometry',
    IpcSchemas.syncStageGeometry,
    async (payload) => {
      if (!mediaViews) {
        throw new Error('Media stage manager unavailable');
      }
      return mediaViews.syncGeometry(payload);
    }
  );

  registerVerifiedIpcHandler('meridian:stage:closeEmbedded', IpcSchemas.empty, async () => {
    if (!mediaViews) {
      throw new Error('Media stage manager unavailable');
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

async function createWorkbenchWindow(pdfCacheDir: string): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 860,
    minHeight: 620,
    title: 'Meridian Workbench · 子午线个人工作台',
    backgroundColor: '#0c0d10',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: preloadCjsPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  });

  // Default-deny all web & device permissions and strip third-party tracking cookies on the Workbench chrome session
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

  // Lock top-level & frame navigations on the main Workbench chrome strictly to `dist/index.html` (or explicit dev server)
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedWorkbenchFrameUrl(targetUrl, allowedDistIndexFileUrl, devServerOrigin)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isTrustedWorkbenchFrameUrl(targetUrl, allowedDistIndexFileUrl, devServerOrigin)) {
      event.preventDefault();
    }
  });
  win.webContents.on('will-frame-navigate', (details) => {
    if (!isTrustedWorkbenchFrameUrl(details.url, allowedDistIndexFileUrl, devServerOrigin)) {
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

  mediaViews = new MediaViewsManager(
    win,
    pdfCacheDir,
    (shortcutAction: GlobalShortcutAction) => {
      sendToMainWindow('meridian:event:globalShortcut', shortcutAction);
    },
    (stageSnapshot: StageStateSnapshot) => {
      sendToMainWindow('meridian:event:stageState', stageSnapshot);
    }
  );

  // Register `meridian-pdf://` EXCLUSIVELY on the isolated cookie-free `pdfSession`
  registerMeridianPdfProtocol(mediaViews.pdfSession, pdfCacheDir);

  win.once('ready-to-show', () => {
    win.show();
  });

  if (devServerOrigin) {
    await win.loadURL(devServerOrigin);
  } else {
    await win.loadFile(distIndexHtmlPath);
  }

  return win;
}

async function shutdownGracefully(): Promise<void> {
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
}

async function bootMeridianApp(): Promise<void> {
  const dataDir = process.env.MERIDIAN_DATA_DIR
    ? path.resolve(process.env.MERIDIAN_DATA_DIR)
    : path.join(app.getPath('userData'), 'ledger');
  const pdfCacheDir = path.join(dataDir, 'pdfs');
  fs.mkdirSync(pdfCacheDir, { recursive: true, mode: 0o700 });

  // Mandatory Pinned Runtime & SQLite WAL + FTS5 Startup Gate (`docs/ARCHITECTURE.md` §2.1)
  try {
    verifyRuntimeAndSqliteCapabilities(path.join(dataDir, 'meridian.sqlite'));
  } catch (err) {
    const diagnostic = err instanceof Error ? err.message : String(err);
    if (process.env.MERIDIAN_HEADLESS_TEST !== '1') {
      dialog.showErrorBox(
        'Meridian Workbench 运行时自检失败',
        `当前 Electron / SQLite 环境未通过 WAL + FTS5 启动校验：\n\n${diagnostic}`
      );
    }
    console.error('[Meridian Fatal Startup Gate]', diagnostic);
    app.exit(1);
    return;
  }

  ledgerClient = new LedgerWorkerClient(workerJsUrl, dataDir);
  telegramVault = new TelegramCredentialVault(dataDir, {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    getSelectedStorageBackend: () =>
      typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unknown',
    encryptString: (plain) => safeStorage.encryptString(plain),
    decryptString: (cipher) => safeStorage.decryptString(cipher),
  });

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
  mainWindow = await createWorkbenchWindow(pdfCacheDir);
  void bridgeManager.start().catch((err) => {
    console.warn('[Meridian BridgeManager startup warning]', err);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Guard startup when imported purely for unit testing
if (process.env.MERIDIAN_IMPORT_ONLY !== '1') {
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
