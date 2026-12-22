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
import { resolveActiveVisualGateOutDir } from '../shared/visual-gate-policy.js';
import {
  type CssSlotRect,
  LINUX_RAMFS_MAGIC,
  LINUX_TMPFS_MAGIC,
  computeDipViewBounds,
  isAcceptableRemotePdfDocumentResponse,
  isAllowedMediaPermission,
  isAllowedMediaUrl,
  isAllowedPdfUrlAsync,
  isAllowedPdfUrlSyntax,
  isGoogleAuthFlowUrl,
  matchGlobalWorkbenchShortcut,
  normalizeMediaStageUrl,
  resolveVerifiedRamTmpfsRoot,
  stripPdfRequestAuthHeaders,
  stripPdfResponseCookieHeaders,
} from './security-policy.js';

export { LINUX_RAMFS_MAGIC, LINUX_TMPFS_MAGIC, resolveVerifiedRamTmpfsRoot };

const EPHEMERAL_PDF_DIR_PREFIX = 'meridian-pdf-ephemeral-';

function pdfViewerUrl(url: string) {
  if (!url.startsWith('meridian-pdf://')) return url;
  const [file, fragment] = url.split('#');
  const defaults = 'navpanes=0&view=FitH';
  if (!fragment) return file + '#' + defaults;
  // Keep explicit pane preferences, named destinations and the 64-character fragment limit.
  if (!/^page=\d+$/i.test(fragment)) return url;
  const withDefaults = url + '&' + defaults;
  return isAllowedPdfUrlSyntax(withDefaults) ? withDefaults : url;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function isChromiumErrAborted(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { errno?: unknown; code?: unknown; message?: unknown };
  return (
    candidate.errno === -3 ||
    candidate.code === 'ERR_ABORTED' ||
    (typeof candidate.message === 'string' && candidate.message.includes('ERR_ABORTED'))
  );
}

/**
 * Loads `normalizedUrl` into `wc` while gracefully following legitimate in-tab allowed client-side
 * redirects (such as YouTube's dark-mode `?v=...&themeRefresh=1` replacement navigation, which aborts
 * Chromium's initial `NavigationRequest` with `ERR_ABORTED (-3)` while immediately starting an allowed
 * main-frame navigation). Never calls `wc.stop()` re-entrantly inside Chromium's `BeginNavigation` stack.
 */
async function loadMediaWebContentsAllowingRedirects(
  wc: Electron.WebContents,
  normalizedUrl: string,
  options: {
    isAllowedMainFrameUrl: (targetUrl: string) => boolean;
    onAllowedMainFrameHop?: (targetUrl: string) => void;
    isSuperseded: () => boolean;
    registerAbortCleanup?: (abortWait: () => void) => void;
  }
): Promise<void> {
  let sawAllowedFollowUpMainFrameNav = false;
  let blockedMainFrameFollowUp = false;
  let hasCommittedCrossDocInAttempt = false;
  let committedLatestReplacement = false;
  let committedMainFrameUrl: string | null = null;
  let committedCrossDocUrl: string | null = null;
  let latestCrossDocTargetUrl: string | null = normalizedUrl;
  let expectedLatestMainFrameTargetUrl: string | null = normalizedUrl;
  let fatalLatestTargetError: Error | null = null;
  let notifyActiveWaitFatalError = null as ((fatalErr: Error) => void) | null;
  let cancelRequested = false;
  let cancelInnerWait = null as (() => void) | null;

  const hasEventApi = typeof wc.on === 'function' && typeof wc.off === 'function';
  let outerListenersAttached = false;

  const beginMainFrameReplacementTarget = (targetUrl: string, isRedirectHop: boolean) => {
    if (options.isAllowedMainFrameUrl(targetUrl)) {
      if (isRedirectHop || targetUrl !== normalizedUrl) {
        sawAllowedFollowUpMainFrameNav = true;
      }
      // Starting a new main-frame replacement OR redirect invalidates earlier redirect hops and commit evidence,
      // requiring positive commit evidence strictly for the latest outstanding main-frame target (`P1-05`).
      committedLatestReplacement = false;
      committedMainFrameUrl = null;
      committedCrossDocUrl = null;
      fatalLatestTargetError = null;
      latestCrossDocTargetUrl = targetUrl;
      expectedLatestMainFrameTargetUrl = targetUrl;
      options.onAllowedMainFrameHop?.(targetUrl);
    } else {
      blockedMainFrameFollowUp = true;
      committedLatestReplacement = false;
      committedMainFrameUrl = null;
      committedCrossDocUrl = null;
      latestCrossDocTargetUrl = null;
      expectedLatestMainFrameTargetUrl = null;
    }
  };

  const onWillNavigate = (
    event: unknown,
    targetUrl: string,
    _isInPlace?: boolean,
    isMainFrameArg?: boolean
  ) => {
    const isMainFrame =
      typeof isMainFrameArg === 'boolean'
        ? isMainFrameArg
        : typeof (event as { isMainFrame?: unknown })?.isMainFrame === 'boolean'
          ? Boolean((event as { isMainFrame?: boolean }).isMainFrame)
          : true;
    if (!isMainFrame) return;
    beginMainFrameReplacementTarget(targetUrl, false);
  };

  const onWillRedirect = (
    event: unknown,
    targetUrl: string,
    _isInPlace?: boolean,
    isMainFrameArg?: boolean
  ) => {
    const isMainFrame =
      typeof isMainFrameArg === 'boolean'
        ? isMainFrameArg
        : typeof (event as { isMainFrame?: unknown })?.isMainFrame === 'boolean'
          ? Boolean((event as { isMainFrame?: boolean }).isMainFrame)
          : false;
    if (!isMainFrame) return;
    beginMainFrameReplacementTarget(targetUrl, true);
  };

  const onWillFrameNavigate = (details: { url: string; isMainFrame: boolean }) => {
    if (!details?.isMainFrame) return;
    beginMainFrameReplacementTarget(details.url, false);
  };

  const onDidNavigate = (_ev: unknown, navUrl: string) => {
    if (
      typeof navUrl === 'string' &&
      navUrl !== 'about:blank' &&
      latestCrossDocTargetUrl !== null &&
      navUrl === latestCrossDocTargetUrl &&
      options.isAllowedMainFrameUrl(navUrl)
    ) {
      hasCommittedCrossDocInAttempt = true;
      committedLatestReplacement = true;
      committedCrossDocUrl = navUrl;
      committedMainFrameUrl = navUrl;
      expectedLatestMainFrameTargetUrl = navUrl;
      fatalLatestTargetError = null;
      if (navUrl !== normalizedUrl) {
        sawAllowedFollowUpMainFrameNav = true;
      }
    } else {
      // Unrelated, off-chain, or superseded earlier-hop cross-document navigation invalidates commit evidence (`P1-05`)!
      committedLatestReplacement = false;
      committedCrossDocUrl = null;
      committedMainFrameUrl = null;
    }
  };

  // Same-document history/fragment events (`did-navigate-in-page`) belong to the requested navigation chain
  // ONLY AFTER a cross-document `did-navigate` has already committed during this attempt with no pending uncommitted replacement!
  // Retain `latestCrossDocTargetUrl` and `committedCrossDocUrl` separately so subsequent `did-fail-load` events
  // referencing the underlying cross-document navigation URL are never misclassified as stale (`P2-03`)!
  const onDidNavigateInPage = (_ev: unknown, navUrl: string, isMainFrameArg?: boolean) => {
    if (isMainFrameArg === false) return;
    if (!hasCommittedCrossDocInAttempt || !committedLatestReplacement) {
      return;
    }
    if (typeof navUrl === 'string' && navUrl !== 'about:blank' && options.isAllowedMainFrameUrl(navUrl)) {
      committedMainFrameUrl = navUrl;
      expectedLatestMainFrameTargetUrl = navUrl;
    } else {
      blockedMainFrameFollowUp = true;
      committedLatestReplacement = false;
      committedCrossDocUrl = null;
      latestCrossDocTargetUrl = null;
      expectedLatestMainFrameTargetUrl = null;
    }
  };

  // Track `did-fail-load` alongside the initial navigation listeners so failure or abort events arriving
  // BEFORE `setImmediate` yields (or after a same-document `#fragment` / `replaceState` update) are correlated
  // with both the current URL and the underlying cross-document target (`P2-03`)!
  const onOuterDidFailLoad = (
    _ev: unknown,
    errorCode: number,
    errorDescription: string,
    validatedURL: string,
    isMainFrame?: boolean
  ) => {
    if (isMainFrame === false) {
      return;
    }
    const appliesToLatestTarget =
      !validatedURL ||
      validatedURL === expectedLatestMainFrameTargetUrl ||
      validatedURL === committedMainFrameUrl ||
      validatedURL === latestCrossDocTargetUrl ||
      validatedURL === committedCrossDocUrl;
    if (errorCode === -3 && !blockedMainFrameFollowUp) {
      if (appliesToLatestTarget) {
        committedLatestReplacement = false;
        committedMainFrameUrl = null;
        committedCrossDocUrl = null;
      }
      return;
    }
    if (!appliesToLatestTarget) {
      // Ignore stale failure notification for an earlier redirect hop after a newer target took over (`P2-03`)
      return;
    }
    committedLatestReplacement = false;
    committedMainFrameUrl = null;
    committedCrossDocUrl = null;
    fatalLatestTargetError = new Error(
      `${errorDescription || 'ERR_FAILED'} (${errorCode}) loading '${
        validatedURL || latestCrossDocTargetUrl || expectedLatestMainFrameTargetUrl || normalizedUrl
      }'`
    );
    notifyActiveWaitFatalError?.(fatalLatestTargetError);
  };

  const detachOuterNavigationListeners = () => {
    if (!outerListenersAttached) return;
    outerListenersAttached = false;
    notifyActiveWaitFatalError = null;
    if (hasEventApi && !wc.isDestroyed()) {
      wc.off('will-navigate', onWillNavigate as never);
      wc.off('will-redirect', onWillRedirect as never);
      wc.off('will-frame-navigate', onWillFrameNavigate as never);
      wc.off('did-navigate', onDidNavigate as never);
      wc.off('did-navigate-in-page', onDidNavigateInPage as never);
      wc.off('did-fail-load', onOuterDidFailLoad as never);
    }
  };

  options.registerAbortCleanup?.(() => {
    cancelRequested = true;
    detachOuterNavigationListeners();
    cancelInnerWait?.();
  });

  const hasPositivelyCommittedReplacement = (): boolean => {
    if (
      blockedMainFrameFollowUp ||
      fatalLatestTargetError !== null ||
      !hasCommittedCrossDocInAttempt ||
      !committedLatestReplacement ||
      !committedMainFrameUrl ||
      !expectedLatestMainFrameTargetUrl ||
      committedMainFrameUrl !== expectedLatestMainFrameTargetUrl ||
      wc.isDestroyed()
    ) {
      return false;
    }
    const liveUrl = wc.getURL();
    return Boolean(
      liveUrl &&
        liveUrl !== 'about:blank' &&
        liveUrl === committedMainFrameUrl &&
        options.isAllowedMainFrameUrl(liveUrl)
    );
  };

  if (hasEventApi) {
    wc.on('will-navigate', onWillNavigate as never);
    wc.on('will-redirect', onWillRedirect as never);
    wc.on('will-frame-navigate', onWillFrameNavigate as never);
    wc.on('did-navigate', onDidNavigate as never);
    wc.on('did-navigate-in-page', onDidNavigateInPage as never);
    wc.on('did-fail-load', onOuterDidFailLoad as never);
    outerListenersAttached = true;
  }

  try {
    try {
      const rawInitialLoad = wc.loadURL(normalizedUrl);
      void rawInitialLoad.catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        let settledInitial = false;
        cancelInnerWait = () => {
          if (settledInitial) return;
          settledInitial = true;
          cancelInnerWait = null;
          detachOuterNavigationListeners();
          reject(new Error('Navigation cancelled'));
        };
        if (cancelRequested) {
          cancelInnerWait();
          return;
        }
        rawInitialLoad.then(
          () => {
            if (settledInitial) return;
            settledInitial = true;
            cancelInnerWait = null;
            resolve();
          },
          (loadErr) => {
            if (settledInitial) return;
            settledInitial = true;
            cancelInnerWait = null;
            reject(loadErr);
          }
        );
      });
      return;
    } catch (err) {
      if (
        cancelRequested ||
        !isChromiumErrAborted(err) ||
        options.isSuperseded() ||
        blockedMainFrameFollowUp ||
        wc.isDestroyed()
      ) {
        throw err;
      }

      // Yield out of the V8 microtask checkpoint inside Chromium's `NavigationRequest::BeginNavigation()`
      // so `WebContentsImpl::DidStartNavigation()` and `ElectronNavigationThrottle::WillStartRequest()`
      // finish cleanly on the C++ stack before inspecting replacement navigation state.
      await new Promise<void>((resolve, reject) => {
        let immediateDone = false;
        cancelInnerWait = () => {
          if (immediateDone) return;
          immediateDone = true;
          detachOuterNavigationListeners();
          reject(err);
        };
        if (cancelRequested) {
          cancelInnerWait();
          return;
        }
        setImmediate(() => {
          if (immediateDone) return;
          immediateDone = true;
          cancelInnerWait = null;
          resolve();
        });
      });

      if (
        cancelRequested ||
        options.isSuperseded() ||
        blockedMainFrameFollowUp ||
        wc.isDestroyed()
      ) {
        throw err;
      }
      if (fatalLatestTargetError !== null) {
        throw fatalLatestTargetError;
      }

      if (!sawAllowedFollowUpMainFrameNav && !hasCommittedCrossDocInAttempt) {
        throw err;
      }

      if (!wc.isLoading()) {
        if (hasPositivelyCommittedReplacement()) {
          return;
        }
        throw fatalLatestTargetError ?? err;
      }

      // Follow allowed in-tab redirects until the replacement main-frame navigation positively commits and finishes loading.
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          if (settled) return;
          settled = true;
          cancelInnerWait = null;
          notifyActiveWaitFatalError = null;
          if (hasEventApi && !wc.isDestroyed()) {
            wc.off('did-finish-load', onFinishOrStop);
            wc.off('did-stop-loading', onFinishOrStop);
          }
        };

        cancelInnerWait = () => {
          if (settled) return;
          cleanup();
          detachOuterNavigationListeners();
          reject(err);
        };
        if (cancelRequested || options.isSuperseded()) {
          cancelInnerWait();
          return;
        }
        if (fatalLatestTargetError !== null) {
          const fatalErr = fatalLatestTargetError;
          cleanup();
          reject(fatalErr);
          return;
        }

        notifyActiveWaitFatalError = (fatalErr: Error) => {
          if (settled) return;
          cleanup();
          reject(fatalErr);
        };

        const onFinishOrStop = () => {
          setImmediate(() => {
            if (settled) return;
            if (cancelRequested || options.isSuperseded() || wc.isDestroyed()) {
              cleanup();
              reject(err);
              return;
            }
            if (fatalLatestTargetError !== null) {
              const fatalErr = fatalLatestTargetError;
              cleanup();
              reject(fatalErr);
              return;
            }
            if (wc.isLoading()) {
              return;
            }
            if (hasPositivelyCommittedReplacement()) {
              cleanup();
              resolve();
            } else {
              cleanup();
              reject(fatalLatestTargetError ?? err);
            }
          });
        };

        if (hasEventApi) {
          wc.on('did-finish-load', onFinishOrStop);
          wc.on('did-stop-loading', onFinishOrStop);
        } else if (hasPositivelyCommittedReplacement()) {
          cleanup();
          resolve();
        } else {
          cleanup();
          reject(fatalLatestTargetError ?? err);
        }
      });
    }
  } finally {
    cancelInnerWait = null;
    detachOuterNavigationListeners();
  }
}

