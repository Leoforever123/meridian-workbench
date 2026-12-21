import {
  AlertTriangle,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronUp,
  Compass,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Headphones,
  Inbox,
  Layers,
  MessageSquare,
  Moon,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Star,
  Sun,
  Tv,
} from 'lucide-react';
import React from 'react';
import type {
  DshUiProgressPayload,
  StageStateSnapshotPayload,
  TelegramVaultStatusPayload,
} from '../shared/ipc-contract.js';
import type {
  AmbiguousPodcastCandidate,
  BridgeHealth,
  CopilotMessage,
  DiscoverySettings,
  DshStatusInfo,
  FeedItem,
  MessagePlatform,
  MessageRecord,
  PartitionId,
  SourceKind,
  SourceRecord,
  WorkbenchSettings,
} from '../shared/types.js';
import { CopilotPane } from './components/CopilotPane.js';
import { DiscoveryTuner } from './components/DiscoveryTuner.js';
import { MarkdownArticle } from './components/MarkdownArticle.js';
import { MessagingInboxStage } from './components/MessagingInbox.js';
import {
  CommandPaletteModal,
  type PaletteCommand,
  SettingsModal,
  SourcesImportModal,
} from './components/Overlays.js';
import { PodcastAudioBar } from './components/PodcastAudioBar.js';
import { shouldSuppressWorkbenchSingleKeyShortcut } from './design-tokens.js';
import { parseStrictPublicHttpsUrl } from '../shared/url-policy.js';
import {
  describeAiProvenance,
  formatClockSeconds,
  formatShortTimestamp,
  getMeridianApi,
} from './meridian-api.js';

const DEFAULT_WORKBENCH_SETTINGS: WorkbenchSettings = {
  theme: 'dark',
  dshProvider: 'deepseek-account',
  dshModel: 'deepseek-flash',
  imCloudAiConsent: false,
  whatsappSidecarEnabled: false,
  whatsappSidecarUrl: 'http://127.0.0.1:18440',
  telegramPublicChannels: ['telegram'],
};

const DEFAULT_DISCOVERY_SETTINGS: DiscoverySettings = {
  mode: 'topic_guided',
  topics: ['Operating Systems', 'eBPF', 'Distributed Consensus', 'LLM Inference'],
  depthSlider: 45,
  recencySlider: 30,
  noveltySlider: 25,
  runDshFilter: false,
};

const DEFAULT_BRIDGE_HEALTH: Record<MessagePlatform, BridgeHealth> = {
  wechat: {
    platform: 'wechat',
    bridgeType: 'dbus_passive',
    state: 'active',
    detail: '正在初始化 Linux D-Bus 会话监听…',
    capturedCount: 0,
    lastEventAt: null,
  },
  telegram: {
    platform: 'telegram',
    bridgeType: 'telegram_public_web',
    state: 'active',
    detail: '正在同步公开频道源…',
    capturedCount: 0,
    lastEventAt: null,
  },
  whatsapp: {
    platform: 'whatsapp',
    bridgeType: 'dbus_passive',
    state: 'active',
    detail: 'D-Bus 桌面通知被动监听就绪',
    capturedCount: 0,
    lastEventAt: null,
  },
};

const PARTITIONS: Array<{
  id: PartitionId;
  keyHint: string;
  label: string;
  sublabel: string;
  icon: React.FC<{ size?: number }>;
}> = [
  { id: 'all', keyHint: '1', label: '全部订阅流', sublabel: 'Unified Stream', icon: Layers },
  { id: 'video', keyHint: '2', label: '视频平台', sublabel: 'B站 · YouTube', icon: Tv },
  { id: 'podcast', keyHint: '3', label: '播客电台', sublabel: 'WSJ · RSS', icon: Headphones },
  { id: 'newsletter', keyHint: '4', label: '专栏与博客', sublabel: 'GFM · KaTeX', icon: BookOpen },
  { id: 'paper', keyHint: '5', label: '前沿论文', sublabel: 'OSDI · NSDI · arXiv', icon: FileText },
  { id: 'discovery', keyHint: '6', label: '自主推荐', sublabel: 'Simplex Tuner', icon: Compass },
  { id: 'messages', keyHint: '7', label: '通信桥接', sublabel: 'D-Bus · TG · WA', icon: MessageSquare },
];

// Canonical venue filter IDs matching exact SQLite `items.venue` values (`P1-21`, `FRONTEND_DESIGN.md` §5.4)
const PAPER_VENUE_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: '全部论文' },
  { id: 'OSDI', label: 'OSDI' },
  { id: 'NSDI', label: 'NSDI' },
  { id: 'arXiv Systems', label: 'arXiv Systems' },
  { id: 'arXiv AI', label: 'arXiv AI' },
];

type OverlayLayerId = 'copilot-drawer' | 'sources' | 'settings' | 'palette';

type SyncRetryTarget =
  | { kind: 'syncAll' }
  | { kind: 'syncSources'; groupKey: string; sourceIds: string[] }
  | { kind: 'importPayload'; groupKey: string; format: 'opml' | 'youtube_csv'; content: string }
  | { kind: 'sessionSync'; platform: 'bilibili' | 'youtube' | 'spotify' }
  | { kind: 'telegram' };

interface SyncDiagnosticGroup {
  key: string;
  messages: string[];
  retryTarget: SyncRetryTarget;
}

type StageSession =
  | { mode: 'reader' }
  | {
      mode: 'embed';
      target: 'media' | 'pdf';
      url: string;
      ownerItemId: string | null;
      ownerPartition: PartitionId;
      authProvider: 'bilibili' | 'youtube' | 'spotify' | null;
      authSessionId: number | null;
    };

function resolveEmbeddedPdfTargetUrl(item: FeedItem, pageNumber?: number): string | null {
  const fragment = pageNumber && pageNumber >= 1 ? `#page=${Math.floor(pageNumber)}` : '';
  if (item.localPdfPath) {
    const m = item.localPdfPath.match(/([a-f0-9]{64}\.pdf)$/i);
    if (m?.[1]) {
      return `meridian-pdf://local/${m[1].toLowerCase()}${fragment}`;
    }
  }
  if (item.pdfUrl && item.pdfUrl.startsWith('https://')) {
    return `${item.pdfUrl}${fragment}`;
  }
  return null;
}

function deriveLatestSourceSyncTimestamp(srcList: SourceRecord[]): string | null {
  return (
    srcList
      .map((s) => s.lastSyncedAt)
      .filter((x): x is string => Boolean(x))
      .sort()
      .pop() ?? null
  );
}

