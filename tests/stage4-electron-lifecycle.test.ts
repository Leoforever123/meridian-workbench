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
  clearStorageHook?: (opts?: { storages?: string[] }) => Promise<void>;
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
  ctorOptions?: Record<string, unknown>;
}> = [];
const screenEmitter = new EventEmitter();
const ipcHandlers = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>();
const createdWindows: MockBrowserWindowInstance[] = [];
const appExitCodes: number[] = [];
let nextLoadFileHook: ((win: MockBrowserWindowInstance, filePath: string) => Promise<void>) | null =
  null;

interface MockBrowserWindowInstance extends EventEmitter {
  destroyed: boolean;
  visible: boolean;
  showCalls: number;
  ctorOptions: Record<string, unknown>;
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
  isVisible: () => boolean;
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
    async clearStorageData(opts?: { storages?: string[] }) {
      st!.clearCount += 1;
      if (st!.clearStorageHook) {
        await st!.clearStorageHook(opts);
      }
    },
  };
}

vi.mock('electron', () => {
  class WebContentsView {
    visible = false;
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    webContents = new MockWebContents();
    ctorOptions?: Record<string, unknown>;
    constructor(opts: unknown) {
      this.ctorOptions = (opts ?? {}) as Record<string, unknown>;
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
    visible = false;
    showCalls = 0;
    ctorOptions: Record<string, unknown>;
    webContents: MockBrowserWindowInstance['webContents'];
    contentView = {
      addChildView() {},
      removeChildView() {},
    };

    constructor(opts: unknown) {
      super();
      this.ctorOptions = (opts ?? {}) as Record<string, unknown>;
      this.visible = this.ctorOptions.show !== false;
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

    isVisible(): boolean {
      return this.visible;
    }

    getContentBounds() {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }

    show(): void {
      this.visible = true;
      this.showCalls += 1;
    }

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
      getPath: () => path.join(os.tmpdir(), 'meridian-mock-electron-userdata'),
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

  it('0.2.1 follows native fullscreen, peeks, zoom, occlusion and every exit without losing ownership', async () => {
    const { MediaViewsManager } = await import('../src/electron/media-views.js');
    let fullscreen = false;
    let zoom = 1;
    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new MockWebContents(), { getZoomFactor: () => zoom }),
      contentView: { addChildView() {}, removeChildView() {} },
      isDestroyed: () => false,
      isFullScreen: () => fullscreen,
      setFullScreen: vi.fn((value: boolean) => {
        fullscreen = value;
      }),
      getContentBounds: () => ({ width: 1440, height: 900 }),
    });
    const manager = new MediaViewsManager(win as never, os.tmpdir(), vi.fn(), vi.fn());
    const [media, pdf] = createdViews;
    const exit = vi.fn(async () => undefined);
    Object.assign(media.webContents, { executeJavaScript: exit });
    const slot = { x: 528, y: 100, width: 912, height: 800, visible: true };
    const geometry = {
      rect: slot,
      stageMode: 'embed' as const,
      activeTarget: 'media' as const,
      occlusionCount: 0,
    };
    const enter = () => media.webContents.emit('enter-html-full-screen');
    manager.syncGeometry(geometry);
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    pdf.webContents.emit('enter-html-full-screen');
    expect(fullscreen).toBe(false);
    enter();
    enter();
    expect(media.bounds).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
    expect(manager.getSnapshot().htmlFullscreen).toBe(true);
    // A compositor can deliver the fullscreen grid before it applies the final window size.
    manager.syncGeometry({
      ...geometry,
      rect: { x: 12, y: 0, width: 1404, height: 888, visible: true },
    });
    expect(media.bounds).toEqual({ x: 12, y: 0, width: 1404, height: 900 });
    for (const [x, width, expected] of [
      [332, 1096, 1096],
      [12, 1096, 1096],
      [332, 1200, 1108],
    ]) {
      manager.syncGeometry({ ...geometry, rect: { ...slot, x, y: 0, width, height: 888 } });
      expect(media.bounds).toEqual({ x, y: 0, width: expected, height: 900 });
    }
    zoom = 1.25;
    manager.syncGeometry({ ...geometry, rect: { ...slot, x: 332, y: 0, width: 808, height: 720 } });
    expect(media.bounds).toEqual({ x: 415, y: 0, width: 1010, height: 900 });
    pdf.webContents.emit('leave-html-full-screen');
    expect(fullscreen).toBe(true);
    manager.setStageOcclusion(1);
    expect(fullscreen).toBe(false);
    expect(media.visible).toBe(false);
    expect(exit).toHaveBeenCalledWith(expect.stringContaining('document.exitFullscreen'));
    enter();
    expect(fullscreen).toBe(false);
    zoom = 1;
    manager.syncGeometry(geometry);
    manager.setStageOcclusion(0);
    expect(media.visible).toBe(true);
    expect(media.bounds.width).toBe(slot.width);
    fullscreen = true;
    enter();
    media.webContents.emit('leave-html-full-screen');
    expect(fullscreen).toBe(true);
    enter();
    fullscreen = false;
    win.emit('leave-full-screen');
    expect(manager.getSnapshot().htmlFullscreen).toBe(false);
    enter();
    media.webContents.emit(
      'before-input-event',
      { preventDefault() {} },
      { type: 'keyDown', key: 'Escape' }
    );
    expect(fullscreen).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBe('media');
    enter();
    manager.closeEmbeddedStage();
    expect(fullscreen).toBe(false);
    for (const destroy of [false, true]) {
      manager.syncGeometry(geometry);
      await manager.safeLoadMediaURL('https://www.bilibili.com/video/BV1xx411c7mD');
      enter();
      expect(fullscreen).toBe(true);
      if (destroy) manager.destroy();
      else manager.syncGeometry({ ...geometry, stageMode: 'reader', activeTarget: null });
      expect(fullscreen).toBe(false);
    }
    expect(win.listenerCount('leave-full-screen')).toBe(0);
  });

  it.each(['escape', 'overlay', 'switch', 'dom'])(
    'restores a late native fullscreen enter after %s without cancelling later user fullscreen',
    async (cause) => {
      const { MediaViewsManager } = await import('../src/electron/media-views.js');
      let fullscreen = false;
      const win = Object.assign(new EventEmitter(), {
        webContents: Object.assign(new MockWebContents(), { getZoomFactor: () => 1 }),
        contentView: { addChildView() {}, removeChildView() {} },
        isDestroyed: () => false,
        isFullScreen: () => fullscreen,
        setFullScreen: vi.fn((value: boolean) => {
          if (!value) fullscreen = false;
        }),
        getContentBounds: () => ({ width: 1440, height: 900 }),
      });
      const manager = new MediaViewsManager(win as never, os.tmpdir(), vi.fn(), vi.fn());
      const wc = createdViews[0].webContents;
      Object.assign(wc, { executeJavaScript: async () => undefined });
      manager.syncGeometry({
        rect: { x: 528, y: 100, width: 912, height: 800, visible: true },
        stageMode: 'embed',
        activeTarget: 'media',
        occlusionCount: 0,
      });
      await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      wc.emit('enter-html-full-screen');
      expect(win.setFullScreen).toHaveBeenCalledExactlyOnceWith(true);
      expect(fullscreen).toBe(false);
      if (cause === 'escape')
        wc.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
      if (cause === 'overlay') manager.setStageOcclusion(1);
      if (cause === 'switch')
        await manager.safeLoadMediaURL('https://www.bilibili.com/video/BV1xx411c7mD');
      if (cause === 'dom') wc.emit('leave-html-full-screen');
      expect(manager.getSnapshot().htmlFullscreen).toBe(false);
      fullscreen = true;
      win.emit('enter-full-screen');
      expect(fullscreen).toBe(false);
      expect(win.setFullScreen.mock.calls).toEqual([[true], [false]]);
      win.emit('leave-full-screen');
      fullscreen = true;
      win.emit('enter-full-screen');
      expect(fullscreen).toBe(true);
      manager.destroy();
      expect(win.listenerCount('enter-full-screen')).toBe(0);
    }
  );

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
    let enteredClearStorageResolve!: () => void;
    const enteredClearStorage = new Promise<void>((r) => {
      enteredClearStorageResolve = r;
    });
    let releaseClearStorage!: () => void;
    pdfSessionState.clearStorageHook = () => {
      // Clear hook immediately so `closeEmbeddedStage()`'s fire-and-forget `clearStorageData()` does not overwrite `releaseClearStorage`
      pdfSessionState.clearStorageHook = undefined;
      enteredClearStorageResolve();
      return new Promise<void>((resolve) => {
        releaseClearStorage = resolve;
      });
    };

    const pendingPdfLoad = manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf#page=2`);
    await enteredClearStorage;
    expect(manager.pdfView.getVisible()).toBe(false);
    manager.syncGeometry({
      rect: { x: 50, y: 10, width: 600, height: 500, visible: true },
      stageMode: 'embed', activeTarget: 'pdf', occlusionCount: 0, revision: 1,
    });
    expect(manager.pdfView.getVisible()).toBe(false);
    // User closes embedded stage while storage clear is deterministically suspended
    manager.closeEmbeddedStage();
    expect(manager.pdfView.getVisible()).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBeNull();

    releaseClearStorage();
    const afterCancelledSnap = await pendingPdfLoad;
    expect(afterCancelledSnap.visible).toBe(false);
    expect(afterCancelledSnap.activeTarget).toBeNull();
    expect(manager.pdfView.getVisible()).toBe(false);
    pdfSessionState.clearStorageHook = undefined;

    // 4b. `P1-03`: Occluded PDF view (`occlusionCount = 1`) MUST NOT navigate via popup handler
    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    manager.syncGeometry({
      rect: { x: 400, y: 80, width: 700, height: 600, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 1,
    });
    expect(manager.pdfView.getVisible()).toBe(false);
    const occludedPopupRes = pdfWc.windowOpenHandler!({
      url: 'https://arxiv.org/pdf/2601.99999.pdf',
    });
    expect(occludedPopupRes).toEqual({ action: 'deny' });
    await new Promise((r) => setTimeout(r, 15));
    expect(manager.getSnapshot().currentUrl).toBe(`meridian-pdf://local/${sha}.pdf#navpanes=0&view=FitH`);
    manager.syncGeometry({
      rect: { x: 400, y: 80, width: 700, height: 600, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });

    // 4c. `P1-04` Race A: Obsolete PDF 1 completion MUST NOT call `stop()` on an active newer PDF 2 load
    const pdfBytes2 = Buffer.from('%PDF-1.7\n2 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
    const sha2 = crypto.createHash('sha256').update(pdfBytes2).digest('hex');
    fs.writeFileSync(path.join(pdfDir, `${sha2}.pdf`), pdfBytes2);

    let enteredCookieClear1Resolve!: () => void;
    const enteredCookieClear1 = new Promise<void>((r) => {
      enteredCookieClear1Resolve = r;
    });
    let releaseCookieClear1!: () => void;
    pdfSessionState.clearStorageHook = (opts) => {
      if (opts?.storages?.includes('cookies')) {
        pdfSessionState.clearStorageHook = undefined;
        enteredCookieClear1Resolve();
        return new Promise<void>((resolve) => {
          releaseCookieClear1 = resolve;
        });
      }
      return Promise.resolve();
    };

    const load1Promise = manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf#page=1`);
    await enteredCookieClear1;

    // Start newer PDF 2 load and suspend inside `pdfWc.loadURL`
    let enteredLoad2Resolve!: () => void;
    const enteredLoad2 = new Promise<void>((r) => {
      enteredLoad2Resolve = r;
    });
    let releaseLoad2!: () => void;
    pdfWc.loadHook = (u) => {
      if (u.includes(sha2)) {
        pdfWc.loadHook = undefined;
        enteredLoad2Resolve();
        return new Promise<void>((resolve) => {
          releaseLoad2 = resolve;
        });
      }
      return Promise.resolve();
    };
    const load2Promise = manager.safeLoadPdfURL(`meridian-pdf://local/${sha2}.pdf#page=1`);
    await enteredLoad2;
    expect(pdfWc.isLoading()).toBe(true);

    // Complete obsolete PDF 1 -> newer PDF 2 MUST STILL be loading!
    releaseCookieClear1();
    await load1Promise;
    expect(pdfWc.isLoading()).toBe(true);

    releaseLoad2();
    const finalLoad2Snap = await load2Promise;
    expect(finalLoad2Snap.activeTarget).toBe('pdf');
    expect(finalLoad2Snap.currentUrl).toBe(`meridian-pdf://local/${sha2}.pdf#page=1&navpanes=0&view=FitH`);
    const explicitPanes = `meridian-pdf://local/${sha2}.pdf#page=2&navpanes=1`;
    expect((await manager.safeLoadPdfURL(explicitPanes)).currentUrl).toBe(explicitPanes);

    // 4d. `P1-04` Race B: Reader geometry submitted before async PDF admission finishes MUST cancel pending admission
    manager.closeEmbeddedStage();
    expect(manager.getSnapshot().activeTarget).toBeNull();
    const raceBPending = manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    // Immediately assert `stageMode: 'reader'` synchronously BEFORE `isAllowedPdfUrlAsync` finishes!
    manager.syncGeometry({
      rect: { x: 400, y: 80, width: 700, height: 600, visible: false },
      stageMode: 'reader',
      activeTarget: null,
      occlusionCount: 0,
    });
    const raceBSnap = await raceBPending;
    expect(raceBSnap.activeTarget).toBeNull();
    expect(raceBSnap.visible).toBe(false);

    // 4e. `P1-05`: Background `syncSpotifySavedPodcasts` preserves an open PDF stage via temporary hidden view
    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    manager.syncGeometry({
      rect: { x: 400, y: 80, width: 700, height: 600, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('pdf');

    const { syncSpotifySavedPodcasts } = await import('../src/electron/session-sync.js');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.setStageOcclusion(1, 4).visible).toBe(false);
    const stale = manager.syncGeometry({
      rect: { x: 1, y: 1, width: 200, height: 100, visible: true },
      stageMode: 'embed', activeTarget: 'pdf', occlusionCount: 0, revision: 3,
    });
    expect(stale.visible).toBe(false);
    expect(manager.setStageOcclusion(0, 5).visible).toBe(true);
    // A nested palette closes before the underlying drawer. A delayed unobscured
    // geometry report must never bring PDFium above that drawer.
    expect(manager.setStageOcclusion(2).visible).toBe(false);
    expect(manager.setStageOcclusion(1).visible).toBe(false);
    manager.syncGeometry({
      rect: { x: 400, y: 80, width: 700, height: 600, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    expect(manager.pdfView.getVisible()).toBe(false);
    expect(manager.setStageOcclusion(0).visible).toBe(true);
    const viewsBeforeBg = createdViews.length;
    const origWithBg = manager.withBackgroundMediaDocument.bind(manager);
    vi.spyOn(manager, 'withBackgroundMediaDocument').mockImplementation(async (targetUrl, fn) => {
      return origWithBg(targetUrl, async (bgWc) => {
        (bgWc as unknown as MockWebContents & { executeJavaScript: () => Promise<unknown> }).executeJavaScript =
          async () => ({
            signedOut: false,
            invalidDocument: false,
            entries: [{ showId: '1A2B3C4D5E6F7G8H', title: 'The Journal.', publisher: 'WSJ' }],
          });
        return fn(bgWc);
      });
    });

    const bgSpotifyRes = await syncSpotifySavedPodcasts(
      manager,
      {
        call: async () => ({
          platform: 'spotify',
          authenticated: true,
          imported: 1,
          updated: 0,
          skipped: 0,
          ambiguous: [],
          warnings: [],
        }),
      } as never
    );
    expect(bgSpotifyRes.imported).toBe(1);
    expect(createdViews.length).toBe(viewsBeforeBg + 1);
    expect(createdViews[createdViews.length - 1]!.webContents.isDestroyed()).toBe(true);
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    manager.syncGeometry({
      rect: { x: 400, y: 80, width: 700, height: 600, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);

    // Timeout on `withBackgroundMediaDocument` destroys the background view cleanly (`P1-13`)
    const viewsBeforeTimeout = createdViews.length;
    await expect(
      origWithBg(
        'https://open.spotify.com/collection/podcasts',
        () => new Promise<never>(() => {}),
        25
      )
    ).rejects.toThrow(/后台媒体同步超时/);
    expect(createdViews[viewsBeforeTimeout]!.webContents.isDestroyed()).toBe(true);

    // 4f. `P1-08`: Synchronous navigation callbacks perform ZERO synchronous filesystem operations
    const realpathSpy = vi.spyOn(fs, 'realpathSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    pdfWc.emit('will-navigate', { preventDefault: () => {} }, `meridian-pdf://local/${sha}.pdf`);
    pdfWc.emit('will-redirect', { preventDefault: () => {} }, `meridian-pdf://local/${sha}.pdf`);
    pdfWc.emit(
      'will-frame-navigate',
      { preventDefault: () => {}, url: `meridian-pdf://local/${sha}.pdf`, isMainFrame: true }
    );
    expect(realpathSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    realpathSpy.mockRestore();
    openSyncSpy.mockRestore();
    readSyncSpy.mockRestore();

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

    // 7. `P1-01`: Subframe `will-redirect` from YouTube to `accounts.google.com` MUST be blocked and MUST NOT activate `googleAuthFlowActive`
    let subframeRedirectPrevented = false;
    mediaWc.emit(
      'will-redirect',
      {
        preventDefault: () => {
          subframeRedirectPrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin',
      false,
      false
    );
    expect(subframeRedirectPrevented).toBe(true);

    let omittedFrameRedirectPrevented = false;
    mediaWc.emit(
      'will-redirect',
      {
        preventDefault: () => {
          omittedFrameRedirectPrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin'
    );
    expect(omittedFrameRedirectPrevented).toBe(true);

    // Verify `googleAuthFlowActive` stayed false!
    let followUpGoogleNavPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          followUpGoogleNavPrevented = true;
        },
      },
      'https://accounts.google.com/signin/v2/identifier',
      false,
      false
    );
    expect(followUpGoogleNavPrevented).toBe(true);

    // Also verify temporary background view registers `will-frame-navigate` & `will-attach-webview` (`P1-01`)
    await manager.withBackgroundMediaDocument(
      'https://open.spotify.com/collection/podcasts',
      async (bgWc) => {
        expect(bgWc.listenerCount('will-frame-navigate')).toBeGreaterThan(0);
        expect(bgWc.listenerCount('will-attach-webview')).toBeGreaterThan(0);
        let bgSubframeBlocked = false;
        bgWc.emit('will-frame-navigate', {
          url: 'https://evil.example/frame',
          isMainFrame: false,
          preventDefault: () => {
            bgSubframeBlocked = true;
          },
        });
        expect(bgSubframeBlocked).toBe(true);
      }
    );

    // 8. `P1-05` / `P1-06`: Invalid Spotify surface preserves active PDF stage, and geometry alone NEVER exposes previous media document
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    const invalidSpotifyReport = await syncSpotifySavedPodcasts(
      {
        mediaView: manager.mediaView,
        safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://open.spotify.com/collection/podcasts',
            executeJavaScript: async () => ({
              signedOut: false,
              invalidDocument: true,
              entries: [],
            }),
          } as never),
      },
      { call: async () => ({}) as never }
    );
    expect(invalidSpotifyReport.authenticated).toBe(false);
    expect(invalidSpotifyReport.loginStageOpened).toBe(false);
    expect(invalidSpotifyReport.failureKind).toBe('invalid_surface');
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    // Even if mismatched `activeTarget: 'media'` geometry is sent without calling `safeLoadMediaURL`, previous YouTube document MUST remain hidden!
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'media',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.mediaView.getVisible()).toBe(false);

    // 8b. `P1-05` Bug A: Rejected foreground Spotify login over open PDF MUST preserve PDF and NEVER expose previous YouTube media!
    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    mediaWc.loadHook = async () => {
      throw new Error('ERR_CONNECTION_RESET');
    };
    const rejectedLoginSpotify = await syncSpotifySavedPodcasts(
      {
        mediaView: manager.mediaView,
        safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://accounts.spotify.com/en/login',
            executeJavaScript: async () => ({}),
          } as never),
      },
      { call: async () => ({}) as never }
    );
    mediaWc.loadHook = undefined;
    expect(rejectedLoginSpotify.loginStageOpened).toBe(false);
    expect(rejectedLoginSpotify.failureKind).toBe('blocked');
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    // 8c. `P1-06` Bug B: Superseded foreground Bilibili login MUST report `loginStageOpened: false` and leave newer PDF visible!
    const { syncBilibiliFollowings } = await import('../src/electron/session-sync.js');
    let biliLoadStarted!: () => void;
    const waitForBiliLoad = new Promise<void>((r) => {
      biliLoadStarted = r;
    });
    let resumeBiliLoad!: () => void;
    mediaWc.loadHook = async () => {
      biliLoadStarted();
      await new Promise<void>((r) => {
        resumeBiliLoad = r;
      });
    };
    const supersededBiliPromise = syncBilibiliFollowings(
      {
        mediaSession: {
          fetch: async () =>
            new Response(JSON.stringify({ code: -101, data: null }), { status: 200 }),
        } as never,
        safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
      },
      { call: async () => ({}) as never }
    );
    await waitForBiliLoad;
    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    resumeBiliLoad();
    mediaWc.loadHook = undefined;
    const supersededBiliRes = await supersededBiliPromise;
    expect(supersededBiliRes.loginStageOpened).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    // 8d. `P1-04` Race A: Suspend Bilibili `/nav` BEFORE foreground navigation starts -> open PDF -> resolve `-101`:
    //     MUST NOT replace the newer PDF and MUST report `loginStageOpened: false`!
    manager.closeEmbeddedStage();
    let biliNavEntered!: () => void;
    const waitBiliNav = new Promise<void>((r) => {
      biliNavEntered = r;
    });
    let releaseBiliNav!: () => void;
    const preNavBiliPromise = syncBilibiliFollowings(
      {
        mediaSession: {
          fetch: async () => {
            biliNavEntered();
            await new Promise<void>((r) => {
              releaseBiliNav = r;
            });
            return new Response(JSON.stringify({ code: -101, data: null }), { status: 200 });
          },
        } as never,
        safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
        getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
      },
      { call: async () => ({}) as never }
    );
    await waitBiliNav;
    await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);

    releaseBiliNav();
    const preNavBiliRes = await preNavBiliPromise;
    expect(preNavBiliRes.loginStageOpened).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);
    // Reapplying PDF geometry MUST keep PDF visible!
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'pdf',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);

    // 8e. `P1-05`: Rejected foreground Spotify login over an active YouTube media stage resets native `activeTarget` to `null`
    //     and signals `stageResetToReader: true` so React reconciles out of `embed`!
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    manager.syncGeometry({
      rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
      stageMode: 'embed',
      activeTarget: 'media',
      occlusionCount: 0,
    });
    expect(manager.getSnapshot().activeTarget).toBe('media');
    expect(manager.mediaView.getVisible()).toBe(true);

    mediaWc.loadHook = async () => {
      throw new Error('ERR_CONNECTION_RESET');
    };
    const rejectedOverMedia = await syncSpotifySavedPodcasts(
      {
        mediaView: manager.mediaView,
        safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
        getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
        withBackgroundMediaDocument: async (_url, fn) =>
          fn({
            getURL: () => 'https://accounts.spotify.com/en/login',
            executeJavaScript: async () => ({}),
          } as never),
      },
      { call: async () => ({}) as never }
    );
    mediaWc.loadHook = undefined;
    expect(rejectedOverMedia.loginStageOpened).toBe(false);
    expect(rejectedOverMedia.stageResetToReader).toBe(true);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    expect(manager.mediaView.getVisible()).toBe(false);

    // 8f. `P1-06`: YouTube HTTP 302, 401, and 403 authentication branches ALL respect supersession (`loginStageOpened: false`)!
    const { syncYouTubeSubscriptions } = await import('../src/electron/session-sync.js');
    for (const ytStatus of [302, 401, 403] as const) {
      manager.closeEmbeddedStage();
      let ytLoadEntered!: () => void;
      const waitYtLoad = new Promise<void>((r) => {
        ytLoadEntered = r;
      });
      let resumeYtLoad!: () => void;
      mediaWc.loadHook = async () => {
        ytLoadEntered();
        await new Promise<void>((r) => {
          resumeYtLoad = r;
        });
      };
      const headers: Record<string, string> =
        ytStatus === 302
          ? { location: 'https://accounts.google.com/ServiceLogin?service=youtube' }
          : {};
      const ytPromise = syncYouTubeSubscriptions(
        {
          mediaSession: {
            fetch: async () => new Response('', { status: ytStatus, headers }),
          } as never,
          mediaView: manager.mediaView,
          safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
          getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
        },
        { call: async () => ({}) as never }
      );
      await waitYtLoad;
      await manager.safeLoadPdfURL(`meridian-pdf://local/${sha}.pdf`);
      manager.syncGeometry({
        rect: { x: 520, y: 120, width: 560, height: 700, visible: true },
        stageMode: 'embed',
        activeTarget: 'pdf',
        occlusionCount: 0,
      });
      resumeYtLoad();
      mediaWc.loadHook = undefined;
      const ytRes = await ytPromise;
      expect(ytRes.loginStageOpened, `YouTube HTTP ${ytStatus} supersession`).toBe(false);
      expect(ytRes.superseded, `YouTube HTTP ${ytStatus} superseded flag`).toBe(true);
      expect(ytRes.warnings, `YouTube HTTP ${ytStatus} no false login-opened warning`).toEqual([]);
      expect(manager.getSnapshot().activeTarget).toBe('pdf');
      expect(manager.pdfView.getVisible()).toBe(true);
      expect(manager.mediaView.getVisible()).toBe(false);
    }

    // 8g. `P1-04` Reader-to-reader partition switch: `syncGeometry({ stageMode: 'reader', navigationSeq })` advances Main's
    //     `foregroundTargetEpoch` even when staying in reader mode, preventing a suspended Bilibili inspection from opening login!
    manager.closeEmbeddedStage();
    manager.syncGeometry({
      rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
      stageMode: 'reader',
      activeTarget: null,
      occlusionCount: 0,
      navigationSeq: 10,
    });
    const epochBeforeSwitch = manager.getNavigationEpoch();
    let readerBiliEntered!: () => void;
    const waitReaderBili = new Promise<void>((r) => {
      readerBiliEntered = r;
    });
    let releaseReaderBili!: () => void;
    const readerBiliPromise = syncBilibiliFollowings(
      {
        mediaSession: {
          fetch: async () => {
            readerBiliEntered();
            await new Promise<void>((r) => {
              releaseReaderBili = r;
            });
            return new Response(JSON.stringify({ code: -101, data: null }), { status: 200 });
          },
        } as never,
        safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
        getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
      },
      { call: async () => ({}) as never }
    );
    await waitReaderBili;
    // Reader-to-reader partition switch in React pushes `navigationSeq: 11` while staying in `stageMode: 'reader'`!
    manager.syncGeometry({
      rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
      stageMode: 'reader',
      activeTarget: null,
      occlusionCount: 0,
      navigationSeq: 11,
    });
    expect(manager.getNavigationEpoch()).toBe(epochBeforeSwitch + 1);
    releaseReaderBili();
    const readerBiliRes = await readerBiliPromise;
    expect(readerBiliRes.loginStageOpened).toBe(false);
    expect(readerBiliRes.superseded).toBe(true);
    expect(readerBiliRes.warnings).toEqual([]);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    expect(manager.mediaView.getVisible()).toBe(false);

    // 8h. `P1-06` Rejected superseded load (`ERR_ABORTED` when `stop()`/reader transition cancels in-flight login):
    //     Bilibili, YouTube, AND Spotify MUST classify as `superseded: true`, `failureKind: 'unauthenticated'`, `warnings: []`!
    for (const provider of ['bilibili', 'youtube', 'spotify'] as const) {
      manager.closeEmbeddedStage();
      let loginLoadEntered!: () => void;
      const waitLoginLoad = new Promise<void>((r) => {
        loginLoadEntered = r;
      });
      let abortLoginLoad!: (err: Error) => void;
      mediaWc.loadHook = async () => {
        loginLoadEntered();
        await new Promise<void>((_resolve, reject) => {
          abortLoginLoad = reject;
        });
      };

      const syncPromise =
        provider === 'bilibili'
          ? syncBilibiliFollowings(
              {
                mediaSession: {
                  fetch: async () =>
                    new Response(JSON.stringify({ code: -101, data: null }), { status: 200 }),
                } as never,
                safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
                getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
              },
              { call: async () => ({}) as never }
            )
          : provider === 'youtube'
            ? syncYouTubeSubscriptions(
                {
                  mediaSession: {
                    fetch: async () => new Response('', { status: 403 }),
                  } as never,
                  mediaView: manager.mediaView,
                  safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
                  getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
                },
                { call: async () => ({}) as never }
              )
            : syncSpotifySavedPodcasts(
                {
                  mediaView: manager.mediaView,
                  safeLoadMediaURL: manager.safeLoadMediaURL.bind(manager),
                  getNavigationEpoch: manager.getNavigationEpoch.bind(manager),
                  withBackgroundMediaDocument: async (_url, fn) =>
                    fn({
                      getURL: () => 'https://accounts.spotify.com/en/login',
                      executeJavaScript: async () => ({}),
                    } as never),
                },
                { call: async () => ({}) as never }
              );

      await waitLoginLoad;
      // User transitions stage in reader mode (calling `stop()` and bumping `navigationSeq`), causing `loadURL` to reject `ERR_ABORTED (-3)`!
      manager.closeEmbeddedStage();
      abortLoginLoad(new Error('ERR_ABORTED (-3) loading login URL'));
      mediaWc.loadHook = undefined;
      const abortedRes = await syncPromise;
      expect(abortedRes.loginStageOpened, `${provider} aborted superseded opened`).toBe(false);
      expect(abortedRes.superseded, `${provider} aborted superseded flag`).toBe(true);
      expect(abortedRes.failureKind, `${provider} aborted superseded failureKind`).toBe(
        'unauthenticated'
      );
      expect(abortedRes.warnings, `${provider} aborted superseded warnings`).toEqual([]);
    }

    // 9. `P1-13`: `safeLoadMediaURL` enforces bounded `timeoutMs` and resets to `null` when no PDF was active
    manager.closeEmbeddedStage();
    mediaWc.loadHook = () =>
      new Promise<void>(() => {
        // Hung navigation
      });
    await expect(
      manager.safeLoadMediaURL('https://www.bilibili.com/video/BV1xx411c7mD', { timeoutMs: 25 })
    ).rejects.toThrow(/导航超时/);
    expect(mediaWc.isLoading()).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    mediaWc.loadHook = undefined;

    // 10. Regression (Desktop ANR / SIGSEGV fix): YouTube dark-mode client-side `&themeRefresh=1` replacement
    //     navigation (`ERR_ABORTED (-3)`) completes cleanly without re-entrant `stop()`, and blocked passive
    //     background SSO subframes do NOT trigger false-positive `lastBlockedUrl` danger badges.
    let stopCalledSynchronouslyInLoadHook = false;
    let inThemeRefreshAbort = false;
    const origStop = mediaWc.stop.bind(mediaWc);
    mediaWc.stop = () => {
      if (inThemeRefreshAbort) {
        stopCalledSynchronouslyInLoadHook = true;
      }
      origStop();
    };
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=pcAHBLaR3jY') {
        const refreshed = 'https://www.youtube.com/watch?v=pcAHBLaR3jY&themeRefresh=1';
        mediaWc.emit('will-frame-navigate', {
          url: refreshed,
          isMainFrame: true,
          preventDefault: () => {},
        });
        // Passive background Google SSO iframe blocked in subframe -> MUST NOT set `lastBlockedUrl`!
        let passiveSsoBlocked = false;
        mediaWc.emit('will-frame-navigate', {
          url: 'https://accounts.google.com/ServiceLogin?service=youtube&passive=true',
          isMainFrame: false,
          preventDefault: () => {
            passiveSsoBlocked = true;
          },
        });
        expect(passiveSsoBlocked).toBe(true);
        setTimeout(() => {
          mediaWc.currentUrl = refreshed;
          mediaWc.loading = false;
          mediaWc.emit('did-navigate', {}, refreshed);
          mediaWc.emit('did-finish-load');
          mediaWc.emit('did-stop-loading');
        }, 10);
        inThemeRefreshAbort = true;
        try {
          const abortErr = Object.assign(
            new Error(`ERR_ABORTED (-3) loading '${refreshed}'`),
            { errno: -3, code: 'ERR_ABORTED' }
          );
          throw abortErr;
        } finally {
          Promise.resolve().then(() => {
            inThemeRefreshAbort = false;
          });
        }
      }
    };
    const ytThemeSnap = await manager.safeLoadMediaURL(
      'https://www.youtube.com/watch?v=pcAHBLaR3jY',
      { timeoutMs: 2000 }
    );
    expect(stopCalledSynchronouslyInLoadHook).toBe(false);
    expect(ytThemeSnap.committed).toBe(true);
    expect(ytThemeSnap.activeTarget).toBe('media');
    expect(ytThemeSnap.currentUrl).toBe(
      'https://www.youtube.com/watch?v=pcAHBLaR3jY&themeRefresh=1'
    );
    expect(ytThemeSnap.lastBlockedUrl).toBeNull();
    mediaWc.loadHook = undefined;
    mediaWc.stop = origStop;

    // Main-frame disallowed navigation STILL populates `lastBlockedUrl`!
    let mainDisallowedPrevented = false;
    mediaWc.emit('will-frame-navigate', {
      url: 'https://evil.example/phish',
      isMainFrame: true,
      preventDefault: () => {
        mainDisallowedPrevented = true;
      },
    });
    expect(mainDisallowedPrevented).toBe(true);
    expect(manager.getSnapshot().lastBlockedUrl).toBe('https://evil.example/phish');

    // 11. Round 17 regressions (`P1-05` & `P2-03`):
    //     (a) Aborted replacement navigation when Video A was previously loaded MUST reject and reset `activeTarget`
    //         to `null` rather than falsely committing Video A under Video B's selection (`P1-05`).
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=AAAAAAAAAAA', {
      timeoutMs: 2000,
    });
    expect(manager.getSnapshot().currentUrl).toBe('https://www.youtube.com/watch?v=AAAAAAAAAAA');

    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=BBBBBBBBBBB') {
        const replacementUrl = 'https://www.youtube.com/watch?v=BBBBBBBBBBB&themeRefresh=1';
        mediaWc.emit('will-frame-navigate', {
          url: replacementUrl,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          // Both Video B and its replacement abort with ERR_ABORTED (-3); `getURL()` remains Video A!
          mediaWc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', replacementUrl, true);
          mediaWc.loading = false;
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${replacementUrl}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=BBBBBBBBBBB', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    expect(manager.mediaView.getVisible()).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
    mediaWc.loadHook = undefined;

    //     (b) Consecutive replacement navigation timeouts MUST release all temporary WebContents listeners (`P2-03`).
    const trackedEvents = [
      'will-navigate',
      'will-redirect',
      'will-frame-navigate',
      'did-navigate',
      'did-navigate-in-page',
    ] as const;
    const baselineListeners = Object.fromEntries(
      trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)])
    );
    mediaWc.loadHook = async (u) => {
      const replacementUrl = `${u}&themeRefresh=1`;
      mediaWc.emit('will-frame-navigate', {
        url: replacementUrl,
        isMainFrame: true,
        preventDefault: () => {},
      });
      // Replacement starts (`loading = true`) and hangs until timeout!
      throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${replacementUrl}'`), {
        errno: -3,
        code: 'ERR_ABORTED',
      });
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(
        manager.safeLoadMediaURL(`https://www.youtube.com/watch?v=TIMEOUT000${attempt}`, {
          timeoutMs: 30,
        })
      ).rejects.toThrow(/导航超时/);
    }
    await new Promise((r) => setTimeout(r, 15));
    const afterListeners = Object.fromEntries(
      trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)])
    );
    expect(afterListeners).toEqual(baselineListeners);
    mediaWc.loadHook = undefined;

    // 12. Round 18 regressions (`P1-05` stale Video A in-page history/fragment events & `P2-03` pending initial `loadURL()` timeouts):
    //     (a) Double abort followed by Video A emitting `did-navigate-in-page` (history pushState OR `#fragment` change) MUST reject (`P1-05`)!
    for (const staleInPageUrl of [
      'https://www.youtube.com/watch?v=AAAAAAAAAAA&t=42s',
      'https://www.youtube.com/watch?v=AAAAAAAAAAA#chapter=2',
    ]) {
      await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=AAAAAAAAAAA', {
        timeoutMs: 2000,
      });
      expect(manager.getSnapshot().currentUrl).toBe('https://www.youtube.com/watch?v=AAAAAAAAAAA');

      mediaWc.loadHook = async (u) => {
        if (u === 'https://www.youtube.com/watch?v=BBBBBBBBBBB') {
          const repUrl = 'https://www.youtube.com/watch?v=BBBBBBBBBBB&themeRefresh=1';
          mediaWc.emit('will-frame-navigate', {
            url: repUrl,
            isMainFrame: true,
            preventDefault: () => {},
          });
          setTimeout(() => {
            // Both Video B and replacement abort, then Video A emits same-document history/fragment event!
            mediaWc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', repUrl, true);
            mediaWc.currentUrl = staleInPageUrl;
            mediaWc.emit('did-navigate-in-page', {}, staleInPageUrl, true);
            mediaWc.loading = false;
            mediaWc.emit('did-stop-loading');
          }, 10);
          throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${repUrl}'`), {
            errno: -3,
            code: 'ERR_ABORTED',
          });
        }
      };

      await expect(
        manager.safeLoadMediaURL('https://www.youtube.com/watch?v=BBBBBBBBBBB', { timeoutMs: 2000 })
      ).rejects.toThrow(/ERR_ABORTED/);
      expect(manager.getSnapshot().activeTarget).toBeNull();
      expect(manager.mediaView.getVisible()).toBe(false);
      await new Promise((r) => setTimeout(r, 15));
      mediaWc.loadHook = undefined;
    }

    //     (b) Genuine replacement commit (`did-navigate` to Video B&themeRefresh=1) followed by post-commit `history.replaceState`
    //         (`did-navigate-in-page` stripping `&themeRefresh=1`) SUCCEEDS cleanly!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=CCCCCCCCCCC') {
        const repUrl = 'https://www.youtube.com/watch?v=CCCCCCCCCCC&themeRefresh=1';
        mediaWc.emit('will-frame-navigate', {
          url: repUrl,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.currentUrl = repUrl;
          mediaWc.emit('did-navigate', {}, repUrl);
          mediaWc.currentUrl = u;
          mediaWc.emit('did-navigate-in-page', {}, u, true);
          mediaWc.loading = false;
          mediaWc.emit('did-finish-load');
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${repUrl}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    const cleanReplaceStateSnap = await manager.safeLoadMediaURL(
      'https://www.youtube.com/watch?v=CCCCCCCCCCC',
      { timeoutMs: 2000 }
    );
    expect(cleanReplaceStateSnap.committed).toBe(true);
    expect(cleanReplaceStateSnap.activeTarget).toBe('media');
    expect(cleanReplaceStateSnap.currentUrl).toBe('https://www.youtube.com/watch?v=CCCCCCCCCCC');
    mediaWc.loadHook = undefined;

    //     (c) Three consecutive PENDING initial `loadURL()` timeouts (never-settling promise!) MUST retain ZERO temporary listeners (`P2-03`)!
    const beforeInitialTimeoutListeners = Object.fromEntries(
      trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)])
    );
    mediaWc.loadHook = () =>
      new Promise<void>(() => {
        // Unsettled initial loadURL promise
      });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(
        manager.safeLoadMediaURL(`https://www.youtube.com/watch?v=INITPEND00${attempt}`, {
          timeoutMs: 25,
        })
      ).rejects.toThrow(/导航超时/);
    }
    await new Promise((r) => setTimeout(r, 15));
    const afterInitialTimeoutListeners = Object.fromEntries(
      trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)])
    );
    expect(afterInitialTimeoutListeners).toEqual(beforeInitialTimeoutListeners);
    mediaWc.loadHook = undefined;

    // 13. Round 19 regressions (`P1-05` off-chain cross-document `did-navigate` rejection & `P2-02` immediate cancellation on stage close/reader):
    //     (a) Request Video B -> replacement Video B&themeRefresh=1 announced -> replacement aborts while an OFF-CHAIN cross-document
    //         `did-navigate` commits an unrelated allowed URL -> MUST reject and reset `activeTarget` to `null` (`P1-05`)!
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=AAAAAAAAAAA', {
      timeoutMs: 2000,
    });
    expect(manager.getSnapshot().currentUrl).toBe('https://www.youtube.com/watch?v=AAAAAAAAAAA');
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=BBBBBBBBBBB') {
        const repUrl = 'https://www.youtube.com/watch?v=BBBBBBBBBBB&themeRefresh=1';
        mediaWc.emit('will-frame-navigate', {
          url: repUrl,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', repUrl, true);
          const offChainAllowedUrl = 'https://www.youtube.com/watch?v=AAAAAAAAAAA';
          mediaWc.currentUrl = offChainAllowedUrl;
          mediaWc.emit('did-navigate', {}, offChainAllowedUrl);
          mediaWc.loading = false;
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${repUrl}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=BBBBBBBBBBB', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    expect(manager.mediaView.getVisible()).toBe(false);
    await new Promise((r) => setTimeout(r, 15));
    mediaWc.loadHook = undefined;

    //     (b) Three consecutive superseded/cancelled unsettled initial `loadURL()` calls terminated by explicit `closeEmbeddedStage()`
    //         AND a pending `loadURL()` terminated by `syncGeometry(reader)` MUST settle immediately (`committed: false`) with ZERO retained listeners (`P2-02`)!
    const beforeCancelListeners = Object.fromEntries(
      trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)])
    );
    mediaWc.loadHook = () =>
      new Promise<void>(() => {
        // Never-settling initial loadURL promise
      });
    const cancelStartMs = Date.now();
    const p1 = manager.safeLoadMediaURL('https://www.youtube.com/watch?v=CANCELPEND1', {
      timeoutMs: 10_000,
    });
    const p2 = manager.safeLoadMediaURL('https://www.youtube.com/watch?v=CANCELPEND2', {
      timeoutMs: 10_000,
    });
    const p3 = manager.safeLoadMediaURL('https://www.youtube.com/watch?v=CANCELPEND3', {
      timeoutMs: 10_000,
    });
    manager.closeEmbeddedStage();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(Date.now() - cancelStartMs).toBeLessThan(1000);
    expect([r1.committed, r2.committed, r3.committed]).toEqual([false, false, false]);
    expect(Object.fromEntries(trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)]))).toEqual(
      beforeCancelListeners
    );

    const p4 = manager.safeLoadMediaURL('https://www.youtube.com/watch?v=CANCELPEND4', {
      timeoutMs: 10_000,
    });
    manager.syncGeometry({
      rect: { x: 280, y: 64, width: 800, height: 520, visible: false },
      stageMode: 'reader',
      activeTarget: null,
      occlusionCount: 0,
    });
    const r4 = await p4;
    expect(r4.committed).toBe(false);
    expect(Object.fromEntries(trackedEvents.map((ev) => [ev, mediaWc.listenerCount(ev)]))).toEqual(
      beforeCancelListeners
    );
    mediaWc.loadHook = undefined;

    // 14. Round 20 regressions (`P1-05` earlier redirect hop commits rejected after later redirect & `P2-02` same-URL supersession preserves YouTube -> Google auth eligibility):
    //     (a) Replacement C redirects to D (`will-redirect` to D), then earlier hop C emits `did-navigate` -> MUST reject (`P1-05`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=REDIRECTB01') {
        const repC = 'https://www.youtube.com/watch?v=REDIRECTB01&themeRefresh=1';
        const hopD = 'https://www.youtube.com/watch?v=REDIRECTB01&themeRefresh=1&app=desktop';
        mediaWc.emit('will-frame-navigate', {
          url: repC,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.emit('will-redirect', { isMainFrame: true }, hopD, false, true);
          // Superseded earlier hop C commits instead of D!
          mediaWc.currentUrl = repC;
          mediaWc.emit('did-navigate', {}, repC);
          mediaWc.loading = false;
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${repC}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=REDIRECTB01', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    await new Promise((r) => setTimeout(r, 15));

    //     (b) Original B redirects directly to D (`will-redirect` to D), then earlier B emits `did-navigate` -> MUST reject (`P1-05`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=REDIRECTB02') {
        const hopD = 'https://www.youtube.com/watch?v=REDIRECTB02&app=desktop';
        mediaWc.emit('will-redirect', { isMainFrame: true }, hopD, false, true);
        setTimeout(() => {
          mediaWc.currentUrl = u;
          mediaWc.emit('did-navigate', {}, u);
          mediaWc.loading = false;
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${u}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=REDIRECTB02', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    await new Promise((r) => setTimeout(r, 15));

    //     (c) Replacement C redirects to D (`will-redirect` to D), and latest hop D commits -> SUCCEEDS cleanly (`P1-05`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=REDIRECTB03') {
        const repC = 'https://www.youtube.com/watch?v=REDIRECTB03&themeRefresh=1';
        const hopD = 'https://www.youtube.com/watch?v=REDIRECTB03&themeRefresh=1&app=desktop';
        mediaWc.emit('will-frame-navigate', {
          url: repC,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.emit('will-redirect', { isMainFrame: true }, hopD, false, true);
          mediaWc.currentUrl = hopD;
          mediaWc.emit('did-navigate', {}, hopD);
          mediaWc.loading = false;
          mediaWc.emit('did-finish-load');
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${repC}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    const hopDSnap = await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=REDIRECTB03', {
      timeoutMs: 2000,
    });
    expect(hopDSnap.committed).toBe(true);
    expect(hopDSnap.currentUrl).toBe(
      'https://www.youtube.com/watch?v=REDIRECTB03&themeRefresh=1&app=desktop'
    );
    mediaWc.loadHook = undefined;

    //     (d) Two consecutive identical YouTube `safeLoadMediaURL` calls from `about:blank` MUST preserve `pendingMediaMainFrameUrl`
    //         for the active second load so an immediate Google sign-in redirect is ALLOWED (`P2-02`)!
    manager.closeEmbeddedStage();
    mediaWc.currentUrl = 'about:blank';
    let resolveSecondIdenticalLoad!: () => void;
    let identicalCallIdx = 0;
    mediaWc.loadHook = () => {
      identicalCallIdx += 1;
      if (identicalCallIdx === 1) {
        return new Promise<void>(() => {
          // First load never settles natively; cancelled when second identical load starts
        });
      }
      return new Promise<void>((resolve) => {
        resolveSecondIdenticalLoad = () => {
          mediaWc.currentUrl = 'https://accounts.google.com/ServiceLogin?service=youtube';
          mediaWc.loading = false;
          resolve();
        };
      });
    };
    const sameUrlFirst = manager.safeLoadMediaURL('https://www.youtube.com/feed/channels', {
      timeoutMs: 5000,
    });
    const sameUrlSecond = manager.safeLoadMediaURL('https://www.youtube.com/feed/channels', {
      timeoutMs: 5000,
    });
    const firstSameSnap = await sameUrlFirst;
    expect(firstSameSnap.committed).toBe(false);
    // Now, while `sameUrlSecond` is still pending and `mediaWc.getURL()` is still `'about:blank'`,
    // emit a top-level main-frame redirect to Google sign-in: MUST NOT be prevented!
    let googleAuthRedirectPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          googleAuthRedirectPrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin?service=youtube'
    );
    expect(googleAuthRedirectPrevented).toBe(false);
    resolveSecondIdenticalLoad();
    const secondSameSnap = await sameUrlSecond;
    expect(secondSameSnap.committed).toBe(true);
    mediaWc.loadHook = undefined;

    // 15. Round 21 regressions (`P2-02` cross-provider pending YouTube/Spotify authentication context & `P2-03` delayed earlier-hop ERR_ABORTED after latest commit):
    //     (a) Committed Spotify document -> pending YouTube navigation -> Google sign-in redirect MUST BE ALLOWED (`P2-02`)!
    await manager.safeLoadMediaURL('https://open.spotify.com/collection/podcasts', {
      timeoutMs: 2000,
    });
    expect(mediaWc.getURL()).toBe('https://open.spotify.com/collection/podcasts');
    let resolveYtFromSpotify!: () => void;
    mediaWc.loadHook = () =>
      new Promise<void>((resolve) => {
        resolveYtFromSpotify = () => {
          mediaWc.currentUrl = 'https://accounts.google.com/ServiceLogin?service=youtube';
          mediaWc.loading = false;
          resolve();
        };
      });
    const pendingYtAfterSpotify = manager.safeLoadMediaURL(
      'https://www.youtube.com/feed/channels',
      { timeoutMs: 5000 }
    );
    let spotifyToYtAuthPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          spotifyToYtAuthPrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin?service=youtube'
    );
    expect(spotifyToYtAuthPrevented).toBe(false);
    resolveYtFromSpotify();
    expect((await pendingYtAfterSpotify).committed).toBe(true);
    mediaWc.loadHook = undefined;

    //     (b) Committed YouTube document -> pending Spotify navigation -> Google sign-in redirect MUST BE BLOCKED (`P2-02`)!
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=AAAAAAAAAAA', {
      timeoutMs: 2000,
    });
    expect(mediaWc.getURL()).toBe('https://www.youtube.com/watch?v=AAAAAAAAAAA');
    let resolveSpotifyFromYt!: () => void;
    mediaWc.loadHook = () =>
      new Promise<void>((resolve) => {
        resolveSpotifyFromYt = () => {
          mediaWc.currentUrl = 'https://open.spotify.com/collection/podcasts';
          mediaWc.loading = false;
          resolve();
        };
      });
    const pendingSpotifyAfterYt = manager.safeLoadMediaURL(
      'https://open.spotify.com/collection/podcasts',
      { timeoutMs: 5000 }
    );
    let ytToSpotifyAuthPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          ytToSpotifyAuthPrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin?service=youtube'
    );
    expect(ytToSpotifyAuthPrevented).toBe(true);
    resolveSpotifyFromYt();
    expect((await pendingSpotifyAfterYt).committed).toBe(true);
    mediaWc.loadHook = undefined;

    //     (c) Pending YouTube navigation redirects in-tab to Spotify, then attempts Google sign-in -> MUST BE BLOCKED (`P2-02`)!
    let resolveCrossHop!: () => void;
    mediaWc.loadHook = () =>
      new Promise<void>((resolve) => {
        resolveCrossHop = () => {
          mediaWc.currentUrl = 'https://open.spotify.com/collection/podcasts';
          mediaWc.loading = false;
          resolve();
        };
      });
    const pendingCrossHop = manager.safeLoadMediaURL('https://www.youtube.com/watch?v=AAAAAAAAAAA', {
      timeoutMs: 5000,
    });
    mediaWc.emit(
      'will-redirect',
      { isMainFrame: true, preventDefault: () => {} },
      'https://open.spotify.com/collection/podcasts',
      false,
      true
    );
    let postCrossHopGooglePrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          postCrossHopGooglePrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin?service=youtube'
    );
    expect(postCrossHopGooglePrevented).toBe(true);
    resolveCrossHop();
    await pendingCrossHop;
    mediaWc.loadHook = undefined;

    //     (d) Replacement C redirects to D, D commits (`did-navigate` to D), and then earlier hop C emits delayed `ERR_ABORTED`
    //         -> MUST preserve D's valid commit and resolve (`committed: true`) (`P2-03`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=STALEABRT01') {
        const repC = 'https://www.youtube.com/watch?v=STALEABRT01&themeRefresh=1';
        const hopD = 'https://www.youtube.com/watch?v=STALEABRT01&themeRefresh=1&app=desktop';
        mediaWc.emit('will-frame-navigate', {
          url: repC,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.emit('will-redirect', { isMainFrame: true }, hopD, false, true);
          mediaWc.currentUrl = hopD;
          mediaWc.emit('did-navigate', {}, hopD);
          // Delayed abort arrives for earlier superseded hop C AFTER D has already committed!
          mediaWc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', repC, true);
          mediaWc.loading = false;
          mediaWc.emit('did-finish-load');
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${repC}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    const staleAbortSnap = await manager.safeLoadMediaURL(
      'https://www.youtube.com/watch?v=STALEABRT01',
      { timeoutMs: 2000 }
    );
    expect(staleAbortSnap.committed).toBe(true);
    expect(staleAbortSnap.currentUrl).toBe(
      'https://www.youtube.com/watch?v=STALEABRT01&themeRefresh=1&app=desktop'
    );
    mediaWc.loadHook = undefined;

    // 16. Round 22 regressions (`P2-02` page-link-initiated cross-provider authentication context & `P2-03` pre-setImmediate target failure/abort):
    //     (a) Committed Spotify -> page-link `will-navigate` to YouTube -> redirect to Google sign-in MUST BE ALLOWED (`P2-02`)!
    await manager.safeLoadMediaURL('https://open.spotify.com/collection/podcasts', {
      timeoutMs: 2000,
    });
    expect(mediaWc.getURL()).toBe('https://open.spotify.com/collection/podcasts');
    let pageLinkToYtPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          pageLinkToYtPrevented = true;
        },
      },
      'https://www.youtube.com/watch?v=AAAAAAAAAAA'
    );
    expect(pageLinkToYtPrevented).toBe(false);
    let pageLinkSpotifyToYtGooglePrevented = false;
    mediaWc.emit(
      'will-redirect',
      {
        isMainFrame: true,
        preventDefault: () => {
          pageLinkSpotifyToYtGooglePrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin?service=youtube',
      false,
      true
    );
    expect(pageLinkSpotifyToYtGooglePrevented).toBe(false);
    mediaWc.emit('did-stop-loading');

    //     (b) Committed YouTube -> page-link `will-navigate` to Spotify -> redirect to Google sign-in MUST BE BLOCKED (`P2-02`)!
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=AAAAAAAAAAA', {
      timeoutMs: 2000,
    });
    expect(mediaWc.getURL()).toBe('https://www.youtube.com/watch?v=AAAAAAAAAAA');
    let pageLinkToSpotifyPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          pageLinkToSpotifyPrevented = true;
        },
      },
      'https://open.spotify.com/collection/podcasts'
    );
    expect(pageLinkToSpotifyPrevented).toBe(false);
    let pageLinkYtToSpotifyGooglePrevented = false;
    mediaWc.emit(
      'will-redirect',
      {
        isMainFrame: true,
        preventDefault: () => {
          pageLinkYtToSpotifyGooglePrevented = true;
        },
      },
      'https://accounts.google.com/ServiceLogin?service=youtube',
      false,
      true
    );
    expect(pageLinkYtToSpotifyGooglePrevented).toBe(true);
    mediaWc.emit('did-stop-loading');

    //     (c) Target D commits AND synchronously aborts (`-3`) BEFORE `setImmediate` yields -> MUST BE REJECTED (`P2-03`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=EARLYFAIL01') {
        const hopD = 'https://www.youtube.com/watch?v=EARLYFAIL01&themeRefresh=1';
        mediaWc.emit('will-frame-navigate', {
          url: hopD,
          isMainFrame: true,
          preventDefault: () => {},
        });
        mediaWc.currentUrl = hopD;
        mediaWc.emit('did-navigate', {}, hopD);
        // Immediate abort of hopD BEFORE initial loadURL rejection yields through setImmediate!
        mediaWc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', hopD, true);
        mediaWc.loading = false;
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${u}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=EARLYFAIL01', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);
    expect(manager.getSnapshot().activeTarget).toBeNull();

    //     (d) Target D commits AND synchronously fails with network error (`-101`) BEFORE `setImmediate` yields -> MUST BE REJECTED (`P2-03`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=EARLYFAIL02') {
        const hopD = 'https://www.youtube.com/watch?v=EARLYFAIL02&themeRefresh=1';
        mediaWc.emit('will-frame-navigate', {
          url: hopD,
          isMainFrame: true,
          preventDefault: () => {},
        });
        mediaWc.currentUrl = hopD;
        mediaWc.emit('did-navigate', {}, hopD);
        mediaWc.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', hopD, true);
        mediaWc.loading = false;
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${u}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=EARLYFAIL02', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_CONNECTION_RESET/);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    mediaWc.loadHook = undefined;

    // 17. Round 23 regressions (`P2-02` committed Google auth rollback on canceled non-Google departure & `P2-03` post-fragment cross-doc target failure):
    //     (a) Committed Google auth document -> page-initiated `will-navigate` to Spotify -> canceled before commit -> Google auth continuation MUST BE ALLOWED (`P2-02`)!
    await manager.safeLoadMediaURL('https://accounts.google.com/ServiceLogin?service=youtube', {
      allowGoogleAuth: true,
      timeoutMs: 2000,
    });
    expect(mediaWc.getURL()).toBe('https://accounts.google.com/ServiceLogin?service=youtube');
    let departureToSpotifyPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          departureToSpotifyPrevented = true;
        },
      },
      'https://open.spotify.com/collection/podcasts'
    );
    expect(departureToSpotifyPrevented).toBe(false);
    // While Spotify departure is still pending, an unauthenticated redirect to Google from Spotify MUST remain blocked!
    let googleDuringPendingSpotifyPrevented = false;
    mediaWc.emit(
      'will-redirect',
      {
        isMainFrame: true,
        preventDefault: () => {
          googleDuringPendingSpotifyPrevented = true;
        },
      },
      'https://accounts.google.com/v3/signin/identifier',
      false,
      true
    );
    expect(googleDuringPendingSpotifyPrevented).toBe(true);
    // Cancel the pending Spotify departure without committing (`mediaWc.getURL()` remains on Google auth)
    mediaWc.loading = false;
    mediaWc.emit(
      'did-fail-load',
      {},
      -3,
      'ERR_ABORTED',
      'https://open.spotify.com/collection/podcasts',
      true
    );
    mediaWc.emit('did-stop-loading');
    // Now continuing Google sign-in from the still-committed Google auth page MUST BE ALLOWED!
    let googleContinuationAfterCancelPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          googleContinuationAfterCancelPrevented = true;
        },
      },
      'https://accounts.google.com/v3/signin/challenge'
    );
    expect(googleContinuationAfterCancelPrevented).toBe(false);
    mediaWc.currentUrl = 'https://accounts.google.com/v3/signin/challenge';
    mediaWc.emit('did-navigate', {}, 'https://accounts.google.com/v3/signin/challenge');
    mediaWc.emit('did-stop-loading');

    //     (b) Programmatic `safeLoadMediaURL` to Spotify that aborts before committing ALSO restores committed Google auth (`P2-02`)!
    mediaWc.loadHook = async () => {
      mediaWc.loading = false;
      throw Object.assign(
        new Error("ERR_ABORTED (-3) loading 'https://open.spotify.com/collection/podcasts'"),
        { errno: -3, code: 'ERR_ABORTED' }
      );
    };
    await expect(
      manager.safeLoadMediaURL('https://open.spotify.com/collection/podcasts', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);
    mediaWc.loadHook = undefined;
    let googleContAfterFailedProgrammaticPrevented = false;
    mediaWc.emit(
      'will-navigate',
      {
        preventDefault: () => {
          googleContAfterFailedProgrammaticPrevented = true;
        },
      },
      'https://accounts.google.com/v3/signin/pwd'
    );
    expect(googleContAfterFailedProgrammaticPrevented).toBe(false);
    mediaWc.emit('did-stop-loading');

    //     (c) Latest target `hopD` commits, emits `did-navigate-in-page` (`#fragment`), and then underlying cross-doc `hopD` aborts (`-3`) -> MUST REJECT (`P2-03`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=FRAGFAIL001') {
        const hopD = 'https://www.youtube.com/watch?v=FRAGFAIL001&themeRefresh=1';
        const hopDFrag = `${hopD}#t=30s`;
        mediaWc.emit('will-frame-navigate', {
          url: hopD,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.currentUrl = hopD;
          mediaWc.emit('did-navigate', {}, hopD);
          mediaWc.currentUrl = hopDFrag;
          mediaWc.emit('did-navigate-in-page', {}, hopDFrag, true);
          // Underlying cross-document URL `hopD` (without `#t=30s`) aborts!
          mediaWc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', hopD, true);
          mediaWc.loading = false;
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${u}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=FRAGFAIL001', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_ABORTED/);

    //     (d) Latest target `hopD` commits, emits `did-navigate-in-page` (`#fragment`), and then underlying cross-doc `hopD` reports network failure (`-101`) -> MUST REJECT (`P2-03`)!
    mediaWc.loadHook = async (u) => {
      if (u === 'https://www.youtube.com/watch?v=FRAGFAIL002') {
        const hopD = 'https://www.youtube.com/watch?v=FRAGFAIL002&themeRefresh=1';
        const hopDFrag = `${hopD}#t=45s`;
        mediaWc.emit('will-frame-navigate', {
          url: hopD,
          isMainFrame: true,
          preventDefault: () => {},
        });
        setTimeout(() => {
          mediaWc.currentUrl = hopD;
          mediaWc.emit('did-navigate', {}, hopD);
          mediaWc.currentUrl = hopDFrag;
          mediaWc.emit('did-navigate-in-page', {}, hopDFrag, true);
          mediaWc.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', hopD, true);
          mediaWc.loading = false;
          mediaWc.emit('did-stop-loading');
        }, 10);
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading '${u}'`), {
          errno: -3,
          code: 'ERR_ABORTED',
        });
      }
    };
    await expect(
      manager.safeLoadMediaURL('https://www.youtube.com/watch?v=FRAGFAIL002', { timeoutMs: 2000 })
    ).rejects.toThrow(/ERR_CONNECTION_RESET/);
    mediaWc.loadHook = undefined;

    manager.destroy();
  }, 20_000);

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

    let whatsappSidecarEnabled = false;
    const readSettings = async () => ({
              theme: 'dark',
              dshProvider: 'deepseek-account',
              dshModel: 'deepseek-flash',
              imCloudAiConsent: false,
              whatsappSidecarEnabled,
              whatsappSidecarUrl: 'http://127.0.0.1:18440',
              telegramPublicChannels: ['telegram'],
            });
    const healthChecks = vi.fn(() => new Promise<never>(() => {}));
    const networkSync = vi.fn(() => new Promise<never>(() => {}));
    const mockLedger = {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'getDshStatus') return healthChecks();
        if (method === 'syncAllSources') return networkSync();
        if (method === 'bootstrap')
          return { settings: await readSettings(), seedReport: { totalItems: 2 } };
        if (method === 'saveWorkbenchSettings')
          return { ...(await readSettings()), ...(params.settings as object) };
        if (method === 'getSettings') return { workbench: await readSettings() };
        if (method === 'recordOutgoingReply') {
          const origin = storedMessages.get(String(params.messageId));
          return {
            threadName: origin?.threadName,
            body: params.body,
            isUnread: false,
            meta: { direction: 'outgoing', delivery: params.delivery },
          };
        }
        if (method === 'getMessage') {
          return storedMessages.get(String(params.messageId)) ?? null;
        }
        if (method === 'deleteMessage') {
          if (deleteMessageHook) {
            await deleteMessageHook(String(params.messageId));
          }
          const mid = String(params.messageId);
          deletedMessageIds.push(mid);
          const existed = storedMessages.delete(mid);
          return { deleted: existed };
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
          if (ingestMessageHook) {
            await ingestMessageHook(rec);
          }
          return { record: rec, inserted: true };
        }
        return {};
      },
      shutdown: async () => {},
    };

    const mockBridgeMgr = Object.assign(new EventEmitter(), {
      whatsappSidecar: {
        sendSingleChatManualReply: vi.fn(async () => ({ ok: true, remoteConfirmed: true })),
      },
      applySettings: vi.fn(),
      start: async () => {},
      stop: async () => {},
      getHealthSnapshot: () => ({}),
      syncTelegramChannelsNow: async () => ({ syncedChannels: 1, ingestedMessages: 0, errors: [] }),
    });

    const deletedMessageIds: string[] = [];
    let ingestMessageHook: ((rec: MessageRecord) => Promise<void>) | null = null;
    let deleteMessageHook: ((messageId: string) => Promise<void>) | null = null;
    storedMessages.set('msg_botB_missing_botid', {
      id: 'msg_botB_missing_botid',
      platform: 'telegram',
      bridgeType: 'telegram_bot_api',
      threadName: 'Chat B',
      senderName: 'Leo',
      body: 'Missing botId metadata',
      isRedacted: false,
      receivedAt: '2026-12-13T12:00:00.000Z',
      isUnread: true,
      priority: 'normal',
      aiSummary: null,
      aiDraftReply: null,
      aiProvenance: 'none',
      dedupeKey: 'tg:bot:2002/missing-botid',
      meta: { chatId: '2002' },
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
          } else if (reqPath.includes('bot555555555')) {
            // Adversarial out-of-order batch `[8, 7]` (`P1-31`)
            payload = {
              ok: true,
              result: [
                {
                  update_id: 8,
                  message: {
                    message_id: 80,
                    date: 1765000200,
                    text: 'Out-of-order Update 8',
                    chat: { id: 2002, title: 'Chat B' },
                    from: { first_name: 'Leo' },
                  },
                },
                {
                  update_id: 7,
                  message: {
                    message_id: 70,
                    date: 1765000150,
                    text: 'Out-of-order Update 7',
                    chat: { id: 2002, title: 'Chat B' },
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
    // Neither provider resolves in this fixture. Bootstrap still returns the local ledger.
    const snapshot = await ipcHandlers.get('meridian:bootstrap')!(trustedEvent, {});
    expect(snapshot).toMatchObject({seedReport:{totalItems:2},dshStatus:{available:false}});
    expect(healthChecks).toHaveBeenCalledTimes(1);
    expect(networkSync).toHaveBeenCalledTimes(1);
    const saveSettings = ipcHandlers.get('meridian:settings:saveWorkbench')!;
    await saveSettings(trustedEvent,{settings:{theme:'matcha',locale:'en-US',density:'compact',groupBy:'timeline'}});
    await saveSettings(trustedEvent,{settings:{telegramPublicChannels:['telegram'],dshModel:'deepseek-flash'}});
    expect(healthChecks).toHaveBeenCalledTimes(1);
    expect(mockBridgeMgr.applySettings).not.toHaveBeenCalled();
    await saveSettings(trustedEvent,{settings:{telegramPublicChannels:[],dshModel:'deepseek-v4-pro'}});
    expect(healthChecks).toHaveBeenCalledTimes(2);
    expect(mockBridgeMgr.applySettings).toHaveBeenCalledTimes(1);
    await expect(ipcHandlers.get('meridian:v2:queryStream')!(trustedEvent,{scope:{kind:'hub'}})).rejects.toThrow();

    const saveVaultHandler = ipcHandlers.get('meridian:bridges:saveTelegramVault')!;
    const syncTgHandler = ipcHandlers.get('meridian:bridges:syncTelegram')!;
    const sendTgReplyHandler = ipcHandlers.get('meridian:bridges:sendTelegramBotReply')!;

    const sendWhatsApp = ipcHandlers.get('meridian:bridges:sendWhatsAppReply')!;
    const manualReply = mockBridgeMgr.whatsappSidecar.sendSingleChatManualReply;
    const wa = { messageId: 'wa', chatId: 'chat', text: 'draft' };
    const sidecarEndpoint = (await readSettings()).whatsappSidecarUrl;
    const origin = {
      ...storedMessages.get('msg_botA_1')!,
      id: wa.messageId,
      platform: 'whatsapp' as const,
      bridgeType: 'whatsmeow_sidecar',
    };
    whatsappSidecarEnabled = true;
    await expect(sendWhatsApp(trustedEvent, { chatId: 'chat', text: 'draft' })).rejects.toThrow();
    for (const meta of [
      { accountId: 'me', sidecarEndpoint },
      { chatId: 'other', accountId: 'me', sidecarEndpoint },
      { chatId: 'chat', sidecarEndpoint },
      { chatId: 'chat', accountId: 'me' },
      { chatId: 'chat', accountId: 'me', sidecarEndpoint: sidecarEndpoint + '/old' },
    ]) {
      storedMessages.set(wa.messageId, { ...origin, meta });
      await expect(sendWhatsApp(trustedEvent, wa)).rejects.toThrow(/mismatch/);
    }
    expect(manualReply).not.toHaveBeenCalled();
    storedMessages.set(wa.messageId, {
      ...origin,
      meta: { remoteJid: 'chat', whatsappAccount: 'me', sidecarEndpoint },
    });
    await sendWhatsApp(trustedEvent, wa);
    expect(manualReply).toHaveBeenCalledExactlyOnceWith('chat', 'draft', {
      accountId: 'me',
      sidecarEndpoint,
      configuredEndpoint: sidecarEndpoint,
    });
    storedMessages.delete(wa.messageId);
    whatsappSidecarEnabled = false;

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
    ).resolves.toMatchObject({
      messageId: '77',
      echo: {
        body: 'Verified reply on Bot A',
        isUnread: false,
        meta: { direction: 'outgoing', delivery: 'sent' },
      },
    });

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
    ).resolves.toMatchObject({
      messageId: '77',
      echo: {
        body: 'Verified reply on Bot B',
        isUnread: false,
        meta: { direction: 'outgoing', delivery: 'sent' },
      },
    });

    // 6. `P0-02`: Bot API record with matching `chatId` ('2002') but MISSING `meta.botId` MUST BE REJECTED!
    await expect(
      sendTgReplyHandler(trustedEvent, {
        messageId: 'msg_botB_missing_botid',
        expectedChatId: '2002',
        text: 'Missing botId must fail closed',
      })
    ).rejects.toThrow(/缺少已验证的 Bot 身份|不一致/);

    // 7. `P1-31`: Clearing Telegram vault while `ingestMessage` is awaited MUST roll back the ledger row & suppress push events!
    const clearVaultHandler = ipcHandlers.get('meridian:bridges:clearTelegramVault')!;
    let enteredIngestResolve!: () => void;
    const enteredIngest = new Promise<void>((r) => {
      enteredIngestResolve = r;
    });
    let releaseIngest!: () => void;
    ingestMessageHook = () => {
      enteredIngestResolve();
      return new Promise<void>((resolve) => {
        releaseIngest = resolve;
      });
    };

    const eventsBeforeStalePoll = win.webContents.sentEvents.filter(
      (e) => e.channel === 'meridian:event:incomingMessage'
    ).length;
    const staleSyncPromise = syncTgHandler(trustedEvent, {}) as Promise<{
      ingestedMessages: number;
    }>;
    await enteredIngest;

    // Clear credentials while `ingestMessage` is mid-flight!
    await clearVaultHandler(trustedEvent, {});
    releaseIngest();
    const staleSyncResult = await staleSyncPromise;
    ingestMessageHook = null;

    expect(staleSyncResult.ingestedMessages).toBe(0);
    expect(deletedMessageIds.length).toBe(1);
    const eventsAfterStalePoll = win.webContents.sentEvents.filter(
      (e) => e.channel === 'meridian:event:incomingMessage'
    ).length;
    expect(eventsAfterStalePoll).toBe(eventsBeforeStalePoll);

    // 8. `P1-31` Bug A: Transient `ingestMessage` failure MUST NOT advance Telegram offset!
    recordedTelegramPaths.length = 0;
    await saveVaultHandler(trustedEvent, {
      credentials: {
        mode: 'bot',
        botToken: '333333333:CCHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '3003',
      },
    });
    // Make Bot C (`333333333`) return an update for `chat.id = 3003` (`update_id = 88`) by intercepting `ingestMessage`
    // Wait: let's re-use `bot222222222` (`allowedChatId: '2002'`) with a rotated token so `requestImpl` returns `update_id: 7, chat.id: 2002`!
    await clearVaultHandler(trustedEvent, {});
    await saveVaultHandler(trustedEvent, {
      credentials: {
        mode: 'bot',
        botToken: '222222223:DDHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '2002',
      },
    });
    recordedTelegramPaths.length = 0;
    ingestMessageHook = async (rec) => {
      storedMessages.delete(rec.id);
      throw new Error('simulated SQLite write fault');
    };
    const failedWriteSync = (await syncTgHandler(trustedEvent, {})) as {
      ingestedMessages: number;
      errors: string[];
    };
    expect(failedWriteSync.ingestedMessages).toBe(0);
    expect(failedWriteSync.errors.some((e) => e.includes('simulated SQLite write fault'))).toBe(
      true
    );
    expect(recordedTelegramPaths[0]).toContain('offset=0');

    // Subsequent poll after transient write failure MUST still request `offset=0` (NOT `offset=8`)!
    ingestMessageHook = null;
    const recoveredSync = (await syncTgHandler(trustedEvent, {})) as {
      ingestedMessages: number;
      errors: string[];
    };
    expect(recordedTelegramPaths[1]).toContain('offset=0');
    expect(recoveredSync.ingestedMessages).toBe(1);
    expect(recoveredSync.errors).toEqual([]);

    // 9. `P1-31` Bug B: Failed `deleteMessage` rollback on mid-write credential clear MUST surface an explicit error!
    await saveVaultHandler(trustedEvent, {
      credentials: {
        mode: 'bot',
        botToken: '222222224:EEHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '2002',
      },
    });
    let enteredFaultRollback!: () => void;
    const faultRollbackEntered = new Promise<void>((r) => {
      enteredFaultRollback = r;
    });
    let releaseFaultRollback!: () => void;
    ingestMessageHook = () => {
      enteredFaultRollback();
      return new Promise<void>((resolve) => {
        releaseFaultRollback = resolve;
      });
    };
    deleteMessageHook = async () => {
      throw new Error('simulated deleteMessage fault');
    };
    const rollbackFaultPromise = syncTgHandler(trustedEvent, {}) as Promise<{
      ingestedMessages: number;
      errors: string[];
    }>;
    await faultRollbackEntered;
    await clearVaultHandler(trustedEvent, {});
    releaseFaultRollback();
    const rollbackFaultRes = await rollbackFaultPromise;
    ingestMessageHook = null;
    deleteMessageHook = null;

    expect(rollbackFaultRes.ingestedMessages).toBe(0);
    expect(
      rollbackFaultRes.errors.some(
        (e) => e.includes('回滚失败') && e.includes('simulated deleteMessage fault')
      )
    ).toBe(true);

    // 10. `P1-31` Out-of-order batch `[8, 7]` where update 8 persists and update 7 rejects MUST NOT advance offset past 7!
    await saveVaultHandler(trustedEvent, {
      credentials: {
        mode: 'bot',
        botToken: '555555555:FFHfiqksKZ8WmR2z9pL1xQvB4nM7cK0jT12',
        allowedChatId: '2002',
      },
    });
    recordedTelegramPaths.length = 0;
    ingestMessageHook = async (rec) => {
      if (rec.body === 'Out-of-order Update 7') {
        storedMessages.delete(rec.id);
        throw new Error('simulated update 7 write fault');
      }
    };
    const outOfOrderFirst = (await syncTgHandler(trustedEvent, {})) as {
      ingestedMessages: number;
      errors: string[];
    };
    expect(outOfOrderFirst.ingestedMessages).toBe(1);
    expect(outOfOrderFirst.errors.some((e) => e.includes('simulated update 7 write fault'))).toBe(
      true
    );
    expect(recordedTelegramPaths[0]).toContain('offset=0');

    // Next poll MUST still request `offset=0` (NOT `offset=9`!) so update 7 is recovered!
    ingestMessageHook = null;
    const outOfOrderSecond = (await syncTgHandler(trustedEvent, {})) as {
      ingestedMessages: number;
      errors: string[];
    };
    expect(recordedTelegramPaths[1]).toContain('offset=0');
    expect(outOfOrderSecond.errors).toEqual([]);

    // 11. Round-12 Visual-Gate Ledger Isolation: `resolveWorkbenchLedgerDataDir` NEVER opens durable `userData/ledger`
    // when `MERIDIAN_VISUAL_GATE_OUT_DIR` is set!
    const fakeUserData = fs.mkdtempSync(path.join(baseTmp, 'meridian-userdata-guard-'));
    cleanupDirs.push(fakeUserData);
    const durableLedger = path.join(fakeUserData, 'ledger');

    // Normal launch without visualGateOutDir uses durable `userData/ledger`
    const normalResolved = mainMod.resolveWorkbenchLedgerDataDir({
      userDataDir: fakeUserData,
    });
    expect(normalResolved.dataDir).toBe(durableLedger);
    expect(normalResolved.autoAllocatedVisualGateDir).toBeNull();

    // Visual gate launch WITHOUT `MERIDIAN_DATA_DIR` allocates a disposable temp dir + sentinel instead of `userData/ledger`
    const omittedEnvVisual = mainMod.resolveWorkbenchLedgerDataDir({
      visualGateOutDir: '/tmp/vg-out',
      userDataDir: fakeUserData,
      tmpBaseDir: baseTmp,
    });
    cleanupDirs.push(omittedEnvVisual.dataDir);
    expect(omittedEnvVisual.dataDir).not.toBe(durableLedger);
    expect(omittedEnvVisual.dataDir.startsWith(fakeUserData)).toBe(false);
    expect(path.basename(omittedEnvVisual.dataDir).startsWith('meridian-visual-gate-ledger-')).toBe(
      true
    );
    expect(
      fs.existsSync(path.join(omittedEnvVisual.dataDir, mainMod.VISUAL_GATE_DISPOSABLE_SENTINEL))
    ).toBe(true);
    expect(omittedEnvVisual.autoAllocatedVisualGateDir).toBe(omittedEnvVisual.dataDir);

    // Visual gate launch pointing `MERIDIAN_DATA_DIR` AT `userData/ledger` ALSO redirects to a disposable temp dir!
    const collidingEnvVisual = mainMod.resolveWorkbenchLedgerDataDir({
      envDataDir: durableLedger,
      visualGateOutDir: '/tmp/vg-out',
      userDataDir: fakeUserData,
      tmpBaseDir: baseTmp,
    });
    cleanupDirs.push(collidingEnvVisual.dataDir);
    expect(collidingEnvVisual.dataDir).not.toBe(durableLedger);
    expect(collidingEnvVisual.autoAllocatedVisualGateDir).toBe(collidingEnvVisual.dataDir);

    // Visual gate launch with an already-prepared disposable dir + sentinel reuses it cleanly
    const reusedVisual = mainMod.resolveWorkbenchLedgerDataDir({
      envDataDir: omittedEnvVisual.dataDir,
      visualGateOutDir: '/tmp/vg-out',
      userDataDir: fakeUserData,
      tmpBaseDir: baseTmp,
    });
    expect(reusedVisual.dataDir).toBe(omittedEnvVisual.dataDir);
    expect(reusedVisual.autoAllocatedVisualGateDir).toBeNull();

    // Round-13 Visual-Gate Isolation:
    // (a) Whitespace-only `MERIDIAN_VISUAL_GATE_OUT_DIR` resolves inactive identically across predicate and resolver!
    expect(mainMod.resolveActiveVisualGateOutDir('   \t\n  ')).toBeNull();
    const whitespaceVisual = mainMod.resolveWorkbenchLedgerDataDir({
      visualGateOutDir: '   \t\n  ',
      userDataDir: fakeUserData,
      tmpBaseDir: baseTmp,
    });
    expect(whitespaceVisual.activeVisualGateOutDir).toBeNull();
    expect(whitespaceVisual.dataDir).toBe(durableLedger);
    expect(whitespaceVisual.autoAllocatedVisualGateDir).toBeNull();

    // (b) Symlink named `meridian-visual-gate-ledger-*` pointing at `durableLedger` (even with sentinel file inside) MUST be rejected!
    fs.mkdirSync(durableLedger, { recursive: true });
    fs.writeFileSync(
      path.join(durableLedger, mainMod.VISUAL_GATE_DISPOSABLE_SENTINEL),
      'forged-sentinel\n'
    );
    fs.writeFileSync(path.join(durableLedger, 'meridian.sqlite'), 'durable-db-placeholder');
    const symlinkDirPath = path.join(
      baseTmp,
      `meridian-visual-gate-ledger-sym-${Date.now()}`
    );
    fs.symlinkSync(durableLedger, symlinkDirPath);
    cleanupDirs.push(symlinkDirPath);

    const symVerify = mainMod.verifyCanonicalDisposableVisualGateDir({
      candidateDir: symlinkDirPath,
      durableRoots: [fakeUserData, durableLedger],
    });
    expect(symVerify.ok).toBe(false);

    const symResolved = mainMod.resolveWorkbenchLedgerDataDir({
      envDataDir: symlinkDirPath,
      visualGateOutDir: '/tmp/vg-out',
      userDataDir: fakeUserData,
      tmpBaseDir: baseTmp,
    });
    cleanupDirs.push(symResolved.dataDir);
    expect(symResolved.dataDir).not.toBe(durableLedger);
    expect(symResolved.dataDir).not.toBe(symlinkDirPath);

    // (c) Hardlinked `meridian.sqlite` inside a disposable dir sharing inode with `durableLedger/meridian.sqlite` MUST be rejected!
    const hardlinkDispDir = fs.mkdtempSync(
      path.join(baseTmp, 'meridian-visual-gate-ledger-')
    );
    cleanupDirs.push(hardlinkDispDir);
    fs.writeFileSync(
      path.join(hardlinkDispDir, mainMod.VISUAL_GATE_DISPOSABLE_SENTINEL),
      'disposable-visual-gate\n'
    );
    fs.linkSync(
      path.join(durableLedger, 'meridian.sqlite'),
      path.join(hardlinkDispDir, 'meridian.sqlite')
    );
    const hardlinkVerify = mainMod.verifyCanonicalDisposableVisualGateDir({
      candidateDir: hardlinkDispDir,
      durableRoots: [fakeUserData, durableLedger],
    });
    expect(hardlinkVerify.ok).toBe(false);

    // (d) Round-14 Dangling SQLite / WAL / SHM symlinks MUST be rejected BEFORE any SQLite capability check or open!
    for (const danglingName of ['meridian.sqlite', 'meridian.sqlite-wal', 'meridian.sqlite-shm']) {
      const danglingDir = fs.mkdtempSync(path.join(baseTmp, 'meridian-visual-gate-ledger-'));
      cleanupDirs.push(danglingDir);
      fs.writeFileSync(
        path.join(danglingDir, mainMod.VISUAL_GATE_DISPOSABLE_SENTINEL),
        'disposable-visual-gate\n'
      );
      const nonExistentTarget = path.join(
        fakeUserData,
        `dangling-target-${danglingName}-${Date.now()}`
      );
      fs.symlinkSync(nonExistentTarget, path.join(danglingDir, danglingName));
      const dangVerify = mainMod.verifyCanonicalDisposableVisualGateDir({
        candidateDir: danglingDir,
        durableRoots: [fakeUserData, durableLedger],
      });
      expect(dangVerify.ok, `dangling ${danglingName}`).toBe(false);
      expect(fs.existsSync(nonExistentTarget), `target untouched for ${danglingName}`).toBe(false);
    }

    await mainMod.shutdownGracefully();
    mainMod.resetMainStateForTesting();

    // (e) Round-14 P0 Native Startup Window Visibility Regression across unset, empty, and whitespace-only visual-gate env!
    nextLoadFileHook = null;
    const prevVgVisibilityEnv = process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
    try {
      for (const envCase of [
        { label: 'unset', value: undefined, expectOffscreen: false, expectShow: true },
        { label: 'empty', value: '', expectOffscreen: false, expectShow: true },
        { label: 'whitespace', value: '   \t\n  ', expectOffscreen: false, expectShow: true },
      ]) {
        createdWindows.length = 0;
        createdViews.length = 0;
        ipcHandlers.clear();
        if (envCase.value === undefined) {
          delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
        } else {
          process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = envCase.value;
        }
        mainMod.configureMainTestOverrides({
          ledgerClient: mockLedger as never,
          bridgeManager: mockBridgeMgr as never,
        });
        await mainMod.bootMeridianApp();
        expect(createdWindows, envCase.label).toHaveLength(1);
        const bootedWin = createdWindows[0]!;
        expect(bootedWin.ctorOptions.paintWhenInitiallyHidden, envCase.label).toBe(true);
        const winPrefs = (bootedWin.ctorOptions.webPreferences ?? {}) as Record<string, unknown>;
        expect(winPrefs.offscreen, envCase.label).toBe(envCase.expectOffscreen);
        expect(bootedWin.visible, envCase.label).toBe(envCase.expectShow);
        expect(bootedWin.showCalls, envCase.label).toBe(1);
        for (const cv of createdViews) {
          const vp = (cv.ctorOptions?.webPreferences ?? {}) as Record<string, unknown>;
          expect(vp.offscreen, `${envCase.label} WebContentsView offscreen`).toBe(false);
        }
        await mainMod.shutdownGracefully();
        mainMod.resetMainStateForTesting();
      }
      } finally {
        if (prevVgVisibilityEnv === undefined) {
          delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
        } else {
          process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = prevVgVisibilityEnv;
        }
      }
    },
    25_000
  );
});
