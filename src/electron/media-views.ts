import {
  type BrowserWindow,
  type Session,
  WebContentsView,
  screen,
  session,
} from 'electron';
import type { GlobalShortcutAction } from '../shared/ipc-contract.js';
import {
  type CssSlotRect,
  computeDipViewBounds,
  isAllowedMediaPermission,
  isAllowedMediaUrl,
  isAllowedPdfUrl,
  matchGlobalWorkbenchShortcut,
  normalizeMediaStageUrl,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
} from './security-policy.js';

export { matchGlobalWorkbenchShortcut };
export type { GlobalShortcutAction };

export const MEDIA_PARTITION = 'persist:meridian-media';
export const PDF_EPHEMERAL_PARTITION = 'meridian-pdf-ephemeral';

export interface StageStateSnapshot {
  activeTarget: 'media' | 'pdf' | null;
  currentUrl: string | null;
  isLoading: boolean;
  lastBlockedUrl: string | null;
  visible: boolean;
}

export class MediaViewsManager {
  readonly mediaSession: Session;
  readonly pdfSession: Session;
  readonly mediaView: WebContentsView;
  readonly pdfView: WebContentsView;

  private activeTarget: 'media' | 'pdf' | null = null;
  private stageMode: 'reader' | 'embed' = 'reader';
  private occlusionCount = 0;
  private navigationSeq = 0;
  private lastRect: CssSlotRect = { x: 0, y: 0, width: 0, height: 0, visible: false };
  private lastBlockedUrl: string | null = null;
  private destroyed = false;
  private readonly onDisplayMetricsChanged = () => {
    this.recomputeAndApplyBounds();
  };

  constructor(
    private readonly mainWindow: BrowserWindow,
    private readonly pdfCacheDir: string,
    private readonly onShortcut: (action: GlobalShortcutAction) => void,
    private readonly onStateChanged: (snapshot: StageStateSnapshot) => void
  ) {
    this.mediaSession = session.fromPartition(MEDIA_PARTITION);
    this.pdfSession = session.fromPartition(PDF_EPHEMERAL_PARTITION);

    this.configureMediaSessionSecurity();
    this.configurePdfSessionSecurity();

    this.mediaView = new WebContentsView({
      webPreferences: {
        session: this.mediaSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
      },
    });
    this.pdfView = new WebContentsView({
      webPreferences: {
        session: this.pdfSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
      },
    });

    this.mediaView.setVisible(false);
    this.pdfView.setVisible(false);
    this.mediaView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    this.pdfView.setBounds({ x: 0, y: 0, width: 0, height: 0 });

    this.mainWindow.contentView.addChildView(this.mediaView);
    this.mainWindow.contentView.addChildView(this.pdfView);

    this.attachMediaNavigationGuards();
    this.attachPdfNavigationGuards();
    this.attachShortcutForwarding(this.mainWindow.webContents, false);
    this.attachShortcutForwarding(this.mediaView.webContents, true);
    this.attachShortcutForwarding(this.pdfView.webContents, true);

    this.mainWindow.on('resize', () => {
      this.recomputeAndApplyBounds();
    });
    screen.on('display-metrics-changed', this.onDisplayMetricsChanged);
  }