function reapOrphanedEphemeralPdfDirs(ramTmpRoot: string): void {
  try {
    for (const entry of fs.readdirSync(ramTmpRoot)) {
      if (!entry.startsWith(EPHEMERAL_PDF_DIR_PREFIX)) continue;
      const pidPart = entry.slice(EPHEMERAL_PDF_DIR_PREFIX.length).split('-')[0] ?? '';
      const pid = Number(pidPart);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isProcessAlive(pid)) {
        fs.rmSync(path.join(ramTmpRoot, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore best-effort orphan sweep
  }
}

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
  private htmlFullscreenTarget: 'media' | 'pdf' | null = null;
  private preHtmlFullscreenWindowFullScreen = false;
  private pendingWindowFullScreenEnter = false;
  private desiredGeometryTarget: 'media' | 'pdf' | null = null;
  private stageMode: 'reader' | 'embed' = 'reader';
  private occlusionCount = 0;
  private overlayCount = 0;
  private geometryRevision = -1;
  private pdfPending = false;
  private navigationSeq = 0;
  private foregroundTargetEpoch = 0;
  private lastRendererNavSeq: number | null = null;
  private committedGoogleAuthActive = false;
  private pendingGoogleAuthActive = false;
  private pendingMediaMainFrameUrl: string | null = null;
  private pendingMediaMainFrameSeq = 0;
  private activeMediaLoadCancel: (() => void) | null = null;
  private mediaFocused = false;
  private pdfFocused = false;
  private lastRect: CssSlotRect = { x: 0, y: 0, width: 0, height: 0, visible: false };
  private lastBlockedUrl: string | null = null;
  private destroyed = false;
  private readonly ephemeralPdfSessionDir: string | null;
  private readonly onProcessExitCleanup: (() => void) | null;
  private readonly isOffscreenGate: boolean;
  private readonly onDisplayMetricsChanged = () => {
    this.recomputeAndApplyBounds();
    this.emitSnapshot();
  };

  constructor(
    private readonly mainWindow: BrowserWindow,
    private readonly pdfCacheDir: string,
    private readonly onShortcut: (action: GlobalShortcutAction) => void,
    private readonly onStateChanged: (snapshot: StageStateSnapshot) => void,
    options?: { isOffscreenGate?: boolean }
  ) {
    this.isOffscreenGate =
      options?.isOffscreenGate ??
      resolveActiveVisualGateOutDir(process.env.MERIDIAN_VISUAL_GATE_OUT_DIR) !== null;
    this.mediaSession = session.fromPartition(MEDIA_PARTITION);
    const verifiedRamRoot =
      typeof session.fromPath === 'function' ? resolveVerifiedRamTmpfsRoot('/dev/shm') : null;
    if (verifiedRamRoot && typeof session.fromPath === 'function') {
      // Verified kernel RAM `tmpfs`/`ramfs` (`/dev/shm`): zero persistent disk writes + dead-PID reaping & exit cleanup.
      reapOrphanedEphemeralPdfDirs(verifiedRamRoot);
      const ephDir = fs.mkdtempSync(
        path.join(verifiedRamRoot, `${EPHEMERAL_PDF_DIR_PREFIX}${process.pid}-`)
      );
      fs.chmodSync(ephDir, 0o700);
      this.ephemeralPdfSessionDir = ephDir;
      this.onProcessExitCleanup = () => {
        try {
          fs.rmSync(ephDir, { recursive: true, force: true });
        } catch {
          // ignore exit cleanup error
        }
      };
      process.once('exit', this.onProcessExitCleanup);
      this.pdfSession = session.fromPath(ephDir, { cache: false });
    } else {
      // Guaranteed pure in-memory OTR Electron session fallback (NEVER falls back to disk `os.tmpdir()` `P1-08`)
      this.ephemeralPdfSessionDir = null;
      this.onProcessExitCleanup = null;
      this.pdfSession = session.fromPartition(PDF_EPHEMERAL_PARTITION, { cache: false });
    }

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
        disableHtmlFullscreenWindowResize: true,
        navigateOnDragDrop: false,
        offscreen: this.isOffscreenGate,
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
        disableHtmlFullscreenWindowResize: true,
        navigateOnDragDrop: false,
        plugins: true,
        offscreen: this.isOffscreenGate,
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

    this.attachFullscreen(this.mediaView, 'media');
    this.attachFullscreen(this.pdfView, 'pdf');
    this.mainWindow.on('resize', this.onDisplayMetricsChanged);
    this.mainWindow.on('enter-full-screen', this.onWindowEnterFullscreen);
    this.mainWindow.on('leave-full-screen', this.onWindowLeaveFullscreen);
    screen.on('display-metrics-changed', this.onDisplayMetricsChanged);
  }

  private attachFullscreen(view: WebContentsView, target: 'media' | 'pdf') {
    view.webContents.on('enter-html-full-screen', () => {
      if (
        this.destroyed ||
        this.mainWindow.isDestroyed() ||
        this.activeTarget !== target ||
        this.stageMode !== 'embed' ||
        this.occlusionCount ||
        this.htmlFullscreenTarget
      )
        return;
      this.preHtmlFullscreenWindowFullScreen =
        !this.pendingWindowFullScreenEnter && this.mainWindow.isFullScreen();
      this.htmlFullscreenTarget = target;
      if (!this.preHtmlFullscreenWindowFullScreen && !this.pendingWindowFullScreenEnter) {
        this.pendingWindowFullScreenEnter = true;
        this.mainWindow.setFullScreen(true);
      }
      this.onDisplayMetricsChanged();
    });
    view.webContents.on('leave-html-full-screen', () => {
      if (this.htmlFullscreenTarget !== target) return;
      this.clearHtmlFullscreen(false);
      this.onDisplayMetricsChanged();
    });
  }

  private readonly onWindowEnterFullscreen = () => {
    const owned = this.pendingWindowFullScreenEnter;
    this.pendingWindowFullScreenEnter = false;
    // The OS can finish entering after Escape, navigation or an overlay ended HTML fullscreen.
    if (
      owned &&
      !this.htmlFullscreenTarget &&
      !this.preHtmlFullscreenWindowFullScreen &&
      !this.mainWindow.isDestroyed()
    ) {
      this.mainWindow.setFullScreen(false);
    }
    this.onDisplayMetricsChanged();
  };

  private readonly onWindowLeaveFullscreen = () => {
    this.pendingWindowFullScreenEnter = false;
    if (this.htmlFullscreenTarget) {
      this.clearHtmlFullscreen(true, false);
      this.onDisplayMetricsChanged();
    }
  };

  private clearHtmlFullscreen(exitDOM = true, restoreWindow = true) {
    const target = this.htmlFullscreenTarget;
    if (!target) return;
    // Clear first: both native and DOM exit can dispatch another leave event.
    this.htmlFullscreenTarget = null;
    const wc = (target === 'pdf' ? this.pdfView : this.mediaView).webContents;
    if (exitDOM && !wc.isDestroyed()) {
      void wc
        .executeJavaScript(
          'if (document.fullscreenElement) document.exitFullscreen().catch(() => {})'
        )
        .catch(() => undefined);
    }
    if (
      restoreWindow &&
      !this.preHtmlFullscreenWindowFullScreen &&
      !this.mainWindow.isDestroyed() &&
      this.mainWindow.isFullScreen()
    ) {
      this.pendingWindowFullScreenEnter = false;
      this.mainWindow.setFullScreen(false);
    }
  }

  exitEmbeddedFullscreen(): StageStateSnapshot {
    this.clearHtmlFullscreen();
    this.onDisplayMetricsChanged();
    return this.getSnapshot();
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

  private getEffectiveGoogleAuthActive(): boolean {
    return this.pendingMediaMainFrameUrl !== null
      ? this.pendingGoogleAuthActive
      : this.committedGoogleAuthActive;
  }

  private reconcileCommittedGoogleAuthWithLiveUrl(): void {
    const wc = this.mediaView.webContents;
    const liveUrl = wc.isDestroyed() ? '' : wc.getURL();
    this.committedGoogleAuthActive =
      this.committedGoogleAuthActive && Boolean(liveUrl && isGoogleAuthFlowUrl(liveUrl));
  }

  private checkMediaNavigationAllowed(targetUrl: string, isMainFrame = true): boolean {
    if (isAllowedMediaUrl(targetUrl, { allowGoogleAuth: this.getEffectiveGoogleAuthActive() })) {
      return true;
    }
    // Automatically open scoped Google auth eligibility ONLY for top-level main-frame YouTube sign-in redirects (`P1-01`)
    if (!isMainFrame) {
      return false;
    }
    const currentUrl = this.mediaView.webContents.isDestroyed()
      ? ''
      : this.mediaView.webContents.getURL();
    // When an active main-frame load attempt is in flight (`pendingMediaMainFrameUrl`), bind authentication
    // eligibility strictly to that active attempt rather than the previously committed provider document (`P2-02`)!
    const effectiveOriginUrl =
      this.pendingMediaMainFrameUrl !== null
        ? this.pendingMediaMainFrameUrl
        : currentUrl && currentUrl !== 'about:blank'
          ? currentUrl
          : '';
    if (effectiveOriginUrl && isGoogleAuthFlowUrl(targetUrl)) {
      try {
        const curHost = new URL(effectiveOriginUrl).hostname.toLowerCase();
        if (curHost === 'youtube.com' || curHost.endsWith('.youtube.com')) {
          this.pendingGoogleAuthActive = true;
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }

  private recordAcceptedMainFramePendingTarget(targetUrl: string): void {
    const wasAuthorizedGoogle =
      isGoogleAuthFlowUrl(targetUrl) &&
      (this.pendingGoogleAuthActive || this.committedGoogleAuthActive);
    this.pendingMediaMainFrameUrl = targetUrl;
    this.pendingGoogleAuthActive = wasAuthorizedGoogle;
  }

  private commitGoogleAuthStateAfterMediaNavigate(committedUrl: string): void {
    const wasAuthorizedGoogleCommit =
      Boolean(committedUrl) &&
      isGoogleAuthFlowUrl(committedUrl) &&
      (this.pendingGoogleAuthActive || this.committedGoogleAuthActive);
    this.committedGoogleAuthActive = wasAuthorizedGoogleCommit;
    if (!committedUrl || !isGoogleAuthFlowUrl(committedUrl)) {
      this.pendingGoogleAuthActive = false;
    }
  }

  private attachMediaNavigationGuards(): void {
    const wc = this.mediaView.webContents;

    wc.on('will-attach-webview', (event) => {
      event.preventDefault();
    });

    wc.on('will-navigate', (event, targetUrl, _isInPlace?: boolean, isMainFrameArg?: boolean) => {
      const resolvedMainFrame =
        typeof isMainFrameArg === 'boolean'
          ? isMainFrameArg
          : typeof (event as { isMainFrame?: unknown })?.isMainFrame === 'boolean'
            ? Boolean((event as { isMainFrame?: boolean }).isMainFrame)
            : true;
      if (!this.checkMediaNavigationAllowed(targetUrl, resolvedMainFrame)) {
        event.preventDefault();
        if (resolvedMainFrame) {
          this.recordBlockedNavigation(targetUrl);
        }
      } else if (resolvedMainFrame) {
        // Track pending main-frame navigation context uniformly across page-initiated links and programmatic loads (`P2-02`)!
        this.recordAcceptedMainFramePendingTarget(targetUrl);
      }
    });

    wc.on('will-redirect', (event, targetUrl, _isInPlace?: boolean, isMainFrameArg?: boolean) => {
      // Fail closed (`false`) when `isMainFrame` is absent or false so subframe redirects can NEVER activate `googleAuthFlowActive` (`P1-01`)
      const resolvedMainFrame =
        typeof isMainFrameArg === 'boolean'
          ? isMainFrameArg
          : typeof (event as { isMainFrame?: unknown })?.isMainFrame === 'boolean'
            ? Boolean((event as { isMainFrame?: boolean }).isMainFrame)
            : false;
      if (!this.checkMediaNavigationAllowed(targetUrl, resolvedMainFrame)) {
        event.preventDefault();
        if (resolvedMainFrame) {
          this.recordBlockedNavigation(targetUrl);
        }
      } else if (resolvedMainFrame) {
        this.recordAcceptedMainFramePendingTarget(targetUrl);
      }
    });

    wc.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame && details.url === 'about:blank') {
        return;
      }
      if (!this.checkMediaNavigationAllowed(details.url, details.isMainFrame)) {
        details.preventDefault();
        if (details.isMainFrame) {
          this.recordBlockedNavigation(details.url);
        }
      } else if (details.isMainFrame) {
        this.recordAcceptedMainFramePendingTarget(details.url);
      }
    });

    wc.setWindowOpenHandler(({ url: popupUrl }) => {
      // Inactive, hidden, or modal-occluded views must NEVER initiate navigation or steal stage ownership (`P1-03`)
      if (
        this.stageMode !== 'embed' ||
        this.activeTarget !== 'media' ||
        this.occlusionCount > 0 ||
        !this.mediaView.getVisible()
      ) {
        this.recordBlockedNavigation(popupUrl);
        return { action: 'deny' };
      }
      const normalized = normalizeMediaStageUrl(popupUrl);
      if (this.checkMediaNavigationAllowed(normalized, true)) {
        const allowPopupAuth =
          this.getEffectiveGoogleAuthActive() || isGoogleAuthFlowUrl(normalized);
        const popupExpectedEpoch = this.foregroundTargetEpoch;
        setImmediate(() => {
          if (
            !this.destroyed &&
            this.stageMode === 'embed' &&
            this.activeTarget === 'media' &&
            this.occlusionCount === 0 &&
            this.mediaView.getVisible()
          ) {
            void this.safeLoadMediaURL(normalized, {
              allowGoogleAuth: allowPopupAuth,
              expectedEpoch: popupExpectedEpoch,
              timeoutMs: 25_000,
            }).catch(() => undefined);
          }
        });
      } else {
        this.recordBlockedNavigation(popupUrl);
      }
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => this.emitSnapshot());
    wc.on('did-stop-loading', () => {
      if (this.pendingMediaMainFrameSeq === 0 && !wc.isDestroyed() && !wc.isLoading()) {
        this.pendingMediaMainFrameUrl = null;
        this.pendingGoogleAuthActive = false;
        this.reconcileCommittedGoogleAuthWithLiveUrl();
      }
      this.emitSnapshot();
    });
    wc.on('did-fail-load', (_ev, _code, _desc, validatedURL, isMainFrame) => {
      if (isMainFrame === false) return;
      if (
        this.pendingMediaMainFrameSeq === 0 &&
        (!validatedURL || this.pendingMediaMainFrameUrl === validatedURL)
      ) {
        this.pendingMediaMainFrameUrl = null;
        this.pendingGoogleAuthActive = false;
        this.reconcileCommittedGoogleAuthWithLiveUrl();
      }
    });
    wc.on('did-navigate', (_ev, navUrl) => {
      this.commitGoogleAuthStateAfterMediaNavigate(navUrl);
      if (this.pendingMediaMainFrameSeq === 0) {
        this.pendingMediaMainFrameUrl = null;
        this.pendingGoogleAuthActive = false;
      }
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
      if (!isAllowedPdfUrlSyntax(targetUrl)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-redirect', (event, targetUrl) => {
      if (!isAllowedPdfUrlSyntax(targetUrl)) {
        event.preventDefault();
        this.recordBlockedNavigation(targetUrl);
      }
    });

    wc.on('will-frame-navigate', (details) => {
      if (this.isInternalChromiumPdfViewerSubframe(details.url, details.isMainFrame)) {
        return;
      }
      if (!isAllowedPdfUrlSyntax(details.url)) {
        details.preventDefault();
        this.recordBlockedNavigation(details.url);
      }
    });

    wc.setWindowOpenHandler(({ url: popupUrl }) => {
      // Inactive, hidden, or modal-occluded PDF view must NEVER initiate navigation or steal stage ownership (`P1-03`)
      if (
        this.stageMode !== 'embed' ||
        this.activeTarget !== 'pdf' ||
        this.occlusionCount > 0 ||
        !this.pdfView.getVisible()
      ) {
        this.recordBlockedNavigation(popupUrl);
        return { action: 'deny' };
      }
      if (isAllowedPdfUrlSyntax(popupUrl)) {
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
      if (this.htmlFullscreenTarget && input.type === 'keyDown' && input.key === 'Escape' &&
          !input.isComposing && !input.control && !input.meta && !input.shift && !input.alt) {
        event.preventDefault();
        this.exitEmbeddedFullscreen();
        return;
      }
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

  private cancelInFlightMediaLoadWait(): void {
    const fn = this.activeMediaLoadCancel;
    this.activeMediaLoadCancel = null;
    fn?.();
  }

  getNavigationEpoch(): number {
    return this.foregroundTargetEpoch;
  }

  async safeLoadMediaURL(
    rawUrl: string,
    options: { allowGoogleAuth?: boolean; timeoutMs?: number; expectedEpoch?: number } = {}
  ): Promise<StageStateSnapshot> {
    if (
      options.expectedEpoch !== undefined &&
      this.foregroundTargetEpoch !== options.expectedEpoch
    ) {
      // Pre-navigation supersession: a newer foreground PDF/media load or close happened while
      // provider authentication inspection was still in flight (`P1-04` Race A, `P1-06`).
      return { ...this.getSnapshot(), committed: false };
    }
    const normalized = normalizeMediaStageUrl(rawUrl);
    const allowAuth = Boolean(options.allowGoogleAuth);
    if (!isAllowedMediaUrl(normalized, { allowGoogleAuth: allowAuth })) {
      this.recordBlockedNavigation(rawUrl);
      throw new Error(`Blocked media navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    if (this.htmlFullscreenTarget) this.exitEmbeddedFullscreen();
    this.foregroundTargetEpoch += 1;
    const seq = ++this.navigationSeq;
    this.cancelInFlightMediaLoadWait();
    const prevTarget = this.activeTarget;
    const prevDesiredTarget = this.desiredGeometryTarget;
    const prevStageMode = this.stageMode;
    this.pendingGoogleAuthActive = allowAuth && isGoogleAuthFlowUrl(normalized);
    this.pendingMediaMainFrameUrl = normalized;
    this.pendingMediaMainFrameSeq = seq;
    this.lastBlockedUrl = null;
    let didResetOwnedMediaStage = false;

    const rollbackOrResetFailedMediaLoad = (opts?: { deferNativeStop?: boolean }) => {
      if (!this.destroyed && this.navigationSeq === seq) {
        this.navigationSeq += 1;
        const rollbackFloorSeq = this.navigationSeq;
        this.pendingMediaMainFrameUrl = null;
        this.pendingMediaMainFrameSeq = 0;
        this.pendingGoogleAuthActive = false;
        this.reconcileCommittedGoogleAuthWithLiveUrl();
        if (prevTarget === 'pdf') {
          // Preserve an already-open PDF document when foreground media/login navigation fails (`P1-05`)
          this.activeTarget = 'pdf';
          this.desiredGeometryTarget = prevDesiredTarget ?? 'pdf';
          this.stageMode = prevStageMode;
        } else {
          // Never expose a previously loaded unrelated media document on failed navigation (`P1-05`)
          didResetOwnedMediaStage = true;
          this.stageMode = 'reader';
          this.activeTarget = null;
          this.desiredGeometryTarget = null;
        }
        if (opts?.deferNativeStop) {
          // Defer `webContents.stop()` out of `loadURL` rejection microtasks so Chromium never
          // mutates `FrameTreeNode` re-entrantly during `NavigationRequest::BeginNavigation()`.
          const mediaWc = this.mediaView.webContents;
          setImmediate(() => {
            if (
              !this.destroyed &&
              this.navigationSeq === rollbackFloorSeq &&
              !mediaWc.isDestroyed() &&
              mediaWc.isLoading()
            ) {
              mediaWc.stop();
            }
          });
        } else if (
          !this.mediaView.webContents.isDestroyed() &&
          this.mediaView.webContents.isLoading()
        ) {
          this.mediaView.webContents.stop();
        }
        this.recomputeAndApplyBounds();
        this.emitSnapshot();
      }
    };

    let timedOutBySelf = false;
    let abortRedirectWait = null as (() => void) | null;
    const loadPromise = loadMediaWebContentsAllowingRedirects(
      this.mediaView.webContents,
      normalized,
      {
        isAllowedMainFrameUrl: (u) =>
          isAllowedMediaUrl(u, {
            allowGoogleAuth: allowAuth || this.getEffectiveGoogleAuthActive(),
          }) || this.checkMediaNavigationAllowed(u, true),
        onAllowedMainFrameHop: (hopUrl) => {
          if (this.pendingMediaMainFrameSeq === seq) {
            const hopIsAuthorizedGoogle =
              isGoogleAuthFlowUrl(hopUrl) &&
              (allowAuth || this.pendingGoogleAuthActive || this.committedGoogleAuthActive);
            this.pendingMediaMainFrameUrl = hopUrl;
            this.pendingGoogleAuthActive = hopIsAuthorizedGoogle;
          }
        },
        isSuperseded: () => this.destroyed || timedOutBySelf || this.navigationSeq !== seq,
        registerAbortCleanup: (fn) => {
          abortRedirectWait = fn;
          this.activeMediaLoadCancel = fn;
        },
      }
    );
    let loadSucceededForSeq = false;
    try {
      if (options.timeoutMs && options.timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        // Suppress unhandled rejection if `loadPromise` settles after timeout cancellation
        void loadPromise.catch(() => undefined);
        try {
          await Promise.race([
            loadPromise,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                if (!this.destroyed && this.navigationSeq === seq) {
                  timedOutBySelf = true;
                  rollbackOrResetFailedMediaLoad({ deferNativeStop: false });
                }
                abortRedirectWait?.();
                reject(new Error(`媒体视图导航超时 (${options.timeoutMs}ms): ${normalized}`));
              }, options.timeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      } else {
        await loadPromise;
      }
      loadSucceededForSeq = !this.destroyed && this.navigationSeq === seq;
      if (loadSucceededForSeq) {
        const finalCommittedUrl = this.mediaView.webContents.isDestroyed()
          ? normalized
          : this.mediaView.webContents.getURL() || normalized;
        this.committedGoogleAuthActive =
          isGoogleAuthFlowUrl(finalCommittedUrl) &&
          (allowAuth || this.pendingGoogleAuthActive || this.committedGoogleAuthActive);
      }
    } catch (err) {
      abortRedirectWait?.();
      // If `loadURL` rejected (e.g. `ERR_ABORTED`) because a newer stage transition incremented
      // `this.navigationSeq` (and called `stop()`), classify cleanly as superseded (`committed: false`)
      // rather than an actionable navigation error (`P1-06`).
      if (this.destroyed || (!timedOutBySelf && this.navigationSeq !== seq)) {
        if (this.pendingMediaMainFrameSeq === seq) {
          this.pendingMediaMainFrameUrl = null;
          this.pendingMediaMainFrameSeq = 0;
          this.pendingGoogleAuthActive = false;
          this.reconcileCommittedGoogleAuthWithLiveUrl();
        }
        this.recomputeAndApplyBounds();
        return { ...this.getSnapshot(), committed: false };
      }
      rollbackOrResetFailedMediaLoad({ deferNativeStop: !timedOutBySelf });
      if (err && typeof err === 'object') {
        (err as Error & { stageResetToReader?: boolean }).stageResetToReader =
          didResetOwnedMediaStage;
      }
      throw err;
    } finally {
      if (this.activeMediaLoadCancel === abortRedirectWait) {
        this.activeMediaLoadCancel = null;
      }
      if (this.pendingMediaMainFrameSeq === seq) {
        this.pendingMediaMainFrameUrl = null;
        this.pendingMediaMainFrameSeq = 0;
        this.pendingGoogleAuthActive = false;
        if (!loadSucceededForSeq) {
          this.reconcileCommittedGoogleAuthWithLiveUrl();
        }
      }
    }

    if (this.destroyed || this.navigationSeq !== seq) {
      // Superseded by a newer stage navigation (`safeLoadPdfURL`, `closeEmbeddedStage`, or `syncGeometry(reader)`):
      // report `committed: false` without stealing `activeTarget` (`P1-06`)
      this.recomputeAndApplyBounds();
      return { ...this.getSnapshot(), committed: false };
    }

    this.activeTarget = 'media';
    this.desiredGeometryTarget = 'media';
    this.stageMode = 'embed';
    this.pdfFocused = false;
    this.recomputeAndApplyBounds();
    this.emitSnapshot();
    return { ...this.getSnapshot(), committed: true };
  }

  async safeLoadPdfURL(rawUrl: string): Promise<StageStateSnapshot> {
    if (this.htmlFullscreenTarget) this.exitEmbeddedFullscreen();
    this.foregroundTargetEpoch += 1;
    const seq = ++this.navigationSeq;
    this.cancelInFlightMediaLoadWait();
    this.pendingMediaMainFrameUrl = null;
    this.pendingMediaMainFrameSeq = 0;
    // Hold the native view hidden through async admission and all intervening resize events.
    this.pdfPending = true;
    this.recomputeAndApplyBounds();
    const allowed = await isAllowedPdfUrlAsync(rawUrl, this.pdfCacheDir);
    if (!allowed) {
      if (this.navigationSeq === seq) {
        this.pdfPending = false;
        this.recomputeAndApplyBounds();
        this.recordBlockedNavigation(rawUrl);
      }
      throw new Error(`Blocked PDF navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    if (this.destroyed || this.navigationSeq !== seq) {
      return this.getSnapshot();
    }

    this.committedGoogleAuthActive = false;
    this.pendingGoogleAuthActive = false;
    this.lastBlockedUrl = null;
    this.activeTarget = 'pdf';
    this.desiredGeometryTarget = 'pdf';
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

    await this.pdfView.webContents.loadURL(pdfViewerUrl(rawUrl));
    await this.pdfSession.clearStorageData({ storages: ['cookies'] });

    // An obsolete load (`this.navigationSeq !== seq`) MUST NOT call `stop()` on the shared `pdfView`
    // because a newer load (`this.navigationSeq > seq`) may already be actively navigating (`P1-04` Race A).
    if (
      this.destroyed ||
      this.navigationSeq !== seq ||
      this.stageMode !== 'embed' ||
      this.activeTarget !== 'pdf'
    ) {
      this.recomputeAndApplyBounds();
      return this.getSnapshot();
    }

    this.pdfPending = false;
    this.recomputeAndApplyBounds();
    this.emitSnapshot();
    return { ...this.getSnapshot(), committed: true };
  }

  /**
   * Executes a bounded read-only DOM inspection inside a temporary hidden `WebContentsView`
   * bound to `mediaSession`, preserving any active stage (`pdf` or `reader`) without hijacking
   * `activeTarget` or `stageMode` (`P1-05`).
   */
  async withBackgroundMediaDocument<T>(
    targetUrl: string,
    fn: (wc: Electron.WebContents) => Promise<T>,
    timeoutMs = 18_000
  ): Promise<T> {
    const normalized = normalizeMediaStageUrl(targetUrl);
    if (!isAllowedMediaUrl(normalized, { allowGoogleAuth: false })) {
      throw new Error(`Blocked background sync navigation outside allowlist: ${targetUrl.slice(0, 140)}`);
    }
    const bgView = new WebContentsView({
      webPreferences: {
        session: this.mediaSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        offscreen: this.isOffscreenGate,
      },
    });
    bgView.setVisible(false);
    bgView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    bgView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    bgView.webContents.on('will-attach-webview', (ev) => {
      ev.preventDefault();
    });
    bgView.webContents.on('will-navigate', (ev, navUrl) => {
      if (!isAllowedMediaUrl(navUrl, { allowGoogleAuth: false })) {
        ev.preventDefault();
      }
    });
    bgView.webContents.on('will-redirect', (ev, navUrl) => {
      if (!isAllowedMediaUrl(navUrl, { allowGoogleAuth: false })) {
        ev.preventDefault();
      }
    });
    bgView.webContents.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame && details.url === 'about:blank') {
        return;
      }
      if (!isAllowedMediaUrl(details.url, { allowGoogleAuth: false })) {
        details.preventDefault();
      }
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOutBg = false;
    let exitedViaMicrotaskError = false;
    let abortBgRedirectWait = null as (() => void) | null;
    try {
      const workPromise = (async () => {
        await loadMediaWebContentsAllowingRedirects(bgView.webContents, normalized, {
          isAllowedMainFrameUrl: (u) => isAllowedMediaUrl(u, { allowGoogleAuth: false }),
          isSuperseded: () => this.destroyed || timedOutBg || bgView.webContents.isDestroyed(),
          registerAbortCleanup: (fn) => {
            abortBgRedirectWait = fn;
          },
        });
        return await fn(bgView.webContents);
      })();
      if (timeoutMs <= 0) {
        return await workPromise;
      }
      void workPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOutBg = true;
          abortBgRedirectWait?.();
          reject(new Error(`后台媒体同步超时 (${timeoutMs}ms): ${normalized}`));
        }, timeoutMs);
      });
      return await Promise.race([workPromise, timeoutPromise]);
    } catch (err) {
      if (!timedOutBg) {
        exitedViaMicrotaskError = true;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      abortBgRedirectWait?.();
      if (exitedViaMicrotaskError) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      try {
        if (!bgView.webContents.isDestroyed()) {
          if (bgView.webContents.isLoading()) {
            bgView.webContents.stop();
          }
          bgView.webContents.close();
        }
      } catch {
        // ignore bg cleanup error
      }
    }
  }

  setStageOcclusion(occlusionCount: number, revision?: number): StageStateSnapshot {
    if (revision !== undefined && revision <= this.geometryRevision) return this.getSnapshot();
    if (revision !== undefined) this.geometryRevision = revision;
    this.overlayCount = occlusionCount;
    this.occlusionCount = occlusionCount;
    if (occlusionCount > 0) this.clearHtmlFullscreen();
    this.recomputeAndApplyBounds();
    if (occlusionCount && !this.mainWindow.isDestroyed()) this.mainWindow.webContents.focus();
    this.emitSnapshot();
    return this.getSnapshot();
  }

  syncGeometry(payload: {
    revision?: number;
    rect: CssSlotRect;
    stageMode: 'reader' | 'embed';
    activeTarget: 'media' | 'pdf' | null;
    occlusionCount: number;
    navigationSeq?: number;
  }): StageStateSnapshot {
    if (payload.revision !== undefined && payload.revision <= this.geometryRevision)
      return this.getSnapshot();
    if (payload.revision !== undefined) this.geometryRevision = payload.revision;
    const wasOccludedOrReader = this.occlusionCount > 0 || this.stageMode !== 'embed';
    if (payload.stageMode === 'reader' || payload.occlusionCount > 0) this.clearHtmlFullscreen();
    this.lastRect = payload.rect;
    if (typeof payload.navigationSeq === 'number') {
      if (this.lastRendererNavSeq !== null && payload.navigationSeq !== this.lastRendererNavSeq) {
        // Reader-to-reader partition/item navigation in React advances Main's foreground target epoch (`P1-04`)
        this.foregroundTargetEpoch += 1;
      }
      this.lastRendererNavSeq = payload.navigationSeq;
    }
    if (payload.stageMode !== 'embed') {
      if (
        this.stageMode === 'embed' ||
        this.activeTarget !== null ||
        this.desiredGeometryTarget !== null
      ) {
        this.foregroundTargetEpoch += 1;
      }
      // Unconditionally invalidate any pending async admission or load whenever React asserts `reader` (`P1-04` Race B)
      this.navigationSeq += 1;
      this.cancelInFlightMediaLoadWait();
      this.pendingMediaMainFrameUrl = null;
      this.pendingMediaMainFrameSeq = 0;
      this.committedGoogleAuthActive = false;
      this.pendingGoogleAuthActive = false;
      this.activeTarget = null;
      this.desiredGeometryTarget = null;
      if (!this.mediaView.webContents.isDestroyed() && this.mediaView.webContents.isLoading()) {
        this.mediaView.webContents.stop();
      }
      if (!this.pdfView.webContents.isDestroyed() && this.pdfView.webContents.isLoading()) {
        this.pdfView.webContents.stop();
      }
    } else {
      // Never transfer `this.activeTarget` via geometry alone (`P1-05` — only `safeLoadMediaURL` / `safeLoadPdfURL` own targets!)
      this.desiredGeometryTarget = payload.activeTarget;
    }
    this.stageMode = payload.stageMode;
    this.occlusionCount = Math.max(this.overlayCount, payload.occlusionCount);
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
    this.clearHtmlFullscreen();
    const closingPdf = this.activeTarget === 'pdf';
    this.foregroundTargetEpoch += 1;
    this.navigationSeq += 1;
    this.cancelInFlightMediaLoadWait();
    this.pendingMediaMainFrameUrl = null;
    this.pendingMediaMainFrameSeq = 0;
    this.committedGoogleAuthActive = false;
    this.pendingGoogleAuthActive = false;
    this.stageMode = 'reader';
    this.activeTarget = null;
    this.desiredGeometryTarget = null;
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
    const fullscreen =
      this.htmlFullscreenTarget !== null &&
      this.htmlFullscreenTarget === this.activeTarget &&
      this.occlusionCount === 0 &&
      this.stageMode === 'embed';
    // A top-aligned slot is already in the fullscreen grid. Native resize can lag
    // the renderer in either direction, but the horizontal drawer insets are authoritative.
    const layoutReady = this.lastRect.visible && this.lastRect.y <= 4;
    const rect = fullscreen
      ? {
          visible: true,
          x: layoutReady ? this.lastRect.x : 0,
          width: layoutReady ? this.lastRect.width : contentBounds.width / zoomFactor,
          y: 0,
          height: contentBounds.height / zoomFactor,
        }
      : this.lastRect;
    const dip = computeDipViewBounds(
      rect,
      zoomFactor,
      this.occlusionCount,
      this.stageMode,
      contentBounds
    );

    const targetMatchesDesired =
      this.desiredGeometryTarget === null || this.desiredGeometryTarget === this.activeTarget;

    if (this.activeTarget === 'media' && targetMatchesDesired && dip.visible) {
      this.pdfFocused = false;
      this.pdfView.setVisible(false);
      this.pdfView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      this.mediaView.setBounds(dip.bounds);
      this.mediaView.setVisible(true);
    } else if (this.activeTarget === 'pdf' && !this.pdfPending && targetMatchesDesired && dip.visible) {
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
      htmlFullscreen: this.htmlFullscreenTarget !== null,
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
    this.clearHtmlFullscreen();
    this.destroyed = true;
    this.mainWindow.off('resize', this.onDisplayMetricsChanged);
    this.mainWindow.off('enter-full-screen', this.onWindowEnterFullscreen);
    this.mainWindow.off('leave-full-screen', this.onWindowLeaveFullscreen);
    this.navigationSeq += 1;
    this.cancelInFlightMediaLoadWait();
    this.pendingMediaMainFrameUrl = null;
    this.pendingMediaMainFrameSeq = 0;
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
      if (this.onProcessExitCleanup) {
        process.off('exit', this.onProcessExitCleanup);
      }
      if (this.ephemeralPdfSessionDir) {
        fs.rmSync(this.ephemeralPdfSessionDir, { recursive: true, force: true });
      }
    } catch {
      // ignore teardown errors
    }
  }
}
