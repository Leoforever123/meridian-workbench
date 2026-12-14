import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import url from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord } from '../src/shared/types.js';

interface MockSessionState {
  partition: string;
  permissionCheck?: (...args: unknown[]) => boolean;
  permissionRequest?: (...args: unknown[]) => void;
  beforeSendHeaders?: (
    details: { requestHeaders: Record<string, string> },
    cb: (res: { cancel: boolean; requestHeaders: Record<string, string> }) => void
  ) => void;
  headersReceived?: (
    details: {
      url: string;
      resourceType?: string;
      statusCode?: number;
      responseHeaders?: Record<string, string[]>;
    },
    cb: (res: { cancel: boolean; responseHeaders?: Record<string, string[]> }) => void
  ) => void;
  clearStorageHook?: () => Promise<void>;
  clearCount: number;
}

class MockWebContents extends EventEmitter {
  currentUrl = 'about:blank';
  loading = false;
  destroyed = false;
  windowOpenHandler?: (details: { url: string }) => { action: string };
  loadHook?: (targetUrl: string) => Promise<void>;
  focused = false;

  getURL(): string {
    return this.currentUrl;
  }
  isLoading(): boolean {
    return this.loading;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  stop(): void {
    this.loading = false;
  }
  focus(): void {
    this.focused = true;
    this.emit('focus');
  }
  blur(): void {
    this.focused = false;
    this.emit('blur');
  }
  close(): void {
    this.destroyed = true;
  }
  setWindowOpenHandler(fn: (details: { url: string }) => { action: string }): void {
    this.windowOpenHandler = fn;
  }
  async loadURL(targetUrl: string): Promise<void> {
    this.loading = true;
    this.emit('did-start-loading');
    if (this.loadHook) {
      await this.loadHook(targetUrl);
    }
    this.currentUrl = targetUrl;
    this.loading = false;
    this.emit('did-navigate', {}, targetUrl);
    this.emit('did-finish-load');
    this.emit('did-stop-loading');
  }
}

const mockSessions = new Map<string, MockSessionState>();
const createdViews: Array<{
  visible: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  webContents: MockWebContents;
}> = [];
const screenEmitter = new EventEmitter();
const ipcHandlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
const createdWindows: MockBrowserWindowInstance[] = [];
const appExitCodes: number[] = [];
let nextLoadFileHook: ((win: MockBrowserWindowInstance, filePath: string) => Promise<void>) | null =
  null;

interface MockBrowserWindowInstance extends EventEmitter {
  destroyed: boolean;
  webContents: MockWebContents & {
    mainFrame: { url: string };
    sentEvents: Array<{ channel: string; payload: unknown }>;
    send: (channel: string, payload: unknown) => void;
    getZoomFactor: () => number;
    session: ReturnType<typeof getOrCreateMockSession>;
  };
  contentView: {
    addChildView: () => void;
    removeChildView: () => void;
  };
  isDestroyed: () => boolean;
  getContentBounds: () => { x: number; y: number; width: number; height: number };
  show: () => void;
  loadFile: (filePath: string) => Promise<void>;
  loadURL: (targetUrl: string) => Promise<void>;
}

function getOrCreateMockSession(partition: string) {
  let st = mockSessions.get(partition);
  if (!st) {
    st = { partition, clearCount: 0 };
    mockSessions.set(partition, st);
  }
  return {
    protocol: {
      handle: () => {},
    },
    setPermissionCheckHandler(fn: (...args: unknown[]) => boolean) {
      st!.permissionCheck = fn;
    },
    setPermissionRequestHandler(fn: (...args: unknown[]) => void) {
      st!.permissionRequest = fn;
    },
    setDevicePermissionHandler() {},
    webRequest: {
      onBeforeSendHeaders(fn: MockSessionState['beforeSendHeaders']) {
        st!.beforeSendHeaders = fn;
      },
      onHeadersReceived(fn: MockSessionState['headersReceived']) {
        st!.headersReceived = fn;
      },
    },
    async clearStorageData() {
      st!.clearCount += 1;
      if (st!.clearStorageHook) {
        await st!.clearStorageHook();
      }
    },
  };
}

vi.mock('electron', () => {
  class WebContentsView {
    visible = false;
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    webContents = new MockWebContents();
    constructor(_opts: unknown) {
      createdViews.push(this);
    }
    setVisible(v: boolean): void {
      this.visible = v;
    }
    getVisible(): boolean {
      return this.visible;
    }
    setBounds(b: { x: number; y: number; width: number; height: number }): void {
      this.bounds = b;
    }
  }

  class BrowserWindow extends EventEmitter {
    destroyed = false;
    webContents: MockBrowserWindowInstance['webContents'];
    contentView = {
      addChildView() {},
      removeChildView() {},
    };

    constructor(_opts: unknown) {
      super();
      const sentEvents: Array<{ channel: string; payload: unknown }> = [];
      const baseWc = new MockWebContents();
      this.webContents = Object.assign(baseWc, {
        mainFrame: { url: 'about:blank' },
        sentEvents,
        send: (channel: string, payload: unknown) => {
          sentEvents.push({ channel, payload });
        },
        getZoomFactor: () => 1,
        session: getOrCreateMockSession('default'),
      });
      createdWindows.push(this as unknown as MockBrowserWindowInstance);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    getContentBounds() {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }

    show(): void {}

    async loadFile(filePath: string): Promise<void> {
      const fileUrl = url.pathToFileURL(filePath).toString();
      this.webContents.currentUrl = fileUrl;
      this.webContents.mainFrame.url = fileUrl;
      if (nextLoadFileHook) {
        await nextLoadFileHook(this as unknown as MockBrowserWindowInstance, filePath);
      }
    }

    async loadURL(targetUrl: string): Promise<void> {
      this.webContents.currentUrl = targetUrl;
      this.webContents.mainFrame.url = targetUrl;
    }
  }

  return {
    BrowserWindow,
    WebContentsView,
    app: {
      isPackaged: false,
      getPath: () => os.tmpdir(),
      exit: (code = 0) => {
        appExitCodes.push(code);
      },
      quit: () => {},
      on: () => {},
      whenReady: async () => {},
    },
    clipboard: {
      writeText: () => {},
    },
    dialog: {
      showErrorBox: () => {},
    },
    ipcMain: {
      handle: (channel: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) => {
        ipcHandlers.set(channel, fn);
      },
    },
    protocol: {
      registerSchemesAsPrivileged: () => {},
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'kwallet6',
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
    },
    shell: {
      openExternal: async () => {},
    },
    screen: {
      on: (ev: string, fn: (...args: unknown[]) => void) => screenEmitter.on(ev, fn),
      off: (ev: string, fn: (...args: unknown[]) => void) => screenEmitter.off(ev, fn),
    },
    session: {
      fromPartition(partition: string) {
        return getOrCreateMockSession(partition);
      },
    },
  };
});

describe('Stage 4 — MediaViewsManager Lifecycle, Stage Ownership, Cancel-on-Close & Focus Isolation', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    createdViews.length = 0;
    createdWindows.length = 0;
    ipcHandlers.clear();
    appExitCodes.length = 0;
    nextLoadFileHook = null;
    mockSessions.clear();
    delete process.env.MERIDIAN_DEV_SERVER_URL;
    delete process.env.MERIDIAN_DATA_DIR;
    delete process.env.MERIDIAN_HEADLESS_TEST;
    while (cleanupDirs.length > 0) {
      fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('blocks hidden-view popups from stealing stage ownership (P1-03), cancels pending PDF loads on close (P1-04), enforces remote PDF MIME (P1-07), and tracks true focus + IME shortcuts (P1-23, P1-25)', async () => {
    const { MediaViewsManager, MEDIA_PARTITION, PDF_EPHEMERAL_PARTITION } = await import(
      '../src/electron/media-views.js'
    );

    const baseTmp =
      process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const pdfDir = fs.mkdtempSync(path.join(baseTmp, 'meridian-mv-lifecycle-'));
    cleanupDirs.push(pdfDir);

    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8');
    const sha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    fs.writeFileSync(path.join(pdfDir, `${sha}.pdf`), pdfBytes, { mode: 0o600 });

    const mainWc = new MockWebContents();
    const fakeMainWindow = Object.assign(new EventEmitter(), {
      webContents: Object.assign(mainWc, {
        getZoomFactor: () => 1,
      }),
      contentView: {
        addChildView: () => {},
        removeChildView: () => {},
      },
      isDestroyed: () => false,
      getContentBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    });

    const shortcuts: string[] = [];
    const snapshots: Array<{
      activeTarget: 'media' | 'pdf' | null;
      visible: boolean;
      embeddedFocused: boolean;
      lastBlockedUrl: string | null;
    }> = [];

    const manager = new MediaViewsManager(
      fakeMainWindow as never,
      pdfDir,
      (act) => shortcuts.push(act),
      (snap) => snapshots.push(snap)
    );

    manager.syncGeometry({
      rect: { x: 528, y: 60, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'media',
      occlusionCount: 0,
    });

    // 1. Load media, then switch to PDF, then deliver an allowed popup from the HIDDEN media view (`P1-03`)
    await manager.safeLoadMediaURL('https://www.bilibili.com/video/BV1xx411c7mD');
    expect(manager.getSnapshot().activeTarget).toBe('media');
    expect(manager.mediaView.getVisible()).toBe(true);

    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    const mediaWc = manager.mediaView.webContents as unknown as MockWebContents;
    const popupDecision = mediaWc.windowOpenHandler!({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    expect(popupDecision).toEqual({ action: 'deny' });
    // Stage ownership MUST remain on PDF; hidden media view MUST remain invisible!
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    // 2. Track true keyboard focus separately from visibility (`P1-23`)
    expect(manager.getSnapshot().visible).toBe(true);
    expect(manager.getSnapshot().embeddedFocused).toBe(false);
    const pdfWc = manager.pdfView.webContents as unknown as MockWebContents;
    pdfWc.focus();
    expect(manager.getSnapshot().embeddedFocused).toBe(true);
    pdfWc.blur();
    expect(manager.getSnapshot().embeddedFocused).toBe(false);

    // 3. Composing IME shortcut inside embedded view MUST NOT dispatch global shortcut (`P1-25`)
    pdfWc.emit(
      'before-input-event',
      { preventDefault: () => {} },
      { type: 'keyDown', key: 'j', control: true, isComposing: true }
    );
    expect(shortcuts).toEqual([]);
    pdfWc.emit(
      'before-input-event',
      { preventDefault: () => {} },
      { type: 'keyDown', key: 'j', control: true, isComposing: false }
    );
    expect(shortcuts).toEqual(['toggle-copilot']);

    // 4. Close stage while `pdfSession.clearStorageData()` is pending -> PDF MUST NOT reappear (`P1-04`)
    const pdfSessionState = mockSessions.get(PDF_EPHEMERAL_PARTITION)!;
    let releaseClearStorage!: () => void;
    pdfSessionState.clearStorageHook = () =>
      new Promise<void>((resolve) => {
        releaseClearStorage = resolve;
      });

    const pendingPdfLoad = manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf#page=2`);
    await Promise.resolve();
    await Promise.resolve();
    // User closes embedded stage while storage clear is still suspended
    manager.closeEmbeddedStage();
    expect(manager.pdfView.getVisible()).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBeNull();

    releaseClearStorage();
    const afterCancelledSnap = await pendingPdfLoad;
    expect(afterCancelledSnap.visible).toBe(false);
    expect(afterCancelledSnap.activeTarget).toBeNull();
    expect(manager.pdfView.getVisible()).toBe(false);
    pdfSessionState.clearStorageHook = undefined;

    // 5. Remote HTML landing page on `arxiv.org` is cancelled by `onHeadersReceived` MIME check (`P1-07`)
    let headerOutcome: { cancel: boolean; responseHeaders?: Record<string, string[]> } | null =
      null;
    pdfSessionState.headersReceived!(
      {
        url: 'https://arxiv.org/abs/2501.00001',
        resourceType: 'mainFrame',
        statusCode: 200,
        responseHeaders: {
          'Content-Type': ['text/html; charset=utf-8'],
          'Set-Cookie': ['session=abc'],
        },
      },
      (res) => {
        headerOutcome = res;
      }
    );
    expect(headerOutcome).toEqual({ cancel: true });

    // Real PDF response passes with `Set-Cookie` stripped
    pdfSessionState.headersReceived!(
      {
        url: 'https://arxiv.org/pdf/2501.00001.pdf',
        resourceType: 'mainFrame',
        statusCode: 200,
        responseHeaders: {
          'Content-Type': ['application/pdf'],
          'Set-Cookie': ['track=1'],
        },
      },
      (res) => {
        headerOutcome = res;
      }
    );
    expect(headerOutcome).toEqual({
      cancel: false,
      responseHeaders: { 'Content-Type': ['application/pdf'] },
    });

    // 6. Scoped Google Auth lifecycle (`P1-01`)
    const mediaSessionState = mockSessions.get(MEDIA_PARTITION)!;
    expect(
      mediaSessionState.permissionCheck!(
        null,
        'fullscreen',
        'https://accounts.google.com/ServiceLogin',
        {}
      )
    ).toBe(false);

    await expect(
      manager.safeLoadMediaURL('https://accounts.google.com/ServiceLogin')
    ).rejects.toThrow();
    await manager.safeLoadMediaURL('https://accounts.google.com/ServiceLogin', {
      allowGoogleAuth: true,
    });
    expect(mediaWc.getURL()).toBe('https://accounts.google.com/ServiceLogin');

    // Navigating back to YouTube automatically exits Google Auth flow
    await manager.safeLoadMediaURL('https://www.youtube.com/feed/channels');
    let preventedAfterAuthExit = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          preventedAfterAuthExit = true;
        },
      },
      'https://myaccount.google.com/security'
    );
    expect(preventedAfterAuthExit).toBe(true);

    manager.destroy();
  });

  it('exercises Main bootMeridianApp directly: rejects untrusted dev origin before loadURL, serves early IPC during pending loadFile, gates outbound push events, enforces verified Telegram Bot reply destination, and resets Bot offset on credential rotation (P0-01, P0-02, P1-02, P1-31)', async () => {
    process.env.MERIDIAN_IMPORT_ONLY = '1';
    process.env.MERIDIAN_HEADLESS_TEST = '1';

    const baseTmp =
      process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const dataDir = fs.mkdtempSync(path.join(baseTmp, 'meridian-main-boot-'));
    cleanupDirs.push(dataDir);
    process.env.MERIDIAN_DATA_DIR = dataDir;

    const mainMod = await import('../src/electron/main.js');
    mainMod.resetMainStateForTesting();

    // 1. Untrusted `MERIDIAN_DEV_SERVER_URL` MUST fail closed BEFORE opening any BrowserWindow (`P0-01`)
    process.env.MERIDIAN_DEV_SERVER_URL = 'https://evil.example:5173/';
    await mainMod.bootMeridianApp();
    expect(appExitCodes).toEqual([1]);
    expect(createdWindows).toHaveLength(0);
    delete process.env.MERIDIAN_DEV_SERVER_URL;
    appExitCodes.length = 0;
    mainMod.resetMainStateForTesting();

    // Prepare mock LedgerWorkerClient & BridgeManager so Main IPC handlers run fast & offline
    const storedMessages = new Map<string, MessageRecord>();
    storedMessages.set('msg_pub_1', {
      id: 'msg_pub_1',
      platform: 'telegram',
      bridgeType: 'telegram_public_web',
      threadName: '@telegram',
      senderName: 'Telegram',
      body: 'Public channel post',
      isRedacted: false,
      receivedAt: '2026-12-13T12:00:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: null,
      aiProvenance: 'none',
      dedupeKey: 'tg:pub:1',
      meta: { channelHandle: 'telegram', postId: '1' },
    });
    storedMessages.set('msg_botA_1', {
      id: 'msg_botA_1',
      platform: 'telegram',
      bridgeType: 'telegram_bot_api',
      threadName: 'Bot A Chat',
      senderName: 'Leo',
      body: 'Message on Bot A',
      isRedacted: false,
      receivedAt: '2026-12-13T12:05:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: null,
      aiProvenance: 'none',
      dedupeKey: 'tg:bot:111111111:1001/1',
      meta: { chatId: '1001', botId: '111111111' },
    });
    storedMessages.set('msg_botB_1', {
      id: 'msg_botB_1',
      platform: 'telegram',
      bridgeType: 'telegram_bot_api',
      threadName: 'Bot B Chat',
      senderName: 'Leo',
      body: 'Message on Bot B',
      isRedacted: false,
      receivedAt: '2026-12-13T12:06:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: null,
      aiProvenance: 'none',
      dedupeKey: 'tg:bot:222222222:2002/1',
      meta: { chatId: '2002', botId: '222222222' },
    });

    const mockLedger = {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'getSettings') {
          return {
            workbench: {
              theme: 'dark',
              dshProvider: 'deepseek-account',
              dshModel: 'deepseek-flash',
              imCloudAiConsent: false,
              whatsappSidecarEnabled: false,
              whatsappSidecarUrl: 'http://127.0.0.1:18440',
              telegramPublicChannels: ['telegram'],
            },
          };
        }
        if (method === 'getMessage') {
          return storedMessages.get(String(params.messageId)) ?? null;
        }
        if (method === 'ingestMessage') {
          const m = params.message as Omit<MessageRecord, 'id' | 'isUnread' | 'priority' | 'aiSummary' | 'aiDraftReply' | 'aiProvenance'>;
          const id = `ing_${storedMessages.size + 1}`;
          const rec: MessageRecord = {
            ...m,
            id,
            isUnread: true,
            priority: 'normal',
            aiSummary: null,
            aiDraftReply: null,
            aiProvenance: 'none',
          };
          storedMessages.set(id, rec);
          return { record: rec, inserted: true };
        }
        return {};
      },
      shutdown: async () => {},
    };

    const mockBridgeMgr = Object.assign(new EventEmitter(), {
      start: async () => {},
      stop: async () => {},
      getHealthSnapshot: () => ({}),
      syncTelegramChannelsNow: async () => ({ syncedChannels: 1, ingestedMessages: 0, errors: [] }),
    });

    const recordedTelegramPaths: string[] = [];
    mainMod.configureMainTestOverrides({
      ledgerClient: mockLedger as never,
      bridgeManager: mockBridgeMgr as never,
      telegramBotFetchOpts: {
        lookupImpl: (async () => [{ address: '149.154.167.220', family: 4 }]) as never,
        requestImpl: ((opts: { path?: string; method?: string }, cb: (res: unknown) => void) => {
          const reqPath = String(opts.path ?? '');
          recordedTelegramPaths.push(reqPath);
          let payload: unknown;
          if (reqPath.includes('/sendMessage')) {
            payload = { ok: true, result: { message_id: 77 } };
          } else if (reqPath.includes('bot111111111')) {
            payload = {
              ok: true,
              result: [
                {
                  update_id: 500,
                  message: {
                    message_id: 10,
                    date: 1765000000,
                    text: 'Hello Bot A',
                    chat: { id: 1001, title: 'Chat A' },
                    from: { first_name: 'Leo' },
                  },
                },
              ],
            };
          } else {
            payload = {
              ok: true,
              result: [
                {
                  update_id: 7,
                  message: {
                    message_id: 1,
                    date: 1765000100,
                    text: 'Hello Bot B fresh offset',
                    chat: { id: 2002, title: 'Chat B' },
                    from: { first_name: 'Leo' },
                  },
                },
              ],
            };
          }
          return Object.assign(new EventEmitter(), {
            write() {
              return true;
            },
            destroy() {},
            end() {
              queueMicrotask(() =>
                cb(
                  Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
                    statusCode: 200,
                    headers: { 'content-type': 'application/json' },
                  })
                )
              );
            },
          });
        }) as never,
      },
    });

    // 2. Suspend `win.loadFile()` while invoking an early renderer IPC call (`P1-02`)
    let releaseLoadFile!: () => void;
    let earlySettingsResult: unknown = null;
    nextLoadFileHook = async (win) => {
      const getSettingsHandler = ipcHandlers.get('meridian:settings:get')!;
      // Trusted early renderer call BEFORE `loadFile()` resolves MUST succeed!
      earlySettingsResult = await getSettingsHandler(
        { sender: win.webContents, senderFrame: win.webContents.mainFrame },
        {}
      );
      // Untrusted senderFrame URL MUST still be rejected!
      await expect(
        getSettingsHandler(
          { sender: win.webContents, senderFrame: { url: 'https://evil.example/' } },
          {}
        )
      ).rejects.toThrow(/IPC rejected/);

      await new Promise<void>((resolve) => {
        releaseLoadFile = resolve;
      });
    };

    const bootPromise = mainMod.bootMeridianApp();
    // Yield microtasks until `loadFile` enters `nextLoadFileHook` and waits on `releaseLoadFile`
    for (let i = 0; i < 8 && !releaseLoadFile; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(earlySettingsResult).toMatchObject({ workbench: { theme: 'dark' } });
    releaseLoadFile();
    await bootPromise;

    const win = createdWindows[0]!;
    expect(win.webContents.mainFrame.url).toBe(mainMod.allowedDistIndexFileUrl);

    // 3. Outbound `sendToMainWindow` origin check (`P0-01`)
    mainMod.sendToMainWindow('meridian:event:globalShortcut', 'open-command-palette');
    expect(win.webContents.sentEvents).toHaveLength(1);
    win.webContents.mainFrame.url = 'https://evil.example/hijack';
    mainMod.sendToMainWindow('meridian:event:globalShortcut', 'toggle-copilot');
    expect(win.webContents.sentEvents).toHaveLength(1); // Dropped!
    win.webContents.mainFrame.url = mainMod.allowedDistIndexFileUrl;

    const trustedEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const saveVaultHandler = ipcHandlers.get('meridian:bridges:saveTelegramVault')!;
    const syncTgHandler = ipcHandlers.get('meridian:bridges:syncTelegram')!;
    const sendTgReplyHandler = ipcHandlers.get('meridian:bridges:sendTelegramBotReply')!;

    // 4. Configure Bot A (`111111111`, `allowedChatId: '1001'`) and poll twice (`P1-31`)
    await saveVaultHandler(trustedEvent, {
      credentials: {
        mode: 'bot',
        botToken: '111111111:AAHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '1001',
      },
    });
    await syncTgHandler(trustedEvent, {});
    await syncTgHandler(trustedEvent, {});
    expect(recordedTelegramPaths[0]).toContain('bot111111111');
    expect(recordedTelegramPaths[0]).toContain('offset=0');
    expect(recordedTelegramPaths[1]).toContain('offset=501');

    // Main-enforced `sendTelegramBotReply` rejects public channel post & mismatched chat (`P0-02`)
    await expect(
      sendTgReplyHandler(trustedEvent, {
        messageId: 'msg_pub_1',
        expectedChatId: '1001',
        text: 'Never send to public post',
      })
    ).rejects.toThrow(/公开频道/);
    await expect(
      sendTgReplyHandler(trustedEvent, {
        messageId: 'msg_botA_1',
        expectedChatId: '9999',
        text: 'Mismatched chat',
      })
    ).rejects.toThrow(/不匹配/);

    // Valid reply on Bot A succeeds
    await expect(
      sendTgReplyHandler(trustedEvent, {
        messageId: 'msg_botA_1',
        expectedChatId: '1001',
        text: 'Verified reply on Bot A',
      })
    ).resolves.toEqual({ messageId: '77' });

    // 5. Rotate credentials to Bot B (`222222222`, `allowedChatId: '2002'`) -> offset MUST reset to 0 (`P1-31`)
    // and old Bot A messages MUST no longer be replyable (`P0-02`)!
    recordedTelegramPaths.length = 0;
    await saveVaultHandler(trustedEvent, {
      credentials: {
        mode: 'bot',
        botToken: '222222222:BBHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '2002',
      },
    });
    const botBSync = (await syncTgHandler(trustedEvent, {})) as { ingestedMessages: number };
    expect(recordedTelegramPaths[0]).toContain('bot222222222');
    expect(recordedTelegramPaths[0]).toContain('offset=0');
    expect(recordedTelegramPaths[0]).not.toContain('offset=501');
    expect(botBSync.ingestedMessages).toBe(1);

    await expect(
      sendTgReplyHandler(trustedEvent, {
        messageId: 'msg_botA_1',
        expectedChatId: '1001',
        text: 'Stale Bot A message after rotation',
      })
    ).rejects.toThrow(/不一致/);

    await expect(
      sendTgReplyHandler(trustedEvent, {
        messageId: 'msg_botB_1',
        expectedChatId: '2002',
        text: 'Verified reply on Bot B',
      })
    ).resolves.toEqual({ messageId: '77' });

    await mainMod.shutdownGracefully();
    mainMod.resetMainStateForTesting();
  });
});