  private configureMediaSessionSecurity(): void {
    this.mediaSession.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      if (!isAllowedMediaPermission(permission, requestingOrigin)) {
        return false;
      }
      if (details?.embeddingOrigin && !isAllowedMediaUrl(details.embeddingOrigin)) {
        return false;
      }
      return true;
    });
    this.mediaSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
      // Never fall back to top-level `wc.getURL()` when `details.requestingUrl` is empty or opaque (`about:blank`)
      const targetUrl = typeof details?.requestingUrl === 'string' ? details.requestingUrl : '';
      callback(isAllowedMediaPermission(permission, targetUrl));
    });
    this.mediaSession.setDevicePermissionHandler(() => false);
  }

  private configurePdfSessionSecurity(): void {
    // Absolute default-deny on all permissions inside the ephemeral PDF partition
    this.pdfSession.setPermissionCheckHandler(() => false);
    this.pdfSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    this.pdfSession.setDevicePermissionHandler(() => false);

    // Enforce strict cookie-free operation (`docs/ARCHITECTURE.md` §3.1.3)
    this.pdfSession.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({
        cancel: false,
        requestHeaders: stripPdfRequestAuthHeaders(details.requestHeaders),
      });
    });

    this.pdfSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        cancel: false,
        responseHeaders: stripPdfResponseCookieHeaders(details.responseHeaders),
      });
    });
  }

  private attachMediaNavigationGuards(): void {
    const wc = this.mediaView.webContents;

    wc.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    wc.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedMediaUrl(targetUrl)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-redirect', (event, targetUrl) => {
      if (!isAllowedMediaUrl(targetUrl)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame && details.url === 'about:blank') {
        return;
      }
      if (!isAllowedMediaUrl(details.url)) {
        details.preventDefault();
        this.recordBlockedNavigation(details.url);
      }
    });

    wc.setWindowOpenHandler(({ url: popupUrl }) => {
      const normalized = normalizeMediaStageUrl(popupUrl);
      if (isAllowedMediaUrl(normalized)) {
        void this.safeLoadMediaURL(normalized).catch(() => undefined);
      } else {
        this.recordBlockedNavigation(popupUrl);
      }
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => this.emitSnapshot());
    wc.on('did-stop-loading', () => this.emitSnapshot());
    wc.on('did-navigate', () => this.emitSnapshot());
    wc.on('did-navigate-in-page', () => this.emitSnapshot());
  }

  private isInternalChromiumPdfViewerSubframe(urlStr: string, isMainFrame: boolean): boolean {
    if (isMainFrame) {
      return false;
    }
    return (
      urlStr === 'about:blank' ||
      urlStr.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/')
    );
  }

  private attachPdfNavigationGuards(): void {
    const wc = this.pdfView.webContents;

    wc.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    wc.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedPdfUrl(targetUrl, this.pdfCacheDir)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-redirect', (event, targetUrl) => {
      if (!isAllowedPdfUrl(targetUrl, this.pdfCacheDir)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-frame-navigate', (details) => {
      if (this.isInternalChromiumPdfViewerSubframe(details.url, details.isMainFrame)) {
        return;
      }
      if (!isAllowedPdfUrl(details.url, this.pdfCacheDir)) {
        details.preventDefault();
        this.recordBlockedNavigation(details.url);
      }
    });

    wc.setWindowOpenHandler(({ url: popupUrl }) => {
      if (isAllowedPdfUrl(popupUrl, this.pdfCacheDir)) {
        void this.safeLoadPdfURL(popupUrl).catch(() => undefined);
      } else {
        this.recordBlockedNavigation(popupUrl);
      }
      return { action: 'deny' };
    });

    const clearTransientPdfStorage = () => {
      void this.pdfSession.clearStorageData().catch(() => undefined);
      this.emitSnapshot();
    };

    wc.on('did-start-loading', () => this.emitSnapshot());
    wc.on('did-finish-load', clearTransientPdfStorage);
    wc.on('did-fail-load', clearTransientPdfStorage);
    wc.on('did-navigate', () => this.emitSnapshot());
  }

  private attachShortcutForwarding(
    wc: Electron.WebContents,
    isEmbeddedChildView: boolean
  ): void {
    wc.on('before-input-event', (event, input) => {
      const action = matchGlobalWorkbenchShortcut(input);
      if (!action) {
        return;
      }
      if (action === 'escape-embedded-focus' || isEmbeddedChildView) {
        event.preventDefault();
        this.mainWindow.webContents.focus();
        this.onShortcut(action);
      }
    });
  }

  private recordBlockedNavigation(blockedUrl: string): void {
    this.lastBlockedUrl = blockedUrl.slice(0, 256);
    this.emitSnapshot();
  }

  async safeLoadMediaURL(rawUrl: string): Promise<StageStateSnapshot> {
    const normalized = normalizeMediaStageUrl(rawUrl);
    if (!isAllowedMediaUrl(normalized)) {
      this.recordBlockedNavigation(rawUrl);
      throw new Error(`Blocked media navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    const seq = ++this.navigationSeq;
    this.lastBlockedUrl = null;
    this.activeTarget = 'media';
    this.stageMode = 'embed';
    this.recomputeAndApplyBounds();
    await this.mediaView.webContents.loadURL(normalized);
    if (this.navigationSeq === seq) {
      this.recomputeAndApplyBounds();
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  async safeLoadPdfURL(rawUrl: string): Promise<StageStateSnapshot> {
    if (!isAllowedPdfUrl(rawUrl, this.pdfCacheDir)) {
      this.recordBlockedNavigation(rawUrl);
      throw new Error(`Blocked PDF navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    const seq = ++this.navigationSeq;
    this.lastBlockedUrl = null;
    await this.pdfSession.clearStorageData();
    if (this.navigationSeq !== seq) {
      return this.getSnapshot();
    }
    this.activeTarget = 'pdf';
    this.stageMode = 'embed';
    this.recomputeAndApplyBounds();
    await this.pdfView.webContents.loadURL(rawUrl);
    await this.pdfSession.clearStorageData();
    if (this.navigationSeq === seq) {
      this.recomputeAndApplyBounds();
      this.emitSnapshot();
    }
    return this.getSnapshot();
  }

  syncGeometry(payload: {
    rect: CssSlotRect;
    stageMode: 'reader' | 'embed';
    activeTarget: 'media' | 'pdf' | null;
    occlusionCount: number;
  }): StageStateSnapshot {
    const wasOccludedOrReader = this.occlusionCount > 0 || this.stageMode !== 'embed';
    this.lastRect = payload.rect;
    this.stageMode = payload.stageMode;
    if (payload.activeTarget !== null) {
      this.activeTarget = payload.activeTarget;
    }
    this.occlusionCount = payload.occlusionCount;
    const isNowOccludedOrReader = this.occlusionCount > 0 || this.stageMode !== 'embed';

    if (!wasOccludedOrReader && isNowOccludedOrReader && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.focus();
    }

    this.recomputeAndApplyBounds();
    return this.getSnapshot();
  }

  closeEmbeddedStage(): StageStateSnapshot {
    this.stageMode = 'reader';
    this.recomputeAndApplyBounds();
    if (!this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.focus();
    }
    this.emitSnapshot();
    return this.getSnapshot();
  }

  private recomputeAndApplyBounds(): void {
    if (this.destroyed || this.mainWindow.isDestroyed()) {
      return;
    }
    const zoomFactor = this.mainWindow.webContents.getZoomFactor();
    const contentBounds = this.mainWindow.getContentBounds();
    const dip = computeDipViewBounds(
      this.lastRect,
      zoomFactor,
      this.occlusionCount,
      this.stageMode,
      { width: contentBounds.width, height: contentBounds.height }
    );

    if (this.activeTarget === 'media' && dip.visible) {
      this.pdfView.setVisible(false);
      this.pdfView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      this.mediaView.setBounds(dip.bounds);
      this.mediaView.setVisible(true);
    } else if (this.activeTarget === 'pdf' && dip.visible) {
      this.mediaView.setVisible(false);
      this.mediaView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      this.pdfView.setBounds(dip.bounds);
      this.pdfView.setVisible(true);
    } else {
      this.mediaView.setVisible(false);
      this.pdfView.setVisible(false);
      this.mediaView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      this.pdfView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }

  getSnapshot(): StageStateSnapshot {
    const activeWc =
      this.activeTarget === 'media'
        ? this.mediaView.webContents
        : this.activeTarget === 'pdf'
          ? this.pdfView.webContents
          : null;
    const rawUrl = activeWc && !activeWc.isDestroyed() ? activeWc.getURL() : '';
    const visible =
      this.activeTarget === 'media'
        ? this.mediaView.getVisible()
        : this.activeTarget === 'pdf'
          ? this.pdfView.getVisible()
          : false;
    return {
      activeTarget: this.activeTarget,
      currentUrl: rawUrl && rawUrl !== 'about:blank' ? rawUrl : null,
      isLoading: Boolean(activeWc && !activeWc.isDestroyed() && activeWc.isLoading()),
      lastBlockedUrl: this.lastBlockedUrl,
      visible,
    };
  }

  private emitSnapshot(): void {
    if (this.destroyed) {
      return;
    }
    this.onStateChanged(this.getSnapshot());
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    screen.off('display-metrics-changed', this.onDisplayMetricsChanged);
    try {
      this.mediaView.setVisible(false);
      this.pdfView.setVisible(false);
      if (!this.mainWindow.isDestroyed()) {
        this.mainWindow.contentView.removeChildView(this.mediaView);
        this.mainWindow.contentView.removeChildView(this.pdfView);
      }
      if (!this.mediaView.webContents.isDestroyed()) {
        this.mediaView.webContents.close();
      }
      if (!this.pdfView.webContents.isDestroyed()) {
        this.pdfView.webContents.close();
      }
    } catch {
      // ignore teardown errors
    }
  }
}
