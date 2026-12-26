import fs from 'node:fs';
import path from 'node:path';
import {
  type BrowserWindow,
  type Session,
  WebContentsView,
  screen,
  session,
} from 'electron';
import type {
  EmbeddedLoadOptions, GlobalShortcutAction, MediaTabSummary, StageStateSnapshotPayload,
} from '../shared/ipc-contract.js';
import { videoIdentity } from '../shared/reading.js';
import type { MediaProgress, MediaProgressInput } from '../shared/types.js';
import { resumePlayback, resumePosition, samplePlayback } from './media-playback.js';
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

interface MediaViewsOptions {
  isOffscreenGate?: boolean;
  maxTabs?: number;
  getMediaProgress?: (itemId: string, partId?: string) => Promise<MediaProgress | null> | MediaProgress | null;
  saveMediaProgress?: (progress: MediaProgressInput) => void | Promise<void>;
}

interface PooledMediaTab {
  view: WebContentsView;
  summary: MediaTabSummary;
  lastUsed: number;
  pendingUrl: string | null;
  committedUrl: string | null;
  restorePdf: boolean;
  error?: Error;
  commitTimer?: NodeJS.Timeout;
  progressTimer?: NodeJS.Timeout;
  progressReady?: Promise<void>;
  progressPart?: string;
  baseUpdatedAt?: string;
  savedPositionSec: number | null;
  expectedDuration: number;
  resumePending: boolean;
  resumeTimer?: NodeJS.Timeout;
  sampleSeq: number;
}

const hiddenBounds = { x: 0, y: 0, width: 0, height: 0 };

function mediaPlatform(url: string) {
  const host = new URL(url).hostname;
  if (isGoogleAuthFlowUrl(url) || /(^|\.)youtube\.com$/.test(host)) return 'youtube';
  if (/(^|\.)bilibili\.com$/.test(host)) return 'bilibili';
  if (host.endsWith('.spotify.com')) return 'spotify';
  return host;
}

export class MediaViewsManager {
  readonly mediaSession: Session;
  readonly pdfSession: Session;
  readonly pdfView: WebContentsView;
  private readonly tabs = new Map<string, PooledMediaTab>();
  private readonly maxTabs: number;
  private activeTabId: string | null = null;
  private nextId = 0;
  private useCounter = 0;
  private readonly pendingWrites = new Set<Promise<void>>();
  private destroying?: Promise<void>;

  private get activeTab() {
    return this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
  }

  private mostRecentTab() {
    return [...this.tabs.values()].sort((a, b) => b.lastUsed - a.lastUsed)[0];
  }

