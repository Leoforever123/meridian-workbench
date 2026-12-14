import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type BrowserWindow,
  type Session,
  WebContentsView,
  screen,
  session,
} from 'electron';
import type { GlobalShortcutAction, StageStateSnapshotPayload } from '../shared/ipc-contract.js';
import {
  type CssSlotRect,
  computeDipViewBounds,
  isAcceptableRemotePdfDocumentResponse,
  isAllowedMediaPermission,
  isAllowedMediaUrl,
  isAllowedPdfUrl,
  isAllowedPdfUrlAsync,
  isGoogleAuthFlowUrl,
  matchGlobalWorkbenchShortcut,
  normalizeMediaStageUrl,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
} from './security-policy.js';

export { matchGlobalWorkbenchShortcut };
export type { GlobalShortcutAction };
export type StageStateSnapshot = StageStateSnapshotPayload;

export const MEDIA_PARTITION = 'persist:meridian-media';
export const PDF_EPHEMERAL_PARTITION = 'meridian-pdf-ephemeral';

export class MediaViewsManager {
  readonly mediaSession: Session;
  readonly pdfSession: Session;
  readonly mediaView: WebContentsView;
  readonly pdfView: WebContentsView;

  private activeTarget: 'media' | 'pdf' | null = null;
  private stageMode: 'reader' | 'embed' = 'reader';
  private occlusionCount = 0;
  private navigationSeq = 0;
  private googleAuthFlowActive = false;
  private mediaFocused = false;
  private pdfFocused = false;
  private lastRect: CssSlotRect = { x: 0, y: 0, width: 0, height: 0, visible: false };
  private lastBlockedUrl: string | null = null;
  private destroyed = false;
  private readonly ephemeralPdfSessionDir: string | null;
  private readonly onDisplayMetricsChanged = () => {
    this.recomputeAndApplyBounds();
    this.emitSnapshot();
  };