export const App: React.FC = () => {
  const api = getMeridianApi();

  const initialCompact = typeof window !== 'undefined' ? window.innerWidth < 1360 : false;

  const [booting, setBooting] = React.useState(true);
  const [bootError, setBootError] = React.useState<string | null>(null);
  const [activePartition, setActivePartition] = React.useState<PartitionId>('all');
  const activePartitionRef = React.useRef<PartitionId>('all');
  activePartitionRef.current = activePartition;

  const [unreadCounts, setUnreadCounts] = React.useState<Record<PartitionId, number>>({
    all: 0,
    video: 0,
    podcast: 0,
    newsletter: 0,
    paper: 0,
    discovery: 0,
    messages: 0,
  });

  const [settings, setSettings] = React.useState<WorkbenchSettings>(DEFAULT_WORKBENCH_SETTINGS);
  const [discoverySettings, setDiscoverySettings] =
    React.useState<DiscoverySettings>(DEFAULT_DISCOVERY_SETTINGS);
  const [dshStatus, setDshStatus] = React.useState<DshStatusInfo | null>(null);
  const [digestProgressByItem, setDigestProgressByItem] = React.useState<
    Record<string, DshUiProgressPayload>
  >({});
  const [copilotProgressByContext, setCopilotProgressByContext] = React.useState<
    Record<string, DshUiProgressPayload>
  >({});
  const activeSummarizingIdRef = React.useRef<string | null>(null);
  const activeCopilotReqKeyRef = React.useRef<string | null>(null);
  const [bridgeHealth, setBridgeHealth] =
    React.useState<Record<MessagePlatform, BridgeHealth>>(DEFAULT_BRIDGE_HEALTH);
  const [telegramVault, setTelegramVault] = React.useState<TelegramVaultStatusPayload>({
    configured: false,
    mode: 'none',
    keyringAvailable: false,
    backend: 'unknown',
    allowedChatId: null,
    botId: null,
  });

  // Sync freshness & per-operation generation-guarded diagnostic ledger (`P1-17`)
  const [lastSyncedAt, setLastSyncedAt] = React.useState<string | null>(null);
  const [syncDiagnosticGroups, setSyncDiagnosticGroups] = React.useState<SyncDiagnosticGroup[]>([]);
  const syncDiagnosticGroupsRef = React.useRef<SyncDiagnosticGroup[]>([]);
  syncDiagnosticGroupsRef.current = syncDiagnosticGroups;
  const [showIssuesDetail, setShowIssuesDetail] = React.useState(false);
  const diagnosticGroupGenRef = React.useRef<Record<string, number>>({});
  const inFlightDiagnosticOpsRef = React.useRef<Record<string, number>>({});

  const advanceDiagnosticGroupGen = React.useCallback((key: string): number => {
    const next = (diagnosticGroupGenRef.current[key] ?? 0) + 1;
    diagnosticGroupGenRef.current[key] = next;
    return next;
  }, []);

  const beginDiagnosticGroupOp = React.useCallback(
    (key: string): number => {
      inFlightDiagnosticOpsRef.current[key] =
        (inFlightDiagnosticOpsRef.current[key] ?? 0) + 1;
      return advanceDiagnosticGroupGen(key);
    },
    [advanceDiagnosticGroupGen]
  );

  const endDiagnosticGroupOp = React.useCallback((key: string): void => {
    const next = Math.max(0, (inFlightDiagnosticOpsRef.current[key] ?? 0) - 1);
    if (next === 0) {
      delete inFlightDiagnosticOpsRef.current[key];
    } else {
      inFlightDiagnosticOpsRef.current[key] = next;
    }
  }, []);

  const computeImportDiagnosticGroupKey = React.useCallback(
    (format: 'opml' | 'youtube_csv', content: string): string => {
      const normalized = `${format}:${content.trim()}`;
      let h1 = 0x811c9dc5;
      let h2 = 0x01000193;
      for (let i = 0; i < normalized.length; i += 1) {
        const c = normalized.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= c + i;
        h2 = Math.imul(h2, 0x85ebca6b);
      }
      return `import:${format}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
        .toString(16)
        .padStart(8, '0')}`;
    },
    []
  );

  const isDiagnosticGroupCurrent = React.useCallback(
    (key: string, expectedGen: number): boolean =>
      (diagnosticGroupGenRef.current[key] ?? 0) === expectedGen,
    []
  );

  const updateSyncDiagnosticGroup = React.useCallback(
    (
      key: string,
      messages: string[],
      retryTarget: SyncRetryTarget,
      expectedGen?: number
    ) => {
      if (expectedGen !== undefined) {
        if ((diagnosticGroupGenRef.current[key] ?? 0) !== expectedGen) {
          return;
        }
      } else {
        diagnosticGroupGenRef.current[key] = (diagnosticGroupGenRef.current[key] ?? 0) + 1;
      }
      const seenMessages = new Set<string>();
      const cleaned: string[] = [];
      for (const rawMsg of messages) {
        const trimmed = rawMsg.trim();
        if (trimmed.length > 0 && !seenMessages.has(trimmed)) {
          seenMessages.add(trimmed);
          cleaned.push(trimmed);
        }
      }
      setSyncDiagnosticGroups((prev) => {
        const rest = prev.filter((g) => g.key !== key);
        if (cleaned.length === 0) {
          if (rest.length === 0) {
            setShowIssuesDetail(false);
          }
          return rest;
        }
        // Preserve ALL unresolved retry targets and ALL diagnostic messages in storage without truncation (`P1-17`);
        // presentation limits apply exclusively in JSX rendering.
        return [{ key, messages: cleaned, retryTarget }, ...rest];
      });
    },
    []
  );

  const syncIssues = React.useMemo(
    () => syncDiagnosticGroups.flatMap((g) => g.messages),
    [syncDiagnosticGroups]
  );
  const [isOnline, setIsOnline] = React.useState(() =>
    typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
      ? navigator.onLine
      : true
  );

  React.useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Stream filters & loaded records
  const [searchQuery, setSearchQuery] = React.useState('');
  const [unreadOnly, setUnreadOnly] = React.useState(false);
  const [starredOnly, setStarredOnly] = React.useState(false);
  const [paperVenueFilter, setPaperVenueFilter] = React.useState('all');
  const [includeFilteredDiscovery, setIncludeFilteredDiscovery] = React.useState(false);
  const [messagePlatformFilter, setMessagePlatformFilter] = React.useState<
    MessagePlatform | 'all'
  >('all');

  const [items, setItems] = React.useState<FeedItem[]>([]);
  const [selectedItemId, setSelectedItemId] = React.useState<string | null>(null);
  const [allMessages, setAllMessages] = React.useState<MessageRecord[]>([]);
  const [selectedMessageId, setSelectedMessageId] = React.useState<string | null>(null);
  const [sources, setSources] = React.useState<SourceRecord[]>([]);
  const [ambiguousPodcasts, setAmbiguousPodcasts] = React.useState<AmbiguousPodcastCandidate[]>(
    []
  );
  const [isDigestCollapsed, setIsDigestCollapsed] = React.useState(false);

  // Authoritative Stage Session & Embedded WebContentsView state (`P1-04`, `P1-05`, `P1-06`, `P1-23`)
  const [stageSession, setStageSession] = React.useState<StageSession>({ mode: 'reader' });
  const stageSessionRef = React.useRef<StageSession>(stageSession);
  stageSessionRef.current = stageSession;
  const authSessionSeqRef = React.useRef(0);
  const [stageSnapshot, setStageSnapshot] = React.useState<StageStateSnapshotPayload>({
    activeTarget: null,
    currentUrl: null,
    isLoading: false,
    lastBlockedUrl: null,
    visible: false,
    embeddedFocused: false,
  });
  const stageSnapshotRef = React.useRef<StageStateSnapshotPayload>(stageSnapshot);
  stageSnapshotRef.current = stageSnapshot;
  const [embedSlotEl, setEmbedSlotEl] = React.useState<HTMLDivElement | null>(null);
  const streamCardRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());

  // Persistent bottom podcast player
  const [activePodcastEpisode, setActivePodcastEpisode] = React.useState<FeedItem | null>(null);
  const [podcastSeekRequest, setPodcastSeekRequest] = React.useState<{
    sec: number;
    nonce: number;
  } | null>(null);
  const [podcastPlayToggleNonce, setPodcastPlayToggleNonce] = React.useState(0);

  // Copilot & Ordered Overlay Stack (`P1-18`, `P1-24`, `P2-01`)
  const [isCompactViewport, setIsCompactViewport] = React.useState(initialCompact);
  const [isCopilotOpen, setIsCopilotOpen] = React.useState(!initialCompact);
  const [copilotContextMode, setCopilotContextMode] = React.useState<'item' | 'global'>('item');
  const [copilotThreadState, setCopilotThreadState] = React.useState<{
    contextKey: string;
    messages: CopilotMessage[];
  }>({ contextKey: '', messages: [] });
  const [askingCopilotSeqByContext, setAskingCopilotSeqByContext] = React.useState<
    Record<string, number>
  >({});

  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = React.useState(false);
  const [isSourcesModalOpen, setIsSourcesModalOpen] = React.useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = React.useState(false);
  const [overlayOrder, setOverlayOrder] = React.useState<OverlayLayerId[]>([]);

  // Monotonic generation counters preventing stale async overwrites (`P1-04`, `P1-18`, `P1-19`)
  const listLoadSeqRef = React.useRef(0);
  const discoveryReqSeqRef = React.useRef(0);
  const copilotThreadSeqRef = React.useRef(0);
  const copilotAskSeqRef = React.useRef(0);
  const copilotPurgeGenRef = React.useRef(0);
  const stageNavSeqRef = React.useRef(0);

  // Busy & Toast states (`P1-17` reference-counted concurrent sync busy tracking; `P1-18` item-scoped digest busy tracking)
  const [isSyncing, setIsSyncing] = React.useState(false);
  const activeSyncOpsCountRef = React.useRef(0);
  const beginSyncActivity = React.useCallback(() => {
    activeSyncOpsCountRef.current += 1;
    setIsSyncing(true);
  }, []);
  const endSyncActivity = React.useCallback(() => {
    activeSyncOpsCountRef.current = Math.max(0, activeSyncOpsCountRef.current - 1);
    setIsSyncing(activeSyncOpsCountRef.current > 0);
  }, []);
  const [summarizingItemIds, setSummarizingItemIds] = React.useState<Record<string, boolean>>({});
  const [fetchingPdfItemIds, setFetchingPdfItemIds] = React.useState<Record<string, boolean>>({});
  const [isRefreshingDiscovery, setIsRefreshingDiscovery] = React.useState(false);
  const [toastText, setToastText] = React.useState<string | null>(null);
  const toastTimerRef = React.useRef<number | null>(null);

  const showToast = React.useCallback((msg: string) => {
    setToastText(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastText(null);
    }, 4600);
  }, []);

  // Reconcile ordered `overlayOrder` whenever any overlay layer opens/closes (`P1-24`)
  const copilotIsDrawer = isCopilotOpen && isCompactViewport;
  React.useEffect(() => {
    const activeFlags: Array<[OverlayLayerId, boolean]> = [
      ['copilot-drawer', copilotIsDrawer],
      ['sources', isSourcesModalOpen],
      ['settings', isSettingsModalOpen],
      ['palette', isCommandPaletteOpen],
    ];
    setOverlayOrder((prev) => {
      const activeSet = new Set(activeFlags.filter(([, open]) => open).map(([id]) => id));
      const next = prev.filter((id) => activeSet.has(id));
      for (const [id, open] of activeFlags) {
        if (open && !next.includes(id)) {
          next.push(id);
        }
      }
      if (next.length === prev.length && next.every((v, i) => v === prev[i])) {
        return prev;
      }
      return next;
    });
  }, [copilotIsDrawer, isCommandPaletteOpen, isSettingsModalOpen, isSourcesModalOpen]);

  const occlusionCount = [
    copilotIsDrawer,
    isSourcesModalOpen,
    isSettingsModalOpen,
    isCommandPaletteOpen,
  ].filter(Boolean).length;
  React.useLayoutEffect(() => {
    api.setStageOcclusion?.(occlusionCount);
  }, [api, occlusionCount]);
  const topmostOverlay =
    overlayOrder.length > 0 ? overlayOrder[overlayOrder.length - 1]! : null;

  const getLayerZIndex = (id: OverlayLayerId): number => {
    const idx = overlayOrder.indexOf(id);
    return idx === -1 ? 50 : 50 + idx * 10;
  };

  const closeOverlayById = React.useCallback((id: OverlayLayerId) => {
    if (id === 'palette') setIsCommandPaletteOpen(false);
    else if (id === 'sources') setIsSourcesModalOpen(false);
    else if (id === 'settings') setIsSettingsModalOpen(false);
    else if (id === 'copilot-drawer') setIsCopilotOpen(false);
  }, []);

  React.useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', settings.theme);
    root.lang = settings.locale ?? 'zh-CN';
    const themeId = settings.customThemeId ?? (settings.theme === 'matcha' ? 'matcha' : null);
    if (!themeId || !api.listThemes) return;
    let cancelled = false;
    const applied: string[] = [];
    void api
      .listThemes()
      .then((themes) => {
        const theme = themes.find((t) => t.id === themeId);
        if (!theme || cancelled) return;
        for (const [name, value] of Object.entries(theme.tokens)) {
          root.style.setProperty(name, value);
          applied.push(name);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      for (const name of applied) root.style.removeProperty(name);
    };
  }, [api, settings.theme, settings.customThemeId, settings.locale]);

  // Track `< 1360px` drawer viewport breakpoint
  React.useEffect(() => {
    const onResize = () => {
      const compact = window.innerWidth < 1360;
      setIsCompactViewport((prev) => {
        if (!prev && compact) {
          setIsCopilotOpen(false);
        } else if (prev && !compact) {
          setIsCopilotOpen(true);
        }
        return compact;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const selectedItem = React.useMemo(
    () => items.find((it) => it.id === selectedItemId) ?? items[0] ?? null,
    [items, selectedItemId]
  );
  // Hydrate only the open card. A list refresh or new selection cancels a stale detail response.
  React.useEffect(() => {
    if (!selectedItem || selectedItem.revision === undefined || selectedItem.detailLoaded) return;
    let cancelled = false;
    void api
      .getItem(selectedItem.id)
      .then((detail) => {
        if (!detail || cancelled) return;
        setItems((prev) => prev.map((card) =>
          card === selectedItem
            ? { ...card, contentMd: detail.contentMd, transcript: detail.transcript, detailLoaded: true }
            : card
        ));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, selectedItem]);
  const selectedItemIdLiveRef = React.useRef<string | null>(null);
  selectedItemIdLiveRef.current = selectedItem?.id ?? null;

  React.useEffect(() => {
    setIsDigestCollapsed(false);
  }, [selectedItem?.id]);

  // Platform-filtered visible messages (`P1-27`)
  const visibleMessages = React.useMemo(
    () =>
      messagePlatformFilter === 'all'
        ? allMessages
        : allMessages.filter((m) => m.platform === messagePlatformFilter),
    [allMessages, messagePlatformFilter]
  );

  const selectedMessage = React.useMemo(
    () => visibleMessages.find((m) => m.id === selectedMessageId) ?? visibleMessages[0] ?? null,
    [selectedMessageId, visibleMessages]
  );

  // Synchronously advance `stageNavSeqRef` BEFORE `useLayoutEffect(pushStageGeometry)` whenever
  // the effective reader partition, active filter state (`messagePlatformFilter`, `unreadOnly`, `starredOnly`,
  // `paperVenueFilter`, `includeFilteredDiscovery`), or effective selected entity changes (`P1-04`).
  const effectiveReaderEntityKey =
    activePartition === 'messages'
      ? `messages:${messagePlatformFilter}:${selectedMessage?.id ?? ''}`
      : `${activePartition}:${unreadOnly}:${starredOnly}:${
          activePartition === 'paper' ? paperVenueFilter : ''
        }:${activePartition === 'discovery' ? includeFilteredDiscovery : ''}:${
          selectedItem?.id ?? ''
        }`;
  const prevEffectiveReaderEntityKeyRef = React.useRef<string>(effectiveReaderEntityKey);
  if (prevEffectiveReaderEntityKeyRef.current !== effectiveReaderEntityKey) {
    prevEffectiveReaderEntityKeyRef.current = effectiveReaderEntityKey;
    stageNavSeqRef.current += 1;
  }

  // Current pinned Copilot context identity (`P1-18`)
  const effectiveCopilotItem = activePartition === 'messages' ? null : selectedItem;
  const activeCopilotContextKind: 'item' | 'global' =
    copilotContextMode === 'item' && effectiveCopilotItem ? 'item' : 'global';
  const activeCopilotContextId =
    activeCopilotContextKind === 'item' && effectiveCopilotItem ? effectiveCopilotItem.id : 'global';
  const activeCopilotKey = `${activeCopilotContextKind}:${activeCopilotContextId}`;
  const activeCopilotKeyRef = React.useRef(activeCopilotKey);
  activeCopilotKeyRef.current = activeCopilotKey;
  const displayedCopilotThread = React.useMemo(
    () =>
      copilotThreadState.contextKey === activeCopilotKey ? copilotThreadState.messages : [],
    [activeCopilotKey, copilotThreadState]
  );

  // Live filter snapshot read at execution time so older async callbacks NEVER query with stale filter closures (`P1-18`)
  const liveFiltersRef = React.useRef({
    activePartition,
    paperVenueFilter,
    unreadOnly,
    starredOnly,
    includeFilteredDiscovery,
    searchQuery,
  });
  liveFiltersRef.current = {
    activePartition,
    paperVenueFilter,
    unreadOnly,
    starredOnly,
    includeFilteredDiscovery,
    searchQuery,
  };

  const reloadItems = React.useCallback(async () => {
    const seq = ++listLoadSeqRef.current;
    const snap = liveFiltersRef.current;
    const requestedPartition = snap.activePartition;
    const querySignature = JSON.stringify(snap);
    try {
      if (requestedPartition === 'messages') {
        const list = await api.listMessages();
        if (seq !== listLoadSeqRef.current || activePartitionRef.current !== 'messages') {
          return;
        }
        setAllMessages(list);
        setSelectedMessageId((prev) =>
          prev && list.some((m) => m.id === prev) ? prev : (list[0]?.id ?? null)
        );
        return;
      }

      // Enforce 256-char IPC query limit cleanly (`P1-32`)
      const boundedSearch = snap.searchQuery.trim().slice(0, 256) || undefined;
      const list = await api.listItems({
        partition: requestedPartition,
        venue:
          requestedPartition === 'paper' && snap.paperVenueFilter !== 'all'
            ? snap.paperVenueFilter
            : undefined,
        unreadOnly: snap.unreadOnly,
        starredOnly: snap.starredOnly,
        includeFilteredDiscovery:
          requestedPartition === 'discovery' ? snap.includeFilteredDiscovery : false,
        searchQuery: boundedSearch,
        limit: 120,
      });
      if (
        seq !== listLoadSeqRef.current ||
        activePartitionRef.current !== requestedPartition ||
        JSON.stringify(liveFiltersRef.current) !== querySignature
      ) {
        return;
      }
      setItems(list);
      setSelectedItemId((prev) =>
        prev && list.some((it) => it.id === prev) ? prev : (list[0]?.id ?? null)
      );
    } catch (err) {
      if (seq === listLoadSeqRef.current) {
        showToast(`加载列表失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }, [api, showToast]);

  const runBootstrap = React.useCallback(
    async (forceSync = false) => {
      setBooting(true);
      setBootError(null);
      try {
        const boot = await api.bootstrap(forceSync);
        setUnreadCounts(boot.unreadCounts);
        setSettings(boot.settings);
        setDiscoverySettings(boot.discoverySettings);
        setBridgeHealth(boot.bridgeHealth);
        setTelegramVault(boot.telegramVault);
        setDshStatus(boot.dshStatus);
        const srcList = await api.listSources(false);
        setSources(srcList);
        setLastSyncedAt(deriveLatestSourceSyncTimestamp(srcList));
        updateSyncDiagnosticGroup('syncAll', boot.seedReport.errors, { kind: 'syncAll' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBootError(msg);
        showToast(`初始化账本失败: ${msg}`);
      } finally {
        setBooting(false);
      }
    },
    [api, showToast, updateSyncDiagnosticGroup]
  );

  // Initial bootstrap + live IPC event subscriptions (`P1-18` scoped progress routing)
  React.useEffect(() => {
    void runBootstrap(false);

    const unsubDsh = api.onDshStatus?.(setDshStatus);
    const unsubFeeds = api.onSyncProgress?.((event) => {
      if (event.platform !== 'feeds' || event.phase !== 'completed') return;
      if (event.unreadCounts) setUnreadCounts(event.unreadCounts);
      if (event.report) updateSyncDiagnosticGroup('syncAll', event.report.errors, { kind: 'syncAll' });
      void reloadItems();
      void api
        .listSources(false)
        .then((list) => {
          setSources(list);
          setLastSyncedAt(deriveLatestSourceSyncTimestamp(list));
        })
        .catch(() => undefined);
    });
    const unsubProgress = api.onDshProgress((p) => {
      if (p.scope === 'digest' && p.targetId) {
        const itemId = p.targetId;
        setDigestProgressByItem((prev) => ({ ...prev, [itemId]: p }));
        return;
      }
      if (p.scope === 'copilot' && p.targetId) {
        const ctxKey = p.targetId;
        setCopilotProgressByContext((prev) => ({ ...prev, [ctxKey]: p }));
        return;
      }
      if (p.scope === 'discovery' || p.scope === 'message') {
        return;
      }
      // Scoped fallback when an older mock omits `scope`/`targetId`: bind strictly to the active operation's pinned target
      if (activeSummarizingIdRef.current) {
        const itemId = activeSummarizingIdRef.current;
        setDigestProgressByItem((prev) => ({ ...prev, [itemId]: p }));
      } else if (activeCopilotReqKeyRef.current) {
        const ctxKey = activeCopilotReqKeyRef.current;
        setCopilotProgressByContext((prev) => ({ ...prev, [ctxKey]: p }));
      }
    });
    const unsubHealth = api.onBridgeHealth((h) => setBridgeHealth(h));
    const unsubIncoming = api.onIncomingMessage((payload) => {
      if (payload.unreadCounts) {
        setUnreadCounts(payload.unreadCounts);
      }
      setAllMessages((prev) => {
        const filtered = prev.filter((m) => m.id !== payload.record.id);
        return [payload.record, ...filtered];
      });
      setSelectedMessageId((prev) => prev ?? payload.record.id);
    });
    const unsubStage = api.onStageState((s) => {
      stageSnapshotRef.current = s;
      setStageSnapshot(s);
    });

    return () => {
      unsubDsh?.();
      unsubFeeds?.();
      unsubProgress();
      unsubHealth();
      unsubIncoming();
      unsubStage();
    };
  }, [api, runBootstrap]);

  React.useEffect(() => {
    if (!booting && !bootError) {
      void reloadItems();
    }
  }, [
    activePartition,
    bootError,
    booting,
    includeFilteredDiscovery,
    paperVenueFilter,
    reloadItems,
    searchQuery,
    starredOnly,
    unreadOnly,
  ]);

  // Auto-load discovery candidates when visiting Discovery tab if empty (`P1-18` generation-guarded)
  const autoDiscoveryTriggeredRef = React.useRef(false);
  React.useEffect(() => {
    if (
      !booting &&
      !bootError &&
      activePartition === 'discovery' &&
      items.length === 0 &&
      !autoDiscoveryTriggeredRef.current &&
      !isRefreshingDiscovery
    ) {
      autoDiscoveryTriggeredRef.current = true;
      const reqSeq = ++discoveryReqSeqRef.current;
      setIsRefreshingDiscovery(true);
      void api
        .refreshDiscovery({ includeFilteredDiscovery })
        .then((res) => {
          setUnreadCounts(res.unreadCounts);
          setDiscoverySettings(res.settings);
          if (
            reqSeq === discoveryReqSeqRef.current &&
            activePartitionRef.current === 'discovery'
          ) {
            setItems(res.items);
            setSelectedItemId(res.items[0]?.id ?? null);
          }
        })
        .catch((err) => {
          if (reqSeq === discoveryReqSeqRef.current) {
            showToast(`推荐加载异常: ${err instanceof Error ? err.message : String(err)}`);
          }
        })
        .finally(() => {
          if (reqSeq === discoveryReqSeqRef.current) {
            setIsRefreshingDiscovery(false);
          }
        });
    }
  }, [
    activePartition,
    api,
    bootError,
    booting,
    includeFilteredDiscovery,
    isRefreshingDiscovery,
    items.length,
    showToast,
  ]);

  // Load Copilot conversation thread for pinned item or global workbench (`P1-18` generation-guarded)
  React.useEffect(() => {
    const seq = ++copilotThreadSeqRef.current;
    const expectedKey = `${activeCopilotContextKind}:${activeCopilotContextId}`;
    const expectedPurgeGen = copilotPurgeGenRef.current;
    void api
      .getCopilotThread(activeCopilotContextKind, activeCopilotContextId)
      .then((msgs) => {
        if (
          seq === copilotThreadSeqRef.current &&
          expectedPurgeGen === copilotPurgeGenRef.current &&
          activeCopilotKeyRef.current === expectedKey
        ) {
          setCopilotThreadState({ contextKey: expectedKey, messages: msgs });
        }
      })
      .catch(() => {
        if (seq === copilotThreadSeqRef.current && activeCopilotKeyRef.current === expectedKey) {
          setCopilotThreadState({ contextKey: expectedKey, messages: [] });
        }
      });
  }, [activeCopilotContextId, activeCopilotContextKind, api]);

  // Atomically close embedded stage whenever partition or owning item changes (`P1-04`, `P1-05`)
  React.useEffect(() => {
    if (stageSession.mode !== 'embed') {
      return;
    }
    const partitionMismatch = activePartition !== stageSession.ownerPartition;
    const itemMismatch =
      stageSession.ownerItemId !== null && selectedItem?.id !== stageSession.ownerItemId;
    if (partitionMismatch || itemMismatch || activePartition === 'messages') {
      stageNavSeqRef.current += 1;
      setStageSession({ mode: 'reader' });
      void api.closeEmbeddedStage().then((snap) => setStageSnapshot(snap)).catch(() => undefined);
    }
  }, [activePartition, api, selectedItem?.id, stageSession]);

  // Sync `#stage-embed-slot` CSS coordinates -> Main DIP bounds + occlusion lock + navigationSeq (`P1-04`, `P1-05`, `P1-23`)
  const pushStageGeometry = React.useCallback(() => {
    const currentNavSeq = stageNavSeqRef.current;
    if (stageSession.mode !== 'embed' || activePartition === 'messages') {
      void api
        .syncStageGeometry({
          rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
          stageMode: 'reader',
          activeTarget: null,
          occlusionCount,
          navigationSeq: currentNavSeq,
        })
        .then((snap) => {
          stageSnapshotRef.current = snap;
          setStageSnapshot(snap);
        })
        .catch(() => undefined);
      return;
    }
    if (!embedSlotEl) {
      // Transient mount frame before callback ref `setEmbedSlotEl` commits: stay in `embed` mode with hidden rect so in-flight `loadEmbeddedStage` is NOT cancelled!
      void api
        .syncStageGeometry({
          rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
          stageMode: 'embed',
          activeTarget: stageSession.target,
          occlusionCount,
          navigationSeq: currentNavSeq,
        })
        .then((snap) => {
          stageSnapshotRef.current = snap;
          setStageSnapshot(snap);
        })
        .catch(() => undefined);
      return;
    }
    const r = embedSlotEl.getBoundingClientRect();
    void api
      .syncStageGeometry({
        rect: {
          x: r.left,
          y: r.top,
          width: r.width,
          height: r.height,
          visible: r.width >= 16 && r.height >= 16,
        },
        stageMode: 'embed',
        activeTarget: stageSession.target,
        occlusionCount,
        navigationSeq: currentNavSeq,
      })
      .then((snap) => {
        stageSnapshotRef.current = snap;
        setStageSnapshot(snap);
      })
      .catch(() => undefined);
  }, [
    activePartition,
    api,
    effectiveReaderEntityKey,
    embedSlotEl,
    occlusionCount,
    selectedItemId,
    selectedMessageId,
    stageSession,
  ]);

  React.useLayoutEffect(() => {
    pushStageGeometry();
    if (!embedSlotEl) {
      return;
    }
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => pushStageGeometry())
        : null;
    ro?.observe(embedSlotEl);
    window.addEventListener('resize', pushStageGeometry);
    window.addEventListener('scroll', pushStageGeometry, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', pushStageGeometry);
      window.removeEventListener('scroll', pushStageGeometry, true);
    };
  }, [embedSlotEl, isCopilotOpen, pushStageGeometry]);

  // Global shortcut events forwarded from embedded `WebContentsView`
  React.useEffect(() => {
    return api.onGlobalShortcut((action) => {
      if (action === 'toggle-command-palette') {
        setIsCommandPaletteOpen((v) => !v);
      } else if (action === 'toggle-copilot') {
        setIsCopilotOpen((v) => !v);
      } else if (action === 'escape-embedded-focus') {
        stageNavSeqRef.current += 1;
        setStageSession({ mode: 'reader' });
        void api.closeEmbeddedStage().then((snap) => setStageSnapshot(snap));
        if (selectedItem) {
          streamCardRefs.current.get(selectedItem.id)?.focus();
        }
        showToast('已从内嵌视图返回工作台阅读流');
      }
    });
  }, [api, selectedItem, showToast]);

  // Actions
  const handleSelectFeedItem = React.useCallback(
    async (item: FeedItem) => {
      // Unconditionally invalidate any pending async stage preparation (including reader-mode PDF extraction `P1-04`)
      const nextNavSeq = ++stageNavSeqRef.current;
      selectedItemIdLiveRef.current = item.id;
      setSelectedItemId(item.id);
      if (stageSessionRef.current.mode === 'embed') {
        setStageSession({ mode: 'reader' });
        void api.closeEmbeddedStage().then((snap) => {
          stageSnapshotRef.current = snap;
          setStageSnapshot(snap);
        });
      } else {
        // Propagate reader-to-reader item click immediately across IPC even when re-selecting the same item (`P1-04`)
        void api
          .syncStageGeometry({
            rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
            stageMode: 'reader',
            activeTarget: null,
            occlusionCount,
            navigationSeq: nextNavSeq,
          })
          .then((snap) => {
            stageSnapshotRef.current = snap;
            setStageSnapshot(snap);
          })
          .catch(() => undefined);
      }
      if (!item.isRead) {
        try {
          const res = await api.markItemRead(item.id, true);
          setUnreadCounts(res.unreadCounts);
          if (res.item) {
            setItems((prev) => prev.map((x) => (x.id === item.id ? res.item! : x)));
          }
        } catch {
          // ignore transient read-state error
        }
      }
    },
      [api, occlusionCount]
    );

  const handleSelectMessage = React.useCallback(
    async (msg: MessageRecord) => {
      const nextNavSeq = ++stageNavSeqRef.current;
      setSelectedMessageId(msg.id);
      void api
        .syncStageGeometry({
          rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
          stageMode: 'reader',
          activeTarget: null,
          occlusionCount,
          navigationSeq: nextNavSeq,
        })
        .catch(() => undefined);
      if (msg.isUnread) {
        try {
          const res = await api.markMessageRead(msg.id);
          setUnreadCounts(res.unreadCounts);
          if (res.message) {
            setAllMessages((prev) => prev.map((x) => (x.id === msg.id ? res.message! : x)));
          }
        } catch {
          // ignore
        }
      }
    },
    [api, occlusionCount]
  );

  const handleToggleStar = React.useCallback(
    async (item: FeedItem) => {
      const res = await api.toggleItemStar(item.id);
      if (res.item) {
        setItems((prev) => prev.map((x) => (x.id === item.id ? res.item! : x)));
      }
    },
    [api]
  );

  const handleRunItemDigest = React.useCallback(
    async (item: FeedItem): Promise<boolean> => {
      const targetId = item.id;
      if (summarizingItemIds[targetId]) return false;
      activeSummarizingIdRef.current = targetId;
      setSummarizingItemIds((prev) => ({ ...prev, [targetId]: true }));
      if (selectedItem?.id === targetId) {
        setIsDigestCollapsed(false);
      }
      setDigestProgressByItem((prev) => ({
        ...prev,
        [targetId]: {
          phase: 'starting',
          snippet: '启动零工具沙箱分析…',
          scope: 'digest',
          targetId,
        },
      }));
      try {
        const res = await api.summarizeItem(targetId);
        if (res.item) {
          setItems((prev) => prev.map((x) => (x.id === targetId ? res.item! : x)));
        }
        if (res.fallbackReason) {
          showToast(`已使用本地确定性抽取生成摘要 (${res.fallbackReason})`);
        } else {
          showToast('DSH 结构化摘要生成完成');
        }
        return true;
      } catch (err) {
        showToast(`摘要生成失败: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      } finally {
        if (activeSummarizingIdRef.current === targetId) {
          activeSummarizingIdRef.current = null;
        }
        setSummarizingItemIds((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
        setDigestProgressByItem((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      }
    },
    [api, selectedItem?.id, showToast, summarizingItemIds]
  );

  const handleFetchAndExtractPdf = React.useCallback(
    async (item: FeedItem) => {
      const targetId = item.id;
      if (fetchingPdfItemIds[targetId]) return null;
      setFetchingPdfItemIds((prev) => ({ ...prev, [targetId]: true }));
      showToast('正在下载论文 PDF 并执行 pdftotext 页级结构化提取…');
      try {
        const res = await api.fetchAndExtractPaperPdf(targetId);
        if (res.item) {
          setItems((prev) => prev.map((x) => (x.id === targetId ? res.item! : x)));
        }
        if (res.item?.fulltextStatus === 'pdf_extracted' && res.item.pagesCount > 0) {
          showToast(
            `已缓存并提取全文 PDF（共 ${res.item.pagesCount} 页），可生成 [p. N] 页级核验拆解或无痕阅读`
          );
        } else {
          showToast(
            'PDF 已缓存供无痕原版阅读，但未检出可提取文本层（可能为扫描版/纯图 PDF），摘要将保持为公开摘要基准'
          );
        }
        return res;
      } catch (err) {
        showToast(`PDF 提取提示: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      } finally {
        setFetchingPdfItemIds((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      }
    },
    [api, fetchingPdfItemIds, showToast]
  );

  // Combined 1-click "Fetch PDF & Run Full-Paper Digest" (`docs/ARCHITECTURE.md` §5.2, `P2-03`)
  const handleFetchPdfAndRunDigest = React.useCallback(
    async (item: FeedItem) => {
      const fetched = await handleFetchAndExtractPdf(item);
      if (fetched?.item) {
        const digestSucceeded = await handleRunItemDigest(fetched.item);
        if (
          digestSucceeded &&
          (fetched.item.fulltextStatus !== 'pdf_extracted' || fetched.item.pagesCount === 0)
        ) {
          showToast(
            'PDF 已缓存但未检出可提取文本层（可能为扫描版/纯图 PDF），已基于公开摘要元数据生成提炼'
          );
        }
      }
    },
    [handleFetchAndExtractPdf, handleRunItemDigest, showToast]
  );

  const handleOpenEmbeddedStage = React.useCallback(
    async (item: FeedItem, pdfPage?: number) => {
      const navSeq = ++stageNavSeqRef.current;
      const expectedPartition = activePartitionRef.current;
      try {
        if (item.partition === 'paper') {
          let targetPdfUrl = resolveEmbeddedPdfTargetUrl(item, pdfPage);
          if (!targetPdfUrl || (!item.localPdfPath && item.pdfUrl)) {
            const fetched = await handleFetchAndExtractPdf(item);
            if (
              navSeq !== stageNavSeqRef.current ||
              activePartitionRef.current !== expectedPartition ||
              selectedItemIdLiveRef.current !== item.id
            ) {
              return;
            }
            if (fetched) {
              const frag = pdfPage && pdfPage >= 1 ? `#page=${Math.floor(pdfPage)}` : '';
              targetPdfUrl = `${fetched.meridianPdfUrl}${frag}`;
            }
          }
          if (
            navSeq !== stageNavSeqRef.current ||
            activePartitionRef.current !== expectedPartition ||
            selectedItemIdLiveRef.current !== item.id
          ) {
            return;
          }
          if (!targetPdfUrl) {
            showToast('该论文暂无可用直链 PDF，将在外部浏览器打开会议详情页');
            await api.openExternalSafe(item.url);
            return;
          }
          setStageSession({
            mode: 'embed',
            target: 'pdf',
            url: targetPdfUrl,
            ownerItemId: item.id,
            ownerPartition: expectedPartition,
            authProvider: null,
            authSessionId: null,
          });
          const snap = await api.loadEmbeddedStage('pdf', targetPdfUrl);
          if (navSeq !== stageNavSeqRef.current) {
            return;
          }
          stageSnapshotRef.current = snap;
          setStageSnapshot(snap);
          return;
        }

        if (item.partition === 'video') {
          if (
            activePartitionRef.current !== expectedPartition ||
            selectedItemIdLiveRef.current !== item.id
          ) {
            return;
          }
          setStageSession({
            mode: 'embed',
            target: 'media',
            url: item.url,
            ownerItemId: item.id,
            ownerPartition: expectedPartition,
            authProvider: null,
            authSessionId: null,
          });
          const snap = await api.loadEmbeddedStage('media', item.url);
          if (navSeq !== stageNavSeqRef.current) {
            return;
          }
          stageSnapshotRef.current = snap;
          setStageSnapshot(snap);
          return;
        }

        await api.openExternalSafe(item.url);
      } catch (err) {
        if (navSeq !== stageNavSeqRef.current) {
          return;
        }
        setStageSession({ mode: 'reader' });
        showToast(`内嵌视图安全拦截: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, handleFetchAndExtractPdf, showToast]
  );

  const handleCloseEmbeddedStage = React.useCallback(() => {
    stageNavSeqRef.current += 1;
    setStageSession({ mode: 'reader' });
    void api.closeEmbeddedStage().then((snap) => setStageSnapshot(snap)).catch(() => undefined);
  }, [api]);

  const handleToggleStageMode = React.useCallback(() => {
    if (stageSession.mode === 'embed') {
      handleCloseEmbeddedStage();
      return;
    }
    if (!selectedItem) return;
    if (selectedItem.partition === 'video' || selectedItem.partition === 'paper') {
      void handleOpenEmbeddedStage(selectedItem);
    } else {
      void api.openExternalSafe(selectedItem.url);
    }
  }, [api, handleCloseEmbeddedStage, handleOpenEmbeddedStage, selectedItem, stageSession.mode]);

  const handleSyncAllSources = React.useCallback(
    async (options?: { allowConcurrentBatch?: boolean }) => {
      if (!options?.allowConcurrentBatch && activeSyncOpsCountRef.current > 0) return;
      // Snapshot ONLY settled (`inFlight === 0`) admitted `syncSources` groups that ALREADY existed before
      // `syncAllSources()` started, so concurrent or newer imports/retries are NEVER erased (`P1-17`).
      const preSyncSettledGroups = new Map<string, number>();
      for (const g of syncDiagnosticGroupsRef.current) {
        const isSourceGroup =
          g.key === 'import' || g.key.startsWith('import:') || g.key.startsWith('addSource:');
        if (
          isSourceGroup &&
          g.retryTarget.kind === 'syncSources' &&
          (inFlightDiagnosticOpsRef.current[g.key] ?? 0) === 0
        ) {
          preSyncSettledGroups.set(g.key, diagnosticGroupGenRef.current[g.key] ?? 0);
        }
      }
      const opGen = beginDiagnosticGroupOp('syncAll');
      beginSyncActivity();
      showToast('正在同步订阅源与学术会议流…');
      try {
        const res = await api.syncAllSources();
        if (!isDiagnosticGroupCurrent('syncAll', opGen)) {
          return;
        }
        setUnreadCounts(res.unreadCounts);
        const clearableKeys = new Set<string>();
        for (const [key, genAtStart] of preSyncSettledGroups.entries()) {
          if (
            (diagnosticGroupGenRef.current[key] ?? 0) === genAtStart &&
            (inFlightDiagnosticOpsRef.current[key] ?? 0) === 0
          ) {
            clearableKeys.add(key);
            advanceDiagnosticGroupGen(key);
          }
        }
        if (clearableKeys.size > 0) {
          setSyncDiagnosticGroups((prev) => prev.filter((g) => !clearableKeys.has(g.key)));
        }
        updateSyncDiagnosticGroup('syncAll', res.report.errors, { kind: 'syncAll' }, opGen);
        try {
          const srcList = await api.listSources(false);
          if (!isDiagnosticGroupCurrent('syncAll', opGen)) {
            return;
          }
          setSources(srcList);
          setLastSyncedAt(deriveLatestSourceSyncTimestamp(srcList));
          await reloadItems();
        } catch {
          // Keep committed `syncAll` diagnostic state intact
        }
        if (!isDiagnosticGroupCurrent('syncAll', opGen)) {
          return;
        }
        const errNote =
          res.report.errors.length > 0
            ? `（${res.report.errors.length} 个源返回异常，可点击状态栏查看）`
            : '';
        showToast(
          `同步完成：成功刷新 ${res.report.syncedSources} 个订阅源，更新 ${res.report.upsertedItems} 条内容 (账本共 ${res.report.totalItems} 条)${errNote}`
        );
      } catch (err) {
        if (!isDiagnosticGroupCurrent('syncAll', opGen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateSyncDiagnosticGroup('syncAll', [msg], { kind: 'syncAll' }, opGen);
        showToast(`同步失败: ${msg}`);
      } finally {
        endDiagnosticGroupOp('syncAll');
        endSyncActivity();
      }
    },
    [
      advanceDiagnosticGroupGen,
      api,
      beginDiagnosticGroupOp,
      beginSyncActivity,
      endDiagnosticGroupOp,
      endSyncActivity,
      isDiagnosticGroupCurrent,
      reloadItems,
      showToast,
      updateSyncDiagnosticGroup,
    ]
  );

  const handleSyncTelegram = React.useCallback(async () => {
    const opGen = beginDiagnosticGroupOp('telegram');
    beginSyncActivity();
    try {
      const res = await api.syncTelegramNow();
      if (!isDiagnosticGroupCurrent('telegram', opGen)) {
        return;
      }
      updateSyncDiagnosticGroup('telegram', res.errors, { kind: 'telegram' }, opGen);
      try {
        await reloadItems();
      } catch {
        // Keep committed Telegram diagnostic state intact
      }
      if (!isDiagnosticGroupCurrent('telegram', opGen)) {
        return;
      }
      const errSuffix = res.errors.length > 0 ? `（提示: ${res.errors[0]}）` : '';
      showToast(
        `Telegram 同步完成：检查 ${res.syncedChannels} 个公开频道，新增 ${res.ingestedMessages} 条消息${errSuffix}`
      );
    } catch (err) {
      if (!isDiagnosticGroupCurrent('telegram', opGen)) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      updateSyncDiagnosticGroup('telegram', [msg], { kind: 'telegram' }, opGen);
      showToast(`Telegram 同步异常: ${msg}`);
    } finally {
      endDiagnosticGroupOp('telegram');
      endSyncActivity();
    }
  }, [
    api,
    beginDiagnosticGroupOp,
    beginSyncActivity,
    endDiagnosticGroupOp,
    endSyncActivity,
    isDiagnosticGroupCurrent,
    reloadItems,
    showToast,
    updateSyncDiagnosticGroup,
  ]);

  const handleSyncSpecificSources = React.useCallback(
    async (groupKey: string, sourceIds: string[]) => {
      const uniqueIds = [
        ...new Set(sourceIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      ];
      if (uniqueIds.length === 0 || typeof api.syncSources !== 'function') {
        await handleSyncAllSources();
        return;
      }
      const SYNC_BATCH_CHUNK_SIZE = 200; // Strictly within IPC `max(250)` schema limit (`P1-17`)
      const opGen = beginDiagnosticGroupOp(groupKey);
      beginSyncActivity();
      try {
        let totalSyncedOk = 0;
        let totalSyncFailed = 0;
        const allSyncErrors: string[] = [];
        const remainingFailedIds: string[] = [];
        let latestUnreadCounts: Record<PartitionId, number> | null = null;

        for (let offset = 0; offset < uniqueIds.length; offset += SYNC_BATCH_CHUNK_SIZE) {
          const chunk = uniqueIds.slice(offset, offset + SYNC_BATCH_CHUNK_SIZE);
          try {
            const res = await api.syncSources(chunk);
            totalSyncedOk += res.syncedOk;
            totalSyncFailed += res.syncFailed;
            allSyncErrors.push(...res.syncErrors);
            remainingFailedIds.push(...res.failedSourceIds);
            latestUnreadCounts = res.unreadCounts;
          } catch (chunkErr) {
            const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
            totalSyncFailed += chunk.length;
            allSyncErrors.push(msg);
            remainingFailedIds.push(...chunk);
          }
        }

        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        if (latestUnreadCounts) {
          setUnreadCounts(latestUnreadCounts);
        }
        // Commit the narrowed `unresolvedIds` set IMMEDIATELY after processing chunks, guarded by `opGen` (`P1-17-B`)
        const unresolvedIds = [...new Set(remainingFailedIds)];
        updateSyncDiagnosticGroup(
          groupKey,
          allSyncErrors,
          {
            kind: 'syncSources',
            groupKey,
            sourceIds: unresolvedIds,
          },
          opGen
        );

        try {
          const srcList = await api.listSources(false);
          if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
            return;
          }
          setSources(srcList);
          setLastSyncedAt(deriveLatestSourceSyncTimestamp(srcList));
          await reloadItems();
        } catch (refreshErr) {
          if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
            return;
          }
          const refreshMsg =
            refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
          if (unresolvedIds.length > 0) {
            updateSyncDiagnosticGroup(
              groupKey,
              [...allSyncErrors, refreshMsg],
              {
                kind: 'syncSources',
                groupKey,
                sourceIds: unresolvedIds,
              },
              opGen
            );
          }
          showToast(
            `订阅源已完成重试（成功 ${totalSyncedOk} 个），但刷新列表时发生异常: ${refreshMsg}`
          );
          return;
        }

        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        showToast(
          totalSyncFailed > 0
            ? `定向重试完成：成功 ${totalSyncedOk} 个源，仍有 ${totalSyncFailed} 个源异常`
            : `定向重试完成：${totalSyncedOk} 个订阅源已恢复正常`
        );
      } catch (err) {
        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateSyncDiagnosticGroup(
          groupKey,
          [msg],
          {
            kind: 'syncSources',
            groupKey,
            sourceIds: uniqueIds,
          },
          opGen
        );
        showToast(`定向重试失败: ${msg}`);
      } finally {
        endDiagnosticGroupOp(groupKey);
        endSyncActivity();
      }
    },
    [
      api,
      beginDiagnosticGroupOp,
      beginSyncActivity,
      endDiagnosticGroupOp,
      endSyncActivity,
      handleSyncAllSources,
      isDiagnosticGroupCurrent,
      reloadItems,
      showToast,
      updateSyncDiagnosticGroup,
    ]
  );

  const handleRetryImportPayload = React.useCallback(
    async (groupKey: string, format: 'opml' | 'youtube_csv', content: string) => {
      const opGen = beginDiagnosticGroupOp(groupKey);
      beginSyncActivity();
      try {
        const res = await api.importOpmlOrCsv(format, content);
        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        setUnreadCounts(res.unreadCounts);
        const failedIds = res.failedSourceIds ?? [];
        updateSyncDiagnosticGroup(
          groupKey,
          res.syncErrors ?? [],
          failedIds.length > 0
            ? { kind: 'syncSources', groupKey, sourceIds: failedIds }
            : { kind: 'importPayload', groupKey, format, content },
          opGen
        );
        try {
          const nextSources = await api.listSources(false);
          if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
            return;
          }
          setSources(nextSources);
          setLastSyncedAt(deriveLatestSourceSyncTimestamp(nextSources));
          await reloadItems();
        } catch {
          // Keep committed `failedIds` diagnostic target intact even if UI list refresh fails (`P1-17`)
        }
        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        showToast(`批量导入重试完成：新增 ${res.imported} 个源，更新 ${res.updated} 个源`);
      } catch (err) {
        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateSyncDiagnosticGroup(
          groupKey,
          [msg],
          {
            kind: 'importPayload',
            groupKey,
            format,
            content,
          },
          opGen
        );
        showToast(`批量导入重试失败: ${msg}`);
      } finally {
        endDiagnosticGroupOp(groupKey);
        endSyncActivity();
      }
    },
    [
      api,
      beginDiagnosticGroupOp,
      beginSyncActivity,
      endDiagnosticGroupOp,
      endSyncActivity,
      isDiagnosticGroupCurrent,
      reloadItems,
      showToast,
      updateSyncDiagnosticGroup,
    ]
  );

  const handleSessionSync = React.useCallback(
    async (platform: 'bilibili' | 'youtube' | 'spotify') => {
      const syncStartNavSeq = stageNavSeqRef.current;
      const originAuthSessionId =
        stageSessionRef.current.mode === 'embed' &&
        stageSessionRef.current.authProvider === platform
          ? stageSessionRef.current.authSessionId
          : null;
      const diagKey = `session:${platform}`;
      const opGen = beginDiagnosticGroupOp(diagKey);
      beginSyncActivity();
      try {
        const report = await api.syncSessionSubscriptions(platform);
        if (!isDiagnosticGroupCurrent(diagKey, opGen)) {
          return;
        }
        if (!report.authenticated) {
          if (
            report.failureKind === 'unauthenticated' &&
            !report.loginStageOpened &&
            !report.superseded &&
            api.openProviderLogin &&
            stageNavSeqRef.current === syncStartNavSeq
          ) {
            const login = await api.openProviderLogin(platform);
            if (!isDiagnosticGroupCurrent(diagKey, opGen)) return;
            report.loginStageOpened = login.committed === true;
          }
          const shouldOpenLoginStage =
            report.loginStageOpened === true ||
            (report.loginStageOpened === undefined && report.failureKind === undefined);
          if (!shouldOpenLoginStage) {
            if (
              report.stageResetToReader === true &&
              stageNavSeqRef.current === syncStartNavSeq &&
              stageSessionRef.current.mode === 'embed' &&
              stageSessionRef.current.target === 'media'
            ) {
              stageNavSeqRef.current += 1;
              setStageSession({ mode: 'reader' });
            }
            if (report.superseded === true) {
              return;
            }
            updateSyncDiagnosticGroup(
              diagKey,
              report.failureKind === 'unauthenticated' ? [] : report.warnings,
              {
                kind: 'sessionSync',
                platform,
              },
              opGen
            );
            if (report.warnings[0]) {
              showToast(report.warnings[0]);
            }
            return;
          }

          updateSyncDiagnosticGroup(
            diagKey,
            [],
            {
              kind: 'sessionSync',
              platform,
            },
            opGen
          );
          if (stageNavSeqRef.current !== syncStartNavSeq) {
            return;
          }

          stageNavSeqRef.current += 1;
          const nextAuthSessionId = ++authSessionSeqRef.current;
          setIsSourcesModalOpen(false);
          const targetPartition: PartitionId =
            activePartitionRef.current === 'messages'
              ? platform === 'spotify'
                ? 'podcast'
                : 'video'
              : activePartitionRef.current;
          if (activePartitionRef.current === 'messages') {
            setActivePartition(targetPartition);
          }
          const loginUrl =
            platform === 'bilibili'
              ? 'https://passport.bilibili.com/login'
              : platform === 'youtube'
                ? 'https://www.youtube.com/feed/channels'
                : 'https://open.spotify.com/collection/podcasts';
          setStageSession({
            mode: 'embed',
            target: 'media',
            url: loginUrl,
            ownerItemId: null,
            ownerPartition: targetPartition,
            authProvider: platform,
            authSessionId: nextAuthSessionId,
          });
          showToast(report.warnings[0] ?? `请先在内嵌媒体视图登录 ${platform}`);
          return;
        }

        const liveStage = stageSessionRef.current;
        if (
          originAuthSessionId !== null &&
          liveStage.mode === 'embed' &&
          liveStage.authProvider === platform &&
          liveStage.authSessionId === originAuthSessionId
        ) {
          handleCloseEmbeddedStage();
        }
        if (report.unreadCounts) {
          setUnreadCounts(report.unreadCounts);
        }
        if (report.ambiguous.length > 0) {
          setAmbiguousPodcasts((prev) => {
            const seen = new Set(prev.map((c) => c.candidateId));
            const merged = [...prev];
            for (const cand of report.ambiguous) {
              if (!seen.has(cand.candidateId)) {
                seen.add(cand.candidateId);
                merged.push(cand);
              }
            }
            return merged;
          });
        }
        updateSyncDiagnosticGroup(
          diagKey,
          report.warnings,
          {
            kind: 'sessionSync',
            platform,
          },
          opGen
        );
        try {
          const srcList = await api.listSources(false);
          if (!isDiagnosticGroupCurrent(diagKey, opGen)) {
            return;
          }
          setSources(srcList);
          setLastSyncedAt(deriveLatestSourceSyncTimestamp(srcList));
          await reloadItems();
        } catch {
          // Keep committed session sync diagnostic state intact
        }
        if (!isDiagnosticGroupCurrent(diagKey, opGen)) {
          return;
        }

        const warnNote =
          report.warnings.length > 0 ? ` · 注意: ${report.warnings[0]}` : '';
        const skipNote = report.skipped > 0 ? `，跳过 ${report.skipped} 项` : '';
        const ambigNote =
          report.ambiguous.length > 0 ? `，${report.ambiguous.length} 个播客待确认` : '';
        showToast(
          `${platform.toUpperCase()} 会话同步完成：新增 ${report.imported} 个源，更新 ${report.updated} 个源${skipNote}${ambigNote}${warnNote}`
        );
      } catch (err) {
        if (!isDiagnosticGroupCurrent(diagKey, opGen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateSyncDiagnosticGroup(
          diagKey,
          [msg],
          {
            kind: 'sessionSync',
            platform,
          },
          opGen
        );
        showToast(`会话订阅同步异常: ${msg}`);
      } finally {
        endDiagnosticGroupOp(diagKey);
        endSyncActivity();
      }
    },
    [
      api,
      beginDiagnosticGroupOp,
      beginSyncActivity,
      endDiagnosticGroupOp,
      endSyncActivity,
      handleCloseEmbeddedStage,
      isDiagnosticGroupCurrent,
      reloadItems,
      showToast,
      updateSyncDiagnosticGroup,
    ]
  );

  const handleRetryActiveDiagnostics = React.useCallback(() => {
    if (activeSyncOpsCountRef.current > 0) {
      return;
    }
    const snapshotGroups = syncDiagnosticGroupsRef.current;
    if (snapshotGroups.length === 0) {
      void handleSyncAllSources({ allowConcurrentBatch: true });
      return;
    }
    const executed = new Set<string>();
    for (const group of snapshotGroups) {
      const t = group.retryTarget;
      const sig =
        t.kind === 'sessionSync'
          ? `session:${t.platform}`
          : t.kind === 'syncSources'
            ? `sources:${t.groupKey}:${t.sourceIds.join(',')}`
            : t.kind === 'importPayload'
              ? `import:${t.groupKey}`
              : t.kind;
      if (executed.has(sig)) continue;
      executed.add(sig);
      if (t.kind === 'telegram') {
        void handleSyncTelegram();
      } else if (t.kind === 'sessionSync') {
        void handleSessionSync(t.platform);
      } else if (t.kind === 'syncSources') {
        void handleSyncSpecificSources(t.groupKey, t.sourceIds);
      } else if (t.kind === 'importPayload') {
        void handleRetryImportPayload(t.groupKey, t.format, t.content);
      } else {
        void handleSyncAllSources({ allowConcurrentBatch: true });
      }
    }
  }, [
    handleRetryImportPayload,
    handleSessionSync,
    handleSyncAllSources,
    handleSyncSpecificSources,
    handleSyncTelegram,
  ]);

  const handleSaveWorkbenchSettings = React.useCallback(
    async (patch: Partial<WorkbenchSettings>, announceSuccess = false): Promise<boolean> => {
      try {
        const saved = await api.saveWorkbenchSettings(patch);
        setSettings(saved);
        if (!api.onDshStatus && (patch.dshModel !== undefined || patch.dshProvider !== undefined)) {
          setDshStatus(await api.getDshStatus());
        }
        if (announceSuccess) {
          showToast('设置已保存并立即生效');
        }
        return true;
      } catch (err) {
        showToast(`设置保存失败: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [api, showToast]
  );

  // Renderer keyboard routing: IME guard FIRST (`P1-25`), single-topmost Escape (`P1-24`), and true `embeddedFocused` (`P1-23`)
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) {
        return;
      }

      const ctrlOrMeta = e.ctrlKey || e.metaKey;
      if (ctrlOrMeta && !e.altKey && !e.shiftKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'k') {
          e.preventDefault();
          setIsCommandPaletteOpen((v) => !v);
          return;
        }
        if (lower === 'j') {
          e.preventDefault();
          setIsCopilotOpen((v) => !v);
          return;
        }
      }

      if (e.key === 'Escape' && topmostOverlay) {
        e.preventDefault();
        closeOverlayById(topmostOverlay);
        return;
      }

      const activeEl = document.activeElement as HTMLElement | null;
      if (
        shouldSuppressWorkbenchSingleKeyShortcut({
          key: e.key,
          keyCode: e.keyCode,
          isComposing: e.isComposing,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          occlusionCount,
          embeddedStageFocused: stageSnapshot.embeddedFocused,
          activeTagName: activeEl?.tagName ?? null,
          activeRole: activeEl?.getAttribute('role') ?? null,
          isContentEditable: Boolean(activeEl?.isContentEditable),
        })
      ) {
        return;
      }

      if (e.key >= '1' && e.key <= '7') {
        const targetPart = PARTITIONS[Number(e.key) - 1];
        if (targetPart) {
          e.preventDefault();
          setActivePartition(targetPart.id);
        }
        return;
      }

      if (e.key === 'j' || e.key === 'k') {
        e.preventDefault();
        const delta = e.key === 'j' ? 1 : -1;
        if (activePartition === 'messages') {
          if (visibleMessages.length === 0) return;
          const curIdx = Math.max(
            0,
            visibleMessages.findIndex((m) => m.id === selectedMessage?.id)
          );
          const next =
            visibleMessages[Math.max(0, Math.min(visibleMessages.length - 1, curIdx + delta))];
          if (next) {
            void handleSelectMessage(next);
            streamCardRefs.current.get(next.id)?.scrollIntoView?.({ block: 'nearest' });
          }
        } else {
          if (items.length === 0) return;
          const curIdx = Math.max(
            0,
            items.findIndex((it) => it.id === selectedItem?.id)
          );
          const next = items[Math.max(0, Math.min(items.length - 1, curIdx + delta))];
          if (next) {
            void handleSelectFeedItem(next);
            streamCardRefs.current.get(next.id)?.scrollIntoView?.({ block: 'nearest' });
          }
        }
        return;
      }

      if (e.key === 'a') {
        e.preventDefault();
        if (activePartition === 'messages' && selectedMessage) {
          void api
            .triageMessage(selectedMessage.id)
            .then((res) => {
              if (res.message) {
                setAllMessages((prev) =>
                  prev.map((m) => (m.id === res.message!.id ? res.message! : m))
                );
              }
              setUnreadCounts(res.unreadCounts);
            })
            .catch((err) =>
              showToast(`消息分拣失败: ${err instanceof Error ? err.message : String(err)}`)
            );
        } else if (selectedItem) {
          void handleRunItemDigest(selectedItem);
        }
        return;
      }

      if (e.key === 'b' && activePartition !== 'messages') {
        e.preventDefault();
        handleToggleStageMode();
        return;
      }

      if (e.key === ' ' && activePodcastEpisode) {
        e.preventDefault();
        setPodcastPlayToggleNonce((n) => n + 1);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activePartition,
    activePodcastEpisode,
    api,
    closeOverlayById,
    handleRunItemDigest,
    handleSelectFeedItem,
    handleSelectMessage,
    handleToggleStageMode,
    items,
    occlusionCount,
    selectedItem,
    selectedMessage,
    showToast,
    stageSnapshot.embeddedFocused,
    topmostOverlay,
    visibleMessages,
  ]);

  const paletteCommands = React.useMemo<PaletteCommand[]>(
    () => [
      ...PARTITIONS.map((p) => ({
        id: `nav-${p.id}`,
        label: `切换至分区：${p.label} (${p.sublabel})`,
        hint: p.keyHint,
        run: () => setActivePartition(p.id),
      })),
      {
        id: 'toggle-theme',
        label:
          settings.theme === 'dark'
            ? '切换至 Archival Paper 棉纸日间阅读主题'
            : '切换至 Obsidian Studio 深曜碳黑主题',
        hint: 'Theme',
        run: () =>
          void handleSaveWorkbenchSettings({
            theme: settings.theme === 'dark' ? 'paper' : 'dark',
          }),
      },
      {
        id: 'run-digest',
        label: '对当前选中条目运行 DSH 零工具沙箱摘要',
        hint: 'A',
        run: () => {
          if (selectedItem) void handleRunItemDigest(selectedItem);
        },
      },
      {
        id: 'sync-all',
        label: '刷新全部订阅源与学术会议列表',
        hint: 'Sync',
        run: () => void handleSyncAllSources(),
      },
      {
        id: 'sync-bili',
        label: '从持久化浏览器会话自动抓取 B 站关注 UP 主',
        hint: 'Bilibili',
        run: () => void handleSessionSync('bilibili'),
      },
      {
        id: 'sync-spotify',
        label: '从持久化浏览器会话同步 Spotify 播客至公开 RSS',
        hint: 'Spotify',
        run: () => void handleSessionSync('spotify'),
      },
      {
        id: 'dbus-selftest',
        label: '发送 Linux D-Bus 桌面通知自检事件',
        hint: 'D-Bus',
        run: () => {
          setActivePartition('messages');
          void api.triggerDbusSelfTest().then((r) => showToast(r.detail));
        },
      },
      {
        id: 'open-sources',
        label: '打开订阅源添加与 OPML / Takeout CSV 导入面板',
        hint: 'Import',
        run: () => setIsSourcesModalOpen(true),
      },
      {
        id: 'open-settings',
        label: '打开工作台设置、DSH 模型与密钥环保险箱',
        hint: 'Settings',
        run: () => setIsSettingsModalOpen(true),
      },
    ],
    [
      api,
      handleRunItemDigest,
      handleSaveWorkbenchSettings,
      handleSessionSync,
      handleSyncAllSources,
      selectedItem,
      settings.theme,
      showToast,
    ]
  );

  // Determine 4-state immutable digest grounding (`P0-03`, `P1-22`):
  // 1. `grounded_current_pdf`: generated from the current extracted PDF revision
  // 2. `stale_previous_pdf_revision`: generated from an earlier extracted PDF revision (`localPdfPath` or `pagesCount` changed)
  // 3. `stale_abstract_before_pdf`: generated from abstract metadata before PDF extraction
  // 4. `abstract_or_feed` / `legacy_unknown_grounding`: current item has no extracted PDF, or legacy digest lacks grounding metadata
  const isCurrentItemPdfExtracted =
    selectedItem?.partition === 'paper' &&
    selectedItem.fulltextStatus === 'pdf_extracted' &&
    selectedItem.pagesCount > 0 &&
    Boolean(selectedItem.localPdfPath);

  const digestGroundingKind:
    | 'grounded_current_pdf'
    | 'stale_previous_pdf_revision'
    | 'stale_abstract_before_pdf'
    | 'legacy_unknown_grounding'
    | 'abstract_or_feed' = (() => {
    if (!selectedItem?.aiDigestMd) {
      return 'abstract_or_feed';
    }
    const g = selectedItem.aiGrounding;
    if (!g) {
      return 'legacy_unknown_grounding';
    }
    if (g.fulltextStatus === 'pdf_extracted') {
      if (
        isCurrentItemPdfExtracted &&
        g.localPdfPath === selectedItem.localPdfPath &&
        g.pagesCount === selectedItem.pagesCount
      ) {
        return 'grounded_current_pdf';
      }
      return 'stale_previous_pdf_revision';
    }
    if (isCurrentItemPdfExtracted) {
      return 'stale_abstract_before_pdf';
    }
    return 'abstract_or_feed';
  })();

  const isDigestGroundedToCurrentPdf = digestGroundingKind === 'grounded_current_pdf';
  const currentGrounding = selectedItem?.aiGrounding ?? null;
  // Require BOTH an explicit `suppliedPageNumbers` list AND `suppliedPagesCount > 0`;
  // never reconstruct page citations from count-only historical metadata (`P0-03` Bug B).
  const hasExactSuppliedPageNumbers =
    isDigestGroundedToCurrentPdf &&
    Array.isArray(currentGrounding?.suppliedPageNumbers) &&
    currentGrounding.suppliedPageNumbers.length > 0;
  const hasKnownPageCoverage =
    hasExactSuppliedPageNumbers &&
    typeof currentGrounding?.suppliedPagesCount === 'number' &&
    currentGrounding.suppliedPagesCount > 0;
  const effectiveNonBlankPages =
    typeof currentGrounding?.nonBlankPagesCount === 'number' &&
    currentGrounding.nonBlankPagesCount > 0
      ? currentGrounding.nonBlankPagesCount
      : selectedItem?.pagesCount ?? 0;
  const digestSuppliedPages = hasKnownPageCoverage
    ? currentGrounding!.suppliedPageNumbers!.length
    : 0;
  const isLocalExtractiveSampling =
    currentGrounding?.samplingMode === 'local_extractive_3p' ||
    selectedItem?.aiProvenance === 'local_extractive';

  const verifiedAllowedPdfPages: readonly number[] = React.useMemo(() => {
    if (!hasKnownPageCoverage || !Array.isArray(selectedItem?.aiGrounding?.suppliedPageNumbers)) {
      return [];
    }
    return selectedItem.aiGrounding.suppliedPageNumbers;
  }, [hasKnownPageCoverage, selectedItem]);

  const isSelectedItemSummarizing = Boolean(
    selectedItem && summarizingItemIds[selectedItem.id]
  );
  const isSelectedItemFetchingPdf = Boolean(
    selectedItem && fetchingPdfItemIds[selectedItem.id]
  );
  const selectedItemDigestProgress = selectedItem
    ? (digestProgressByItem[selectedItem.id] ?? null)
    : null;
  const activeCopilotProgress = copilotProgressByContext[activeCopilotKey] ?? null;
  const isActiveCopilotAsking = Boolean(askingCopilotSeqByContext[activeCopilotKey]);

  const hasPlayablePodcastAudio = Boolean(
    selectedItem?.mediaUrl && parseStrictPublicHttpsUrl(selectedItem.mediaUrl)
  );

  const shellClassName =
    isCopilotOpen && !isCompactViewport
      ? 'workbench-shell'
      : 'workbench-shell copilot-collapsed';

  return (
    <div className={shellClassName}>
      {/* ─── Zone 1: Left Rail (204px / 56px <1040px) ───────────────────── */}
      <nav className="left-rail" aria-label="主工作台分区导航">
        <div className="brand-block">
          <div className="brand-mark">
            <span className="brand-glyph">M</span>
            <div className="brand-titles">
              <span className="brand-name">Meridian 子午线</span>
              <span className="brand-sub">Sovereign Workbench</span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-compact btn-ghost"
            onClick={() =>
              void handleSaveWorkbenchSettings({
                theme: settings.theme === 'dark' ? 'paper' : 'dark',
              })
            }
            title={
              settings.theme === 'dark'
                ? '切换至 Archival Paper 棉纸亮色主题'
                : '切换至 Obsidian Dark 深曜暗色主题'
            }
            aria-label="切换明暗阅读主题"
          >
            {settings.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>

        <div className="dsh-rail-pill" title={dshStatus?.detail ?? 'DeepSeek Harness 引擎状态'}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
            <span
              className={`status-dot ${
                dshStatus?.zeroToolVerified
                  ? dshStatus.accountReady
                    ? 'verified'
                    : 'caution'
                  : 'caution'
              }`}
            />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {dshStatus?.zeroToolVerified
                ? dshStatus.accountReady
                  ? 'DSH 0-Tool Ready'
                  : 'DSH 待登录 · 本地兜底'
                : 'Local Extractive'}
            </span>
          </div>
          <span className="tabular" style={{ color: 'var(--ink-tertiary)' }}>
            {settings.dshModel === 'deepseek-v4-pro' ? 'V4-Pro' : 'V4.1'}
          </span>
        </div>

        <div className="rail-section-label">信息主权分区</div>

        <div className="rail-nav">
          {PARTITIONS.map((part) => {
            const Icon = part.icon;
            const count = unreadCounts[part.id] ?? 0;
            const active = activePartition === part.id;
            return (
              <button
                key={part.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                className={`rail-nav-btn ${active ? 'active' : ''}`}
                onClick={() => setActivePartition(part.id)}
                title={`${part.label} (${part.sublabel}) · 快捷键 ${part.keyHint}`}
              >
                <span className="rail-nav-left">
                  <Icon size={15} />
                  <span className="rail-nav-label">{part.label}</span>
                </span>
                <span className="rail-nav-right">
                  {count > 0 && <span className="rail-count-badge">{count}</span>}
                  <span className="keycap">{part.keyHint}</span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="rail-footer">
          <button
            id="rail-open-sources-btn"
            type="button"
            className="rail-nav-btn"
            onClick={() => setIsSourcesModalOpen(true)}
            title="接入订阅源 / 登录后同步 / 导入 OPML"
          >
            <span className="rail-nav-left">
              <Plus size={15} />
              <span className="rail-footer-label">订阅接入与同步</span>
            </span>
          </button>
          <button
            id="rail-sync-all-btn"
            type="button"
            className="rail-nav-btn"
            disabled={isSyncing}
            onClick={() => void handleSyncAllSources()}
            title="立即刷新全部订阅源"
          >
            <span className="rail-nav-left">
              <RefreshCw size={15} />
              <span className="rail-footer-label">
                {isSyncing ? '正在同步信息流…' : '刷新全部订阅'}
              </span>
            </span>
          </button>
          <button
            id="rail-open-settings-btn"
            type="button"
            className="rail-nav-btn"
            onClick={() => setIsSettingsModalOpen(true)}
            title="工作台与隐私安全设置"
          >
            <span className="rail-nav-left">
              <Settings size={15} />
              <span className="rail-footer-label">设置与密钥保险箱</span>
            </span>
          </button>
        </div>
      </nav>

      {/* ─── Zone 2: Stream Column (324px / 300px <1040px) ──────────────── */}
      <section className="stream-column" aria-label="分区条目列表">
        <header className="stream-header">
          <div className="stream-title-row">
            <h1 className="stream-heading">
              {PARTITIONS.find((p) => p.id === activePartition)?.label ?? '信息流'}
            </h1>
            <button
              type="button"
              className="btn btn-compact"
              onClick={() => setIsCommandPaletteOpen(true)}
              title="打开全局命令面板 (Ctrl+K)"
            >
              命令
              <span className="keycap">Ctrl+K</span>
            </button>
          </div>

          {/* Connector Freshness & Warning Status Strip (`P1-17`) */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '6px',
              fontSize: '11px',
              color: 'var(--ink-tertiary)',
            }}
          >
            <span className="tabular">
              {!isOnline
                ? '离线模式 · 本地账本可读'
                : isSyncing
                  ? '正在同步源…'
                  : lastSyncedAt
                    ? `Synced ${formatShortTimestamp(lastSyncedAt)}`
                    : '等待首次同步'}
            </span>
            {syncIssues.length > 0 && (
              <button
                type="button"
                className="filter-pill"
                aria-expanded={showIssuesDetail}
                style={{
                  borderColor: 'var(--semantic-caution)',
                  color: 'var(--semantic-caution)',
                  height: '20px',
                }}
                onClick={() => setShowIssuesDetail((v) => !v)}
              >
                <AlertTriangle size={10} style={{ marginRight: '3px', verticalAlign: '-1px' }} />
                {syncIssues.length} 条同步提示
              </button>
            )}
          </div>

          {showIssuesDetail && syncIssues.length > 0 && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--semantic-caution)',
                background: 'var(--semantic-caution-soft)',
                fontSize: '11.5px',
                color: 'var(--ink-primary)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
              }}
            >
              {syncIssues.slice(0, 4).map((iss, i) => (
                <div key={i} style={{ wordBreak: 'break-word' }}>
                  • {iss.slice(0, 140)}
                </div>
              ))}
              {syncIssues.length > 4 && (
                <div style={{ color: 'var(--ink-secondary)', fontSize: '11px' }}>
                  …另有 {syncIssues.length - 4} 条待重试诊断项
                </div>
              )}
              <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                <button
                  type="button"
                  className="btn btn-compact"
                  disabled={isSyncing}
                  onClick={handleRetryActiveDiagnostics}
                >
                  重试同步
                </button>
                <button
                  type="button"
                  className="btn btn-compact btn-ghost"
                  onClick={() => setShowIssuesDetail(false)}
                >
                  收起
                </button>
              </div>
            </div>
          )}

          {activePartition !== 'messages' ? (
            <>
              <div className="search-input-wrap">
                <Search size={13} className="search-icon" />
                <input
                  type="search"
                  className="search-input"
                  maxLength={256}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value.slice(0, 256))}
                  placeholder="FTS5 全文检索标题、作者、正文…"
                  aria-label="FTS5 全文检索"
                />
                <span className="keycap search-kbd">J/K</span>
              </div>

              <div className="filter-pill-bar" role="group" aria-label="信息流筛选条件">
                <button
                  type="button"
                  aria-pressed={!unreadOnly && !starredOnly}
                  className={`filter-pill ${!unreadOnly && !starredOnly ? 'active' : ''}`}
                  onClick={() => {
                    setUnreadOnly(false);
                    setStarredOnly(false);
                  }}
                >
                  全部
                </button>
                <button
                  type="button"
                  aria-pressed={unreadOnly}
                  className={`filter-pill ${unreadOnly ? 'active' : ''}`}
                  onClick={() => setUnreadOnly((v) => !v)}
                >
                  未读
                </button>
                <button
                  type="button"
                  aria-pressed={starredOnly}
                  className={`filter-pill ${starredOnly ? 'active' : ''}`}
                  onClick={() => setStarredOnly((v) => !v)}
                >
                  ★ 星标
                </button>

                {activePartition === 'paper' &&
                  PAPER_VENUE_FILTERS.map((vf) => (
                    <button
                      key={vf.id}
                      type="button"
                      aria-pressed={paperVenueFilter === vf.id}
                      className={`filter-pill ${paperVenueFilter === vf.id ? 'active' : ''}`}
                      onClick={() => setPaperVenueFilter(vf.id)}
                    >
                      {vf.label}
                    </button>
                  ))}
              </div>
            </>
          ) : (
            <div className="filter-pill-bar" role="group" aria-label="通信平台筛选">
              {(['all', 'wechat', 'telegram', 'whatsapp'] as const).map((plat) => (
                <button
                  key={plat}
                  type="button"
                  aria-pressed={messagePlatformFilter === plat}
                  className={`filter-pill ${messagePlatformFilter === plat ? 'active' : ''}`}
                  onClick={() => setMessagePlatformFilter(plat)}
                >
                  {plat === 'all'
                    ? '全部会话'
                    : plat === 'wechat'
                      ? 'WeChat'
                      : plat === 'telegram'
                        ? 'Telegram'
                        : 'WhatsApp'}
                </button>
              ))}
            </div>
          )}
        </header>

        <div className="stream-list">
          {activePartition === 'discovery' && (
            <DiscoveryTuner
              settings={discoverySettings}
              includeFiltered={includeFilteredDiscovery}
              isRefreshing={isRefreshingDiscovery}
              onUpdateSettings={(patch) => {
                const optimistic = { ...discoverySettings, ...patch };
                setDiscoverySettings(optimistic);
                void api.saveDiscoverySettings(patch).then((saved) => setDiscoverySettings(saved));
              }}
              onToggleIncludeFiltered={(next) => setIncludeFilteredDiscovery(next)}
              onRefresh={() => {
                const reqSeq = ++discoveryReqSeqRef.current;
                setIsRefreshingDiscovery(true);
                void api
                  .refreshDiscovery({
                    settings: discoverySettings,
                    includeFilteredDiscovery,
                  })
                  .then((res) => {
                    setDiscoverySettings(res.settings);
                    setUnreadCounts(res.unreadCounts);
                    if (
                      reqSeq === discoveryReqSeqRef.current &&
                      activePartitionRef.current === 'discovery'
                    ) {
                      setItems(res.items);
                      setSelectedItemId(res.items[0]?.id ?? null);
                    }
                    showToast(`自主推荐已按单纯形权重重排（共 ${res.items.length} 条候选）`);
                  })
                  .catch((err) =>
                    showToast(`推荐刷新异常: ${err instanceof Error ? err.message : String(err)}`)
                  )
                  .finally(() => {
                    if (reqSeq === discoveryReqSeqRef.current) {
                      setIsRefreshingDiscovery(false);
                    }
                  });
              }}
            />
          )}

          {booting ? (
            <div style={{ padding: '24px 16px', color: 'var(--ink-tertiary)', fontSize: '13px' }}>
              正在校验 SQLite WAL + FTS5 账本并同步初始源…
            </div>
          ) : bootError ? (
            <div style={{ padding: '20px 16px', fontSize: '13px' }}>
              <div style={{ color: 'var(--semantic-danger)', marginBottom: '10px' }}>
                启动初始化失败：{bootError}
              </div>
              <button
                type="button"
                className="btn btn-compact btn-primary"
                onClick={() => void runBootstrap(false)}
              >
                重试初始化账本
              </button>
            </div>
          ) : activePartition === 'messages' ? (
            visibleMessages.length === 0 ? (
              <div style={{ padding: '24px 16px', color: 'var(--ink-tertiary)', fontSize: '13px' }}>
                <Inbox size={18} style={{ marginBottom: '6px' }} />
                <div>当前筛选条件下暂无捕获消息。可在右侧点击「发送 Linux D-Bus 自检通知」立即验证端到端捕获。</div>
              </div>
            ) : (
              visibleMessages.map((msg) => {
                const selected = selectedMessage?.id === msg.id;
                return (
                  <button
                    key={msg.id}
                    ref={(el) => {
                      if (el) streamCardRefs.current.set(msg.id, el);
                      else streamCardRefs.current.delete(msg.id);
                    }}
                    type="button"
                    aria-pressed={selected}
                    className={`stream-card ${selected ? 'selected' : ''} ${
                      msg.isUnread ? '' : 'is-read'
                    }`}
                    onClick={() => void handleSelectMessage(msg)}
                  >
                    <div className="stream-card-meta">
                      <span className="stream-card-kicker">
                        {msg.isUnread && <span className="unread-pip" />}
                        <span className="platform-tag">{msg.platform}</span>
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {msg.threadName}
                        </span>
                      </span>
                      <span className="tabular">{formatShortTimestamp(msg.receivedAt)}</span>
                    </div>
                    <h3 className="stream-card-title">
                      {msg.senderName}: {msg.body}
                    </h3>
                    <div className="stream-card-footer">
                      <span>{msg.isRedacted ? '通知已折叠' : msg.bridgeType}</span>
                      {msg.aiProvenance !== 'none' && (
                        <span style={{ color: 'var(--accent-signal-text)' }}>✓ 已分拣</span>
                      )}
                    </div>
                  </button>
                );
              })
            )
          ) : items.length === 0 ? (
            <div style={{ padding: '24px 16px', color: 'var(--ink-tertiary)', fontSize: '13px' }}>
              <div>当前筛选条件下暂无条目。</div>
              <div style={{ marginTop: '10px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-compact"
                  onClick={() => void handleSyncAllSources()}
                >
                  立即同步订阅源
                </button>
                <button
                  type="button"
                  className="btn btn-compact"
                  onClick={() => setIsSourcesModalOpen(true)}
                >
                  导入或登录订阅
                </button>
              </div>
            </div>
          ) : (
            items.map((item) => {
              const selected = selectedItem?.id === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    if (el) streamCardRefs.current.set(item.id, el);
                    else streamCardRefs.current.delete(item.id);
                  }}
                  type="button"
                  aria-pressed={selected}
                  className={`stream-card ${selected ? 'selected' : ''} ${
                    item.isRead ? 'is-read' : ''
                  }`}
                  onClick={() => void handleSelectFeedItem(item)}
                >
                  <div className="stream-card-meta">
                    <span className="stream-card-kicker">
                      {!item.isRead && <span className="unread-pip" />}
                      <span className={`platform-tag ${item.venue ? 'venue' : ''}`}>
                        {item.venue || item.platform}
                      </span>
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.sourceTitle || item.author || item.partition}
                      </span>
                    </span>
                    <span className="tabular">{formatShortTimestamp(item.publishedAt)}</span>
                  </div>

                  <h3 className="stream-card-title">{item.title}</h3>

                  {item.summaryText && (
                    <p className="stream-card-excerpt">{item.summaryText}</p>
                  )}

                  <div className="stream-card-footer">
                    <span className="tabular">
                      {item.durationSec
                        ? `⏱ ${formatClockSeconds(item.durationSec)}`
                        : item.partition === 'paper'
                          ? item.fulltextStatus === 'pdf_extracted'
                            ? `PDF ${item.pagesCount}p`
                            : 'Abstract'
                          : item.discovery
                            ? `Score ${item.discovery.scores.composite.toFixed(2)}`
                            : item.partition}
                    </span>

                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      {item.isStarred && (
                        <span style={{ color: 'var(--accent-signal-text)' }}>★</span>
                      )}
                      {item.aiDigestMd && (
                        <span style={{ color: 'var(--semantic-verified)' }}>⚡ 摘要</span>
                      )}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* ─── Zone 3: Primary Reading / Media Stage (min 480px) ──────────── */}
      <main className="primary-stage" aria-label="主阅读与原生媒体舞台">
        {activePartition === 'messages' ? (
          <MessagingInboxStage
            selectedMessage={selectedMessage}
            bridgeHealth={bridgeHealth}
            settings={settings}
            telegramVault={telegramVault}
            isBusy={isSyncing}
            onToggleCloudConsent={(enabled) =>
              void handleSaveWorkbenchSettings({ imCloudAiConsent: enabled })
            }
            onSelfTestDbus={() => {
              void api.triggerDbusSelfTest().then((res) => {
                showToast(res.detail);
              });
            }}
            onSyncTelegram={() => {
              void handleSyncTelegram();
            }}
            onTriageMessage={(messageId) => {
              beginSyncActivity();
              void api
                .triageMessage(messageId)
                .then((res) => {
                  if (res.message) {
                    setAllMessages((prev) =>
                      prev.map((m) => (m.id === res.message!.id ? res.message! : m))
                    );
                  }
                  setUnreadCounts(res.unreadCounts);
                })
                .catch((err) =>
                  showToast(`消息分拣异常: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => endSyncActivity());
            }}
            onCopyAndFocus={(plat, draftText) => {
              void api.copyDraftAndFocus(plat, draftText).then((res) => {
                showToast(res.toastMessage);
              });
            }}
            onSendTelegramBotReply={(payload) => {
              beginSyncActivity();
              void api
                .sendTelegramBotReply(payload)
                .then((res) =>
                  showToast(
                    `Telegram Bot 已向会话 ${payload.expectedChatId} 发送回复 (message_id=${res.messageId})`
                  )
                )
                .catch((err) =>
                  showToast(`Telegram 发送失败: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => endSyncActivity());
            }}
            onSendWhatsAppReply={(chatId, text) => {
              beginSyncActivity();
              void api
                .sendWhatsAppReply(chatId, text)
                .then((res) =>
                  showToast(
                    res.remoteConfirmed
                      ? 'WhatsApp Sidecar 已确认投递回复'
                      : 'WhatsApp Sidecar WebSocket 已提交回复帧'
                  )
                )
                .catch((err) =>
                  showToast(`WhatsApp 回复失败: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => endSyncActivity());
            }}
            onOpenBridgeSettings={() => setIsSettingsModalOpen(true)}
          />
        ) : (
          <>
            <header className="stage-toolbar">
              <div className="stage-toolbar-group">
                {stageSession.mode === 'embed' && stageSession.authProvider ? (
                  <>
                    <span className="prov-pill verified">
                      正在登录 {stageSession.authProvider.toUpperCase()} 持久化会话
                    </span>
                    <button
                      type="button"
                      className="btn btn-compact btn-primary"
                      disabled={isSyncing}
                      onClick={() => void handleSessionSync(stageSession.authProvider!)}
                    >
                      <RefreshCw size={12} />
                      已完成登录，立即同步订阅
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={handleCloseEmbeddedStage}
                    >
                      返回阅读器
                    </button>
                  </>
                ) : selectedItem &&
                  (selectedItem.partition === 'video' || selectedItem.partition === 'paper') ? (
                  <div className="segmented-control" role="tablist" aria-label="阅读与内嵌视图切换">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={stageSession.mode === 'reader'}
                      className={`segmented-btn ${stageSession.mode === 'reader' ? 'active' : ''}`}
                      onClick={handleCloseEmbeddedStage}
                    >
                      <BookOpen size={13} />
                      {selectedItem.partition === 'paper' ? '学术导读与页级拆解' : 'AI 摘要与笔记'}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={stageSession.mode === 'embed'}
                      className={`segmented-btn ${stageSession.mode === 'embed' ? 'active' : ''}`}
                      onClick={() => void handleOpenEmbeddedStage(selectedItem)}
                    >
                      <Globe size={13} />
                      {selectedItem.partition === 'paper'
                        ? '内嵌无痕原版 PDF'
                        : '原生画质播放 (持久化登录)'}
                    </button>
                  </div>
                ) : (
                  <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--ink-secondary)' }}>
                    Editorial Monograph Reader
                  </span>
                )}

                {selectedItem?.partition === 'video' &&
                  !(stageSession.mode === 'embed' && stageSession.authProvider) && (
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={isSyncing}
                      onClick={() =>
                        void handleSessionSync(
                          selectedItem.platform === 'bilibili' ? 'bilibili' : 'youtube'
                        )
                      }
                      title="从持久化登录会话一键抓取关注列表"
                    >
                      <RefreshCw size={12} />
                      同步已登录订阅
                    </button>
                  )}

                {selectedItem?.partition === 'podcast' && (
                  <>
                    {hasPlayablePodcastAudio ? (
                      <button
                        type="button"
                        className="btn btn-compact btn-primary"
                        onClick={() => {
                          setActivePodcastEpisode(selectedItem);
                          setPodcastSeekRequest({ sec: 0, nonce: Date.now() });
                        }}
                      >
                        <Play size={12} />
                        在底部播放栏收听
                      </button>
                    ) : (
                      <span
                        className="prov-pill caution"
                        title="该节目未提供 HTTPS 音频直链，可点击右侧原网页收听"
                      >
                        音频需在原网页播放
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={isSyncing}
                      onClick={() => void handleSessionSync('spotify')}
                    >
                      <RefreshCw size={12} />
                      同步 Spotify 播客
                    </button>
                  </>
                )}

                {selectedItem?.partition === 'paper' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={isSelectedItemFetchingPdf || isSelectedItemSummarizing}
                      onClick={() => void handleFetchAndExtractPdf(selectedItem)}
                      title="下载原版 PDF 并通过 pdftotext -layout 提取页级文本"
                    >
                      <Download size={12} />
                      {isSelectedItemFetchingPdf
                        ? '提取 PDF 中…'
                        : selectedItem.fulltextStatus === 'pdf_extracted'
                          ? `重提取全文 (${selectedItem.pagesCount} 页)`
                          : '下载并提取全文 PDF'}
                    </button>

                    {selectedItem.fulltextStatus !== 'pdf_extracted' && (
                      <button
                        type="button"
                        className="btn btn-compact btn-primary"
                        disabled={isSelectedItemFetchingPdf || isSelectedItemSummarizing}
                        onClick={() => void handleFetchPdfAndRunDigest(selectedItem)}
                        title="一键下载提取 PDF 全文并立即运行页码核验 [p. N] 拆解"
                      >
                        <Sparkles size={12} />
                        提取 PDF 并生成全文拆解
                      </button>
                    )}
                  </>
                )}
              </div>

              <div className="stage-toolbar-group">
                {selectedItem && (
                  <>
                    <button
                      type="button"
                      className="btn btn-compact btn-primary"
                      disabled={isSelectedItemSummarizing}
                      onClick={() => void handleRunItemDigest(selectedItem)}
                      title="调用零工具沙箱 DeepSeek Harness 提炼核心要点 (快捷键 A)"
                    >
                      <Sparkles size={12} />
                      {isSelectedItemSummarizing
                        ? 'DSH 分析中…'
                        : digestGroundingKind === 'stale_abstract_before_pdf' ||
                            digestGroundingKind === 'stale_previous_pdf_revision' ||
                            (isCurrentItemPdfExtracted &&
                              (digestGroundingKind === 'legacy_unknown_grounding' ||
                                !hasKnownPageCoverage))
                          ? '重新生成全文页级拆解'
                          : 'DSH 深度摘要'}
                    </button>

                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={() => void handleToggleStar(selectedItem)}
                      aria-label={selectedItem.isStarred ? '取消星标' : '添加星标'}
                      title="星标存档（取消订阅亦永久保留）"
                    >
                      <Star
                        size={13}
                        fill={selectedItem.isStarred ? 'currentColor' : 'none'}
                        style={{
                          color: selectedItem.isStarred
                            ? 'var(--accent-signal-text)'
                            : 'var(--ink-secondary)',
                        }}
                      />
                    </button>

                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={() => void api.openExternalSafe(selectedItem.url)}
                      title="在系统默认浏览器打开原链接"
                    >
                      <ExternalLink size={12} />
                      原网页
                    </button>
                  </>
                )}

                <button
                  id="toolbar-toggle-copilot-btn"
                  type="button"
                  className="btn btn-compact"
                  aria-expanded={isCopilotOpen}
                  onClick={() => setIsCopilotOpen((v) => !v)}
                  title="展开/收起 DSH 研究副驾 (Ctrl+J)"
                >
                  <Bot size={13} />
                  副驾
                  <span className="keycap">Ctrl+J</span>
                </button>
              </div>
            </header>

            <div className="stage-body">
              {/* Mounts `#stage-embed-slot` whenever `stageSession.mode === 'embed'`, including empty-stream auth (`P1-06`) */}
              {stageSession.mode === 'embed' ? (
                <div className="embed-stage-wrapper">
                  <div className="embed-url-strip">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <span
                        className={`prov-pill ${
                          (stageSnapshot.activeTarget ?? stageSession.target) === 'pdf'
                            ? 'info'
                            : 'verified'
                        }`}
                      >
                        {(stageSnapshot.activeTarget ?? stageSession.target) === 'pdf'
                          ? 'meridian-pdf-ephemeral · 无 Cookie 隔离沙箱'
                          : 'persist:meridian-media · 持久化会员画质会话'}
                      </span>
                      <span
                        className="tabular"
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {stageSnapshot.currentUrl ?? stageSession.url}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      {stageSnapshot.lastBlockedUrl && (
                        <span className="prov-pill danger">已拦截非白名单响应/跳转</span>
                      )}
                      <span className="keycap" title="返回工作台焦点">
                        Ctrl+Shift+Esc
                      </span>
                    </div>
                  </div>
                  <div
                    id="stage-embed-slot"
                    ref={setEmbedSlotEl}
                    className="stage-embed-slot"
                  >
                    {stageSnapshot.isLoading
                      ? '正在安全隔离视图中加载原版内容…'
                      : '内嵌 Chromium 视图挂载区'}
                  </div>
                </div>
              ) : selectedItem ? (
                <div className="reader-scroll">
                  <article className="monograph-container">
                    <div className="monograph-kicker-row">
                      <span className="platform-tag venue">
                        {selectedItem.venue || selectedItem.platform}
                      </span>
                      <span>{selectedItem.sourceTitle || selectedItem.partition}</span>

                      {/* Partition-specific Grounding & Provenance Pills */}
                      {selectedItem.partition === 'paper' && (
                        <span
                          className={`prov-pill ${
                            selectedItem.fulltextStatus === 'pdf_extracted'
                              ? 'verified'
                              : 'caution'
                          }`}
                        >
                          {selectedItem.fulltextStatus === 'pdf_extracted'
                            ? `PDF Full-Text Grounded (${selectedItem.pagesCount} 页)`
                            : 'Abstract-Only Preview'}
                        </span>
                      )}

                      {selectedItem.partition === 'podcast' && (
                        <span
                          className={`prov-pill ${
                            selectedItem.transcriptKind === 'timed'
                              ? 'verified'
                              : selectedItem.transcriptKind === 'untimed_guide'
                                ? 'info'
                                : 'caution'
                          }`}
                        >
                          {selectedItem.transcriptKind === 'timed'
                            ? 'Timed Transcript · 精确时间戳同步'
                            : selectedItem.transcriptKind === 'untimed_guide'
                              ? 'Untimed Show-Notes Guide · 节目单导读'
                              : 'No Transcript · 仅节目简介'}
                        </span>
                      )}
                    </div>

                    <h1 className="monograph-title">{selectedItem.title}</h1>

                    <div className="monograph-byline">
                      {selectedItem.author && <span>作者：{selectedItem.author}</span>}
                      <span className="tabular">
                        发布：{new Date(selectedItem.publishedAt).toISOString().slice(0, 10)}
                      </span>
                      {selectedItem.durationSec && (
                        <span className="tabular">
                          时长：{formatClockSeconds(selectedItem.durationSec)}
                        </span>
                      )}
                      {typeof selectedItem.metrics?.citations === 'number' && (
                        <span className="tabular">
                          引用：{selectedItem.metrics.citations}
                        </span>
                      )}
                      {typeof selectedItem.metrics?.points === 'number' && (
                        <span className="tabular">
                          HN 热度：{selectedItem.metrics.points}
                        </span>
                      )}
                    </div>

                    {/* Transparent Discovery Score & Rationale Breakdown */}
                    {selectedItem.discovery && (
                      <section
                        className="digest-callout"
                        style={{ borderLeftColor: 'var(--semantic-info)' }}
                        aria-label="自主推荐透明评分拆解"
                      >
                        <div className="digest-callout-header">
                          <strong style={{ fontSize: '13px' }}>
                            自主推荐透明评分拆解 (
                            {selectedItem.discovery.mode === 'topic_guided'
                              ? '话题定向'
                              : '无预设破圈'}
                            )
                          </strong>
                          <span
                            className={`prov-pill ${
                              selectedItem.discovery.dshVerdict === 'filtered_out'
                                ? 'danger'
                                : 'verified'
                            }`}
                          >
                            {selectedItem.discovery.dshVerdict === 'filtered_out'
                              ? 'Filtered Out'
                              : selectedItem.discovery.dshVerdict === 'kept'
                                ? 'DSH Kept'
                                : 'Deterministic Score'}
                          </span>
                        </div>
                        <div
                          className="tabular"
                          style={{
                            fontSize: '12px',
                            color: 'var(--ink-secondary)',
                            marginBottom: '6px',
                          }}
                        >
                          Composite = {selectedItem.discovery.scores.composite.toFixed(3)} │ Depth{' '}
                          {selectedItem.discovery.scores.depth.toFixed(2)} (w=
                          {selectedItem.discovery.weights.depth.toFixed(2)}) · Recency{' '}
                          {selectedItem.discovery.scores.recency.toFixed(2)} (w=
                          {selectedItem.discovery.weights.recency.toFixed(2)}) · Novelty{' '}
                          {selectedItem.discovery.scores.novelty.toFixed(2)} (w=
                          {selectedItem.discovery.weights.novelty.toFixed(2)})
                        </div>
                        <div style={{ fontSize: '13px', color: 'var(--ink-primary)' }}>
                          {selectedItem.discovery.dshRationale}
                        </div>
                      </section>
                    )}

                    {/* Collapsible Grounded DSH / Local Extractive Digest Callout (`P0-03`, `P1-18`, `P1-20`, `P2-03`) */}
                    {(selectedItem.aiDigestMd || isSelectedItemSummarizing) && (
                      <section className="digest-callout" aria-label="AI 结构化核心提炼">
                        <div className="digest-callout-header">
                          <strong style={{ fontSize: '13.5px' }}>⚡ 结构化技术提炼</strong>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            {!isSelectedItemSummarizing && digestGroundingKind === 'stale_abstract_before_pdf' && (
                              <span className="prov-pill caution">
                                生成于全文提取前 (Abstract-Only 基准)
                              </span>
                            )}
                            {!isSelectedItemSummarizing && digestGroundingKind === 'stale_previous_pdf_revision' && (
                              <span className="prov-pill caution">
                                生成于旧版 PDF 快照 ({selectedItem.aiGrounding?.pagesCount ?? '?'} 页历史版本)
                              </span>
                            )}
                            {!isSelectedItemSummarizing &&
                              (digestGroundingKind === 'legacy_unknown_grounding' ||
                                (isDigestGroundedToCurrentPdf && !hasKnownPageCoverage)) && (
                              <span className="prov-pill caution">
                                历史摘要 (缺少送检页基准快照)
                              </span>
                            )}
                            {isSelectedItemSummarizing ? (
                              <span className="prov-pill caution tabular">
                                DSH {selectedItemDigestProgress?.phase ?? 'running'}…
                              </span>
                            ) : (
                              <span
                                className={`prov-pill ${
                                  describeAiProvenance(
                                    selectedItem.aiProvenance,
                                    selectedItem.aiModelId
                                  ).tone
                                }`}
                              >
                                {
                                  describeAiProvenance(
                                    selectedItem.aiProvenance,
                                    selectedItem.aiModelId
                                  ).label
                                }
                              </span>
                            )}
                            {selectedItem.aiDigestMd && (
                              <button
                                type="button"
                                className="btn btn-compact btn-ghost"
                                aria-expanded={!isDigestCollapsed}
                                onClick={() => setIsDigestCollapsed((v) => !v)}
                              >
                                {isDigestCollapsed ? (
                                  <>
                                    <ChevronDown size={13} /> 展开
                                  </>
                                ) : (
                                  <>
                                    <ChevronUp size={13} /> 收起
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        </div>

                        {!isDigestCollapsed && (
                          <>
                            {selectedItem.aiDigestMd ? (
                              <MarkdownArticle
                                markdown={selectedItem.aiDigestMd}
                                verifiedPdfPageCount={
                                  verifiedAllowedPdfPages.length > 0 ? selectedItem.pagesCount : 0
                                }
                                allowedPdfPages={verifiedAllowedPdfPages}
                                onJumpToPdfPage={
                                  verifiedAllowedPdfPages.length > 0
                                    ? (pageNum) => void handleOpenEmbeddedStage(selectedItem, pageNum)
                                    : undefined
                                }
                              />
                            ) : (
                              <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                                正在零工具只读沙箱中分析文本… {selectedItemDigestProgress?.snippet ?? ''}
                              </div>
                            )}

                            <div className="digest-disclaimer">
                              内容溯源声明：以上提炼基于{' '}
                              {digestGroundingKind === 'grounded_current_pdf'
                                ? hasKnownPageCoverage
                                  ? `当前已提取的 ${selectedItem.pagesCount} 页 PDF 全文（${
                                      effectiveNonBlankPages < selectedItem.pagesCount
                                        ? `有效文本页 ${effectiveNonBlankPages} 页，`
                                        : ''
                                    }送检 ${digestSuppliedPages}/${effectiveNonBlankPages} 个非空页，${
                                      isLocalExtractiveSampling
                                        ? '本地确定性首段采样'
                                        : '单页采样上限 1,700 字符'
                                    }，${
                                      verifiedAllowedPdfPages.length > 0
                                        ? '[p. N] 页码已通过实际送检页核验，点击可直跳对应页'
                                        : '缺少送检页号清单，页码跳转已冻结'
                                    }）`
                                  : `当前已提取的 ${selectedItem.pagesCount} 页 PDF 全文（历史摘要未记录实际送检页覆盖范围，页码跳转已冻结，建议点击上方「重新生成全文页级拆解」）`
                                : digestGroundingKind === 'stale_previous_pdf_revision'
                                  ? `早先版本全文 PDF 快照（历史 ${selectedItem.aiGrounding?.pagesCount ?? '?'} 页；当前 PDF 已更新，页码跳转已冻结，点击上方「重新生成全文页级拆解」即可对齐新版 PDF）`
                                  : digestGroundingKind === 'stale_abstract_before_pdf'
                                    ? 'PDF 提取前的公开摘要元数据（页码跳转已冻结，点击上方「重新生成全文页级拆解」即可纳入当前提取的 PDF 全文）'
                                    : digestGroundingKind === 'legacy_unknown_grounding'
                                      ? '未记录基准快照的历史摘要（页码跳转已冻结，建议点击重新生成）'
                                      : '当前订阅源公开摘要/正文'}{' '}
                              自动生成，关键研究结论请核对原文献。
                            </div>
                          </>
                        )}
                      </section>
                    )}

                    {/* Primary Purified Markdown Body (untrusted article body NEVER receives page-citation authority `P1-22`) */}
                    <MarkdownArticle
                      markdown={
                        selectedItem.contentMd ||
                        selectedItem.summaryText ||
                        '*当前条目暂无扩展正文，可切换至顶部「内嵌视图 / 原网页」查看完整多媒体内容。*'
                      }
                      verifiedPdfPageCount={0}
                    />

                    {/* Podcast Timed Cues vs Untimed Show-Notes Guide */}
                    {selectedItem.partition === 'podcast' &&
                      selectedItem.transcript.length > 0 && (
                        <section style={{ marginTop: '28px' }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              marginBottom: '8px',
                            }}
                          >
                            <h3
                              style={{
                                margin: 0,
                                fontFamily: 'var(--font-serif)',
                                fontSize: '18px',
                              }}
                            >
                              {selectedItem.transcriptKind === 'timed'
                                ? '时间轴逐字稿（点击时间戳同步跳转音频）'
                                : 'Untimed Episode Guide (From Show Notes)'}
                            </h3>
                            <span
                              className={`prov-pill ${
                                selectedItem.transcriptKind === 'timed' ? 'verified' : 'info'
                              }`}
                            >
                              {selectedItem.transcriptKind === 'timed'
                                ? 'Verified VTT/SRT/JSON Timestamps'
                                : '无口播时间戳 · 绝不伪造合成时间码'}
                            </span>
                          </div>

                          <div className="transcript-list">
                            {selectedItem.transcript.map((seg, idx) => (
                              <div key={`${idx}-${seg.startSec ?? 'u'}`} className="transcript-row">
                                {selectedItem.transcriptKind === 'timed' &&
                                seg.startSec !== null &&
                                hasPlayablePodcastAudio ? (
                                  <button
                                    type="button"
                                    className="transcript-seek-btn"
                                    onClick={() => {
                                      setActivePodcastEpisode(selectedItem);
                                      setPodcastSeekRequest({
                                        sec: seg.startSec!,
                                        nonce: Date.now(),
                                      });
                                    }}
                                  >
                                    ▶ {formatClockSeconds(seg.startSec)}
                                  </button>
                                ) : (
                                  <span className="keycap" style={{ flexShrink: 0 }}>
                                    §{idx + 1}
                                  </span>
                                )}
                                <div style={{ fontSize: '14px', lineHeight: 1.55 }}>
                                  {seg.speaker && (
                                    <strong style={{ marginRight: '6px' }}>{seg.speaker}:</strong>
                                  )}
                                  {seg.text}
                                </div>
                              </div>
                            ))}
                          </div>
                        </section>
                      )}
                  </article>
                </div>
              ) : (
                <div
                  style={{
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--ink-tertiary)',
                    fontSize: '14px',
                  }}
                >
                  从左侧订阅流选择一篇论文、视频、播客或专栏开始精读
                </div>
              )}
            </div>
          </>
        )}

        <PodcastAudioBar
          episode={activePodcastEpisode}
          seekRequest={podcastSeekRequest}
          playToggleNonce={podcastPlayToggleNonce}
          onClose={() => setActivePodcastEpisode(null)}
        />
      </main>

      {/* ─── Zone 4: DSH Agent Copilot (340px Docked / Drawer <1360px) ──── */}
      <CopilotPane
        isOpen={isCopilotOpen}
        isDrawerMode={isCompactViewport}
        isTopmostOverlay={!isCompactViewport || topmostOverlay === 'copilot-drawer'}
        stackZIndex={getLayerZIndex('copilot-drawer')}
        selectedItem={effectiveCopilotItem}
        contextMode={activeCopilotContextKind}
        thread={displayedCopilotThread}
        dshStatus={dshStatus}
        dshProgress={activeCopilotProgress}
        settings={settings}
        isAsking={isActiveCopilotAsking}
        onChangeContextMode={setCopilotContextMode}
        onChangeModel={(model) => void handleSaveWorkbenchSettings({ dshModel: model })}
        onAskQuestion={(question) => {
          const reqSeq = ++copilotAskSeqRef.current;
          const contextKind = activeCopilotContextKind;
          const contextId = activeCopilotContextId;
          const expectedKey = `${contextKind}:${contextId}`;
          const expectedPurgeGen = copilotPurgeGenRef.current;

          activeCopilotReqKeyRef.current = expectedKey;
          setAskingCopilotSeqByContext((prev) => ({ ...prev, [expectedKey]: reqSeq }));
          setCopilotProgressByContext((prev) => ({
            ...prev,
            [expectedKey]: {
              phase: 'starting',
              snippet: '零工具研究副驾准备中…',
              scope: 'copilot',
              targetId: expectedKey,
            },
          }));
          void api
            .askCopilot({ contextKind, contextId, question })
            .then((res) => {
              if (
                expectedPurgeGen === copilotPurgeGenRef.current
              ) {
                setCopilotThreadState((prev) =>
                  activeCopilotKeyRef.current === expectedKey
                    ? { contextKey: expectedKey, messages: res.thread }
                    : prev
                );
              }
              if (res.fallbackReason && expectedPurgeGen === copilotPurgeGenRef.current) {
                showToast(`副驾已由本地确定性引擎回答 (${res.fallbackReason})`);
              }
            })
            .catch((err) => {
              if (expectedPurgeGen === copilotPurgeGenRef.current) {
                showToast(`副驾提问异常: ${err instanceof Error ? err.message : String(err)}`);
              }
            })
            .finally(() => {
              if (activeCopilotReqKeyRef.current === expectedKey) {
                activeCopilotReqKeyRef.current = null;
              }
              setCopilotProgressByContext((prev) => {
                const next = { ...prev };
                delete next[expectedKey];
                return next;
              });
              setAskingCopilotSeqByContext((prev) => {
                if (prev[expectedKey] !== reqSeq) return prev;
                const next = { ...prev };
                delete next[expectedKey];
                return next;
              });
            });
        }}
        onClose={() => setIsCopilotOpen(false)}
      />

      {/* ─── Focus-Trapped Ordered Overlays (`P1-24`) ───────────────────── */}
      <SourcesImportModal
        isOpen={isSourcesModalOpen}
        isTopmost={topmostOverlay === 'sources'}
        stackZIndex={getLayerZIndex('sources')}
        sources={sources}
        ambiguousPodcasts={ambiguousPodcasts}
        isBusy={isSyncing}
        onAddManualSource={async (payload) => {
          beginSyncActivity();
          try {
            const res = await api.addSource(payload);
            setUnreadCounts(res.unreadCounts);
            const groupKey = `addSource:${res.source.id}`;
            const opGen = advanceDiagnosticGroupGen(groupKey);
            if (res.syncRes?.error) {
              updateSyncDiagnosticGroup(
                groupKey,
                [`${res.source.title}: ${res.syncRes.error}`],
                { kind: 'syncSources', groupKey, sourceIds: [res.source.id] },
                opGen
              );
              showToast(
                `已保存订阅源「${res.source.title}」，但首次拉取失败：${res.syncRes.error}`
              );
            } else {
              updateSyncDiagnosticGroup(
                groupKey,
                [],
                {
                  kind: 'syncSources',
                  groupKey,
                  sourceIds: [res.source.id],
                },
                opGen
              );
              showToast(`已接入并同步订阅源：${res.source.title} (${res.syncRes.count} 条)`);
            }
            try {
              const nextSources = await api.listSources(false);
              setSources(nextSources);
              setLastSyncedAt(deriveLatestSourceSyncTimestamp(nextSources));
              await reloadItems();
            } catch {
              // Keep committed manual-source diagnostic state intact
            }
            return true;
          } catch (err) {
            showToast(`添加订阅源失败: ${err instanceof Error ? err.message : String(err)}`);
            return false;
          } finally {
            endSyncActivity();
          }
        }}
        onUnsubscribeSource={(sourceId) => {
          void api
            .unsubscribeSource(sourceId)
            .then(async (res) => {
              setUnreadCounts(res.unreadCounts);
              setSources(await api.listSources(false));
              await reloadItems();
              showToast('已软取消订阅（星标内容与历史 AI 摘要均完好保留）');
            })
            .catch((err) =>
              showToast(`取消订阅失败: ${err instanceof Error ? err.message : String(err)}`)
            );
        }}
        onSyncSession={(plat) => void handleSessionSync(plat)}
        onImportOpmlOrCsv={async (format, content) => {
          const importGroupKey = computeImportDiagnosticGroupKey(format, content);
          const opGen = beginDiagnosticGroupOp(importGroupKey);
          beginSyncActivity();
          try {
            const res = await api.importOpmlOrCsv(format, content);
            if (!isDiagnosticGroupCurrent(importGroupKey, opGen)) {
              return true;
            }
            setUnreadCounts(res.unreadCounts);
            // Commit import diagnostics IMMEDIATELY before `listSources` / `reloadItems` refresh (`P1-17-A`)
            const immediateFailedIds = res.failedSourceIds ?? [];
            updateSyncDiagnosticGroup(
              importGroupKey,
              res.syncErrors ?? [],
              immediateFailedIds.length > 0
                ? { kind: 'syncSources', groupKey: importGroupKey, sourceIds: immediateFailedIds }
                : { kind: 'importPayload', groupKey: importGroupKey, format, content },
              opGen
            );
            try {
              const nextSources = await api.listSources(false);
              if (isDiagnosticGroupCurrent(importGroupKey, opGen)) {
                setSources(nextSources);
                setLastSyncedAt(deriveLatestSourceSyncTimestamp(nextSources));
                if (
                  res.failedSourceIds === undefined &&
                  (res.syncErrors?.length ?? 0) > 0
                ) {
                  const fallbackFailedIds = nextSources
                    .filter((s) => Boolean(s.lastError))
                    .map((s) => s.id);
                  if (fallbackFailedIds.length > 0) {
                    updateSyncDiagnosticGroup(
                      importGroupKey,
                      res.syncErrors ?? [],
                      {
                        kind: 'syncSources',
                        groupKey: importGroupKey,
                        sourceIds: fallbackFailedIds,
                      },
                      opGen
                    );
                  }
                }
                await reloadItems();
              }
            } catch {
              // Keep immediately committed `immediateFailedIds` diagnostic target intact (`P1-17`)
            }
            const admitted = res.imported + res.updated;
            if (admitted === 0) {
              showToast(`未导入有效订阅源（共跳过 ${res.skipped} 项），已为您保留输入内容`);
              return false;
            }
            const failNote =
              res.syncFailed && res.syncFailed > 0
                ? `（其中 ${res.syncFailed} 个源首次拉取失败，已记录至同步提示栏）`
                : '';
            showToast(
              `批量导入完成：新增 ${res.imported} 个源，更新 ${res.updated} 个源（跳过 ${res.skipped} 项）${failNote}`
            );
            return true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            updateSyncDiagnosticGroup(
              importGroupKey,
              [msg],
              {
                kind: 'importPayload',
                groupKey: importGroupKey,
                format,
                content,
              },
              opGen
            );
            showToast(`批量导入异常: ${msg}`);
            return false;
          } finally {
            endDiagnosticGroupOp(importGroupKey);
            endSyncActivity();
          }
        }}
        onResolveAmbiguous={(candidateId, option) => {
          beginSyncActivity();
          void api
            .resolveAmbiguousPodcast({
              title: option.title,
              feedUrl: option.feedUrl,
              siteUrl: option.siteUrl,
              artworkUrl: option.artworkUrl,
            })
            .then(async (res) => {
              setAmbiguousPodcasts((prev) =>
                prev.filter((c) => c.candidateId !== candidateId)
              );
              setUnreadCounts(res.unreadCounts);
              setSources(await api.listSources(false));
              await reloadItems();
              showToast(`已确认并接入播客 RSS：${option.title}`);
            })
            .catch((err) =>
              showToast(`确认播客 RSS 失败: ${err instanceof Error ? err.message : String(err)}`)
            )
            .finally(() => endSyncActivity());
        }}
        onDismissAmbiguous={(candidateId) =>
          setAmbiguousPodcasts((prev) => prev.filter((c) => c.candidateId !== candidateId))
        }
        onValidationError={(msg) => showToast(msg)}
        onClose={() => setIsSourcesModalOpen(false)}
      />

      <SettingsModal
        isOpen={isSettingsModalOpen}
        isTopmost={topmostOverlay === 'settings'}
        stackZIndex={getLayerZIndex('settings')}
        settings={settings}
        dshStatus={dshStatus}
        telegramVault={telegramVault}
        onSaveSettings={(patch) => handleSaveWorkbenchSettings(patch, true)}
        onSaveTelegramVault={(creds) => {
          void api
            .saveTelegramVault(creds)
            .then((status) => {
              setTelegramVault(status);
              showToast(
                `Telegram 凭据已通过系统密钥环 (${status.backend}) 0600 加密保存 (chat_id=${
                  status.allowedChatId ?? ''
                })`
              );
            })
            .catch((err) =>
              showToast(`密钥环存储拒绝: ${err instanceof Error ? err.message : String(err)}`)
            );
        }}
        onClearTelegramVault={() => {
          void api.clearTelegramVault().then((status) => {
            setTelegramVault(status);
            showToast('已清除本地加密 Telegram 私钥凭据');
          });
        }}
        onPurgeCopilotHistory={() => {
          copilotPurgeGenRef.current += 1;
          copilotAskSeqRef.current += 1;
          activeCopilotReqKeyRef.current = null;
          setAskingCopilotSeqByContext({});
          setCopilotProgressByContext({});
          setCopilotThreadState({ contextKey: '', messages: [] });
          void api.purgeCopilotHistory().then(() => {
            setCopilotThreadState({ contextKey: '', messages: [] });
            showToast('已彻底清空本地 SQLite 中的 AI 副驾对话历史（进行中请求亦已作废）');
          });
        }}
        onClose={() => setIsSettingsModalOpen(false)}
      />

      <CommandPaletteModal
        isOpen={isCommandPaletteOpen}
        isTopmost={topmostOverlay === 'palette'}
        stackZIndex={getLayerZIndex('palette')}
        commands={paletteCommands}
        items={items}
        onSelectItem={(item) => void handleSelectFeedItem(item)}
        onClose={() => setIsCommandPaletteOpen(false)}
      />

      {toastText && (
        <div className="toast-banner" role="status" aria-live="polite">
          {toastText}
        </div>
      )}
    </div>
  );
};