  // Compatibility for legacy session inspection and the desktop visual gate.
  get mediaView(): WebContentsView {
    const tab = this.activeTab ?? this.mostRecentTab();
    if (!tab) throw new Error('No open media tab');
    return tab.view;
  }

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
    private readonly options: MediaViewsOptions = {}
  ) {
    const { maxTabs = 5 } = options;
    this.maxTabs = Number.isSafeInteger(maxTabs) && maxTabs > 0 ? maxTabs : 5;
    this.isOffscreenGate =
      options.isOffscreenGate ??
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
          fs.rmSync(ephDir, { recursive: true, force: true, maxRetries: 2 });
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

    this.pdfView.setVisible(false);
    this.pdfView.setBounds({ x: 0, y: 0, width: 0, height: 0 });

    this.mainWindow.contentView.addChildView(this.pdfView);

    this.attachPdfNavigationGuards();
    this.attachFocusTracking();
    this.attachShortcutForwarding(this.mainWindow.webContents, false);
    this.attachShortcutForwarding(this.pdfView.webContents, true);

    this.attachFullscreen(this.pdfView, 'pdf');
    this.mainWindow.on('close', this.onWindowClose);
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
        (target === 'media' && view !== this.activeTab?.view) ||
        !view.getVisible() ||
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
      if (
        this.htmlFullscreenTarget !== target ||
        (target === 'media' && view !== this.activeTab?.view)
      )
        return;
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
    const wc = (target === 'pdf' ? this.pdfView : this.activeTab?.view)?.webContents;
    if (exitDOM && wc && !wc.isDestroyed()) {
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

  private isCurrent(tab: PooledMediaTab): boolean {
    return !this.destroyed && this.tabs.get(tab.summary.id) === tab;
  }

  private canNavigate(tab: PooledMediaTab, url: string, mainFrame: boolean): boolean {
    if (!this.isCurrent(tab)) return false;
    if (isAllowedMediaUrl(url)) return true;
    // Only a previously admitted Google document or a top-level YouTube
    // sign-in can authorize Google. A pending departure takes precedence.
    const origin = tab.pendingUrl ?? tab.committedUrl;
    if (!origin || !isGoogleAuthFlowUrl(url)) return false;
    return (
      isGoogleAuthFlowUrl(origin) ||
      (mainFrame && /(^|\.)youtube\.com$/.test(new URL(origin).hostname))
    );
  }

  private failNavigation(tab: PooledMediaTab, reason: string, blockedUrl?: string) {
    if (!this.isCurrent(tab)) return;
    const active = this.activeTab === tab;
    tab.pendingUrl = null;
    tab.summary.isLoading = false;
    if (blockedUrl && active) this.lastBlockedUrl = blockedUrl.slice(0, 256);
    const rollback = !tab.committedUrl;
    if (rollback) {
      if (active) {
        this.clearHtmlFullscreen();
        this.activeTabId = null;
        this.activeTarget = this.desiredGeometryTarget = tab.restorePdf ? 'pdf' : null;
        this.stageMode = this.activeTarget ? 'embed' : 'reader';
        this.foregroundTargetEpoch++;
      }
      tab.error = Object.assign(new Error(reason), {
        stageResetToReader: active && !tab.restorePdf,
      });
      void this.retireTab(tab);
      this.recomputeAndApplyBounds();
    }
    if (active) {
      this.onStateChanged({
        ...this.getSnapshot(),
        navigationError: reason,
        stageResetToReader: rollback && !tab.restorePdf,
      });
    } else this.emitSnapshot();
  }

  private attachMediaNavigationGuards(tab: PooledMediaTab): void {
    const wc = tab.view.webContents;
    const guard = (
      event: { preventDefault(): void; isMainFrame?: boolean },
      url: string,
      mainFrame: boolean
    ) => {
      if (!this.canNavigate(tab, url, mainFrame)) {
        event.preventDefault();
        if (mainFrame) this.failNavigation(tab, 'Blocked media navigation', url);
      } else if (mainFrame) {
        tab.pendingUrl = url;
      }
    };
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('will-navigate', (event, url, _inPlace, main) =>
      guard(event, url, main ?? event.isMainFrame ?? true)
    );
    wc.on('will-redirect', (event, url, _inPlace, main) =>
      guard(event, url, main ?? event.isMainFrame ?? false)
    );
    wc.on('will-frame-navigate', (details) => {
      if (!details.isMainFrame && details.url === 'about:blank') return;
      guard(details, details.url, details.isMainFrame);
    });

    wc.setWindowOpenHandler(({ url }) => {
      const normalized = normalizeMediaStageUrl(url);
      if (
        this.activeTab !== tab ||
        !tab.view.getVisible() ||
        !this.canNavigate(tab, normalized, true)
      ) {
        if (this.isCurrent(tab)) this.recordBlockedNavigation(url);
        return { action: 'deny' };
      }
      const expectedEpoch = this.foregroundTargetEpoch;
      setImmediate(() => {
        if (
          this.activeTab === tab &&
          tab.view.getVisible() &&
          this.canNavigate(tab, normalized, true)
        ) {
          void this.safeLoadMediaURL(normalized, {
            allowGoogleAuth: isGoogleAuthFlowUrl(normalized),
            expectedEpoch,
          }).catch(() => undefined);
        }
      });
      return { action: 'deny' };
    });

    wc.on('did-start-loading', () => {
      if (!this.isCurrent(tab)) return;
      tab.summary.isLoading = true;
      this.emitSnapshot();
    });
    wc.on('did-stop-loading', () => {
      if (!this.isCurrent(tab) || wc.isDestroyed() || wc.isLoading()) return;
      tab.summary.isLoading = false;
      if (!tab.committedUrl) {
        this.failNavigation(tab, 'ERR_ABORTED');
        return;
      }
      tab.pendingUrl = null;
      this.emitSnapshot();
    });

    wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (isMainFrame === false || !this.isCurrent(tab)) return;
      const current = tab.pendingUrl ?? tab.committedUrl;
      if (url && url !== current && (tab.pendingUrl || url !== tab.summary.url)) return;
      if (code === -3) {
        // A YouTube theme refresh replaces the initial navigation in the
        // same native stack. Never stop/close it re-entrantly.
        setImmediate(() => {
          if (
            !tab.committedUrl &&
            tab.pendingUrl === current &&
            !wc.isDestroyed() &&
            !wc.isLoading()
          )
            this.failNavigation(tab, 'ERR_ABORTED');
        });
        return;
      }
      this.failNavigation(tab, (description || 'ERR_FAILED').slice(0, 140) + ' (' + code + ')');
    });

    const commit = (url: string, inPage: boolean) => {
      if (!this.isCurrent(tab) || (inPage && (!tab.committedUrl || tab.pendingUrl))) return;
      if (!this.canNavigate(tab, url, true)) {
        this.failNavigation(tab, 'Blocked media navigation', url);
        return;
      }
      if (!inPage && tab.pendingUrl && new URL(url).href !== new URL(tab.pendingUrl).href) {
        // A superseded redirect hop is not evidence of the latest commit.
        return;
      }
      if (tab.summary.itemId && videoIdentity(tab.summary.url) !== videoIdentity(url)) {
        // A player can advance to a different video via history.pushState.
        // Never save its time against the original feed item.
        if (this.activeTab === tab) this.foregroundTargetEpoch++;
        tab.summary.itemId = null;
        tab.summary.positionSec = tab.summary.durationSec = 0;
        tab.summary.resumedFromSec = null;
        clearTimeout(tab.resumeTimer);
        tab.savedPositionSec = null;
        tab.expectedDuration = 0;
        tab.summary.platform = mediaPlatform(url);
        tab.summary.title = tab.summary.platform;
      }
      if (!inPage) {
        clearTimeout(tab.commitTimer);
        tab.committedUrl = url;
        tab.pendingUrl = null;
      }
      tab.summary.url = url;
      this.emitSnapshot();
    };
    wc.on('did-navigate', (_event, url) => commit(url, false));
    wc.on('did-navigate-in-page', (_event, url, main) => {
      if (main !== false) commit(url, true);
    });
    wc.on('page-title-updated', (_event, title) => {
      if (this.isCurrent(tab) && !tab.summary.itemId && title) {
        tab.summary.title = title.slice(0, 512);
        this.emitSnapshot();
      }
    });
    const onReady = () => {
      if (!this.isCurrent(tab) || wc.isDestroyed()) return;
      if (!tab.committedUrl && wc.getURL() && wc.getURL() !== 'about:blank')
        commit(wc.getURL(), false);
      if (!tab.committedUrl) return;
      if (!tab.view.getVisible()) void this.capture(tab, true);
      void this.tryResume(tab);
    };
    wc.on('dom-ready', onReady);
    wc.on('did-finish-load', onReady);
    wc.on('media-started-playing', () => {
      if (!this.isCurrent(tab)) return;
      if (!tab.view.getVisible()) this.capture(tab, true);
      else {
        tab.summary.isPlaying = true;
        void this.tryResume(tab);
      }
      this.emitSnapshot();
    });
    wc.on('media-paused', () => {
      if (!this.isCurrent(tab)) return;
      tab.summary.isPlaying = false;
      this.emitSnapshot();
    });
    wc.on('destroyed', () => {
      if (this.isCurrent(tab)) void this.closeMediaTab(tab.summary.id);
    });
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

  private attachShortcutForwarding(wc: Electron.WebContents, isEmbeddedChildView: boolean): void {
    wc.on('before-input-event', (event, input) => {
      if (isEmbeddedChildView) {
        const view = this.activeTarget === 'pdf' ? this.pdfView : this.activeTab?.view;
        if (!view?.getVisible() || view.webContents !== wc) return;
      }
      if (
        this.htmlFullscreenTarget &&
        input.type === 'keyDown' &&
        input.key === 'Escape' &&
        !input.isComposing &&
        !input.control &&
        !input.meta &&
        !input.shift &&
        !input.alt
      ) {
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

  getNavigationEpoch(): number {
    return this.foregroundTargetEpoch;
  }

  private createTab(url: string, options: EmbeddedLoadOptions): PooledMediaTab {
    const view = new WebContentsView({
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
    view.setVisible(false);
    view.setBounds(hiddenBounds);
    view.webContents.setAudioMuted(true);
    const platform = options.platform ?? mediaPlatform(url);
    const tab: PooledMediaTab = {
      view,
      summary: {
        id: 'media-' + ++this.nextId,
        url,
        itemId: options.itemId ?? null,
        title: options.title || platform,
        platform,
        isLoading: true,
        isPlaying: false,
        positionSec: 0,
        durationSec: 0,
        resumedFromSec: null,
      },
      lastUsed: 0,
      progressPart: options.inlineVideo ? videoIdentity(url) : undefined,
      pendingUrl: url,
      committedUrl: null,
      restorePdf: false,
      savedPositionSec: null,
      expectedDuration: options.durationSec ?? 0,
      resumePending: false,
      sampleSeq: 0,
    };
    this.tabs.set(tab.summary.id, tab);
    this.mainWindow.contentView.addChildView(view);
    this.attachMediaNavigationGuards(tab);
    this.attachShortcutForwarding(view.webContents, true);
    this.attachFullscreen(view, 'media');
    view.webContents.on('focus', () => {
      if (tab === this.activeTab && view.getVisible()) {
        this.mediaFocused = true;
        this.pdfFocused = false;
        this.emitSnapshot();
      }
    });
    view.webContents.on('blur', () => {
      if (this.activeTab === tab && this.mediaFocused) {
        this.mediaFocused = false;
        this.emitSnapshot();
      }
    });
    if (options.itemId) this.loadProgress(tab, options.itemId);
    return tab;
  }

  private loadProgress(tab: PooledMediaTab, itemId: string) {
    tab.progressReady = this.readProgress(tab, itemId).finally(() => {
      if (tab.summary.itemId === itemId) tab.progressReady = undefined;
    });
  }

  private async readProgress(tab: PooledMediaTab, itemId: string) {
    try {
      const saved = await this.options.getMediaProgress?.(itemId, tab.progressPart);
      if (
        !saved ||
        !this.isCurrent(tab) ||
        tab.summary.itemId !== itemId ||
        !Number.isFinite(saved.positionSec) ||
        !Number.isFinite(saved.durationSec) ||
        saved.positionSec < 0 ||
        saved.durationSec <= 0
      )
        return;
      tab.expectedDuration = Math.max(tab.expectedDuration, saved.durationSec);
      tab.baseUpdatedAt = saved.updatedAt;
      tab.savedPositionSec = resumePosition(saved);
      tab.summary.positionSec = saved.positionSec;
      tab.summary.durationSec = saved.durationSec;
      this.emitSnapshot();
    } catch {
      // Playback remains available if the ledger is temporarily unavailable.
    }
  }

  private async tryResume(tab: PooledMediaTab) {
    await tab.progressReady;
    const position = tab.savedPositionSec;
    const itemId = tab.summary.itemId;
    if (!this.isCurrent(tab) || !itemId || tab.resumePending || !position) return;
    clearTimeout(tab.resumeTimer);
    tab.resumePending = true;
    const resumed = await resumePlayback(tab.view.webContents, position, tab.expectedDuration);
    tab.resumePending = false;
    if (!this.isCurrent(tab) || tab.summary.itemId !== itemId) return;
    if (resumed === 'retry') {
      // A pre-roll can outlive the metadata wait and finish without a new
      // DOM-ready event. Retry visible tabs only, and wake hidden ones on show.
      if (tab.view.getVisible()) {
        tab.resumeTimer = setTimeout(() => void this.tryResume(tab), 1000);
        tab.resumeTimer.unref();
      }
      return;
    }
    tab.savedPositionSec = null;
    if (resumed) {
      tab.sampleSeq++; // Discard any sample taken just before the seek.
      tab.summary.resumedFromSec = tab.summary.positionSec = position;
      this.emitSnapshot();
    }
  }

  private capture(tab: PooledMediaTab, pause: boolean) {
    if (pause) tab.summary.isPlaying = false;
    const seq = ++tab.sampleSeq;
    const itemId = tab.summary.itemId;
    const work = samplePlayback(tab.view.webContents, pause, tab.expectedDuration)
      .then((sample) => {
        if (!sample || seq !== tab.sampleSeq || itemId !== tab.summary.itemId) return;
        // Never publish or persist a pre-seek sample, even if a pre-roll
        // has already played past the normal five-second minimum.
        if (itemId && (tab.progressReady || tab.savedPositionSec !== null)) return;
        tab.expectedDuration = Math.max(tab.expectedDuration, sample.durationSec);
        Object.assign(tab.summary, sample);
        const progress = itemId
          ? {
              itemId,
              ...(tab.progressPart ? { partId: tab.progressPart } : {}),
              ...(tab.baseUpdatedAt ? { baseUpdatedAt: tab.baseUpdatedAt } : {}),
              positionSec: sample.positionSec,
              durationSec: sample.durationSec,
            }
          : undefined;
        if (!this.destroyed)
          this.onStateChanged({ ...this.getSnapshot(), playbackProgress: progress });
        if (progress && this.options.saveMediaProgress) {
          // Once sampled the view can close. Only shutdown needs to wait on SQLite.
          const write = Promise.resolve(this.options.saveMediaProgress(progress)).catch(
            () => undefined
          );
          this.pendingWrites.add(write);
          void write.finally(() => this.pendingWrites.delete(write));
        }
      })
      .catch(() => undefined);
    this.pendingWrites.add(work);
    void work.finally(() => this.pendingWrites.delete(work));
    return work;
  }

  private hideTab(tab: PooledMediaTab) {
    clearTimeout(tab.resumeTimer);
    clearInterval(tab.progressTimer);
    tab.progressTimer = undefined;
    if (!tab.view.webContents.isDestroyed()) {
      tab.view.webContents.setAudioMuted(true);
      tab.view.setVisible(false);
      tab.view.setBounds(hiddenBounds);
    }
    return this.capture(tab, true);
  }

  private retireTab(tab: PooledMediaTab) {
    this.tabs.delete(tab.summary.id);
    clearTimeout(tab.commitTimer);
    tab.pendingUrl = tab.committedUrl = null;
    const capture = this.hideTab(tab);
    if (!this.mainWindow.isDestroyed()) this.mainWindow.contentView.removeChildView(tab.view);
    return capture.finally(() => {
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    });
  }

  switchMediaTab(tabId: string): StageStateSnapshot {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.view.webContents.isDestroyed()) throw new Error('Unknown media tab');
    if (this.activeTab !== tab) {
      this.clearHtmlFullscreen();
      this.mediaFocused = false;
      tab.restorePdf = this.activeTarget === 'pdf' && !this.pdfPending;
    }
    this.navigationSeq++;
    this.foregroundTargetEpoch++;
    this.lastBlockedUrl = null;
    this.activeTarget = this.desiredGeometryTarget = 'media';
    this.activeTabId = tabId;
    this.stageMode = 'embed';
    this.pdfFocused = false;
    tab.lastUsed = ++this.useCounter;
    if (this.tabs.size > this.maxTabs) {
      const oldest = [...this.tabs.values()].sort((a, b) => a.lastUsed - b.lastUsed)[0];
      void this.retireTab(oldest);
    }
    this.recomputeAndApplyBounds();
    this.emitSnapshot();
    return { ...this.getSnapshot(), committed: true };
  }

  async closeMediaTab(tabId: string): Promise<StageStateSnapshot> {
    const tab = this.tabs.get(tabId);
    if (!tab) return this.getSnapshot();
    const active = this.activeTab === tab;
    if (active) this.clearHtmlFullscreen();
    const closed = this.retireTab(tab);
    if (active) {
      const next = this.mostRecentTab();
      if (next) this.switchMediaTab(next.summary.id);
      else this.closeEmbeddedStage();
    } else this.emitSnapshot();
    await closed;
    return this.getSnapshot();
  }

  async safeLoadMediaURL(
    rawUrl: string,
    options: EmbeddedLoadOptions & { timeoutMs?: number } = {}
  ): Promise<StageStateSnapshot> {
    if (
      this.destroyed ||
      (options.expectedEpoch !== undefined && this.foregroundTargetEpoch !== options.expectedEpoch)
    ) {
      return { ...this.getSnapshot(), committed: false };
    }
    const normalized = normalizeMediaStageUrl(rawUrl);
    if (!isAllowedMediaUrl(normalized, { allowGoogleAuth: options.allowGoogleAuth === true })) {
      this.recordBlockedNavigation(rawUrl);
      throw new Error(`Blocked media navigation outside allowlist: ${rawUrl.slice(0, 140)}`);
    }
    const tabs = [...this.tabs.values()];
    const warm =
      (options.itemId && tabs.find(({ summary }) =>
        summary.itemId === options.itemId && videoIdentity(summary.url) === videoIdentity(normalized)
      )) ||
      tabs.find(({ summary }) =>
        summary.url === normalized && (!options.itemId || !summary.itemId)
      );
    if (warm) {
      if (options.itemId && !warm.summary.itemId) {
        warm.summary.itemId = options.itemId;
        warm.progressPart = options.inlineVideo ? videoIdentity(normalized) : undefined;
        warm.expectedDuration = options.durationSec ?? 0;
        this.loadProgress(warm, options.itemId);
        if (warm.committedUrl) void this.tryResume(warm);
      }
      if (options.title) warm.summary.title = options.title;
      return this.switchMediaTab(warm.summary.id);
    }
    const tab = this.createTab(normalized, options);
    this.switchMediaTab(tab.summary.id);
    const seq = this.navigationSeq;
    // Session login callers can bound the initial handshake. A committed
    // document can continue loading resources indefinitely.
    if (options.timeoutMs && options.timeoutMs > 0) {
      tab.commitTimer = setTimeout(() => {
        if (!tab.committedUrl) this.failNavigation(tab, 'ERR_TIMED_OUT');
      }, options.timeoutMs);
      tab.commitTimer.unref();
    }
    try {
      const started = tab.view.webContents.loadURL(normalized);
      void started.catch((err) => {
        if (!this.isCurrent(tab) || tab.committedUrl || tab.pendingUrl !== normalized) return;
        if (isChromiumErrAborted(err)) {
          setImmediate(() => {
            if (!tab.committedUrl && tab.pendingUrl === normalized)
              this.failNavigation(tab, 'ERR_ABORTED');
          });
        } else this.failNavigation(tab, err instanceof Error ? err.message : 'ERR_FAILED');
      });
    } catch (err) {
      this.failNavigation(tab, err instanceof Error ? err.message : 'ERR_FAILED');
    }
    // Let same-turn failures and superseding navigations settle, without
    // waiting for network traffic, DOM readiness or did-finish-load.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (this.destroyed || this.navigationSeq !== seq)
      return { ...this.getSnapshot(), committed: false };
    if (tab.error) throw tab.error;
    return { ...this.getSnapshot(), committed: true };
  }

  async safeLoadPdfURL(rawUrl: string): Promise<StageStateSnapshot> {
    if (this.htmlFullscreenTarget) this.exitEmbeddedFullscreen();
    this.foregroundTargetEpoch += 1;
    const seq = ++this.navigationSeq;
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

    this.lastBlockedUrl = null;
    this.activeTabId = null;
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
      throw new Error(
        `Blocked background sync navigation outside allowlist: ${targetUrl.slice(0, 140)}`
      );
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
    bgView.webContents.setAudioMuted(true);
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
      this.activeTabId = null;
      this.activeTarget = null;
      this.desiredGeometryTarget = null;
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
    this.stageMode = 'reader';
    this.activeTabId = null;
    this.activeTarget = null;
    this.desiredGeometryTarget = null;
    this.mediaFocused = false;
    this.pdfFocused = false;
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

    const media = this.activeTab;
    for (const tab of this.tabs.values()) {
      const { view } = tab;
      if (view.webContents.isDestroyed()) continue;
      if (tab === media && targetMatchesDesired && dip.visible) {
        view.setBounds(dip.bounds);
        if (!view.getVisible()) {
          view.setVisible(true);
          view.webContents.setAudioMuted(false);
          if (tab.committedUrl && tab.savedPositionSec !== null) void this.tryResume(tab);
          tab.progressTimer = setInterval(() => this.capture(tab, false), 10_000);
          tab.progressTimer.unref();
        }
      } else if (view.getVisible()) {
        void this.hideTab(tab);
      }
    }
    if (!media?.view.getVisible()) this.mediaFocused = false;
    const pdfVisible =
      this.activeTarget === 'pdf' && !this.pdfPending && targetMatchesDesired && dip.visible;
    if (!pdfVisible) this.pdfFocused = false;
    this.pdfView.setBounds(pdfVisible ? dip.bounds : hiddenBounds);
    this.pdfView.setVisible(pdfVisible);
  }

  getSnapshot(): StageStateSnapshot {
    const tab = this.activeTab;
    const view = this.activeTarget === 'pdf' ? this.pdfView : tab?.view;
    const live = view && !view.webContents.isDestroyed() ? view : null;
    const rawUrl = tab?.summary.url ?? live?.webContents.getURL();
    const visible = live?.getVisible() ?? false;
    return {
      ownerEpoch: this.foregroundTargetEpoch,
      activeTabId: this.activeTabId,
      tabs: [...this.tabs.values()].map(({ summary }) => ({ ...summary })),
      activeTarget: this.activeTarget,
      htmlFullscreen: this.htmlFullscreenTarget !== null,
      currentUrl: rawUrl && rawUrl !== 'about:blank' ? rawUrl : null,
      isLoading: tab?.summary.isLoading ?? live?.webContents.isLoading() ?? false,
      lastBlockedUrl: this.lastBlockedUrl,
      visible,
      embeddedFocused: visible && (tab ? this.mediaFocused : this.pdfFocused),
    };
  }

  private emitSnapshot(): void {
    if (!this.destroyed) this.onStateChanged(this.getSnapshot());
  }

  private readonly onWindowClose = (event: Electron.Event) => {
    if (this.destroyed || (!this.tabs.size && !this.pendingWrites.size)) return;
    event.preventDefault();
    void this.destroy().finally(() => {
      if (!this.mainWindow.isDestroyed()) this.mainWindow.close();
    });
  };

  private async closePdfView() {
    if (!this.pdfView.webContents.isDestroyed()) {
      this.pdfView.setVisible(false);
      if (!this.mainWindow.isDestroyed()) this.mainWindow.contentView.removeChildView(this.pdfView);
      this.pdfView.webContents.close();
    }
    // Chromium can still be creating quota files during clearStorageData.
    // Keep the exit handler as a fallback if clearing or removal fails.
    await this.pdfSession.clearStorageData();
    if (this.ephemeralPdfSessionDir) {
      await fs.promises.rm(this.ephemeralPdfSessionDir, {
        recursive: true,
        force: true,
        maxRetries: 2,
      });
    }
    if (this.onProcessExitCleanup) process.off('exit', this.onProcessExitCleanup);
  }

  destroy(): Promise<void> {
    if (this.destroying) return this.destroying;
    this.clearHtmlFullscreen();
    this.destroyed = true;
    this.mainWindow.off('close', this.onWindowClose);
    this.mainWindow.off('resize', this.onDisplayMetricsChanged);
    this.mainWindow.off('enter-full-screen', this.onWindowEnterFullscreen);
    this.mainWindow.off('leave-full-screen', this.onWindowLeaveFullscreen);
    this.navigationSeq++;
    screen.off('display-metrics-changed', this.onDisplayMetricsChanged);
    const closing = [...this.tabs.values()].map((tab) => this.retireTab(tab));
    this.activeTabId = this.activeTarget = null;
    const cleanup = Promise.allSettled([
      ...closing,
      ...this.pendingWrites,
      this.closePdfView(),
    ]).then(() => Promise.allSettled(this.pendingWrites));
    let timer: NodeJS.Timeout;
    this.destroying = Promise.race([
      cleanup.then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
      }),
    ]).finally(() => clearTimeout(timer));
    return this.destroying;
  }
}