  constructor(
    private readonly mainWindow: BrowserWindow,
    private readonly pdfCacheDir: string,
    private readonly onShortcut: (action: GlobalShortcutAction) => void,
    private readonly onStateChanged: (snapshot: StageStateSnapshot) => void
  ) {
    this.mediaSession = session.fromPartition(MEDIA_PARTITION);
    if (typeof session.fromPath === 'function') {
      const baseTmp =
        process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
      const ephDir = fs.mkdtempSync(path.join(baseTmp, 'meridian-pdf-ephemeral-'));
      fs.chmodSync(ephDir, 0o700);
      this.ephemeralPdfSessionDir = ephDir;
      this.pdfSession = session.fromPath(ephDir, { cache: false });
    } else {
      this.ephemeralPdfSessionDir = null;
      this.pdfSession = session.fromPartition(PDF_EPHEMERAL_PARTITION);
    }

    this.configureMediaSessionSecurity();
    this.configurePdfSessionSecurity();

    const isOffscreenGate = Boolean(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR);
    this.mediaView = new WebContentsView({
      webPreferences: {
        session: this.mediaSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        offscreen: isOffscreenGate,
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
        plugins: true,
        offscreen: isOffscreenGate,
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
    this.attachFocusTracking();
    this.attachShortcutForwarding(this.mainWindow.webContents, false);
    this.attachShortcutForwarding(this.mediaView.webContents, true);
    this.attachShortcutForwarding(this.pdfView.webContents, true);

    this.mainWindow.on('resize', () => {
      this.recomputeAndApplyBounds();
      this.emitSnapshot();
    });
    screen.on('display-metrics-changed', this.onDisplayMetricsChanged);
  }

  private configureMediaSessionSecurity(): void {
    this.mediaSession.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      if (!isAllowedMediaPermission(permission, requestingOrigin)) {
        return false;
      }
      if (
        details?.embeddingOrigin &&
        !isAllowedMediaUrl(details.embeddingOrigin, { allowGoogleAuth: false })
      ) {
        return false;
      }
      return true;
    });
    this.mediaSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const targetUrl = typeof details?.requestingUrl === 'string' ? details.requestingUrl : '';
      callback(isAllowedMediaPermission(permission, targetUrl));
    });
    this.mediaSession.setDevicePermissionHandler(() => false);
  }

  private configurePdfSessionSecurity(): void {
    this.pdfSession.setPermissionCheckHandler(() => false);
    this.pdfSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    this.pdfSession.setDevicePermissionHandler(() => false);

    this.pdfSession.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({
        cancel: false,
        requestHeaders: stripPdfRequestAuthHeaders(details.requestHeaders),
      });
    });

    this.pdfSession.webRequest.onHeadersReceived((details, callback) => {
      if (
        !isAcceptableRemotePdfDocumentResponse({
          url: details.url,
          resourceType: details.resourceType,
          statusCode: details.statusCode,
          responseHeaders: details.responseHeaders,
        })
      ) {
        this.recordBlockedNavigation(details.url);
        callback({ cancel: true });
        return;
      }
      callback({
        cancel: false,
        responseHeaders: stripPdfResponseCookieHeaders(details.responseHeaders),
      });
    });
  }

  private attachFocusTracking(): void {
    this.mediaView.webContents.on('focus', () => {
      if (this.mediaView.getVisible()) {
        this.mediaFocused = true;
        this.pdfFocused = false;
        this.emitSnapshot();
      }
    });
    this.mediaView.webContents.on('blur', () => {
      if (this.mediaFocused) {
        this.mediaFocused = false;
        this.emitSnapshot();
      }
    });
    this.pdfView.webContents.on('focus', () => {
      if (this.pdfView.getVisible()) {
        this.pdfFocused = true;
        this.mediaFocused = false;
        this.emitSnapshot();
      }
    });
    this.pdfView.webContents.on('blur', () => {
      if (this.pdfFocused) {
        this.pdfFocused = false;
        this.emitSnapshot();
      }
    });
  }

  private checkMediaNavigationAllowed(targetUrl: string): boolean {
    if (isAllowedMediaUrl(targetUrl, { allowGoogleAuth: this.googleAuthFlowActive })) {
      return true;
    }
    // Automatically open scoped Google auth eligibility ONLY when an active YouTube flow redirects to Google Auth
    const currentUrl = this.mediaView.webContents.isDestroyed()
      ? ''
      : this.mediaView.webContents.getURL();
    if (currentUrl && isGoogleAuthFlowUrl(targetUrl)) {
      try {
        const curHost = new URL(currentUrl).hostname.toLowerCase();
        if (curHost === 'youtube.com' || curHost.endsWith('.youtube.com')) {
          this.googleAuthFlowActive = true;
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }

  private updateGoogleAuthStateAfterMediaNavigate(currentUrl: string): void {
    if (!this.googleAuthFlowActive || !currentUrl) {
      return;
    }
    if (!isGoogleAuthFlowUrl(currentUrl)) {
      // Completed or left Google sign-in (e.g., returned to `www.youtube.com`): revoke Google auth scope immediately!
      this.googleAuthFlowActive = false;
    }
  }

  private attachMediaNavigationGuards(): void {
    const wc = this.mediaView.webContents;

    wc.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    wc.on('will-navigate', (event, targetUrl) => {
      if (!this.checkMediaNavigationAllowed(targetUrl)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-redirect', (event, targetUrl) => {
      if (!this.checkMediaNavigationAllowed(targetUrl)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame && details.url === 'about:blank') {
        return;
      }
      if (!this.checkMediaNavigationAllowed(details.url)) {
        details.preventDefault();
        this.recordBlockedNavigation(details.url);
      }
    });

    wc.setWindowOpenHandler(({ url: popupUrl }) => {
      // Inactive/hidden views must NEVER steal active stage ownership (`P1-03`)
      if (this.stageMode !== 'embed' || this.activeTarget !== 'media') {
        this.recordBlockedNavigation(popupUrl);
        return { action: 'deny' };
      }
      const normalized = normalizeMediaStageUrl(popupUrl);
      if (this.checkMediaNavigationAllowed(normalized)) {
        void this.safeLoadMediaURL(normalized, {
          allowGoogleAuth: this.googleAuthFlowActive || isGoogleAuthFlowUrl(normalized),
        }).catch(() => undefined);
      } else {
        this.recordBlockedNavigation(popupUrl);
      }
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => this.emitSnapshot());
    wc.on('did-stop-loading', () => this.emitSnapshot());
    wc.on('did-navigate', (_ev, navUrl) => {
      this.updateGoogleAuthStateAfterMediaNavigate(navUrl);
      this.emitSnapshot();
    });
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
      // Inactive/hidden PDF view must NEVER steal active stage ownership (`P1-03`)
      if (this.stageMode !== 'embed' || this.activeTarget !== 'pdf') {
        this.recordBlockedNavigation(popupUrl);
        return { action: 'deny' };
      }
      if (isAllowedPdfUrl(popupUrl, this.pdfCacheDir)) {
        void this.safeLoadPdfURL(popupUrl).catch(() => undefined);
      } else {
        this.recordBlockedNavigation(popupUrl);
      }
      return { action: 'deny' };
    });

    const clearPdfCookiesAfterLoad = () => {
      void this.pdfSession.clearStorageData({ storages: ['cookies'] }).catch(() => undefined);
      this.emitSnapshot();
    };
    const clearAllPdfStorageOnFailure = () => {
      void this.pdfSession.clearStorageData().catch(() => undefined);
      this.emitSnapshot();
    };

    wc.on('did-start-loading', () => this.emitSnapshot());
    wc.on('did-finish-load', clearPdfCookiesAfterLoad);
    wc.on('did-fail-load', clearAllPdfStorageOnFailure);
    wc.on('did-navigate', () => this.emitSnapshot());
  }

  private attachShortcutForwarding(
    wc: Electron.WebContents,
    isEmbeddedChildView: boolean
  ): void {
    wc.on('before-input-event', (event, input) => {
      const action = matchGlobalWorkbenchShortcut(
        input as {
          type?: string;
          key?: string;
          keyCode?: number;
          isComposing?: boolean;
          control?: boolean;
          meta?: boolean;
          shift?: boolean;
          alt?: boolean;
        }
      );
      if (!action) {
        return;
      }
      if (action === 'escape-embedded-focus' || isEmbeddedChildView) {
        event.preventDefault();
        this.mediaFocused = false;
        this.pdfFocused = false;
        this.mainWindow.webContents.focus();
        this.emitSnapshot();
        this.onShortcut(action);
      }
    });
  }

  private recordBlockedNavigation(blockedUrl: string): void {
    this.lastBlockedUrl = blockedUrl.slice(0, 256);
    this.emitSnapshot();
  }

  async safeLoadMediaURL(
    rawUrl: string,
    options: { allowGoogleAuth?: boolean } = {}
  ): Promise<StageStateSnapshot> {
    const normalized = normalizeMediaStageUrl(rawUrl);
    const allowAuth = Boolean(options.allowGoogleAuth);
    if (!isAllowedMediaUrl(normalized, { allowGoogleAuth: allowAuth })) {
      this.recordBlockedNavigation(rawUrl);
      throw new Error(`Blocked media navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    const seq = ++this.navigationSeq;
    this.googleAuthFlowActive = allowAuth && isGoogleAuthFlowUrl(normalized);
    this.lastBlockedUrl = null;
    this.activeTarget = 'media';
    this.stageMode = 'embed';
    this.pdfFocused = false;
    this.recomputeAndApplyBounds();
    this.emitSnapshot();

    await this.mediaView.webContents.loadURL(normalized);

    if (
      this.destroyed ||
      this.navigationSeq !== seq ||
      this.stageMode !== 'embed' ||
      this.activeTarget !== 'media'
    ) {
      this.recomputeAndApplyBounds();
      return this.getSnapshot();
    }
    this.recomputeAndApplyBounds();
    this.emitSnapshot();
    return this.getSnapshot();
  }

  async safeLoadPdfURL(rawUrl: string): Promise<StageStateSnapshot> {
    const seq = ++this.navigationSeq;
    const allowed = await isAllowedPdfUrlAsync(rawUrl, this.pdfCacheDir);
    if (!allowed) {
      if (this.navigationSeq === seq) {
        this.recordBlockedNavigation(rawUrl);
      }
      throw new Error(`Blocked PDF navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    if (this.destroyed || this.navigationSeq !== seq) {
      return this.getSnapshot();
    }

    this.googleAuthFlowActive = false;
    this.lastBlockedUrl = null;
    this.activeTarget = 'pdf';
    this.stageMode = 'embed';
    this.mediaFocused = false;
    this.recomputeAndApplyBounds();
    this.emitSnapshot();

    await this.pdfSession.clearStorageData();
    if (
      this.destroyed ||
      this.navigationSeq !== seq ||
      this.stageMode !== 'embed' ||
      this.activeTarget !== 'pdf'
    ) {
      this.recomputeAndApplyBounds();
      return this.getSnapshot();
    }

    await this.pdfView.webContents.loadURL(rawUrl);
    await this.pdfSession.clearStorageData();

    if (
      this.destroyed ||
      this.navigationSeq !== seq ||
      this.stageMode !== 'embed' ||
      this.activeTarget !== 'pdf'
    ) {
      if (!this.pdfView.webContents.isDestroyed()) {
        this.pdfView.webContents.stop();
      }
      this.recomputeAndApplyBounds();
      return this.getSnapshot();
    }

    this.recomputeAndApplyBounds();
    this.emitSnapshot();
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
    if (payload.stageMode !== 'embed' && this.stageMode === 'embed') {
      // Cancel any pending async navigation so it cannot resurface after switching to reader (`P1-04`)
      this.navigationSeq += 1;
      this.googleAuthFlowActive = false;
    }
    this.stageMode = payload.stageMode;
    this.occlusionCount = payload.occlusionCount;
    const isNowOccludedOrReader = this.occlusionCount > 0 || this.stageMode !== 'embed';

    if (!wasOccludedOrReader && isNowOccludedOrReader && !this.mainWindow.isDestroyed()) {
      this.mediaFocused = false;
      this.pdfFocused = false;
      this.mainWindow.webContents.focus();
    }

    this.recomputeAndApplyBounds();
    this.emitSnapshot();
    return this.getSnapshot();
  }

  closeEmbeddedStage(): StageStateSnapshot {
    const closingPdf = this.activeTarget === 'pdf';
    this.navigationSeq += 1;
    this.googleAuthFlowActive = false;
    this.stageMode = 'reader';
    this.activeTarget = null;
    this.mediaFocused = false;
    this.pdfFocused = false;
    if (!this.mediaView.webContents.isDestroyed() && this.mediaView.webContents.isLoading()) {
      this.mediaView.webContents.stop();
    }
    if (!this.pdfView.webContents.isDestroyed() && this.pdfView.webContents.isLoading()) {
      this.pdfView.webContents.stop();
    }
    if (closingPdf) {
      void this.pdfSession.clearStorageData().catch(() => undefined);
    }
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
      this.pdfFocused = false;
      this.pdfView.setVisible(false);
      this.pdfView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      this.mediaView.setBounds(dip.bounds);
      this.mediaView.setVisible(true);
    } else if (this.activeTarget === 'pdf' && dip.visible) {
      this.mediaFocused = false;
      this.mediaView.setVisible(false);
      this.mediaView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      this.pdfView.setBounds(dip.bounds);
      this.pdfView.setVisible(true);
    } else {
      this.mediaFocused = false;
      this.pdfFocused = false;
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
    const embeddedFocused =
      visible &&
      ((this.activeTarget === 'media' && this.mediaFocused) ||
        (this.activeTarget === 'pdf' && this.pdfFocused));
    return {
      activeTarget: this.activeTarget,
      currentUrl: rawUrl && rawUrl !== 'about:blank' ? rawUrl : null,
      isLoading: Boolean(activeWc && !activeWc.isDestroyed() && activeWc.isLoading()),
      lastBlockedUrl: this.lastBlockedUrl,
      visible,
      embeddedFocused,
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
    this.navigationSeq += 1;
    screen.off('display-metrics-changed', this.onDisplayMetricsChanged);
    try {
      this.mediaView.setVisible(false);
      this.pdfView.setVisible(false);
      void this.pdfSession.clearStorageData().catch(() => undefined);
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
      if (this.ephemeralPdfSessionDir) {
        fs.rmSync(this.ephemeralPdfSessionDir, { recursive: true, force: true });
      }
    } catch {
      // ignore teardown errors
    }
  }
}
