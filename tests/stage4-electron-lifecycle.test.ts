import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import url from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  static nextLoad?: (this: MockWebContents, url: string) => Promise<void>;
  muted = false;
  setAudioMuted(value: boolean) { this.muted = value; }
  executeJavaScript = vi.fn(async (_code: string): Promise<unknown> => null);
  loads: string[] = [];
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
    this.loads.push(targetUrl);
    if (MockWebContents.nextLoad) {
      this.loadHook = MockWebContents.nextLoad;
      MockWebContents.nextLoad = undefined;
    }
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
      handle: vi.fn(),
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
    vi.useRealTimers();
    MockWebContents.nextLoad = undefined;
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
    const [pdf] = createdViews;
    const exit = vi.fn(async () => undefined);

    const slot = { x: 528, y: 100, width: 912, height: 800, visible: true };
    const geometry = {
      rect: slot,
      stageMode: 'embed' as const,
      activeTarget: 'media' as const,
      occlusionCount: 0,
    };
    const enter = () => manager.mediaView.webContents.emit('enter-html-full-screen');
    manager.syncGeometry(geometry);
    await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    const media = createdViews[1];
    Object.assign(media.webContents, { executeJavaScript: exit });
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
      manager.syncGeometry({
        rect: { x: 528, y: 100, width: 912, height: 800, visible: true },
        stageMode: 'embed',
        activeTarget: 'media',
        occlusionCount: 0,
      });
      await manager.safeLoadMediaURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      const wc = createdViews.at(-1)!.webContents;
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

    let mediaWc = manager.mediaView.webContents as unknown as MockWebContents;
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
        (bgWc as unknown as { executeJavaScript: () => Promise<unknown> }).executeJavaScript =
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
    expect(manager.mediaView.webContents.getURL()).toBe('https://accounts.google.com/ServiceLogin');

    // Navigating back to YouTube automatically exits Google Auth flow
    await manager.safeLoadMediaURL('https://www.youtube.com/feed/channels');
    mediaWc = manager.mediaView.webContents as unknown as MockWebContents;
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
    MockWebContents.nextLoad = async () => {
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
    MockWebContents.nextLoad = undefined;
    expect(rejectedLoginSpotify.loginStageOpened).toBe(false);
    expect(rejectedLoginSpotify.failureKind).toBe('blocked');
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    // Login attempts in the next scenarios need a fresh navigation.
    async function closeLoginTabs() {
      for (const tab of manager.getSnapshot().tabs) {
        if (!tab.url.includes('/watch?')) await manager.closeMediaTab(tab.id);
      }
    }
    await closeLoginTabs();
    // 8c. `P1-06` Bug B: Superseded foreground Bilibili login MUST report `loginStageOpened: false` and leave newer PDF visible!
    const { syncBilibiliFollowings } = await import('../src/electron/session-sync.js');
    let biliLoadStarted!: () => void;
    const waitForBiliLoad = new Promise<void>((r) => {
      biliLoadStarted = r;
    });
    let resumeBiliLoad!: () => void;
    MockWebContents.nextLoad = async () => {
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
    MockWebContents.nextLoad = undefined;
    const supersededBiliRes = await supersededBiliPromise;
    expect(supersededBiliRes.loginStageOpened).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBe('pdf');
    expect(manager.pdfView.getVisible()).toBe(true);
    expect(manager.mediaView.getVisible()).toBe(false);

    await closeLoginTabs();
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

    MockWebContents.nextLoad = async () => {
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
    MockWebContents.nextLoad = undefined;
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
      MockWebContents.nextLoad = async () => {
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
      MockWebContents.nextLoad = undefined;
      const ytRes = await ytPromise;
      await closeLoginTabs();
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
      MockWebContents.nextLoad = async () => {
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
      // The user returns to reader mode before login navigation is acknowledged.
      manager.closeEmbeddedStage();
      abortLoginLoad(new Error('ERR_ABORTED (-3) loading login URL'));
      MockWebContents.nextLoad = undefined;
      const abortedRes = await syncPromise;
      expect(abortedRes.loginStageOpened, `${provider} aborted superseded opened`).toBe(false);
      expect(abortedRes.superseded, `${provider} aborted superseded flag`).toBe(true);
      expect(abortedRes.failureKind, `${provider} aborted superseded failureKind`).toBe(
        'unauthenticated'
      );
      expect(abortedRes.warnings, `${provider} aborted superseded warnings`).toEqual([]);
    }

    await manager.destroy();
  }, 20_000);

  const video = (id: string) => 'https://www.youtube.com/watch?v=' + id;
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const slot = { x: 500, y: 100, width: 700, height: 600, visible: true };
  const geometry = {
    rect: slot,
    stageMode: 'embed',
    activeTarget: 'media',
    occlusionCount: 0,
  } as const;
  const hang = () => new Promise<never>(() => {});

  async function pool(
    options: ConstructorParameters<
      typeof import('../src/electron/media-views.js').MediaViewsManager
    >[4] = {}
  ) {
    const { MediaViewsManager } = await import('../src/electron/media-views.js');
    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new MockWebContents(), { getZoomFactor: () => 1 }),
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      isDestroyed: () => false,
      isFullScreen: () => false,
      setFullScreen: vi.fn(),
      close: vi.fn(),
      getContentBounds: () => ({ width: 1440, height: 900 }),
    });
    const changed = vi.fn();
    const shortcut = vi.fn();
    const manager = new MediaViewsManager(win as never, os.tmpdir(), shortcut, changed, options);
    manager.syncGeometry(geometry);
    return { manager, win, changed, shortcut };
  }

  it('keeps separate warm tabs and resume positions for two videos in one article', async () => {
    const lookup = vi.fn(() => null);
    const { manager } = await pool({ getMediaProgress: lookup });
    try {
      const options = { itemId: 'article', inlineVideo: true };
      const a = await manager.safeLoadMediaURL(video('28nDezBQD38'), options);
      manager.closeEmbeddedStage();
      const b = await manager.safeLoadMediaURL(video('ABCDEFGHIJK'), options);
      expect(b.tabs).toHaveLength(2);
      expect(a.activeTabId).not.toBe(b.activeTabId);
      const again = await manager.safeLoadMediaURL(video('28nDezBQD38'), options);
      expect(again.activeTabId).toBe(a.activeTabId);
      expect(lookup.mock.calls).toEqual([
        ['article', 'youtube:28nDezBQD38'], ['article', 'youtube:ABCDEFGHIJK'],
      ]);
    } finally {
      await manager.destroy();
    }
  });

  it('paints on navigation start even when loadURL never settles, without a post-commit timeout', async () => {
    const { manager, changed } = await pool();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const url = 'https://www.bilibili.com/video/BV1ekUSzqE8f';
    MockWebContents.nextLoad = hang;
    const pending = manager.safeLoadMediaURL(url, { itemId: 'one', timeoutMs: 25_000 });
    const view = createdViews.at(-1)!;
    const wc = view.webContents;
    expect(view.visible).toBe(true);
    expect(view.bounds).toEqual({ x: 500, y: 100, width: 700, height: 600 });
    expect(await pending).toMatchObject({ currentUrl: url, visible: true, isLoading: true });
    wc.currentUrl = url;
    wc.emit('did-navigate', {}, url);
    wc.emit('dom-ready');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(manager.getSnapshot()).toMatchObject({
      activeTarget: 'media',
      visible: true,
      tabs: [{ itemId: 'one', isLoading: true }],
    });
    wc.loading = false;
    wc.emit('did-stop-loading');
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ isLoading: false }));
    await manager.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('publishes the new owner when an allowed popup activates a warm tab', async () => {
    const { manager, changed } = await pool();
    const b = await manager.safeLoadMediaURL(video('B'), { itemId: 'B' });
    const a = await manager.safeLoadMediaURL(video('A'), { itemId: 'A' });
    const wc = createdViews.at(-1)!.webContents;
    expect(wc.windowOpenHandler!({ url: video('B') })).toEqual({ action: 'deny' });
    await tick();
    const current = manager.getSnapshot();
    expect(current.ownerEpoch).toBeGreaterThan(a.ownerEpoch!);
    expect(current.activeTabId).toBe(b.activeTabId);
    expect(current.tabs.find((t) => t.id === current.activeTabId)?.itemId).toBe('B');
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({
      activeTabId: b.activeTabId, ownerEpoch: current.ownerEpoch,
    }));
    await manager.destroy();
  });

  it('admits before allocation, reuses the same URL or item, and retires the least recently used of five', async () => {
    const saveMediaProgress = vi.fn();
    const { manager, win, shortcut } = await pool({ saveMediaProgress });
    await expect(manager.safeLoadMediaURL('https://evil.example/')).rejects.toThrow(/allowlist/);
    expect(createdViews).toHaveLength(1); // PDF only
    const ids: string[] = [];
    for (const id of ['A', 'B', 'C', 'D', 'E']) {
      const snap = await manager.safeLoadMediaURL(video(id), { itemId: id, title: 'Video ' + id });
      const view = createdViews.at(-1)!;
      ids.push(snap.activeTabId!);
      expect(view.ctorOptions).toMatchObject({
        webPreferences: {
          session: manager.mediaSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      expect(view.webContents.listenerCount('will-redirect')).toBe(1);
      expect(view.webContents.listenerCount('will-frame-navigate')).toBe(1);
      expect(view.webContents.listenerCount('will-attach-webview')).toBe(1);
      expect(view.webContents.listenerCount('did-fail-load')).toBe(1);
      expect(view.webContents.listenerCount('did-navigate')).toBe(1);
      expect(view.webContents.listenerCount('will-navigate')).toBe(1);
    }
    const [, a, b, c, , e] = createdViews;
    expect(manager.switchMediaTab(ids[0]).activeTabId).toBe(ids[0]);
    expect(a.visible).toBe(true);
    expect(e.visible).toBe(false);
    a.webContents.focus();
    e.webContents.blur();
    expect(manager.getSnapshot().embeddedFocused).toBe(true);
    e.webContents.emit('enter-html-full-screen');
    expect(manager.getSnapshot().htmlFullscreen).toBe(false);
    a.webContents.emit(
      'before-input-event',
      { preventDefault() {} },
      { type: 'keyDown', key: 'j', control: true }
    );
    expect(shortcut).toHaveBeenCalledWith('toggle-copilot');
    const reused = await manager.safeLoadMediaURL(video('A') + '&t=37', { itemId: 'A' });
    expect(reused.activeTabId).toBe(ids[0]);
    expect((await manager.safeLoadMediaURL(video('A'))).activeTabId).toBe(ids[0]);
    expect(a.webContents.loads).toHaveLength(1);
    await expect(manager.safeLoadMediaURL('file:///etc/passwd', { itemId: 'A' })).rejects.toThrow();
    b.webContents.executeJavaScript.mockResolvedValue({ currentTimeSec: 12, durationSec: 90 });
    const sixth = await manager.safeLoadMediaURL(video('F'), { itemId: 'F' });
    expect(sixth.tabs.map((tab) => tab.itemId)).toEqual(['A', 'C', 'D', 'E', 'F']);
    expect(saveMediaProgress).toHaveBeenCalledWith({
      itemId: 'B',
      positionSec: 12,
      durationSec: 90,
    });
    expect(b.webContents.destroyed).toBe(true);
    expect(win.contentView.removeChildView).toHaveBeenCalledWith(b);
    expect(() => manager.switchMediaTab(ids[1])).toThrow();
    expect((await manager.closeMediaTab(ids[2])).activeTabId).toBe(sixth.activeTabId);
    expect(c.webContents.destroyed).toBe(true);
    expect((await manager.closeMediaTab(sixth.activeTabId!)).activeTabId).toBe(ids[0]);
    const before = manager.getSnapshot();
    await manager.withBackgroundMediaDocument(
      'https://open.spotify.com/collection/podcasts',
      async (wc) => {
        expect(manager.getSnapshot()).toEqual(before);
        expect(createdViews.at(-1)?.visible).toBe(false);
        expect(wc).not.toBe(a.webContents);
      }
    );
    expect(createdViews.at(-1)!.webContents.destroyed).toBe(true);
    await manager.destroy();
    expect(createdViews.every((v) => v.webContents.destroyed)).toBe(true);
  });

  it('bounds uncommitted login loads, eviction reads and closing a single-tab pool', async () => {
    const { manager, changed } = await pool({ maxTabs: 1 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    MockWebContents.nextLoad = hang;
    await manager.safeLoadMediaURL('https://www.youtube.com/feed/channels', { timeoutMs: 500 });
    const failed = createdViews.at(-1)!;
    await vi.advanceTimersByTimeAsync(510);
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({
        navigationError: 'ERR_TIMED_OUT',
        stageResetToReader: true,
      })
    );
    expect(failed.webContents.destroyed).toBe(true);
    await manager.safeLoadMediaURL(video('A'));
    const first = createdViews.at(-1)!;
    first.webContents.executeJavaScript.mockImplementation(hang);
    const next = await manager.safeLoadMediaURL(video('B'));
    expect(first.visible).toBe(false);
    expect(next.tabs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(800);
    expect(first.webContents.destroyed).toBe(true);
    expect(await manager.closeMediaTab(next.activeTabId!)).toMatchObject({
      activeTabId: null,
      activeTarget: null,
      tabs: [],
      visible: false,
    });
    await manager.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pauses and samples on every hide, suppresses late autoplay, and flushes window close', async () => {
    const saveMediaProgress = vi.fn();
    const { manager, win } = await pool({ maxTabs: 2, saveMediaProgress });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const url = video('FIRST');
    const first = await manager.safeLoadMediaURL(url, { itemId: 'A' });
    const wc = createdViews.at(-1)!.webContents;
    wc.executeJavaScript.mockResolvedValue({
      currentTimeSec: 42,
      durationSec: 81,
      isPlaying: true,
    });
    wc.emit('media-started-playing');
    expect(manager.getSnapshot().tabs[0].isPlaying).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wc.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining('pause = false'));
    expect(saveMediaProgress).toHaveBeenCalledWith({
      itemId: 'A',
      positionSec: 42,
      durationSec: 81,
    });
    const checkPaused = async () => {
      await tick();
      expect(wc.muted).toBe(true);
      expect(wc.executeJavaScript).toHaveBeenLastCalledWith(
        expect.stringContaining('pause = true')
      );
      expect(manager.getSnapshot().tabs[0]).toMatchObject({ positionSec: 42, isPlaying: false });
      expect(wc.destroyed).toBe(false);
      wc.executeJavaScript.mockClear();
    };
    manager.setStageOcclusion(1);
    await checkPaused();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wc.executeJavaScript).not.toHaveBeenCalled();
    wc.emit('media-started-playing');
    await checkPaused();
    manager.setStageOcclusion(0);
    expect(wc.muted).toBe(false);
    manager.closeEmbeddedStage();
    await checkPaused();
    expect((await manager.safeLoadMediaURL(url)).activeTabId).toBe(first.activeTabId);
    manager.syncGeometry({ ...geometry, stageMode: 'reader', activeTarget: null });
    await checkPaused();
    manager.syncGeometry(geometry);
    manager.switchMediaTab(first.activeTabId!);
    await manager.safeLoadPdfURL('https://arxiv.org/pdf/2501.00001.pdf');
    await checkPaused();
    manager.switchMediaTab(first.activeTabId!);
    await manager.safeLoadMediaURL(video('SECOND'));
    await checkPaused();
    manager.switchMediaTab(first.activeTabId!);
    expect(wc.loads).toEqual([url]);
    wc.executeJavaScript.mockResolvedValue({ currentTimeSec: 65, durationSec: 81 });
    const preventDefault = vi.fn();
    win.emit('close', { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    await tick();
    expect(saveMediaProgress).toHaveBeenLastCalledWith({
      itemId: 'A',
      positionSec: 65,
      durationSec: 81,
    });
    expect(wc.destroyed).toBe(true);
    expect(win.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps 850/3600 through a 10/30 pre-roll and retries when the feature replaces it', async () => {
    const saved = { itemId: 'item', positionSec: 850, durationSec: 3600, deviceId: 'mobile', updatedAt: '2026-12-01T00:00:00.000Z' };
    const saveMediaProgress = vi.fn();
    const { manager, changed } = await pool({ getMediaProgress: () => saved, saveMediaProgress });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    MockWebContents.nextLoad = hang;
    const url = video('ad');
    await manager.safeLoadMediaURL(url, { itemId: saved.itemId });
    const wc = createdViews.at(-1)!.webContents;
    const player = {
      currentTime: 10, duration: 30, readyState: 1, paused: false,
      pause() { this.paused = true; },
    };
    const document = Object.assign(new EventTarget(), { querySelectorAll: () => [player] });
    wc.executeJavaScript.mockImplementation(async (code) =>
      runInNewContext(code, { document, setTimeout, Date })
    );
    wc.emit('did-navigate', {}, url);
    wc.emit('dom-ready');
    wc.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(saveMediaProgress).not.toHaveBeenCalled();
    expect(changed.mock.calls.some(([snap]) => snap.playbackProgress)).toBe(false);
    expect(manager.getSnapshot().tabs[0]).toMatchObject({
      positionSec: 850, durationSec: 3600, resumedFromSec: null,
    });
    player.duration = 3600;
    player.currentTime = 0;
    await vi.advanceTimersByTimeAsync(1100);
    expect(player.currentTime).toBe(850);
    expect(manager.getSnapshot().tabs[0].resumedFromSec).toBe(850);
    player.currentTime = 861;
    wc.emit('media-started-playing');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saveMediaProgress).toHaveBeenCalledExactlyOnceWith({
      itemId: saved.itemId, positionSec: 861, durationSec: 3600, baseUpdatedAt: saved.updatedAt,
    });
    await manager.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('seeks once on DOM readiness even if ledger lookup completes late, never re-seeks warm tabs', async () => {
    type Progress = import('../src/shared/types.js').MediaProgress;
    let resolve!: (value: Progress) => void;
    const getMediaProgress = vi.fn(
      () =>
        new Promise<Progress>((r) => {
          resolve = r;
        })
    );
    const { manager } = await pool({ getMediaProgress });
    MockWebContents.nextLoad = hang;
    const url = video('resume');
    const first = await manager.safeLoadMediaURL(url, { itemId: 'item' });
    const wc = createdViews.at(-1)!.webContents;
    wc.executeJavaScript.mockResolvedValue(true);
    wc.emit('did-navigate', {}, url);
    wc.emit('dom-ready');
    resolve({ itemId: 'item', positionSec: 263, durationSec: 360, updatedAt: '' });
    await tick();
    expect(wc.executeJavaScript).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('position = 263')
    );
    expect(manager.getSnapshot().tabs[0].resumedFromSec).toBe(263);
    wc.emit('did-finish-load');
    manager.closeEmbeddedStage();
    manager.switchMediaTab(first.activeTabId!);
    await tick();
    expect(
      wc.executeJavaScript.mock.calls.filter(([code]) => code.includes('currentTime = position'))
    ).toHaveLength(1);
    expect(getMediaProgress).toHaveBeenCalledOnce();
    await manager.destroy();
  });

  it('keeps Google eligibility local to the pending or committed provider in each tab', async () => {
    const { manager } = await pool();
    const google = 'https://accounts.google.com/ServiceLogin';
    const spotify = 'https://open.spotify.com/collection/podcasts';
    const youtube = video('Auth');
    const attempt = (wc: MockWebContents, url: string, main = true, event = 'will-redirect') => {
      const preventDefault = vi.fn();
      wc.emit(event, { preventDefault }, url, false, main);
      return !preventDefault.mock.calls.length;
    };
    await manager.safeLoadMediaURL(google, { allowGoogleAuth: true });
    const auth = createdViews.at(-1)!.webContents;
    await manager.safeLoadMediaURL(spotify);
    const other = createdViews.at(-1)!.webContents;
    expect(attempt(other, google)).toBe(false);
    expect(attempt(auth, google + '/step')).toBe(true);
    expect(attempt(auth, spotify, true, 'will-navigate')).toBe(true);
    expect(attempt(auth, google)).toBe(false);
    auth.emit('did-stop-loading');
    expect(attempt(auth, google + '/continue')).toBe(true);
    expect(attempt(auth, spotify)).toBe(true);
    auth.emit('did-navigate', {}, spotify);
    expect(attempt(auth, google)).toBe(false);
    expect(attempt(other, youtube, true, 'will-navigate')).toBe(true);
    expect(attempt(other, google, false)).toBe(false);
    expect(attempt(other, google)).toBe(true);
    MockWebContents.nextLoad = hang;
    const first = manager.safeLoadMediaURL(youtube);
    const same = manager.safeLoadMediaURL(youtube);
    const yt = createdViews.at(-1)!.webContents;
    expect((await first).committed).toBe(false);
    expect((await same).committed).toBe(true);
    expect(yt.loads).toEqual([youtube]);
    expect(attempt(yt, google, false)).toBe(false);
    expect(attempt(yt, google)).toBe(true);
    expect(attempt(yt, spotify)).toBe(true);
    expect(attempt(yt, google)).toBe(false);
    expect(manager.getSnapshot().activeTarget).toBeNull();
    expect(attempt(yt, google)).toBe(false);
    await manager.destroy();
  });

  it.each(['failure', 'redirect', 'earlier hop', 'unrelated', 'stale history', 'stale fragment'])(
    'rolls back an uncommitted replacement on %s and ignores failures from hidden tabs',
    async (scenario) => {
      const { manager, changed } = await pool();
      const a = await manager.safeLoadMediaURL(video('A'));
      const original = video('B');
      const latest = original + '&themeRefresh=1';
      MockWebContents.nextLoad = hang;
      await manager.safeLoadMediaURL(original);
      const wc = createdViews.at(-1)!.webContents;
      wc.emit('will-redirect', { isMainFrame: true }, latest, false, true);
      wc.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', original, true);
      wc.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', latest, false);
      expect(manager.getSnapshot().visible).toBe(true);
      if (scenario === 'redirect') {
        const preventDefault = vi.fn();
        wc.emit('will-redirect', { preventDefault }, 'https://evil.example/', false, true);
        expect(preventDefault).toHaveBeenCalledOnce();
      } else if (scenario === 'failure') {
        wc.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', latest, true);
      } else {
        wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', latest, true);
        const stale = scenario === 'earlier hop' ? original : video('A');
        if (scenario.startsWith('stale'))
          wc.emit(
            'did-navigate-in-page',
            {},
            stale + (scenario === 'stale history' ? '&t=20' : '#chapter'),
            true
          );
        else wc.emit('did-navigate', {}, stale);
        wc.loading = false;
        wc.emit('did-stop-loading');
      }
      expect(manager.getSnapshot().activeTabId).toBeNull();
      expect(changed).toHaveBeenCalledWith(
        expect.objectContaining({
          navigationError: expect.any(String),
          stageResetToReader: true,
        })
      );
      expect(manager.getSnapshot().tabs).toEqual(a.tabs);
      MockWebContents.nextLoad = hang;
      await manager.safeLoadMediaURL(video('C'));
      const hidden = createdViews.at(-1)!.webContents;
      manager.switchMediaTab(a.activeTabId!);
      hidden.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', video('C'), true);
      expect(manager.getSnapshot()).toMatchObject({ activeTabId: a.activeTabId, visible: true });
      await manager.destroy();
    }
  );

  it('follows theme replacement without re-entrant stop and keeps a valid commit through late errors', async () => {
    const { manager, changed } = await pool();
    const original = video('Refresh');
    const replacement = original + '&themeRefresh=1';
    const latest = replacement + '&next=1';
    MockWebContents.nextLoad = async function () {
      this.emit('will-frame-navigate', { url: replacement, isMainFrame: true });
      this.emit('will-redirect', { isMainFrame: true }, latest, false, true);
      throw Object.assign(Error('ERR_ABORTED'), { errno: -3 });
    };
    const opened = manager.safeLoadMediaURL(original, { itemId: 'item' });
    const wc = createdViews.at(-1)!.webContents;
    const stop = vi.spyOn(wc, 'stop');
    await opened;
    const preventDefault = vi.fn();
    wc.emit('will-frame-navigate', {
      url: 'https://accounts.google.com/',
      isMainFrame: false,
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(manager.getSnapshot().lastBlockedUrl).toBeNull();
    wc.emit('did-navigate', {}, latest);
    wc.emit('did-navigate-in-page', {}, original + '#chapter', true);
    wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', replacement, true);
    wc.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', latest, true);
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({
        navigationError: expect.stringContaining('ERR_CONNECTION_RESET'),
        stageResetToReader: false,
      })
    );
    expect(manager.getSnapshot()).toMatchObject({
      visible: true,
      currentUrl: original + '#chapter',
    });
    expect(stop).not.toHaveBeenCalled();
    wc.emit('did-navigate-in-page', {}, video('Other'), true);
    expect(manager.getSnapshot().tabs[0].itemId).toBeNull();
    await manager.destroy();
  });

  it('leaves no temporary listeners after a background timeout or replacement abort', async () => {
    const { manager } = await pool();
    const initial = video('A');
    const replacement = video('B');
    const latest = video('C');
    for (const scenario of ['hang', 'redirect hang', 'abort', 'fail', 'success']) {
      MockWebContents.nextLoad = async function () {
        if (scenario === 'hang') return hang();
        this.emit('will-frame-navigate', { isMainFrame: true, url: replacement });
        this.emit('will-redirect', { isMainFrame: true }, latest, false, true);
        if (scenario !== 'redirect hang') {
          this.currentUrl = latest;
          this.emit('did-navigate', {}, latest);
          this.currentUrl += '#fragment';
          this.emit('did-navigate-in-page', {}, this.currentUrl, true);
          if (scenario === 'fail')
            this.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', latest, true);
          else
            this.emit(
              'did-fail-load',
              {},
              -3,
              'ERR_ABORTED',
              scenario === 'abort' ? latest : replacement,
              true
            );
          this.loading = false;
          this.emit('did-stop-loading');
        }
        throw Object.assign(Error('ERR_ABORTED'), { errno: -3 });
      };
      const result = manager.withBackgroundMediaDocument(initial, async (wc) => wc.getURL(), 50);
      if (scenario === 'success') expect(await result).toBe(latest + '#fragment');
      else await expect(result).rejects.toThrow(/ERR_ABORTED|ERR_CONNECTION_RESET|超时/);
      const wc = createdViews.at(-1)!.webContents;
      for (const event of [
        'did-navigate',
        'did-navigate-in-page',
        'did-fail-load',
        'did-stop-loading',
      ])
        expect(wc.listenerCount(event)).toBe(0);
      expect(wc.destroyed).toBe(true);
      expect(manager.getSnapshot().tabs).toHaveLength(0);
    }
    await manager.destroy();
  });

  it('gates boot, early IPC and outbound events by origin and refreshes health on model changes', async () => {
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

    const readSettings = async () => ({
      theme: 'dark',
      dshProvider: 'deepseek-account',
      dshModel: 'deepseek-flash',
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
        return {};
      },
      shutdown: async () => {},
    };

    mainMod.configureMainTestOverrides({
      ledgerClient: mockLedger as never,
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
    expect(win.webContents.session.protocol.handle).toHaveBeenCalledWith('meridian-img', expect.any(Function));

    // 3. Outbound `sendToMainWindow` origin check (`P0-01`)
    mainMod.sendToMainWindow('meridian:event:globalShortcut', 'open-command-palette');
    expect(win.webContents.sentEvents).toHaveLength(1);
    win.webContents.mainFrame.url = 'https://evil.example/hijack';
    mainMod.sendToMainWindow('meridian:event:globalShortcut', 'toggle-copilot');
    expect(win.webContents.sentEvents).toHaveLength(1); // Dropped!
    win.webContents.mainFrame.url = mainMod.allowedDistIndexFileUrl;

    const trustedEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const open = ipcHandlers.get('meridian:stage:loadEmbedded')!;
    const select = ipcHandlers.get('meridian:stage:switchTab')!;
    const close = ipcHandlers.get('meridian:stage:closeTab')!;
    const payload = {
      target: 'media',
      url: video('Fixture'),
      itemId: 'one',
      platform: 'youtube',
      title: 'One',
    };
    await expect(open(trustedEvent, { ...payload, expectedEpoch: -1 })).rejects.toThrow();
    await expect(open(trustedEvent, { ...payload, allowGoogleAuth: 'true' })).rejects.toThrow();
    await expect(open(trustedEvent, { ...payload, url: 'https://evil.example' })).rejects.toThrow(
      /allowlist/
    );
    await expect(open(trustedEvent, { ...payload, expectedEpoch: 22 })).resolves.toMatchObject({
      committed: false,
      activeTabId: null,
      tabs: [],
    });
    const loaded = (await open(trustedEvent, payload)) as { activeTabId: string };
    const tabId = loaded.activeTabId;
    await expect(select(trustedEvent, { tabId, url: payload.url })).rejects.toThrow();
    await expect(close(trustedEvent, { tabId: '' })).rejects.toThrow();
    await expect(close({ sender: win.webContents, senderFrame: {} }, { tabId })).rejects.toThrow(
      /IPC rejected/
    );
    await expect(select(trustedEvent, { tabId })).resolves.toMatchObject({
      activeTabId: tabId,
      tabs: [{ id: tabId, itemId: 'one', platform: 'youtube', title: 'One' }],
    });
    await expect(close(trustedEvent, { tabId })).resolves.toMatchObject({
      activeTabId: null,
      tabs: [],
    });
    // Neither provider resolves in this fixture. Bootstrap still returns the local ledger.
    const snapshot = await ipcHandlers.get('meridian:bootstrap')!(trustedEvent, {});
    expect(snapshot).toMatchObject({ seedReport: { totalItems: 2 }, dshStatus: { available: false } });
    expect(healthChecks).toHaveBeenCalledTimes(1);
    expect(networkSync).toHaveBeenCalledTimes(1);
    const saveSettings = ipcHandlers.get('meridian:settings:saveWorkbench')!;
    await expect(saveSettings(trustedEvent, { settings: { unknownSetting: true } })).rejects.toThrow();
    await saveSettings(trustedEvent, {
      settings: { theme: 'matcha', locale: 'en-US', density: 'compact', groupBy: 'timeline' },
    });
    await saveSettings(trustedEvent, { settings: { dshModel: 'deepseek-flash' } });
    expect(healthChecks).toHaveBeenCalledTimes(1);
    await saveSettings(trustedEvent, { settings: { dshModel: 'deepseek-v4-pro' } });
    expect(healthChecks).toHaveBeenCalledTimes(2);
    await expect(
      ipcHandlers.get('meridian:v2:queryStream')!(trustedEvent, { scope: { kind: 'hub' } })
    ).rejects.toThrow();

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
        vi.useRealTimers();
    MockWebContents.nextLoad = undefined;
    createdViews.length = 0;
        ipcHandlers.clear();
        if (envCase.value === undefined) {
          delete process.env.MERIDIAN_VISUAL_GATE_OUT_DIR;
        } else {
          process.env.MERIDIAN_VISUAL_GATE_OUT_DIR = envCase.value;
        }
        mainMod.configureMainTestOverrides({
          ledgerClient: mockLedger as never,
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
