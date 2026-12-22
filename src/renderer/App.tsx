import {
  ArrowLeft,
  CalendarDays,
  BookOpen,
  ChevronDown,
  Compass,
  Download,
  ExternalLink,
  FileText,
  Headphones,
  Layers,
  MessageSquare,
  Orbit,
  PanelLeft,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Star,
  Tv,
  Palette,
  Package,
  Hash,
  Rows3,
} from 'lucide-react';
import {
  Language,
  displaySource,
  subscriptionError,
  syncProblem,
  indexSyncDiagnostics,
  diagnosticEntry,
  feedEntries,
  sessionEntries,
  type DiagnosticInput,
  syncTotals,
  dictionaries,
  hubTitle,
  timestamp,
  byline,
  takeaway,
  clean,
} from './i18n/index.js';
import {
  SubscriptionWizard,
  providers,
  platforms,
  SessionInfo,
} from './components/SubscriptionWizard.js';
import {
  HighlightsCard,
  HubForm,
  Packs,
  themeOptions,
  actionLabel,
  type Plugins,
  type Themes,
} from './components/Research.js';
import type {
  Provider,
  SessionStatus,
  SyncProgress,
  WorkbenchApi,
} from '../shared/ipc-contract.js';
import type {
  SessionSyncReport,
  SessionDiscoveryReport,
  SessionSelection,
} from '../shared/types.js';
import type {
  StreamScope,
  StreamQuery,
  StreamPage,
  Analysis,
  Briefing,
  InterestHub,
  MarkdownInput,
  QuestionInput,
} from '../shared/workbench.js';
import {
  briefingRange,
  isGitHubRelease,
  needsChineseTranslation,
  takeawayBody,
} from '../shared/reading.js';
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
  SourceRecord,
  SyncFailure,
  WorkbenchSettings,
} from '../shared/types.js';
import { usePaneResizers } from './components/PaneResizers.js';
import { AssistantPane } from './components/CopilotPane.js';
import { DiscoveryTuner } from './components/DiscoveryTuner.js';
import { MarkdownArticle } from './components/MarkdownArticle.js';
import { feedFailure } from '../shared/types.js';
import { groupMessageThreads, threadKey, whatsAppMismatch } from '../shared/messages.js';
import { Notifications } from './components/Notifications.js';
import { MessagingInboxStage, ThreadRow, type ReplyDraft } from './components/MessagingInbox.js';
import {
  CommandPaletteModal,
  type PaletteCommand,
  SettingsModal,
  Dialog,
} from './components/Overlays.js';
import { PodcastAudioBar } from './components/PodcastAudioBar.js';
import { shouldSuppressWorkbenchSingleKeyShortcut } from './design-tokens.js';
import { parseStrictPublicHttpsUrl } from '../shared/url-policy.js';
import { formatClockSeconds, getMeridianApi } from './meridian-api.js';

const DEFAULT_WORKBENCH_SETTINGS: WorkbenchSettings = {
  theme: 'dark',
  autoTranslateCover: true,
  sidebarWidth: null,
  streamWidth: null,
  assistantWidth: null,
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
    detail: '',
    capturedCount: 0,
    lastEventAt: null,
  },
  telegram: {
    platform: 'telegram',
    bridgeType: 'telegram_public_web',
    state: 'active',
    detail: '',
    capturedCount: 0,
    lastEventAt: null,
  },
  whatsapp: {
    platform: 'whatsapp',
    bridgeType: 'dbus_passive',
    state: 'active',
    detail: '',
    capturedCount: 0,
    lastEventAt: null,
  },
};

const PARTITIONS = [
  'all',
  'video',
  'podcast',
  'newsletter',
  'paper',
  'discovery',
  'messages',
] as const;
const icons = {
  all: Layers,
  video: Tv,
  podcast: Headphones,
  newsletter: BookOpen,
  paper: FileText,
  discovery: Compass,
  messages: MessageSquare,
};
const venues = ['OSDI', 'NSDI', 'arXiv Systems', 'arXiv AI'];
type OverlayLayerId =
  | 'copilot-drawer'
  | 'side'
  | 'dialog'
  | 'export'
  | 'sources'
  | 'settings'
  | 'palette'
  | 'notifications';
function selectionId(key: string) {
  let a = 0x811c9dc5,
    b = 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619);
    b = Math.imul(b ^ key.charCodeAt(i), 0x85ebca6b);
  }
  return 'selection-' + (a >>> 0).toString(16) + '-' + (b >>> 0).toString(16);
}
type SyncRetryTarget =
  | { kind: 'syncAll' }
  | { kind: 'syncSources'; groupKey: string; sourceIds: string[] }
  | { kind: 'importPayload'; groupKey: string; format: 'opml' | 'youtube_csv'; content: string }
  | { kind: 'sessionSync'; platform: 'bilibili' | 'youtube' | 'spotify' }
  | { kind: 'telegram' };

interface SyncDiagnosticGroup {
  key: string;
  messages: SyncFailure[];
  retryTarget: SyncRetryTarget;
}

// A session import describes only its selection. Keep one outstanding failure
// per source across selections, but replace provider warnings with the latest.
function mergeSessionGroup(
  previous: SyncDiagnosticGroup | undefined,
  next: SyncDiagnosticGroup,
  fallback: string
): SyncDiagnosticGroup {
  const feeds = new Map<string, SyncFailure>();
  for (const entry of previous?.messages ?? [])
    if (entry.sourceId) feeds.set(entry.sourceId, entry);
  for (const entry of next.messages) if (entry.sourceId) feeds.set(entry.sourceId, entry);
  if (next.retryTarget.kind === 'syncSources') {
    for (const id of next.retryTarget.sourceIds)
      if (!feeds.has(id)) feeds.set(id, diagnosticEntry(fallback, id));
  }
  if (!feeds.size) return next;
  return {
    key: next.key,
    messages: [...next.messages.filter((entry) => !entry.sourceId), ...feeds.values()],
    retryTarget: { kind: 'syncSources', groupKey: next.key, sourceIds: [...feeds.keys()] },
  };
}

function resolveSessionFeeds(groups: SyncDiagnosticGroup[], succeeded: Set<string>) {
  if (!succeeded.size) return groups;
  return groups.flatMap((group) => {
    const target = group.retryTarget;
    if (!group.key.startsWith('session:') || target.kind !== 'syncSources') return [group];
    const sourceIds = target.sourceIds.filter((id) => !succeeded.has(id));
    if (sourceIds.length === target.sourceIds.length) return [group];
    const messages = group.messages.filter(
      (entry) => !entry.sourceId || !succeeded.has(entry.sourceId)
    );
    if (!messages.length) return [];
    const retryTarget: SyncRetryTarget = sourceIds.length
      ? { ...target, sourceIds }
      : { kind: 'sessionSync', platform: group.key.slice(8) as Provider };
    return [{ ...group, messages, retryTarget }];
  });
}

// The wizard and notifications must always retry the same IDs. The latest
// import supplies the counts and provider warnings, the group supplies feeds.
function sessionReportWithFeeds(report: SessionSyncReport, group?: SyncDiagnosticGroup) {
  const failures = group?.messages.filter((entry) => entry.sourceId) ?? [];
  const providerErrors = sessionEntries(report).filter((entry) => !entry.sourceId);
  const feedErrors = failures.map((entry) => entry.raw);
  const providerFailures = Math.max(
    0,
    (report.failed ?? 0) - (report.failedSourceIds?.length ?? 0)
  );
  return {
    ...report,
    failed: providerFailures + failures.length,
    failedSourceIds: failures.map((entry) => entry.sourceId!),
    failures,
    feedErrors,
    warnings: [...providerErrors.map((entry) => entry.raw), ...feedErrors],
  };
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

function playableVideo(item: FeedItem) {
  return item.partition === 'video' && ['youtube', 'bilibili'].includes(item.platform);
}

function videoIdentity(rawUrl: string) {
  if (!URL.canParse(rawUrl)) return rawUrl;
  const { hostname, pathname, searchParams } = new URL(rawUrl);
  if (hostname === 'youtu.be') return 'youtube:' + pathname.split('/')[1];
  if (/(^|\.)youtube\.com$/.test(hostname)) {
    const id = searchParams.get('v') ?? pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/)?.[1];
    if (id) return 'youtube:' + id;
  }
  if (/(^|\.)bilibili\.com$/.test(hostname)) {
    const id = pathname.match(/\/video\/(BV[a-zA-Z0-9]+|av\d+)(?:\/|$)/i)?.[1];
    if (id) return 'bilibili:' + id;
  }
  return rawUrl;
}

function needsVideoLoad(item: FeedItem, stage: StageSession, currentUrl: string | null) {
  return (
    stage.mode !== 'embed' ||
    stage.ownerItemId !== item.id ||
    videoIdentity(currentUrl || stage.url) !== videoIdentity(item.url)
  );
}

function isPaper(item: FeedItem) {
  return item.partition === 'paper' || item.medium === 'document' || item.medium === 'paper';
}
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

  const [feedState, setFeedState] = React.useState<'idle' | 'loading' | 'failed'>('idle');
  const [candidateErrors, setCandidateErrors] = React.useState<Record<string, string>>({});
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
  const [discoverySettings, setDiscoverySettings] = React.useState<DiscoverySettings>(
    DEFAULT_DISCOVERY_SETTINGS
  );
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
  const [isNotificationsOpen, setNotificationsOpen] = React.useState(false);
  const [discovery, setDiscovery] = React.useState<SessionDiscoveryReport>();
  const discoveryEpoch = React.useRef(0);
  const [settingsSection, setSettingsSection] = React.useState<'general' | 'bridges'>('general');
  const diagnosticGroupGenRef = React.useRef<Record<string, number>>({});
  const inFlightDiagnosticOpsRef = React.useRef<Record<string, number>>({});

  const advanceDiagnosticGroupGen = React.useCallback((key: string): number => {
    const next = (diagnosticGroupGenRef.current[key] ?? 0) + 1;
    diagnosticGroupGenRef.current[key] = next;
    return next;
  }, []);

  const beginDiagnosticGroupOp = React.useCallback(
    (key: string): number => {
      inFlightDiagnosticOpsRef.current[key] = (inFlightDiagnosticOpsRef.current[key] ?? 0) + 1;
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
      messages: DiagnosticInput[],
      retryTarget: SyncRetryTarget,
      expectedGen?: number,
      succeededSourceIds: string[] = []
    ) => {
      if (expectedGen !== undefined) {
        if ((diagnosticGroupGenRef.current[key] ?? 0) !== expectedGen) {
          return;
        }
      } else {
        diagnosticGroupGenRef.current[key] = (diagnosticGroupGenRef.current[key] ?? 0) + 1;
      }
      const distinct = new Map<string, SyncFailure>();
      for (const message of messages) {
        const entry = diagnosticEntry(message);
        if (entry.raw)
          distinct.set(JSON.stringify([entry.sourceId, entry.provider, entry.raw]), entry);
      }
      const cleaned = [...distinct.values()];
      const succeeded = new Set(succeededSourceIds);
      const fallback = text.current.failed;
      setSyncDiagnosticGroups((prev) => {
        const groups = resolveSessionFeeds(prev, succeeded);
        const rest = groups.filter((g) => g.key !== key);
        const next = { key, messages: cleaned, retryTarget };
        const group = key.startsWith('session:')
          ? mergeSessionGroup(groups.find((g) => g.key === key), next, fallback)
          : next;
        if (group.messages.length === 0) {
          if (rest.length === 0) {
            setNotificationsOpen(false);
          }
          return rest;
        }
        // Preserve ALL unresolved retry targets and ALL diagnostic messages in storage without truncation (`P1-17`);
        // presentation limits apply exclusively in JSX rendering.
        return [group, ...rest];
      });
    },
    []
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
  const [messagePlatformFilter, setMessagePlatformFilter] = React.useState<MessagePlatform | 'all'>(
    'all'
  );

  const [items, setItems] = React.useState<FeedItem[]>([]);
  const [selectedItemId, setSelectedItemId] = React.useState<string | null>(null);
  const [allMessages, setAllMessages] = React.useState<MessageRecord[]>([]);
  const [selectedThreadKey, setSelectedThreadKey] = React.useState<string | null>(null);
  const messageRevision = React.useRef(0);
  const activeThread = React.useRef<string | null>(null);
  const [sources, setSources] = React.useState<SourceRecord[]>([]);
  const [ambiguousPodcasts, setAmbiguousPodcasts] = React.useState<AmbiguousPodcastCandidate[]>([]);
  function dismissCandidate(id: string) {
    setAmbiguousPodcasts((prev) => prev.filter((c) => c.candidateId !== id));
    setCandidateErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }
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
  const isHtmlFullscreen = Boolean(stageSnapshot.htmlFullscreen && stageSession.mode === 'embed');
  const [fullscreenPeek, setFullscreenPeek] = React.useState<'left' | 'right' | null>(null);
  React.useLayoutEffect(() => {
    if (!isHtmlFullscreen) setFullscreenPeek(null);
  }, [isHtmlFullscreen]);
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
  const [isCopilotOpen, setIsCopilotOpen] = React.useState(false);
  const [copilotContextMode, setCopilotContextMode] =
    React.useState<QuestionInput['contextKind']>('item');
  const [copilotThreadState, setCopilotThreadState] = React.useState<{
    contextKey: string;
    messages: CopilotMessage[];
  }>({ contextKey: '', messages: [] });
  const [askingCopilotSeqByContext, setAskingCopilotSeqByContext] = React.useState<
    Record<string, number>
  >({});

  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = React.useState(false);
  const [returnToLogin, setReturnToLogin] = React.useState(false);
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
  const [discoveryEmpty, setDiscoveryEmpty] = React.useState(false);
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

  const locale = settings.locale ?? 'zh-CN',
    t = dictionaries[locale];
  const diagnostics = React.useMemo(() => {
    const byId = new Map(sources.map((s) => [s.id, s]));
    const issues = syncDiagnosticGroups.flatMap((group) =>
      group.messages.map((entry) => {
        // Legacy syncAll diagnostics use the stable ID as the prefix.
        const source = byId.get(entry.sourceId ?? (group.key === 'syncAll' ? entry.label : ''));
        return {
          ...entry,
          op: group.key,
          sourceId: entry.sourceId ?? source?.id,
          label: source?.title ?? entry.label,
          provider: entry.provider || source?.platform || '',
        };
      })
    );
    const { groups, keys } = indexSyncDiagnostics(issues, t);
    return { groups, issues: issues.map((entry) => ({ ...entry, key: keys.get(entry) })) };
  }, [sources, syncDiagnosticGroups, t]);

  const autoTranslate = locale === 'zh-CN' && settings.autoTranslateCover !== false;
  const coverTitle = (item: FeedItem) => (autoTranslate && item.translatedTitle) || item.title;
  const coverTakeaway = (item: FeedItem) =>
    takeaway(
      autoTranslate && item.translatedTakeaway
        ? { ...item, takeaway: item.translatedTakeaway }
        : item,
      t
    );
  const text = React.useRef(t);
  text.current = t;
  const [view, setView] = React.useState<'today' | 'all' | 'starred' | 'hub'>('today');
  const [hubId, setHubId] = React.useState('');
  const [hubs, setHubs] = React.useState<InterestHub[]>([]),
    [counts, setCounts] = React.useState<Record<string, number>>({});
  const [bridges, setBridges] = React.useState<
    Awaited<ReturnType<WorkbenchApi['listBridgeSources']>>
  >([]);
  const [plugins, setPlugins] = React.useState<Plugins>([]),
    [themes, setThemes] = React.useState<Themes>([]);
  const [revision, bump] = React.useReducer((n) => n + 1, 0);
  const [coverRevision, bumpCovers] = React.useReducer((n) => n + 1, 0);
  const [mobile, setMobile] = React.useState(window.innerWidth < 980),
    [sideOpen, showSide] = React.useState(false),
    [reading, read] = React.useState(false);
  const [dialog, openDialog] = React.useState<
    'theme' | 'packs' | 'edit' | 'newHub' | 'history' | 'result' | null
  >(null);
  const [note, share] = React.useState<MarkdownInput | null>(null);
  const [history, setHistory] = React.useState<Briefing[]>([]);
  const [analysis, setAnalysis] = React.useState<{
    title: string;
    result: Analysis;
    regenerate?: (locale: 'zh-CN' | 'en-US') => Promise<Analysis>;
  }>();
  const [deleteId, setDeleteId] = React.useState('');
  const [extracting, setExtracting] = React.useState(false);
  const [batchStatus, setBatchStatus] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const job = React.useRef(0);
  const [sessions, setSessions] = React.useState<Partial<Record<Provider, SessionStatus>>>({});
  const [progress, setProgress] = React.useState<Partial<Record<Provider, SyncProgress>>>({});
  const [latestReports, setLatestReports] = React.useState<
    Partial<Record<Provider, SessionSyncReport>>
  >({});
  const reports = React.useMemo(() => {
    const current = { ...latestReports };
    for (const platform of platforms) {
      const report = current[platform];
      if (report)
        current[platform] = sessionReportWithFeeds(
          report,
          syncDiagnosticGroups.find((g) => g.key === 'session:' + platform)
        );
    }
    return current;
  }, [latestReports, syncDiagnosticGroups]);
  const [selection, select] = React.useState<FeedItem[]>([]);
  const lastChecked = React.useRef('');
  const drafts = React.useRef(new Map<string, ReplyDraft>());
  const [folded, fold] = React.useState<string[]>([]);
  const [sourceGroup, pickSource] = React.useState<string>();
  const [sourceLabels, setSourceLabels] = React.useState<Record<string, string>>({});
  const [sourceGroups, setSourceGroups] = React.useState<string[]>([]);
  const [page, setPage] = React.useState<StreamPage>();
  const [loadingPage, setLoadingPage] = React.useState(true);

  const [linked, link] = React.useState<FeedItem | null>(null);
  const hub = hubs.find((h) => h.id === hubId);
  const venue = activePartition === 'paper' && paperVenueFilter !== 'all' ? paperVenueFilter : null;
  const scope: StreamScope = hubId
    ? { kind: 'hub', hubId }
    : venue
      ? { kind: 'venue', venue }
      : activePartition === 'all'
        ? { kind: view === 'today' ? 'today' : view === 'starred' ? 'starred' : 'all' }
        : {
            kind: 'medium',
            medium:
              activePartition === 'paper'
                ? 'paper'
                : activePartition === 'video'
                  ? 'video'
                  : activePartition === 'podcast'
                    ? 'audio'
                    : 'article',
          };
  const groupBy = settings.groupBy ?? 'date',
    density = settings.density ?? 'comfortable';
  const query: StreamQuery = {
    scope,
    locale,
    groupBy,
    unreadOnly,
    starredOnly,
    searchQuery: searchQuery.trim().slice(0, 256) || undefined,
    sourceGroup,
    limit: 60,
  };
  const heading = hub
    ? hubTitle(hub, locale)
    : (venue ??
      (activePartition === 'all'
        ? view === 'starred'
          ? t.starred
          : view === 'today'
            ? t.today
            : t.all
        : t[activePartition]));
  const [hubMessages, setHubMessages] = React.useState<MessageRecord[]>([]);
  const isStream = activePartition !== 'discovery' && activePartition !== 'messages';
  // Locale only changes presentation. Keep the current cursor, folds and scroll container.
  const queryKey = JSON.stringify({
    activePartition,
    includeFilteredDiscovery,
    ...query,
    locale: undefined,
  });
  const [loadedQueryKey, setLoadedQueryKey] = React.useState<string>();
  const sameStream = loadedQueryKey === queryKey;
  const [hubPending, setHubPending] = React.useState(false);
  // Preserve a global result when opening the reader from the messages workspace.
  const pendingCitation = React.useRef<FeedItem | null>(null);
  const catalogSeq = React.useRef(0);
  const bridgeSeq = React.useRef(0);
  const reloadBridges = React.useCallback(async () => {
    if (!api.listBridgeSources) return;
    const seq = ++bridgeSeq.current;
    const next = await api.listBridgeSources();
    if (seq === bridgeSeq.current) setBridges(next);
  }, [api]);
  React.useEffect(() => {
    if (dialog === 'newHub' || dialog === 'edit')
      void reloadBridges().catch(() => showToast(text.current.failed));
  }, [dialog, reloadBridges, showToast]);
  const reloadCatalog = React.useCallback(async () => {
    const seq = ++catalogSeq.current;
    if (!api.listHubs) return;
    const [h, p, th] = await Promise.all([
      api.listHubs(),
      api.listPlugins(),
      api.listThemes(),
      reloadBridges(),
    ]);
    if (seq === catalogSeq.current) {
      setHubs(h);
      setPlugins(p);
      setThemes(th);
      bump();
    }
  }, [api, reloadBridges]);
  React.useEffect(() => {
    if (!booting && !bootError) void reloadCatalog().catch(() => showToast(text.current.failed));
  }, [booting, bootError, sources, reloadCatalog, showToast]);
  React.useEffect(() => {
    let current = true;
    if (api.queryStream)
      void Promise.all(
        hubs.map(async (h) => {
          const counts = await api.queryStream({ scope: { kind: 'hub', hubId: h.id }, limit: 1 });
          return [h.id, counts.unread + (counts.messageUnread ?? 0)] as const;
        })
      )
        .then((values) => {
          if (current) setCounts(Object.fromEntries(values));
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [api, hubs, unreadCounts]);
  React.useEffect(() => {
    let current = true;
    const load = !!hubId && !!api.listHubMessages && !starredOnly && !sourceGroup;
    setHubPending(load);
    setHubMessages([]);
    if (load)
      void api
        .listHubMessages({ hubId, searchQuery: query.searchQuery, unreadOnly })
        .then((list) => {
          if (current) setHubMessages(list);
        })
        .catch(() => {
          if (current) showToast(text.current.failed);
        })
        .finally(() => {
          if (current) setHubPending(false);
        });
    return () => {
      current = false;
    };
  }, [api, hubs, hubId, unreadCounts, query.searchQuery, unreadOnly, starredOnly, sourceGroup]);
  React.useEffect(() => {
    const off = api.onSessionStatus?.((v) => setSessions((s) => ({ ...s, [v.platform]: v })));
    const stop = api.onSyncProgress?.((p) => {
      if (p.platform !== 'feeds') setProgress((prev) => ({ ...prev, [p.platform]: p }));
    });
    return () => {
      off?.();
      stop?.();
    };
  }, [api]);
  React.useEffect(() => {
    let live = true;
    if (isSourcesModalOpen)
      for (const id of platforms)
        void api
          .getSessionStatus?.(id)
          .then((v) => {
            if (live) setSessions((s) => ({ ...s, [id]: v }));
          })
          .catch(() => {});
    return () => {
      live = false;
    };
  }, [api, isSourcesModalOpen]);
  function navigate(part: PartitionId, next: typeof view = 'all', id = '', conference = 'all') {
    stageNavSeqRef.current++;
    if (stageSessionRef.current.mode === 'embed') handleCloseEmbeddedStage();
    if (
      part !== activePartition ||
      id !== hubId ||
      view !== next ||
      conference !== paperVenueFilter
    )
      setSelectedItemId(null);
    if (part !== activePartition) setDiscoveryEmpty(false);
    if (part !== activePartition || id !== hubId) setHubMessages([]);
    setView(next);
    setHubId(id);
    setActivePartition(part);
    setPaperVenueFilter(conference);
    setSearchQuery('');
    setUnreadOnly(false);
    setStarredOnly(next === 'starred');
    setMessagePlatformFilter('all');
    pickSource(undefined);
    fold([]);
    read(false);
    showSide(false);
    link(null);
    setCopilotContextMode('item');
  }
  const [assistantReady, ready] = React.useState(false);
  React.useEffect(() => {
    if (assistantReady && settings.assistantOpen !== isCopilotOpen)
      void handleSaveWorkbenchSettings({ assistantOpen: isCopilotOpen });
  }, [isCopilotOpen, assistantReady]);
  const copilotIsDrawer = !isHtmlFullscreen && isCopilotOpen && isCompactViewport;
  const docked = !isHtmlFullscreen && isCopilotOpen && !isCompactViewport;
  const panes = usePaneResizers(settings, docked, !mobile && !isHtmlFullscreen, t);
  const shielding = !!panes.dragging && stageSession.mode === 'embed';
  // Keep lower layers mounted during nested navigation. A new layer only enters the
  // DOM after Main confirms the hide, including drawer transitions caused by resize.
  const activeLayers: OverlayLayerId[] = [];
  if (copilotIsDrawer) activeLayers.push('copilot-drawer');
  if (sideOpen && mobile) activeLayers.push('side');
  if (isNotificationsOpen) activeLayers.push('notifications');
  if (isSourcesModalOpen) activeLayers.push('sources');
  if (isSettingsModalOpen) activeLayers.push('settings');
  if (dialog) activeLayers.push('dialog');
  if (note) activeLayers.push('export');
  if (isCommandPaletteOpen) activeLayers.push('palette');
  // Keep surviving layers in opening order even if a command replaces the palette.
  const requested = [
    ...overlayOrder.filter((id) => activeLayers.includes(id)),
    ...activeLayers.filter((id) => !overlayOrder.includes(id)),
  ];
  const layers = requested.join(',');
  const occlusionCount = requested.length + Number(shielding);
  React.useLayoutEffect(() => {
    let current = true;
    async function sync() {
      try {
        const ack = await api.setStageOcclusion(occlusionCount);
        if (!current) return;
        if (occlusionCount && ack?.visible !== false) throw Error();
        setOverlayOrder(requested);
      } catch {
        if (current) {
          showToast(text.current.failed);
          for (const id of requested) closeOverlayById(id);
        }
      }
    }
    void sync();
    return () => {
      current = false;
    };
  }, [api, layers, occlusionCount]);
  const visible = (id: OverlayLayerId) => requested.includes(id) && overlayOrder.includes(id);
  const topmostOverlay = requested.at(-1);
  const getLayerZIndex = (id: OverlayLayerId) => 50 + requested.indexOf(id) * 10;
  const closeOverlayById = React.useCallback((id: OverlayLayerId) => {
    if (id === 'notifications') setNotificationsOpen(false);
    if (id === 'palette') setIsCommandPaletteOpen(false);
    if (id === 'sources') {
      discoveryEpoch.current++;
      setIsSourcesModalOpen(false);
      setDiscovery(undefined);
    }
    if (id === 'settings') {
      setSettingsSection('general');
      setIsSettingsModalOpen(false);
    }
    if (id === 'copilot-drawer') setIsCopilotOpen(false);
    if (id === 'side') showSide(false);
    if (id === 'export') share(null);
    if (id === 'dialog') {
      job.current++;
      openDialog(null);
    }
  }, []);
  const layer = (id: OverlayLayerId) => ({
    isOpen: visible(id),
    isTopmost: topmostOverlay === id,
    stackZIndex: getLayerZIndex(id),
    onClose: () => closeOverlayById(id),
  });
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    root.lang = locale;
    document.title = t.app + ' · ' + heading;
    root.setAttribute('data-theme', settings.theme);
    const theme = themes.find((th) => th.id === settings.customThemeId);
    if (theme)
      for (const [key, value] of Object.entries(theme.tokens)) root.style.setProperty(key, value);
    return () => {
      if (theme) for (const key of Object.keys(theme.tokens)) root.style.removeProperty(key);
    };
  }, [settings.theme, settings.customThemeId, themes, locale, heading]);
  React.useEffect(() => {
    const onResize = () => {
      setIsCompactViewport(window.innerWidth < 1360);
      setMobile(window.innerWidth < 980);
      if (window.innerWidth >= 980) showSide(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const selectedItem = React.useMemo(
    () => linked ?? items.find((it) => it.id === selectedItemId) ?? items[0] ?? null,
    [items, selectedItemId, linked]
  );
  // Hydrate only the open card. A list refresh or new selection cancels a stale detail response.
  React.useEffect(() => {
    if (!selectedItem || selectedItem.revision === undefined || selectedItem.detailLoaded) return;
    let cancelled = false;
    void api
      .getItem(selectedItem.id)
      .then((detail) => {
        if (!detail || cancelled || detail.revision !== selectedItem.revision) return;
        setItems((prev) =>
          prev.map((card) =>
            card === selectedItem
              ? {
                  ...card,
                  takeaway: detail.takeaway ?? card.takeaway,
                  translatedTitle: detail.translatedTitle ?? card.translatedTitle,
                  translatedTakeaway: detail.translatedTakeaway ?? card.translatedTakeaway,
                  contentMd: detail.contentMd,
                  transcript: detail.transcript,
                  detailLoaded: true,
                }
              : card
          )
        );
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

  const threads = React.useMemo(() => groupMessageThreads(allMessages), [allMessages]);
  // Filter conversations without dropping the surrounding messages from a match (P1-27).
  const visibleThreads = React.useMemo(
    () =>
      threads.filter(
        (thread) =>
          (messagePlatformFilter === 'all' || thread.platform === messagePlatformFilter) &&
          thread.messages.some((m) =>
            [m.isRedacted ? '' : m.body, m.senderName, m.threadName]
              .join(' ')
              .toLowerCase()
              .includes(searchQuery.trim().toLowerCase())
          )
      ),
    [threads, messagePlatformFilter, searchQuery]
  );
  const selectedThread =
    visibleThreads.find((thread) => thread.key === selectedThreadKey) ?? visibleThreads[0] ?? null;
  const visibleThreadKey = selectedThread?.key ?? null;
  React.useLayoutEffect(() => {
    activeThread.current = visibleThreadKey;
    // Commit even a filtered fallback before the composer can receive input.
    if (activePartition === 'messages' && visibleThreadKey && visibleThreadKey !== selectedThreadKey)
      setSelectedThreadKey(visibleThreadKey);
  }, [activePartition, visibleThreadKey, selectedThreadKey]);
  const selectedMessage =
    selectedThread?.messages.findLast((m) => m.meta.direction !== 'outgoing') ??
    selectedThread?.latestMessage;
  const visibleMessages = React.useMemo(
    () => visibleThreads.map((th) => th.latestMessage),
    [visibleThreads]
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

  const effectiveCopilotItem = activePartition === 'messages' ? null : selectedItem;
  type Context = QuestionInput['contextKind'];
  const contexts: Context[] = [];
  if (activePartition === 'messages' && selectedThread) contexts.push('conversation');
  if (effectiveCopilotItem) contexts.push('item');
  if (hubId) contexts.push('hub');
  if (venue) contexts.push('venue');
  if (selection.length) contexts.push('selection');
  contexts.push('global');
  const activeCopilotContextKind = contexts.includes(copilotContextMode)
    ? copilotContextMode
    : contexts[0];
  const selectionKey = JSON.stringify(selection.map((i) => i.id).sort());
  const activeCopilotContextId =
    activeCopilotContextKind === 'conversation'
      ? selectedThread!.key
      : activeCopilotContextKind === 'item'
        ? effectiveCopilotItem!.id
        : activeCopilotContextKind === 'selection'
          ? selectionId(selectionKey)
          : activeCopilotContextKind === 'hub'
            ? hubId
            : activeCopilotContextKind === 'venue'
              ? venue!
              : 'global';
  const activeCopilotKey = `${activeCopilotContextKind}:${activeCopilotContextId}`;
  const activeCopilotKeyRef = React.useRef(activeCopilotKey);
  activeCopilotKeyRef.current = activeCopilotKey;
  const displayedCopilotThread = React.useMemo(
    () => (copilotThreadState.contextKey === activeCopilotKey ? copilotThreadState.messages : []),
    [activeCopilotKey, copilotThreadState]
  );

  const filters = { activePartition, includeFilteredDiscovery, query, queryKey };
  const liveFiltersRef = React.useRef(filters);
  liveFiltersRef.current = filters;
  const reloadItems = React.useCallback(
    async (cursor?: string, refreshCount = 0) => {
      const seq = ++listLoadSeqRef.current;
      const snap = liveFiltersRef.current;
      const { activePartition: part, query: q } = snap;
      const current = () =>
        seq === listLoadSeqRef.current &&
        liveFiltersRef.current.queryKey === snap.queryKey &&
        (part === 'messages' || liveFiltersRef.current.query.locale === q.locale);
      setLoadingPage(true);
      try {
        if (part === 'messages') {
          const revision = messageRevision.current;
          const list = await api.listMessages();
          if (current()) {
            const changed = revision !== messageRevision.current;
            const selected = activeThread.current;
            setAllMessages((prev) => {
              // Keep the open thread's loaded history and any live messages or
              // successful replies that arrived while the snapshot was in flight.
              const byId = new Map(list.map((m) => [m.id, m]));
              for (const m of prev) {
                if (changed || (threadKey(m) === selected && !byId.has(m.id))) byId.set(m.id, m);
              }
              return [...byId.values()];
            });
          }
          return;
        }
        let list: FeedItem[];
        if (part === 'discovery' || !api.queryStream) {
          list = await api.listItems({
            partition: part,
            venue: q.scope.kind === 'venue' ? q.scope.venue : undefined,
            includeFilteredDiscovery: snap.includeFilteredDiscovery,
            starredOnly: q.starredOnly,
            unreadOnly: q.unreadOnly,
            searchQuery: q.searchQuery,
            limit: 120,
          });
          if (!current()) return;
          // A prior empty stream or an empty search is not an empty discovery ledger.
          setDiscoveryEmpty(
            part === 'discovery' &&
              !q.searchQuery &&
              !q.starredOnly &&
              !q.unreadOnly &&
              !list.length
          );
          setPage(undefined);
        } else {
          const next = await api.queryStream({
            ...q,
            cursor,
            limit: Math.min(300, Math.max(q.limit ?? 60, refreshCount)),
          });
          if (!current()) return;
          if (!q.sourceGroup) setSourceLabels(next.sourceLabels ?? {});
          if (!q.sourceGroup) setSourceGroups(next.sourceGroups ?? next.groups.map((g) => g.key));
          setPage((prev) => {
            if (refreshCount && prev) return prev;
            if (!cursor || !prev) return next;
            const merged = new Map(prev.groups.map((g) => [g.key, g]));
            for (const g of next.groups)
              merged.set(g.key, { ...g, items: [...(merged.get(g.key)?.items ?? []), ...g.items] });
            return { ...next, groups: [...merged.values()] };
          });
          list = next.groups.flatMap((g) => g.items);
        }
        if (!current()) return;
        setLoadedQueryKey(snap.queryKey);
        if (cursor)
          setItems((before) => [
            ...before,
            ...list.filter((i) => !before.some((x) => x.id === i.id)),
          ]);
        else {
          setItems((prev) => {
            if (!refreshCount) return list;
            const fresh = new Map(list.map((item) => [item.id, item]));
            return prev.map((item) => {
              const updated = fresh.get(item.id);
              if (!updated) return item;
              return item.detailLoaded && updated.revision === item.revision
                ? {
                    ...updated,
                    detailLoaded: true,
                    contentMd: item.contentMd,
                    transcript: item.transcript,
                  }
                : updated;
            });
          });
          if (!refreshCount)
            setSelectedItemId((prev) =>
              list.some((i) => i.id === prev) ? prev : (list[0]?.id ?? null)
            );
        }
      } catch {
        if (current()) showToast(text.current.failed);
      } finally {
        if (seq === listLoadSeqRef.current) setLoadingPage(false);
      }
    },
    [api, showToast]
  );
  // Presentation changes keep the loaded cursor, folds, scroll position and active stage.
  const presentation = locale + ':' + autoTranslate;
  const previousPresentation = React.useRef(presentation);
  React.useEffect(() => {
    const changed = previousPresentation.current !== presentation;
    previousPresentation.current = presentation;
    if (!changed || booting || activePartition === 'messages') return;
    void reloadItems(undefined, sameStream ? items.length : 0);
    if (!sameStream || !selectedItem) return;
    let live = true;
    void api
      .getItem(selectedItem.id)
      .then((detail) => {
        if (!live || !detail || selectedItemIdLiveRef.current !== detail.id) return;
        const refresh = (item: FeedItem) =>
          item.id === detail.id && item.revision === detail.revision
            ? {
                ...item,
                takeaway: detail.takeaway ?? item.takeaway,
                translatedTitle: detail.translatedTitle,
                translatedTakeaway: detail.translatedTakeaway,
              }
            : item;
        setItems((list) => list.map(refresh));
        link((item) => item && refresh(item));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [presentation, api, reloadItems]);

  const itemMap = new Map(items.map((i) => [i.id, i]));
  const groups = !sameStream
    ? []
    : page && isStream
      ? page.groups.map((g) => ({ ...g, items: g.items.flatMap((i) => itemMap.get(i.id) ?? []) }))
      : [
          {
            key: 'timeline',
            items,
            total: items.length,
            unread: items.filter((i) => !i.isRead).length,
          },
        ];
  const visibleCards = groups.flatMap((g) => (folded.includes(g.key) ? [] : g.items));
  const translating = React.useRef(new Set<string>());
  const attempted = React.useRef(new Map<string, number>());
  React.useEffect(() => {
    attempted.current.clear();
  }, [queryKey, autoTranslate, isOnline]);
  React.useEffect(() => {
    if (
      !sameStream ||
      !autoTranslate ||
      !isOnline ||
      !api.translateVisibleItems ||
      activePartition === 'messages'
    )
      return;
    const candidates = new Map<string, FeedItem>();
    for (const item of selectedItem ? [selectedItem, ...visibleCards] : visibleCards) {
      if (
        (!item.translatedTitle && needsChineseTranslation(item.title)) ||
        (!item.translatedTakeaway &&
          needsChineseTranslation(takeawayBody(item.takeaway ?? item.summaryText)))
      ) {
        candidates.set(item.id, item);
      }
    }
    if (!candidates.size) return;
    let timer: number;
    const visible = new Set<Element>();
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const records = new Map<string, number>();
        const keys: string[] = [];
        for (const item of candidates.values()) {
          const el = streamCardRefs.current.get(item.id);
          if (item.id !== selectedItem?.id && observer && (!el || !visible.has(el))) continue;
          const key = item.id + ':' + (item.revision ?? 1);
          if (translating.current.has(key) || (attempted.current.get(key) ?? 0) > Date.now())
            continue;
          attempted.current.set(key, Date.now() + 30_000);
          translating.current.add(key);
          keys.push(key);
          records.set(item.id, item.revision ?? 1);
          if (records.size === 40) break;
        }
        if (!records.size) return;
        void api
          .translateVisibleItems({ itemIds: [...records.keys()], locale: 'zh-CN' })
          .then((result) => {
            if (!Object.entries(result).some(([id, cover]) => records.get(id) === cover.revision))
              return;
            const apply = (item: FeedItem) => {
              const value = result[item.id];
              if (
                !value ||
                value.revision !== (item.revision ?? 1) ||
                value.revision !== records.get(item.id)
              )
                return item;
              return {
                ...item,
                translatedTitle: value.title ?? item.translatedTitle,
                translatedTakeaway: value.takeaway ?? item.translatedTakeaway,
              };
            };
            setItems((list) => list.map(apply));
            link((item) => item && apply(item));
            bumpCovers();
          })
          .catch(() => undefined)
          .finally(() => {
            for (const key of keys) translating.current.delete(key);
          });
      }, 180);
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting) visible.add(entry.target);
              else visible.delete(entry.target);
            }
            schedule();
          });
    for (const id of candidates.keys()) {
      const el = streamCardRefs.current.get(id);
      if (el) observer?.observe(el);
    }
    schedule();
    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, [api, items, selectedItem, folded, autoTranslate, isOnline, activePartition, sameStream]);
  React.useEffect(() => {
    if (!booting && !bootError) {
      navigationAnchor.current = null;
      setBatchStatus('');
      link(pendingCitation.current);
      pendingCitation.current = null;
      fold([]);
      void reloadItems();
    }
  }, [activePartition, queryKey, bootError, booting, includeFilteredDiscovery, reloadItems]);
  React.useLayoutEffect(() => {
    const el = document.querySelector('.reader-scroll');
    if (el) el.scrollTop = 0;
  }, [selectedItem?.id, selectedMessage?.id, activePartition]);
  const runBootstrap = React.useCallback(
    async (forceSync = false) => {
      setBooting(true);
      setBootError(null);
      try {
        const boot = await api.bootstrap(forceSync);
        setUnreadCounts(boot.unreadCounts);
        setSettings(boot.settings);
        setView(boot.settings.landingView ?? 'today');
        setIsCopilotOpen(boot.settings.assistantOpen ?? false);
        ready(true);
        setDiscoverySettings(boot.discoverySettings);
        setBridgeHealth(boot.bridgeHealth);
        setTelegramVault(boot.telegramVault);
        setDshStatus(boot.dshStatus);
        const srcList = await api.listSources(false);
        setSources(srcList);
        setLastSyncedAt(deriveLatestSourceSyncTimestamp(srcList));
        if (boot.seedReport.errors.length) {
          setFeedState('failed');
          updateSyncDiagnosticGroup('syncAll', boot.seedReport.failures ?? boot.seedReport.errors, {
            kind: 'syncAll',
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBootError(msg);
        showToast(text.current.failed);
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
      if (event.platform !== 'feeds') return;
      setFeedState(
        event.phase === 'failed' || event.report?.errors.length
          ? 'failed'
          : event.phase === 'completed'
            ? 'idle'
            : 'loading'
      );
      if (event.phase !== 'completed') return;
      if (event.unreadCounts) setUnreadCounts(event.unreadCounts);
      if (event.report)
        updateSyncDiagnosticGroup(
          'syncAll',
          event.report.failures ?? event.report.errors,
          { kind: 'syncAll' },
          undefined,
          event.report.succeededSourceIds
        );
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
      void reloadBridges().catch(() => showToast(text.current.failed));
      if (payload.unreadCounts) {
        setUnreadCounts(payload.unreadCounts);
      }
      messageRevision.current++;
      setAllMessages((prev) => {
        const filtered = prev.filter((m) => m.id !== payload.record.id);
        return [payload.record, ...filtered];
      });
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
  }, [api, runBootstrap, reloadBridges, showToast]);

  // Auto-load discovery candidates when visiting Discovery tab if empty (`P1-18` generation-guarded)
  const autoDiscoveryTriggeredRef = React.useRef(false);
  React.useEffect(() => {
    if (
      !booting &&
      !bootError &&
      activePartition === 'discovery' &&
      discoveryEmpty &&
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
          if (reqSeq === discoveryReqSeqRef.current && activePartitionRef.current === 'discovery') {
            void reloadItems();
          }
        })
        .catch((err) => {
          if (reqSeq === discoveryReqSeqRef.current) {
            showToast(text.current.failed);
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
    discoveryEmpty,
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
      void api
        .closeEmbeddedStage()
        .then((snap) => setStageSnapshot(snap))
        .catch(() => undefined);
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
    selectedThreadKey,
    stageSession,
  ]);

  React.useLayoutEffect(() => {
    pushStageGeometry();
    if (!embedSlotEl) {
      return;
    }
    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => pushStageGeometry()) : null;
    ro?.observe(embedSlotEl);
    window.addEventListener('resize', pushStageGeometry);
    window.addEventListener('scroll', pushStageGeometry, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', pushStageGeometry);
      window.removeEventListener('scroll', pushStageGeometry, true);
    };
  }, [
    embedSlotEl,
    isCopilotOpen,
    isHtmlFullscreen,
    fullscreenPeek,
    panes.preview,
    pushStageGeometry,
  ]);

  // Global shortcut events forwarded from embedded `WebContentsView`
  React.useEffect(() => {
    return api.onGlobalShortcut((action) => {
      if (action === 'toggle-command-palette') {
        setIsCommandPaletteOpen((v) => !v);
      } else if (action === 'toggle-copilot') {
        if (isHtmlFullscreen) setFullscreenPeek((v) => (v === 'right' ? null : 'right'));
        else setIsCopilotOpen((v) => !v);
      } else if (action === 'escape-embedded-focus') {
        stageNavSeqRef.current += 1;
        setStageSession({ mode: 'reader' });
        void api.closeEmbeddedStage().then((snap) => setStageSnapshot(snap));
        if (selectedItem) {
          streamCardRefs.current.get(selectedItem.id)?.focus();
        }
        showToast(text.current.back);
      }
    });
  }, [api, selectedItem, showToast, isHtmlFullscreen]);

  // Actions
  // After reading removes the current row, J and K resume on opposite sides of its gap.
  const navigationAnchor = React.useRef<{
    id: string;
    direction: number;
    previous?: string;
    next?: string;
    focus?: boolean;
  } | null>(null);
  const visibleRef = React.useRef(visibleCards);
  visibleRef.current = visibleCards;
  React.useLayoutEffect(() => {
    const anchor = navigationAnchor.current;
    if (!anchor?.focus || loadingPage) return;
    anchor.focus = false;
    const el = streamCardRefs.current.get(anchor.id);
    if (el && !topmostOverlay) {
      el.focus({ preventScroll: true });
      el.scrollIntoView?.({ block: 'nearest' });
    }
  }, [items, loadingPage]);
  const updateItem = React.useCallback(
    (item: FeedItem) => {
      // The same work can have different attribution in a hub and in getItem().
      const merge = (prev: FeedItem) =>
        prev.id === item.id
          ? {
              ...prev,
              ...item,
              sourceId: prev.sourceId,
              sourceTitle: prev.sourceTitle,
              takeaway: item.takeaway ?? prev.takeaway,
              translatedTitle:
                item.translatedTitle ??
                (item.revision === prev.revision ? prev.translatedTitle : undefined),
              translatedTakeaway:
                item.translatedTakeaway ??
                (item.revision === prev.revision ? prev.translatedTakeaway : undefined),
            }
          : prev;
      link((prev) => (prev ? merge(prev) : null));
      const before = visibleRef.current;
      const old = before.find((c) => c.id === item.id);
      if (old && old.isRead !== item.isRead) {
        const delta = item.isRead ? -1 : 1;
        setPage(
          (p) =>
            p && {
              ...p,
              unread: p.unread + delta,
              groups: p.groups.map((g) =>
                g.items.some((i) => i.id === item.id)
                  ? { ...g, unread: Math.max(0, g.unread + delta) }
                  : g
              ),
            }
        );
      }
      setItems((prev) => prev.map(merge));
      const { query } = liveFiltersRef.current;
      if ((query.starredOnly && !item.isStarred) || (query.unreadOnly && item.isRead)) {
        // Keep the detail open while the filtered list and its counts are refreshed.
        if (selectedItemIdLiveRef.current === item.id) {
          link((prev) => (prev ? merge(prev) : item));
          const index = before.findIndex((i) => i.id === item.id);
          const dir = navigationAnchor.current?.direction ?? 1;
          const target = before[index + dir] ?? before[index - dir];
          if (
            target &&
            (navigationAnchor.current ||
              document.activeElement === streamCardRefs.current.get(item.id))
          ) {
            navigationAnchor.current = {
              id: target.id,
              direction: dir,
              previous: before[index - 1]?.id,
              next: before[index + 1]?.id,
              focus: true,
            };
            setSelectedItemId(target.id);
          }
        }
        bump();
        if (
          before.length > 1 &&
          old &&
          typeof api.queryStream === 'function' &&
          liveFiltersRef.current.activePartition !== 'discovery'
        ) {
          // Retain the existing cursor, including later pages that have already been loaded.
          setItems((list) => list.filter((i) => i.id !== item.id));
          setPage((p) => {
            if (!p) return p;
            const unread = Number(!item.isRead);
            const groups = p.groups
              .map((g) =>
                !g.items.some((i) => i.id === item.id)
                  ? g
                  : {
                      ...g,
                      total: g.total - 1,
                      unread: g.unread - unread,
                      items: g.items.filter((i) => i.id !== item.id),
                    }
              )
              .filter((g) => g.total > 0);
            return { ...p, groups, total: p.total - 1, unread: p.unread - unread };
          });
        } else void reloadItems();
      }
    },
    [api, reloadItems]
  );
  const readingThreads = React.useRef(new Set<string>());
  const markConversationRead = React.useCallback(
    async (key: string) => {
      if (readingThreads.current.has(key)) return;
      readingThreads.current.add(key);
      try {
        if (api.markThreadRead) {
          const result = await api.markThreadRead({ key });
          setUnreadCounts(result.unreadCounts);
          messageRevision.current++;
          // Leave any live arrival outside both the request and its response
          // unread so the visibility effect can acknowledge it separately.
          const known = new Set(allMessages.filter((m) => threadKey(m) === key).map((m) => m.id));
          setAllMessages((prev) => {
            const readIds = new Set(result.messages.map((m) => m.id));
            return [
              ...result.messages,
              ...prev
                .filter((m) => !readIds.has(m.id))
                .map((m) => (known.has(m.id) ? { ...m, isUnread: false, earlierUnread: 0 } : m)),
            ];
          });
          bump();
        } else {
          for (const m of allMessages.filter((m) => threadKey(m) === key && m.isUnread)) {
            const res = await api.markMessageRead(m.id);
            setUnreadCounts(res.unreadCounts);
            setAllMessages((prev) =>
              prev.map((x) => (x.id === m.id ? { ...x, isUnread: false } : x))
            );
          }
        }
      } catch {
        showToast(text.current.failed);
      } finally {
        readingThreads.current.delete(key);
      }
    },
    [api, allMessages, showToast]
  );
  React.useEffect(() => {
    if (activePartition !== 'messages' || (mobile && !reading) || !selectedThread?.unreadCount)
      return;
    const check = () => {
      if (document.visibilityState === 'visible' && document.hasFocus())
        void markConversationRead(selectedThread.key);
    };
    check();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [activePartition, mobile, reading, selectedThread, markConversationRead]);

  const handleSelectMessage = React.useCallback(
    async (msg: MessageRecord | string) => {
      const key = typeof msg === 'string' ? msg : threadKey(msg);
      read(true);
      const nextNavSeq = ++stageNavSeqRef.current;
      setSelectedThreadKey(key);
      void api
        .syncStageGeometry({
          rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
          stageMode: 'reader',
          activeTarget: null,
          occlusionCount,
          navigationSeq: nextNavSeq,
        })
        .catch(() => undefined);
      await markConversationRead(key);
    },
    [api, occlusionCount, markConversationRead]
  );

  const handleToggleStar = React.useCallback(
    async (item: FeedItem) => {
      const res = await api.toggleItemStar(item.id);
      if (res.item) {
        updateItem(res.item);
      }
    },
    [api, updateItem]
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
          snippet: '',
          scope: 'digest',
          targetId,
        },
      }));
      try {
        const res = await api.summarizeItem(targetId);
        if (res.item) {
          updateItem(res.item);
        }
        if (res.fallbackReason) {
          showToast(text.current.local);
        } else {
          showToast(text.current.done);
        }
        return true;
      } catch (err) {
        showToast(text.current.summaryError);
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
    [api, selectedItem?.id, showToast, summarizingItemIds, updateItem]
  );

  const handleFetchAndExtractPdf = React.useCallback(
    async (item: FeedItem) => {
      const targetId = item.id;
      if (fetchingPdfItemIds[targetId]) return null;
      setFetchingPdfItemIds((prev) => ({ ...prev, [targetId]: true }));
      showToast(text.current.busy);
      try {
        const res = await api.fetchAndExtractPaperPdf(targetId);
        if (res.item) {
          updateItem(res.item);
        }
        if (res.item?.fulltextStatus === 'pdf_extracted' && res.item.pagesCount > 0) {
          showToast(text.current.done);
        } else {
          showToast(text.current.noText);
        }
        return res;
      } catch (err) {
        showToast(text.current.failed);
        return null;
      } finally {
        setFetchingPdfItemIds((prev) => {
          const next = { ...prev };
          delete next[targetId];
          return next;
        });
      }
    },
    [api, fetchingPdfItemIds, showToast, updateItem]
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
          showToast(text.current.noText);
        }
      }
    },
    [handleFetchAndExtractPdf, handleRunItemDigest, showToast]
  );

  const handleOpenEmbeddedStage = React.useCallback(
    async (item: FeedItem, pdfPage?: number) => {
      let mediaSession: StageSession | undefined;
      const navSeq = ++stageNavSeqRef.current;
      const expectedPartition = activePartitionRef.current;
      try {
        if (isPaper(item)) {
          if (!hasPdf(item)) {
            await api.openExternalSafe(item.url);
            return;
          }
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
            showToast(text.current.failed);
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
          if (!['bilibili', 'youtube'].includes(item.platform)) {
            const media = item.mediaUrl && parseStrictPublicHttpsUrl(item.mediaUrl);
            await api.openExternalSafe(media ? media.href : item.url);
            return;
          }
          if (
            activePartitionRef.current !== expectedPartition ||
            selectedItemIdLiveRef.current !== item.id
          ) {
            return;
          }
          mediaSession = {
            mode: 'embed',
            target: 'media',
            url: item.url,
            ownerItemId: item.id,
            ownerPartition: expectedPartition,
            authProvider: null,
            authSessionId: null,
          };
          setStageSession(mediaSession);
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
        // Selecting another video advances the reader epoch on the next render.
        // A rejection still belongs to us if that exact session remains mounted.
        if (navSeq !== stageNavSeqRef.current && stageSessionRef.current !== mediaSession) return;
        setStageSession({ mode: 'reader' });
        showToast(text.current.failed);
      }
    },
    [api, handleFetchAndExtractPdf, showToast]
  );

  const handleSelectFeedItem = React.useCallback(
    async (item: FeedItem) => {
      // Unconditionally invalidate any pending async stage preparation (including reader-mode PDF extraction `P1-04`)
      const nextNavSeq = ++stageNavSeqRef.current;
      selectedItemIdLiveRef.current = item.id;
      setSelectedItemId(item.id);
      link((prev) => (prev?.id === item.id ? prev : null));
      read(true);
      const stage = stageSessionRef.current;
      if (
        stage.mode === 'embed' &&
        stage.target === 'media' &&
        !stage.authProvider &&
        stage.ownerPartition === activePartitionRef.current &&
        playableVideo(item)
      ) {
        if (needsVideoLoad(item, stage, stageSnapshotRef.current.currentUrl))
          void handleOpenEmbeddedStage(item);
      } else if (stage.mode === 'embed') {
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
            updateItem(res.item);
          }
        } catch {
          // ignore transient read-state error
        }
      }
    },
    [api, handleOpenEmbeddedStage, occlusionCount, updateItem]
  );

  const handleCloseEmbeddedStage = React.useCallback(() => {
    stageNavSeqRef.current += 1;
    setStageSession({ mode: 'reader' });
    void api
      .closeEmbeddedStage()
      .then((snap) => setStageSnapshot(snap))
      .catch(() => undefined);
  }, [api]);

  const handleToggleStageMode = React.useCallback(() => {
    if (stageSession.mode === 'embed') {
      handleCloseEmbeddedStage();
      return;
    }
    if (!selectedItem) return;
    if (selectedItem.partition === 'video' || isPaper(selectedItem)) {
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
      setFeedState('loading');
      showToast(text.current.busy);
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
        setFeedState(res.report.errors.length ? 'failed' : 'idle');
        updateSyncDiagnosticGroup(
          'syncAll',
          res.report.failures ?? res.report.errors,
          { kind: 'syncAll' },
          opGen,
          res.report.succeededSourceIds
        );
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
        showToast(
          syncTotals(text.current, res.report.syncedSources, res.report.errors.length, false)
        );
      } catch (err) {
        setFeedState('failed');
        if (!isDiagnosticGroupCurrent('syncAll', opGen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateSyncDiagnosticGroup('syncAll', [msg], { kind: 'syncAll' }, opGen);
        showToast(text.current.failed);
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
      showToast(text.current.done);
    } catch (err) {
      if (!isDiagnosticGroupCurrent('telegram', opGen)) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      updateSyncDiagnosticGroup('telegram', [msg], { kind: 'telegram' }, opGen);
      showToast(text.current.failed);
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
    async (
      groupKey: string,
      sourceIds: string[],
      untouched?: { messages: SyncFailure[]; sourceIds: string[] }
    ) => {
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
        const platform = groupKey.startsWith('session:') ? (groupKey.slice(8) as Provider) : null;
        const report = platform && reports[platform];
        const previous = diagnostics.issues.filter((i) => i.op === groupKey);
        const tried = new Set(uniqueIds);
        const retained =
          untouched?.messages ??
          previous.filter((entry) => !entry.sourceId || !tried.has(entry.sourceId));
        const failures: SyncFailure[] = [...retained];
        const unresolved = new Set(untouched?.sourceIds ?? []);
        const confirmed: string[] = [];
        for (const entry of retained) if (entry.sourceId) unresolved.add(entry.sourceId);
        let latestUnreadCounts: Record<PartitionId, number> | null = null;

        for (let offset = 0; offset < uniqueIds.length; offset += SYNC_BATCH_CHUNK_SIZE) {
          const chunk = uniqueIds.slice(offset, offset + SYNC_BATCH_CHUNK_SIZE);
          try {
            const res = await api.syncSources(chunk);
            totalSyncedOk += res.syncedOk;
            totalSyncFailed += res.syncFailed;
            const entries = feedEntries(res.syncErrors, res.failedSourceIds, res.failures);
            failures.push(...entries);
            const reported = new Set(entries.map((entry) => entry.sourceId));
            const failed = new Set(res.failedSourceIds);
            // Older responses lack success IDs. Only a complete accounting
            // of this exact batch proves the remaining IDs succeeded.
            const complete =
              failed.size === res.syncFailed &&
              res.syncedOk + failed.size === chunk.length &&
              res.failedSourceIds.every((id) => chunk.includes(id));
            const succeeded = new Set(
              res.succeededSourceIds ?? (complete ? chunk : [])
            );
            for (const id of chunk) {
              if (succeeded.has(id) && !failed.has(id) && !reported.has(id)) {
                confirmed.push(id);
                continue;
              }
              unresolved.add(id);
              if (!reported.has(id))
                failures.push(
                  previous.find((entry) => entry.sourceId === id) ??
                    diagnosticEntry(res.syncErrors[0] || text.current.failed, id)
                );
            }
            latestUnreadCounts = res.unreadCounts;
          } catch (chunkErr) {
            const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
            totalSyncFailed += chunk.length;
            for (const id of chunk) {
              unresolved.add(id);
              failures.push(diagnosticEntry(msg, id));
            }
          }
        }

        if (!isDiagnosticGroupCurrent(groupKey, opGen)) return;
        if (latestUnreadCounts) setUnreadCounts(latestUnreadCounts);
        const unresolvedIds = [...unresolved];
        const providerFailures = Math.max(
          0,
          (report?.failed ?? 0) - (report?.failedSourceIds?.length ?? 0)
        );
        const target: SyncRetryTarget =
          groupKey === 'syncAll'
            ? { kind: 'syncAll' }
            : platform && !unresolvedIds.length
              ? { kind: 'sessionSync', platform }
              : { kind: 'syncSources', groupKey, sourceIds: unresolvedIds };
        updateSyncDiagnosticGroup(groupKey, failures, target, opGen, confirmed);

        try {
          const srcList = await api.listSources(false);
          if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
            return;
          }
          setSources(srcList);
          setLastSyncedAt(deriveLatestSourceSyncTimestamp(srcList));
          await reloadItems();
        } catch {
          if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
            return;
          }
          showToast(text.current.failed);
          return;
        }

        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        showToast(
          syncTotals(text.current, totalSyncedOk, totalSyncFailed + providerFailures, false)
        );
      } catch (err) {
        if (!isDiagnosticGroupCurrent(groupKey, opGen)) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        updateSyncDiagnosticGroup(
          groupKey,
          [...(untouched?.messages ?? []), msg],
          groupKey === 'syncAll'
            ? { kind: 'syncAll' }
            : {
                kind: 'syncSources',
                groupKey,
                sourceIds: [...uniqueIds, ...(untouched?.sourceIds ?? [])],
              },
          opGen
        );
        showToast(text.current.failed);
      } finally {
        endDiagnosticGroupOp(groupKey);
        endSyncActivity();
      }
    },
    [
      diagnostics,
      api,
      beginDiagnosticGroupOp,
      beginSyncActivity,
      endDiagnosticGroupOp,
      endSyncActivity,
      handleSyncAllSources,
      isDiagnosticGroupCurrent,
      reports,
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
          feedEntries(res.syncErrors ?? [], failedIds, res.failures),
          failedIds.length > 0
            ? { kind: 'syncSources', groupKey, sourceIds: failedIds }
            : { kind: 'importPayload', groupKey, format, content },
          opGen,
          res.succeededSourceIds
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
        showToast(
          syncTotals(
            text.current,
            res.imported + res.updated,
            res.syncFailed ?? res.syncErrors?.length
          )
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
            kind: 'importPayload',
            groupKey,
            format,
            content,
          },
          opGen
        );
        showToast(text.current.failed);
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
    async (platform: Provider, loginOnly = false, selection?: SessionSelection) => {
      const syncStartNavSeq = stageNavSeqRef.current;
      const originAuthSessionId =
        stageSessionRef.current.mode === 'embed' &&
        stageSessionRef.current.authProvider === platform
          ? stageSessionRef.current.authSessionId
          : null;
      const discovering =
        loginOnly || (!selection && typeof api.discoverSessionSubscriptions === 'function');
      const diagKey = (discovering ? 'discovery:' : 'session:') + platform;
      const opGen = beginDiagnosticGroupOp(diagKey);
      const saveReport = (report: SessionSyncReport) => {
        if (
          discovering &&
          syncDiagnosticGroupsRef.current.some(
            (group) =>
              group.key === 'session:' + platform && group.retryTarget.kind === 'syncSources'
          )
        )
          return;
        setLatestReports((prev) => ({ ...prev, [platform]: report }));
      };
      beginSyncActivity();
      try {
        const openLogin = async () => {
          const result = await api.openProviderLogin(platform).catch(() => ({
            committed: false,
            stageResetToReader: true,
            superseded: false,
          }));
          if (
            stageNavSeqRef.current !== syncStartNavSeq ||
            !isDiagnosticGroupCurrent(diagKey, opGen)
          )
            return { loginStageOpened: false, superseded: true };
          return {
            loginStageOpened: result.committed === true,
            superseded: result.superseded,
            stageResetToReader: result.stageResetToReader,
          };
        };
        let report: SessionSyncReport;
        let found: SessionDiscoveryReport | undefined;
        const empty = { imported: 0, updated: 0, skipped: 0, ambiguous: [] };
        if (loginOnly) {
          report = {
            ...empty,
            platform,
            authenticated: false,
            ...(await openLogin()),
            warnings: [text.current.connectionError],
          };
        } else if (selection) {
          report = await api.importSelectedSessionSubscriptions(selection);
        } else if (api.discoverSessionSubscriptions) {
          const epoch = discoveryEpoch.current;
          found = await api.discoverSessionSubscriptions(platform, { autoLogin: false });
          if (epoch !== discoveryEpoch.current) return;
          // Never keep the candidate list in the persistent per-provider status.
          const { candidates, ...status } = found;
          report = { ...empty, ...status };
        } else {
          report = await api.syncSessionSubscriptions(platform);
        }
        if (!isDiagnosticGroupCurrent(diagKey, opGen)) {
          return;
        }
        if (!loginOnly && !found?.authenticated) saveReport(report);
        if (selection && report.authenticated) setDiscovery(undefined);
        if (!report.authenticated) {
          if (
            report.failureKind === 'unauthenticated' &&
            !report.loginStageOpened &&
            !report.superseded &&
            stageNavSeqRef.current === syncStartNavSeq
          ) {
            const login = await openLogin();
            if (!isDiagnosticGroupCurrent(diagKey, opGen)) return;
            Object.assign(report, login);
            if (!login.loginStageOpened && !login.superseded)
              report.warnings = [text.current.connectionError];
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
            if (loginOnly && report.warnings.length) saveReport(report);
            if (report.warnings[0]) {
              showToast(syncProblem(report.warnings[0], text.current));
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
          read(true);
          if (isCompactViewport) setIsCopilotOpen(false);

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
          showToast(text.current.complete);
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
          setReturnToLogin(true);
          setIsSourcesModalOpen(true);
        }
        if (found) {
          updateSyncDiagnosticGroup(
            diagKey,
            found.warnings,
            { kind: 'sessionSync', platform },
            opGen
          );
          if (
            found.candidates.length &&
            !found.superseded &&
            (stageNavSeqRef.current === syncStartNavSeq ||
              (originAuthSessionId !== null &&
                liveStage.mode === 'embed' &&
                liveStage.authSessionId === originAuthSessionId))
          ) {
            setDiscovery(found);
            setReturnToLogin(true);
            setNotificationsOpen(false);
            setIsSourcesModalOpen(true);
          } else if (!found.candidates.length)
            showToast(
              found.warnings[0]
                ? syncProblem(found.warnings[0], text.current)
                : text.current.nothing
            );
          return;
        }
        if (report.unreadCounts) {
          setUnreadCounts(report.unreadCounts);
        }
        if (report.ambiguous.length > 0) {
          setAmbiguousPodcasts((prev) => {
            const latest = new Map(prev.map((c) => [c.candidateId, c]));
            for (const candidate of report.ambiguous) latest.set(candidate.candidateId, candidate);
            return [...latest.values()];
          });
          setCandidateErrors((prev) => {
            const next = { ...prev };
            for (const candidate of report.ambiguous) delete next[candidate.candidateId];
            return next;
          });
        }
        updateSyncDiagnosticGroup(
          diagKey,
          report.warnings.length || report.failures?.length || report.failedSourceIds?.length
            ? sessionEntries(report)
            : report.failed
              ? [syncTotals(text.current, report.imported, report.failed)]
              : [],
          report.failedSourceIds?.length
            ? { kind: 'syncSources', groupKey: diagKey, sourceIds: report.failedSourceIds }
            : { kind: 'sessionSync', platform },
          opGen,
          report.succeededSourceIds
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

        showToast(
          report.warnings.length && !report.failed
            ? syncProblem(report.warnings[0], text.current)
            : syncTotals(text.current, report.imported, report.failed)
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
        saveReport({
          platform,
          authenticated: false,
          imported: 0,
          skipped: 0,
          updated: 0,
          failed: 1,
          warnings: [msg],
          ambiguous: [],
        });
        showToast(syncProblem(msg, text.current));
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
      isCompactViewport,
      isDiagnosticGroupCurrent,
      reloadItems,
      showToast,
      updateSyncDiagnosticGroup,
    ]
  );

  const handleRetryActiveDiagnostics = React.useCallback(
    (key?: string) => {
      if (activeSyncOpsCountRef.current > 0) {
        return;
      }
      const snapshotGroups = syncDiagnosticGroupsRef.current;
      const matching = diagnostics.issues.filter((i) => i.key === key);
      const executed = new Set<string>();
      for (const group of snapshotGroups) {
        const t = group.retryTarget;
        if (key) {
          const rows = matching.filter((i) => i.op === group.key);
          if (!rows.length) continue;
          if (t.kind === 'syncSources' || t.kind === 'syncAll') {
            const allowed = t.kind === 'syncSources' ? new Set(t.sourceIds) : null;
            const ids = new Set(
              rows.flatMap((entry) =>
                entry.sourceId && (!allowed || allowed.has(entry.sourceId)) ? [entry.sourceId] : []
              )
            );
            if (ids.size) {
              void handleSyncSpecificSources(group.key, [...ids], {
                sourceIds: allowed ? [...allowed].filter((id) => !ids.has(id)) : [],
                messages: diagnostics.issues.filter(
                  (entry) => entry.op === group.key && (!entry.sourceId || !ids.has(entry.sourceId))
                ),
              });
              continue;
            }
            if (group.key.startsWith('session:') && t.kind === 'syncSources') {
              void handleSessionSync(group.key.slice(8) as Provider);
              continue;
            }
          }
        }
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
    },
    [
      handleRetryImportPayload,
      diagnostics,
      reports,
      handleSessionSync,
      handleSyncAllSources,
      handleSyncSpecificSources,
      handleSyncTelegram,
    ]
  );

  const handleSaveWorkbenchSettings = React.useCallback(
    async (patch: Partial<WorkbenchSettings>, announceSuccess = false): Promise<boolean> => {
      try {
        const saved = await api.saveWorkbenchSettings(patch);
        setSettings((prev) => ({
          ...prev,
          ...Object.fromEntries(
            Object.keys(patch).map((k) => [k, saved[k as keyof WorkbenchSettings]])
          ),
        }));
        if (!api.onDshStatus && (patch.dshModel !== undefined || patch.dshProvider !== undefined)) {
          setDshStatus(await api.getDshStatus());
        }
        if (announceSuccess) {
          showToast(text.current.saved);
        }
        return true;
      } catch (err) {
        showToast(text.current.failed);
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

      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        if (!e.repeat)
          void handleSaveWorkbenchSettings({ locale: locale === 'zh-CN' ? 'en-US' : 'zh-CN' });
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
          if (isHtmlFullscreen) setFullscreenPeek((v) => (v === 'right' ? null : 'right'));
          else setIsCopilotOpen((v) => !v);
          return;
        }
      }

      if (e.key === 'Escape' && isHtmlFullscreen && !topmostOverlay) {
        e.preventDefault();
        void api
          .exitEmbeddedFullscreen()
          .then(setStageSnapshot)
          .catch(() => undefined);
        return;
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
          navigate(targetPart);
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
            visibleMessages.findIndex((m) => threadKey(m) === selectedThread?.key)
          );
          const next =
            visibleMessages[Math.max(0, Math.min(visibleMessages.length - 1, curIdx + delta))];
          if (next) {
            void handleSelectMessage(next);
            streamCardRefs.current.get(next.id)?.focus({ preventScroll: true });
            streamCardRefs.current.get(next.id)?.scrollIntoView?.({ block: 'nearest' });
          }
        } else {
          if (visibleCards.length === 0) return;
          const curIdx = visibleCards.findIndex((it) => it.id === selectedItem?.id);
          const anchor = navigationAnchor.current;
          const resume = delta > 0 ? anchor?.next : anchor?.previous;
          const next =
            curIdx < 0 && anchor
              ? visibleCards.find((i) => i.id === resume)
              : visibleCards[Math.max(0, Math.min(visibleCards.length - 1, curIdx + delta))];
          if (next) {
            navigationAnchor.current = { id: next.id, direction: delta };
            void handleSelectFeedItem(next);
            streamCardRefs.current.get(next.id)?.focus({ preventScroll: true });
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
            .catch((err) => showToast(text.current.failed));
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
    handleSaveWorkbenchSettings,
    locale,
    handleSelectFeedItem,
    handleSelectMessage,
    handleToggleStageMode,
    items,
    visibleCards,
    occlusionCount,
    selectedItem,
    selectedMessage,
    showToast,
    stageSnapshot.embeddedFocused,
    isHtmlFullscreen,
    topmostOverlay,
    visibleMessages,
    selectedThread,
  ]);

  const isCurrentItemPdfExtracted =
    selectedItem &&
    isPaper(selectedItem) &&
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
      : (selectedItem?.pagesCount ?? 0);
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

  const isSelectedItemSummarizing = Boolean(selectedItem && summarizingItemIds[selectedItem.id]);
  const isSelectedItemFetchingPdf = Boolean(selectedItem && fetchingPdfItemIds[selectedItem.id]);
  const selectedItemDigestProgress = selectedItem
    ? (digestProgressByItem[selectedItem.id] ?? null)
    : null;
  const activeCopilotProgress = copilotProgressByContext[activeCopilotKey] ?? null;
  const isActiveCopilotAsking = Boolean(askingCopilotSeqByContext[activeCopilotKey]);

  const hasPlayablePodcastAudio = Boolean(
    selectedItem?.mediaUrl && parseStrictPublicHttpsUrl(selectedItem.mediaUrl)
  );

  function hasDistinctBody(item: FeedItem) {
    const normalize = (text: string) =>
      clean(text)
        .replace(/^(?:看点|Why it matters)\s*[·—:：]\s*/i, '')
        .replace(/[.。!?！？]+$/, '')
        .trim();
    const body = item.contentMd || item.summaryText;
    return body && normalize(body) !== normalize(item.takeaway || item.summaryText);
  }
  function fail() {
    showToast(text.current.failed);
  }
  function hasPdf(i: FeedItem) {
    return !!(i.localPdfPath || i.pdfUrl || /\.pdf(?:[?#]|$)/i.test(i.url));
  }
  function switchTheme(id: string) {
    void handleSaveWorkbenchSettings(
      id === 'dark' || id === 'paper' || id === 'matcha'
        ? { theme: id, customThemeId: null }
        : { customThemeId: id }
    );
  }
  // The bridge catalogue is available before the first visit to Messages.
  const conversations = new Map(
    bridges.map((b) => [b.platform + ':' + b.id.trim().toLowerCase(), b.threadName])
  );
  for (const thread of threads) conversations.set(thread.key, thread.threadName);
  const paletteCommands: PaletteCommand[] = [
    ...PARTITIONS.map((part, i) => ({
      id: part,
      label: t[part],
      hint: String(i + 1),
      run: () => navigate(part),
    })),
    { id: 'today', label: t.today, hint: '', run: () => navigate('all', 'today') },
    ...hubs.map((h) => ({
      id: h.id,
      label: hubTitle(h, locale),
      hint: t.interests,
      run: () => navigate('all', 'hub', h.id),
    })),
    ...platforms.map((id) => ({
      id,
      label: t.sync + ' · ' + providers[id],
      hint: '',
      run: () => void handleSessionSync(id),
    })),
    ...Array.from(conversations, ([key, label]) => ({
      id: 'thread-' + key,
      label,
      hint: t.messages,
      run: () => {
        navigate('messages');
        void handleSelectMessage(key);
      },
    })),
    { id: 'add', label: t.connect, hint: '', run: () => openAdd() },
    { id: 'settings', label: t.settings, hint: '', run: () => setIsSettingsModalOpen(true) },
    { id: 'assistant', label: t.assistant, hint: 'Ctrl+J', run: () => setIsCopilotOpen((v) => !v) },
    { id: 'refresh', label: t.syncAll, hint: '', run: () => void handleSyncAllSources() },
  ];
  const openAdd = () => {
    showSide(false);
    setReturnToLogin(false);
    setDiscovery(undefined);
    setIsSourcesModalOpen(true);
  };
  const muteSource = (s: SourceRecord) =>
    void api
      .setSourceMuted({ sourceId: s.id, muteFromAll: !s.muteFromAll })
      .then(async (counts) => {
        setUnreadCounts(counts);
        setSources(await api.listSources(false));
        await reloadItems();
      })
      .catch(fail);
  async function chooseFolder() {
    const notesDirectory = await api.chooseNotesDirectory();
    if (notesDirectory) setSettings((prev) => ({ ...prev, notesDirectory }));
    return notesDirectory;
  }
  async function exportNote(kind: 'copy' | 'file' | 'archive') {
    if (!note) return;
    const input = { ...note, title: note.title.slice(0, 256), locale: note.locale ?? locale };
    try {
      if (kind === 'archive' && !settings.notesDirectory && !(await chooseFolder())) return;
      const done =
        kind === 'archive'
          ? await api.archiveMarkdown(input)
          : kind === 'file'
            ? await api.saveMarkdown(input)
            : await api.copyMarkdown(input);
      if (done) {
        share(null);
        showToast(kind === 'archive' ? t.archived : kind === 'file' ? t.saved : t.copied);
      }
    } catch {
      fail();
    }
  }
  async function openResult(
    title: string,
    fetch: (locale: 'zh-CN' | 'en-US') => Promise<Analysis>
  ) {
    const token = ++job.current;
    setPending(true);
    setAnalysis(undefined);
    openDialog('result');
    try {
      const result = await fetch(locale);
      if (token === job.current) setAnalysis({ title, result, regenerate: fetch });
    } catch {
      if (token === job.current) fail();
    } finally {
      if (token === job.current) setPending(false);
    }
  }
  function brief(period: 'daily' | 'weekly' | 'history') {
    if (period === 'history') {
      const token = ++job.current;
      setDeleteId('');
      setHistory([]);
      openDialog('history');
      void api
        .listBriefings({ hubId })
        .then((list) => {
          if (token === job.current) setHistory(list);
        })
        .catch(fail);
    } else void openResult(t[period], (locale) => api.generateBriefing({ hubId, locale, period }));
  }
  const briefButtons = hubId ? (
    <div className="row brief-actions">
      {(['daily', 'weekly', 'history'] as const).map((period) => (
        <button key={period} data-testid={period} onClick={() => brief(period)}>
          {t[period]}
        </button>
      ))}
    </div>
  ) : null;
  const jump = (n: number) => {
    if (selectedItem) {
      if (copilotIsDrawer) setIsCopilotOpen(false);
      void handleOpenEmbeddedStage(selectedItem, n);
    }
  };
  async function cite(id: string) {
    navigationAnchor.current = null;
    const token = ++stageNavSeqRef.current;
    try {
      const found = activePartition === 'messages' ? undefined : itemMap.get(id),
        target = found ?? (await api.getItem(id));
      if (token !== stageNavSeqRef.current) return;
      if (!target) {
        fail();
        return;
      }
      if (copilotIsDrawer) setIsCopilotOpen(false);
      openDialog(null);
      if (activePartition === 'messages') {
        navigate('all');
        pendingCitation.current = target;
      } else if (!found) link(target);
      else {
        fold((keys) =>
          keys.filter((k) => !groups.find((g) => g.key === k)?.items.some((i) => i.id === id))
        );
        requestAnimationFrame(() =>
          streamCardRefs.current.get(id)?.scrollIntoView?.({ block: 'nearest' })
        );
      }
      await handleSelectFeedItem(target);
    } catch {
      fail();
    }
  }
  function toggle(item: FeedItem, shift: boolean) {
    const start = visibleCards.findIndex((i) => i.id === lastChecked.current),
      end = visibleCards.indexOf(item);
    const range =
      shift && start >= 0
        ? visibleCards.slice(Math.min(start, end), Math.max(start, end) + 1)
        : [item];
    const next = new Map(selection.map((i) => [i.id, i]));
    const removing = next.has(item.id);
    for (const i of range)
      if (removing) next.delete(i.id);
      else next.set(i.id, i);
    if (next.size > 50) {
      showToast(t.max);
      return;
    }
    select([...next.values()]);
    lastChecked.current = item.id;
  }
  const localizedResultTitle = (title: string) => {
    const keys = [
      'evaluate',
      'upgrade',
      'methods',
      'releases',
      'compare',
      'daily',
      'weekly',
    ] as const;
    const key = keys.find(
      (k) => dictionaries['zh-CN'][k] === title || dictionaries['en-US'][k] === title
    );
    return key ? t[key] : title;
  };
  const domain = (action: string, title: string, list: FeedItem[]) => {
    const itemIds = list.slice(0, 50).map((i) => i.id);
    void openResult(title, (locale) => api.runDomainAction({ action, itemIds, locale }));
  };
  const scopeLabel = (n: number) =>
    ' · ' +
    (selection.length ? t.selection : t.visibleScope) +
    ' ' +
    Math.min(n, 50) +
    (n > 50 ? ' / ' + n : '');
  const actions = plugins
    .filter((p) => p.enabled)
    .flatMap(({ manifest: m }) =>
      m.actions.map((a) => ({
        id: m.id + ':' + a.id,
        title: actionLabel(m.id + ':' + a.id, a.title, t),
      }))
    );
  const methodItems = (selection.length ? selection : visibleCards).filter(isPaper);
  const devItems = (selection.length ? selection : visibleCards).filter(isGitHubRelease);
  const pdfItems = methodItems.filter((i) => i.pdfUrl || /\.pdf(?:[?#]|$)/i.test(i.url));
  const batchButton = !!pdfItems.length && (
    <button
      disabled={extracting}
      data-testid="extract-batch"
      onClick={async () => {
        setExtracting(true);
        setBatchStatus('');
        try {
          const results = await api.extractPaperBatch({
            itemIds: pdfItems.slice(0, 50).map((i) => i.id),
          });
          const failed = results.filter((r) => r.error);
          setBatchStatus(
            `${t.extractBatch} · ${results.length - failed.length}/${results.length}` +
              failed
                .map((r) => ' · ' + pdfItems.find((i) => i.id === r.itemId)?.title + ' ' + r.error)
                .join('')
          );
          await reloadItems();
        } catch {
          fail();
        } finally {
          setExtracting(false);
        }
      }}
    >
      {extracting ? t.busy : t.extractBatch}
      {scopeLabel(pdfItems.length)}
    </button>
  );
  const showPaperActions = selection.length > 0 || venue || activePartition === 'paper' || hub;
  const domainActions = (
    <div className="row domain-actions">
      {showPaperActions && batchButton}
      {showPaperActions && methodItems.length > 1 && (
        <button
          data-testid="methods"
          onClick={() => domain('paper-methodology', t.methods, methodItems)}
        >
          {t.methods}
          {scopeLabel(methodItems.length)}
        </button>
      )}
      {!!devItems.length && (
        <button
          data-testid="releases"
          onClick={() => domain('github-breaking-changes', t.releases, devItems)}
        >
          {t.releases}
          {scopeLabel(devItems.length)}
        </button>
      )}
    </div>
  );
  const packs = (
    <Packs
      {...{ hubs, plugins, themes, settings, switchTheme }}
      reload={async () => {
        setSources(await api.listSources(false));
        await reloadItems();
      }}
    />
  );
  const themeList = themeOptions(themes, t);
  const themeId = settings.customThemeId ?? settings.theme;
  const rail = (
    <nav className="left-rail" aria-label={t.streams}>
      <div className="rail-body">
        {(['today', 'all', 'starred'] as const).map((id) => {
          const Icon = id === 'today' ? CalendarDays : id === 'all' ? Layers : Star;
          return (
            <button
              key={id}
              data-testid={'nav-' + id}
              className="rail-nav-btn"
              aria-current={activePartition === 'all' && view === id ? 'page' : undefined}
              onClick={() => navigate('all', id)}
            >
              <Icon />
              {t[id]}
              {id === 'all' && <small>{unreadCounts.all}</small>}
            </button>
          );
        })}
        <h3>
          {t.interests}
          <button
            className="push"
            title={t.newHub}
            aria-label={t.newHub}
            data-testid="new-hub"
            onClick={() => {
              showSide(false);
              openDialog('newHub');
            }}
          >
            <Plus />
          </button>
        </h3>
        {hubs.map((h) => (
          <button
            key={h.id}
            data-testid={'hub-' + h.id}
            className="rail-nav-btn"
            aria-current={hubId === h.id ? 'page' : undefined}
            onClick={() => navigate('all', 'hub', h.id)}
          >
            <Hash />
            <span>{hubTitle(h, locale)}</span>
            <small>{counts[h.id] ?? 0}</small>
          </button>
        ))}
        <h3>{t.streams}</h3>
        {(['video', 'newsletter', 'podcast', 'paper', 'messages', 'discovery'] as const).map(
          (part) => {
            const Icon = icons[part];
            return (
              <button
                key={part}
                className="rail-nav-btn"
                data-testid={'nav-' + part}
                aria-current={activePartition === part ? 'page' : undefined}
                onClick={() => navigate(part)}
              >
                <Icon />
                {t[part]}
                <small>{unreadCounts[part]}</small>
              </button>
            );
          }
        )}
      </div>
      <footer>
        <button className="rail-nav-btn" id="rail-open-sources-btn" onClick={openAdd}>
          <Plus />
          {t.connect}
        </button>
        <button
          className="rail-nav-btn"
          data-testid="open-packs"
          onClick={() => {
            showSide(false);
            openDialog('packs');
          }}
        >
          <Package />
          {t.packs}
        </button>
        <button
          id="rail-open-settings-btn"
          className="rail-nav-btn"
          title={t.settings}
          onClick={() => {
            showSide(false);
            setIsSettingsModalOpen(true);
          }}
        >
          <Settings />
          {t.settings}
        </button>
      </footer>
    </nav>
  );
  const cardRef = (id: string) => (el: HTMLButtonElement | null) => {
    if (el) streamCardRefs.current.set(id, el);
    else streamCardRefs.current.delete(id);
  };
  const auth = stageSession.mode === 'embed' ? stageSession.authProvider : null;
  const highlightScope =
    scope.kind === 'today' || scope.kind === 'venue' || scope.kind === 'hub' ? scope : null;
  const edge = (side: 'left' | 'right') => {
    if (!isHtmlFullscreen) return null;
    const open = fullscreenPeek === side;
    const label =
      side === 'left'
        ? open
          ? t.collapseStream
          : t.expandStream
        : open
          ? t.collapseAI
          : t.expandAI;
    return (
      <button
        className={'fullscreen-edge ' + side}
        aria-label={label}
        title={label}
        aria-expanded={open}
        onClick={() => setFullscreenPeek(open ? null : side)}
      />
    );
  };
  const seeStage = reading || stageSession.mode === 'embed';
  const mobileBack = () => {
    if (stageSession.mode === 'embed') handleCloseEmbeddedStage();
    read(false);
  };
  return (
    <Language.Provider value={locale}>
      <div className={'app workbench-root' + (isHtmlFullscreen ? ' html-fullscreen' : '')}>
        <header className="topbar" data-testid="topbar">
          <div className="identity">
            <button
              data-testid="sidebar"
              aria-label={t.sidebar}
              onClick={() =>
                mobile
                  ? showSide(!sideOpen)
                  : void handleSaveWorkbenchSettings({
                      sidebarCollapsed: !settings.sidebarCollapsed,
                    })
              }
            >
              <PanelLeft />
            </button>
            <span className="brand">
              <Orbit />
              Meridian
            </span>
            <span className="current">{heading}</span>
          </div>
          <div className="searchbox">
            <Search />
            <input
              maxLength={256}
              type="search"
              className="search-input"
              placeholder={t.search}
              aria-label={t.search}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                pickSource(undefined);
                if (window.innerWidth < 760) mobileBack();
              }}
            />
            <button title={t.commands} onClick={() => setIsCommandPaletteOpen(true)}>
              Ctrl+K
            </button>
          </div>
          <div className="fixed-controls">
            <button
              data-testid="add"
              aria-label={t.add}
              title={t.add}
              className="primary btn"
              onClick={openAdd}
            >
              <Plus />
              <span>{t.add}</span>
            </button>
            <button
              data-testid="language"
              aria-label={t.language}
              onClick={() => {
                setToastText(null);
                void handleSaveWorkbenchSettings({
                  locale: locale === 'zh-CN' ? 'en-US' : 'zh-CN',
                });
              }}
            >
              {t.languageName}
            </button>
            <button
              data-testid="theme"
              aria-label={t.theme}
              title={t.theme}
              onClick={() => openDialog('theme')}
            >
              <Palette />
              <span>
                {themeList.find((v) => v.id === themeId)?.name ??
                  t[settings.theme === 'paper' ? 'paperTheme' : settings.theme]}
              </span>
            </button>
            <Notifications
              {...layer('notifications')}
              expanded={isNotificationsOpen}
              groups={diagnostics.groups}
              busy={isSyncing}
              onToggle={() => setNotificationsOpen((v) => !v)}
              clear={() => setSyncDiagnosticGroups([])}
              retry={handleRetryActiveDiagnostics}
              accounts={() => {
                setNotificationsOpen(false);
                setDiscovery(undefined);
                setReturnToLogin(true);
                setIsSourcesModalOpen(true);
              }}
            />
            <button
              data-testid="assistant-toggle"
              aria-pressed={isCopilotOpen}
              aria-label={t.assistant}
              title={t.assistant + ' (Ctrl+J)'}
              id="toolbar-toggle-copilot-btn"
              onClick={() => setIsCopilotOpen((v) => !v)}
            >
              <Sparkles />
              <span>{t.assistant}</span>
            </button>
          </div>
        </header>
        <div
          className={
            'workbench-shell' +
            (seeStage ? ' reading-active' : '') +
            (docked ? ' docked' : '') +
            (settings.sidebarCollapsed || mobile ? ' no-sidebar' : '')
          }
          style={panes.style}
          data-resizing={!!panes.dragging}
          data-peek={isHtmlFullscreen ? fullscreenPeek : undefined}
        >
          {!mobile && !settings.sidebarCollapsed && rail}
          {panes.splitter('rail', handleSaveWorkbenchSettings)}
          <section className="stream-column" aria-label={t.streams}>
            <header className="stream-head">
              <div className="row">
                <h1>{heading}</h1>
                {hub && (
                  <button
                    title={t.edit}
                    aria-label={t.edit}
                    data-testid="edit-hub"
                    onClick={() => openDialog('edit')}
                  >
                    <Pencil />
                  </button>
                )}
                <button
                  id="rail-sync-all-btn"
                  className="push"
                  disabled={isSyncing}
                  aria-label={t.syncAll}
                  title={t.syncAll + (lastSyncedAt ? ' · ' + timestamp(lastSyncedAt, locale) : '')}
                  onClick={() => void handleSyncAllSources()}
                >
                  <RefreshCw />
                </button>
              </div>
              {isStream && (
                <div className="controls">
                  <label title={t.group}>
                    <Layers />
                    <select
                      aria-label={t.group}
                      data-testid="group"
                      value={groupBy}
                      onChange={(e) => {
                        pickSource(undefined);
                        void handleSaveWorkbenchSettings({
                          groupBy: e.target.value as typeof groupBy,
                        });
                      }}
                    >
                      {(['date', 'source', 'timeline'] as const).map((g) => (
                        <option key={g} value={g}>
                          {t[g]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label title={t.density}>
                    <Rows3 />
                    <select
                      aria-label={t.density}
                      data-testid="density"
                      value={density}
                      onChange={(e) =>
                        void handleSaveWorkbenchSettings({
                          density: e.target.value as typeof density,
                        })
                      }
                    >
                      {(['comfortable', 'compact'] as const).map((d) => (
                        <option key={d} value={d}>
                          {t[d]}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
              {activePartition === 'messages' ? (
                <div className="pills">
                  {(['all', 'wechat', 'telegram', 'whatsapp'] as const).map((p) => (
                    <button
                      key={p}
                      className="filter-pill"
                      aria-pressed={messagePlatformFilter === p}
                      onClick={() => setMessagePlatformFilter(p)}
                    >
                      {p === 'all'
                        ? t.any
                        : p === 'wechat'
                          ? t.wechat
                          : p === 'telegram'
                            ? 'Telegram'
                            : 'WhatsApp'}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="pills" role="group" aria-label={t.filter}>
                  {(['any', 'unread', 'star'] as const).map((f) => (
                    <button
                      key={f}
                      data-testid={'filter-' + f}
                      className={
                        'filter-pill ' +
                        ((starredOnly ? f === 'star' : unreadOnly ? f === 'unread' : f === 'any')
                          ? 'active'
                          : '')
                      }
                      aria-pressed={
                        starredOnly ? f === 'star' : unreadOnly ? f === 'unread' : f === 'any'
                      }
                      onClick={() => {
                        pickSource(undefined);
                        setUnreadOnly(f === 'unread');
                        setStarredOnly(f === 'star');
                        if (view === 'starred' && f !== 'star') setView('all');
                      }}
                    >
                      {t[f]}
                    </button>
                  ))}
                  {!isOnline && <small>{t.offline}</small>}
                </div>
              )}
              {activePartition === 'paper' && (
                <div className="pills">
                  {['all', ...venues].map((v) => (
                    <button
                      className="filter-pill"
                      data-testid={'venue-' + v}
                      key={v}
                      aria-pressed={paperVenueFilter === v}
                      onClick={() => navigate('paper', 'all', '', v)}
                    >
                      {v === 'all' ? t.any : v}
                    </button>
                  ))}
                </div>
              )}
              {isStream && groupBy === 'source' && (
                <div className="pills" data-testid="subscribers">
                  <button aria-pressed={!sourceGroup} onClick={() => pickSource(undefined)}>
                    {t.any}
                  </button>
                  {sourceGroups.map((s) => (
                    <button key={s} aria-pressed={s === sourceGroup} onClick={() => pickSource(s)}>
                      {displaySource(sourceLabels[s] ?? s, t)}
                    </button>
                  ))}
                </div>
              )}
            </header>
            {selection.length > 0 && (
              <aside className="selection row" data-testid="selection">
                <strong>{t.selected.replace('{n}', String(selection.length))}</strong>
                <button
                  className="primary"
                  data-testid="compare"
                  disabled={selection.length < 2}
                  onClick={() => {
                    setCopilotContextMode('selection');
                    void openResult(t.compare, (locale) =>
                      api.compareItems({ itemIds: selection.map((i) => i.id), locale })
                    );
                  }}
                >
                  {t.compare}
                </button>
                <button
                  onClick={() => {
                    select([]);
                    lastChecked.current = '';
                  }}
                >
                  {t.clear}
                </button>
                {domainActions}
              </aside>
            )}
            <div className="stream-list" key={queryKey}>
              {briefButtons}
              {!selection.length && domainActions}
              {batchStatus && <p role="status">{batchStatus}</p>}
              {sameStream &&
                highlightScope &&
                !!items.length &&
                typeof api.getHighlights === 'function' && (
                  <HighlightsCard
                    key={queryKey + presentation}
                    query={{
                      scope: highlightScope,
                      allowTranslate: isOnline,
                      locale,
                      sourceGroup,
                      searchQuery: query.searchQuery,
                      unreadOnly,
                      starredOnly,
                    }}
                    revision={revision}
                    coverRevision={coverRevision}
                    cite={cite}
                    share={share}
                  />
                )}
              {linked && !itemMap.has(linked.id) && !unreadOnly && !starredOnly && isStream && (
                <button
                  className="stream-card active"
                  aria-pressed="true"
                  data-testid={'item-' + linked.id}
                  ref={cardRef(linked.id)}
                  onClick={() => void handleSelectFeedItem(linked)}
                >
                  <span className="stream-card-meta">
                    {t.item} · {byline(linked, t)}
                  </span>
                  <span
                    className="stream-card-title"
                    title={coverTitle(linked) !== linked.title ? linked.title : undefined}
                  >
                    {coverTitle(linked)}
                  </span>
                </button>
              )}
              {hub &&
                hubMessages.map((m) => (
                  <button
                    key={m.id}
                    className="stream-card"
                    onClick={() => {
                      navigate('messages');
                      void handleSelectMessage(m);
                    }}
                  >
                    {m.threadName} · {m.isRedacted ? t.redacted : m.body}
                  </button>
                ))}
              {activePartition === 'discovery' && (
                <DiscoveryTuner
                  hubs={hubs}
                  sources={sources}
                  settings={discoverySettings}
                  includeFiltered={includeFilteredDiscovery}
                  isRefreshing={isRefreshingDiscovery}
                  onToggleIncludeFiltered={(next) => setIncludeFilteredDiscovery(next)}
                  onRefresh={(prefs) => {
                    const reqSeq = ++discoveryReqSeqRef.current;
                    setIsRefreshingDiscovery(true);
                    void api
                      .refreshDiscovery({
                        settings: prefs,
                        includeFilteredDiscovery,
                      })
                      .then((res) => {
                        setDiscoverySettings(res.settings);
                        setUnreadCounts(res.unreadCounts);
                        if (
                          reqSeq === discoveryReqSeqRef.current &&
                          activePartitionRef.current === 'discovery'
                        ) {
                          void reloadItems();
                        }
                        showToast(text.current.done);
                      })
                      .catch((err) => showToast(text.current.failed))
                      .finally(() => {
                        if (reqSeq === discoveryReqSeqRef.current) {
                          setIsRefreshingDiscovery(false);
                        }
                      });
                  }}
                />
              )}

              {bootError ? (
                <button onClick={() => void runBootstrap()}>{t.retryLoad}</button>
              ) : booting || (loadingPage && (!sameStream || !items.length)) ? (
                <p className="empty">{t.loading}</p>
              ) : activePartition === 'messages' ? (
                visibleThreads.map((thread) => (
                  <ThreadRow
                    key={thread.key}
                    thread={thread}
                    active={thread.key === selectedThread?.key}
                    cardRef={cardRef(thread.latestMessage.id)}
                    onSelect={() => void handleSelectMessage(thread.latestMessage)}
                  />
                ))
              ) : (
                groups.map((g) => {
                  const closed = folded.includes(g.key);
                  const name =
                    groupBy === 'date' &&
                    ['today', 'yesterday', 'this_week', 'earlier'].includes(g.key)
                      ? t[g.key as 'today']
                      : displaySource(sourceLabels[g.key] ?? g.key, t);
                  return (
                    <section key={g.key} data-testid={'group-' + g.key}>
                      {g.key !== 'timeline' && (
                        <header className="group-head">
                          <button
                            aria-expanded={!closed}
                            title={name}
                            onClick={() =>
                              fold((prev) =>
                                closed ? prev.filter((k) => k !== g.key) : [...prev, g.key]
                              )
                            }
                          >
                            <ChevronDown className={closed ? 'closed' : ''} />
                            <span>{name}</span> {g.unread} / {g.total}
                          </button>
                          <button
                            className="push"
                            data-testid="mark-group"
                            disabled={g.unread === 0}
                            onClick={() =>
                              void api
                                .markGroupRead({ query, groupKey: g.key })
                                .then((res) => {
                                  setUnreadCounts(res.unreadCounts);
                                  bump();
                                  return reloadItems();
                                })
                                .catch(fail)
                            }
                          >
                            {t.mark}
                          </button>
                        </header>
                      )}
                      {!closed &&
                        g.items.map((i) => {
                          const active =
                            i.id === selectedItem?.id ||
                            (!!linked &&
                              !itemMap.has(linked.id) &&
                              navigationAnchor.current?.id === i.id);
                          return (
                            <div
                              className={
                                'card-row ' +
                                density +
                                (active ? ' selected' : '') +
                                (i.isRead ? ' read' : '')
                              }
                              key={i.id}
                            >
                              <label>
                                <input
                                  type="checkbox"
                                  aria-label={t.select + ' ' + i.title}
                                  data-testid={'select-' + i.id}
                                  checked={selection.some((s) => s.id === i.id)}
                                  onChange={(e) =>
                                    toggle(i, (e.nativeEvent as MouseEvent).shiftKey)
                                  }
                                />
                              </label>
                              <button
                                className={'stream-card' + (active ? ' active' : '')}
                                data-external-id={i.canonicalExternalId}
                                data-testid={'item-' + i.id}
                                aria-pressed={active}
                                ref={cardRef(i.id)}
                                onClick={(e) =>
                                  e.shiftKey
                                    ? toggle(i, true)
                                    : ((navigationAnchor.current = null),
                                      void handleSelectFeedItem(i))
                                }
                              >
                                <span className="stream-card-meta">
                                  <span title={byline(i, t)}>{byline(i, t)}</span>
                                  <time dateTime={i.publishedAt}>
                                    {timestamp(i.publishedAt, locale)}
                                  </time>
                                </span>
                                <span
                                  className="stream-card-title"
                                  title={coverTitle(i) !== i.title ? i.title : undefined}
                                >
                                  {i.isStarred && <Star size={12} />}{' '}
                                  {clean(coverTitle(i)) || byline(i, t)}
                                </span>
                                {density === 'comfortable' && (
                                  <span className="stream-card-excerpt">{coverTakeaway(i)}</span>
                                )}
                              </button>
                            </div>
                          );
                        })}
                    </section>
                  );
                })
              )}
              {!bootError &&
                !booting &&
                !loadingPage &&
                !hubPending &&
                !hubMessages.length &&
                (activePartition === 'messages' ? !visibleMessages.length : !items.length) && (
                  <div className="empty">
                    {searchQuery || starredOnly || unreadOnly || sourceGroup ? (
                      <strong>{t.nothing}</strong>
                    ) : !isOnline || (isStream && feedState === 'failed') ? (
                      <>
                        <strong>{!isOnline ? t.offline : t.syncError}</strong>
                        <button
                          className="primary"
                          disabled={isSyncing}
                          onClick={() => void handleSyncAllSources()}
                        >
                          {t.retry}
                        </button>
                      </>
                    ) : isStream && feedState === 'loading' ? (
                      <strong role="status">{t.initialSync}</strong>
                    ) : (
                      <>
                        <p>{view === 'today' ? t.emptyToday : t.noItems}</p>
                        {view === 'today' ? (
                          <button className="primary" onClick={() => navigate('all')}>
                            {t.all}
                          </button>
                        ) : (
                          <button className="primary" onClick={openAdd}>
                            {t.add}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              {sameStream && isStream && page?.nextCursor && (
                <button
                  data-testid="more"
                  disabled={loadingPage}
                  onClick={() => void reloadItems(page.nextCursor!)}
                >
                  {t.more}
                </button>
              )}
            </div>
          </section>
          {panes.splitter('list', handleSaveWorkbenchSettings)}
          {edge('left')}
          <main className="primary-stage">
            {activePartition === 'messages' && (
              <button className="back" onClick={mobileBack}>
                <ArrowLeft />
                {t.back}
              </button>
            )}
            {activePartition === 'messages' ? (
              <MessagingInboxStage
                drafts={drafts.current}
                thread={selectedThread}
                bridgeHealth={bridgeHealth}
                settings={settings}
                telegramVault={telegramVault}
                onSync={async (platform) => {
                  if (platform === 'telegram') return handleSyncTelegram();
                  try {
                    await api.syncWhatsAppNow();
                    await reloadItems();
                  } catch {
                    fail();
                  }
                }}
                onTriageMessage={async (id, thread) => {
                  try {
                    const { message, unreadCounts } = await api.triageMessage(id, thread);
                    if (message)
                      setAllMessages((prev) => prev.map((m) => (m.id === id ? message : m)));
                    setUnreadCounts(unreadCounts);
                    return message;
                  } catch {
                    fail();
                    return null;
                  }
                }}
                onReply={async (message, body, route, chatId) => {
                  try {
                    const result =
                      route === 'copy'
                        ? await api.copyDraftAndFocus(message.platform, body, message.id)
                        : route === 'telegram'
                          ? await api.sendTelegramBotReply({
                              messageId: message.id,
                              expectedChatId: chatId,
                              text: body,
                            })
                          : await api.sendWhatsAppReply(chatId, body, message.id);
                    if ('copied' in result && !result.copied) {
                      fail();
                      return false;
                    }
                    const echo = result.echo;
                    if (echo) {
                      messageRevision.current++;
                      setAllMessages((prev) => [echo, ...prev.filter((m) => m.id !== echo.id)]);
                    }
                    showToast(
                      echo === null
                        ? text.current.echoFailed
                        : route === 'copy'
                          ? text.current.copied
                          : 'remoteConfirmed' in result && !result.remoteConfirmed
                            ? text.current.submitted
                            : text.current.sent
                    );
                    return true;
                  } catch (error) {
                    if (route === 'whatsapp' && String(error).includes(whatsAppMismatch))
                      showToast(text.current.whatsappMismatch);
                    else fail();
                    return false;
                  }
                }}
                onOpenBridgeSettings={() => {
                  setSettingsSection('bridges');
                  setIsSettingsModalOpen(true);
                }}
              />
            ) : (
              <>
                <header className="stage-toolbar">
                  <button className="back" onClick={mobileBack}>
                    <ArrowLeft />
                    {t.back}
                  </button>
                  {auth ? (
                    <>
                      <SessionInfo
                        platform={auth}
                        status={sessions[auth]}
                        progress={progress[auth]}
                      />
                      <button
                        className="primary"
                        data-testid="sync-login"
                        disabled={isSyncing}
                        onClick={() => void handleSessionSync(auth)}
                      >
                        {t.signed}
                      </button>
                      <button data-testid="login-back" onClick={handleCloseEmbeddedStage}>
                        {t.back}
                      </button>
                    </>
                  ) : (
                    selectedItem && (
                      <>
                        {(selectedItem.partition === 'video' ||
                          (isPaper(selectedItem) && hasPdf(selectedItem))) && (
                          <div
                            role="tablist"
                            className="stage-mode-tabs tabs"
                            aria-label={t.stageMode}
                            onKeyDown={(e) => {
                              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key))
                                return;
                              e.preventDefault();
                              const buttons = e.currentTarget.querySelectorAll('button');
                              const next =
                                e.key === 'Home'
                                  ? 0
                                  : e.key === 'End'
                                    ? 1
                                    : Number(e.target === buttons[0]);
                              buttons[next].focus();
                              buttons[next].click();
                            }}
                          >
                            <button
                              role="tab"
                              aria-selected={stageSession.mode === 'reader'}
                              tabIndex={stageSession.mode === 'reader' ? 0 : -1}
                              data-testid="read"
                              onClick={handleCloseEmbeddedStage}
                            >
                              {t.reader}
                            </button>
                            <button
                              role="tab"
                              aria-selected={stageSession.mode === 'embed'}
                              tabIndex={stageSession.mode === 'embed' ? 0 : -1}
                              data-testid="embed"
                              onClick={() => {
                                if (
                                  stageSession.mode !== 'embed' ||
                                  (playableVideo(selectedItem) &&
                                    needsVideoLoad(
                                      selectedItem,
                                      stageSession,
                                      stageSnapshotRef.current.currentUrl
                                    ))
                                )
                                  void handleOpenEmbeddedStage(selectedItem);
                              }}
                            >
                              <Play />
                              {isPaper(selectedItem)
                                ? t.pdf
                                : ['youtube', 'bilibili'].includes(selectedItem.platform)
                                  ? t.play
                                  : t.externalMedia}
                            </button>
                          </div>
                        )}
                        {selectedItem.partition === 'podcast' && hasPlayablePodcastAudio && (
                          <button
                            data-testid="play-audio"
                            onClick={() => {
                              setActivePodcastEpisode(selectedItem);
                              setPodcastPlayToggleNonce((n) => n + 1);
                            }}
                          >
                            <Play />
                            {t.playAudio}
                          </button>
                        )}
                        <button
                          onClick={() => void handleRunItemDigest(selectedItem)}
                          data-testid="digest"
                          disabled={isSelectedItemSummarizing}
                        >
                          <Sparkles />
                          {t.digest}
                        </button>
                        <button
                          className="push"
                          title={t.starToggle}
                          data-testid="star-item"
                          aria-label={t.starToggle}
                          aria-pressed={selectedItem.isStarred}
                          onClick={() => void handleToggleStar(selectedItem).catch(fail)}
                        >
                          <Star fill={selectedItem.isStarred ? 'currentColor' : 'none'} />
                        </button>
                        <button
                          title={t.export}
                          aria-label={t.export}
                          data-testid="export-item"
                          onClick={() =>
                            share({
                              title: selectedItem.title,
                              markdown: [
                                selectedItem.aiDigestMd,
                                selectedItem.contentMd || selectedItem.summaryText,
                              ]
                                .filter(Boolean)
                                .join('\n\n'),
                              citations: [
                                {
                                  itemId: selectedItem.id,
                                  title: selectedItem.title,
                                  url: selectedItem.url,
                                },
                              ],
                            })
                          }
                        >
                          <Download />
                        </button>
                        <button
                          title={t.open}
                          aria-label={t.open}
                          onClick={() => void api.openExternalSafe(selectedItem.url)}
                        >
                          <ExternalLink />
                        </button>
                      </>
                    )
                  )}
                </header>
                {stageSession.mode === 'embed' ? (
                  <div
                    className="stage-embed-slot"
                    id="stage-embed-slot"
                    data-target={stageSession.target}
                    ref={setEmbedSlotEl}
                  >
                    {(shielding || stageSnapshot.isLoading) && (
                      <span role="status" className="stage-status">
                        {shielding ? t.resizing : t.loading}
                      </span>
                    )}
                  </div>
                ) : selectedItem ? (
                  <div className="reader-scroll" key={selectedItem.id}>
                    <article className="reading">
                      <div className="byline">
                        {byline(selectedItem, t)} · {timestamp(selectedItem.publishedAt, locale)}
                      </div>
                      <h2 className="monograph-title">{coverTitle(selectedItem)}</h2>
                      {coverTitle(selectedItem) !== selectedItem.title && (
                        <p className="original-title">{selectedItem.title}</p>
                      )}
                      <div className="provenance">
                        {selectedItem.author &&
                          selectedItem.author !== byline(selectedItem, t) &&
                          selectedItem.author + ' · '}
                        {selectedItem.fulltextStatus === 'abstract_only' ? t.abstract : t.full}
                        {selectedItem.pagesCount > 0 &&
                          ' · ' + selectedItem.pagesCount + ' ' + t.pages}{' '}
                        · {new Date(selectedItem.publishedAt).toLocaleString(locale)}
                      </div>
                      <div className="takeaway">
                        {coverTakeaway(selectedItem)}
                        <small>
                          {t.local} · {byline(selectedItem, t)}
                        </small>
                      </div>
                      <div className="row actions">
                        {playableVideo(selectedItem) && (
                          <button
                            className="primary"
                            data-testid="reader-play"
                            onClick={() => void handleOpenEmbeddedStage(selectedItem)}
                          >
                            <Play />
                            {t.play}
                          </button>
                        )}
                        {isPaper(selectedItem) &&
                          (hasPdf(selectedItem) ? (
                            <>
                              <button
                                className="primary"
                                data-testid="extract"
                                disabled={isSelectedItemFetchingPdf || isSelectedItemSummarizing}
                                onClick={() => void handleFetchPdfAndRunDigest(selectedItem)}
                              >
                                {t.extract}
                              </button>
                              <button
                                data-testid="extract-only"
                                disabled={isSelectedItemFetchingPdf}
                                onClick={() => void handleFetchAndExtractPdf(selectedItem)}
                              >
                                {t.download}
                              </button>
                            </>
                          ) : (
                            <button
                              data-testid="conference"
                              onClick={() => void api.openExternalSafe(selectedItem.url)}
                            >
                              {t.conference}
                            </button>
                          ))}
                        {isGitHubRelease(selectedItem) && (
                          <button
                            data-testid="release-item"
                            onClick={() =>
                              domain('github-breaking-changes', t.releases, [selectedItem])
                            }
                          >
                            {t.releases} · {t.item} 1
                          </button>
                        )}
                        {actions.length > 0 && (
                          <details>
                            <summary>{t.actions}</summary>
                            <div className="row">
                              {actions.map((a) => (
                                <button
                                  key={a.id}
                                  data-testid={'action-' + a.id}
                                  onClick={() =>
                                    domain(
                                      a.id,
                                      a.title,
                                      selection.length ? selection : [selectedItem]
                                    )
                                  }
                                >
                                  {a.title} ·{' '}
                                  {selection.length
                                    ? t.selection + ' ' + selection.length
                                    : t.item + ' 1'}
                                </button>
                              ))}
                            </div>
                          </details>
                        )}
                      </div>
                      {isSelectedItemSummarizing && (
                        <div role="status">
                          {t.thinking}{' '}
                          {selectedItemDigestProgress?.snippet &&
                            !/\p{Script=Han}/u.test(selectedItemDigestProgress.snippet) &&
                            selectedItemDigestProgress.snippet}
                        </div>
                      )}
                      {selectedItem.aiDigestMd && (
                        <section className="digest-callout">
                          <header className="row">
                            <strong>
                              {selectedItem.aiProvenance === 'dsh_live' ? t.live : t.local}
                              {selectedItem.aiProvenance === 'dsh_live' &&
                                selectedItem.aiModelId &&
                                ' · ' +
                                  (selectedItem.aiModelId === 'deepseek-flash'
                                    ? 'V4.1-Flash'
                                    : 'V4-Pro')}
                            </strong>
                            {selectedItem.aiGrounding?.locale !== locale && (
                              <button
                                disabled={isSelectedItemSummarizing}
                                onClick={() => void handleRunItemDigest(selectedItem)}
                              >
                                {t.regenerate}
                              </button>
                            )}
                            <button
                              className="push"
                              aria-expanded={!isDigestCollapsed}
                              onClick={() => setIsDigestCollapsed(!isDigestCollapsed)}
                            >
                              {isDigestCollapsed ? t.expand : t.collapse}
                            </button>
                          </header>
                          {isPaper(selectedItem) && (
                            <small>
                              {digestGroundingKind === 'stale_previous_pdf_revision'
                                ? t.prior
                                : digestGroundingKind === 'stale_abstract_before_pdf'
                                  ? t.before
                                  : hasKnownPageCoverage
                                    ? t.coverage
                                        .replaceAll('{total}', String(effectiveNonBlankPages))
                                        .replace('{used}', String(digestSuppliedPages)) +
                                      (isLocalExtractiveSampling ? '' : t.sampling)
                                    : isCurrentItemPdfExtracted
                                      ? t.unknown
                                      : t.abstract}
                            </small>
                          )}
                          {!isDigestCollapsed && (
                            <MarkdownArticle
                              markdown={selectedItem.aiDigestMd}
                              verifiedPdfPageCount={
                                hasKnownPageCoverage ? selectedItem.pagesCount : 0
                              }
                              allowedPdfPages={verifiedAllowedPdfPages}
                              onJumpToPdfPage={jump}
                            />
                          )}
                        </section>
                      )}
                      {hasDistinctBody(selectedItem) && (
                        <MarkdownArticle
                          markdown={selectedItem.contentMd || selectedItem.summaryText}
                        />
                      )}
                      {selectedItem.transcript.length > 0 && (
                        <section className="transcript-list">
                          <h3>
                            {selectedItem.transcriptKind === 'timed' ? t.transcript : t.guide}
                          </h3>
                          {selectedItem.transcript.map((s, i) => (
                            <p key={i}>
                              {hasPlayablePodcastAudio &&
                                selectedItem.partition === 'podcast' &&
                                s.startSec !== null && (
                                  <button
                                    className="transcript-seek-btn"
                                    onClick={() => {
                                      setActivePodcastEpisode(selectedItem);
                                      setPodcastSeekRequest({
                                        sec: s.startSec!,
                                        nonce: Date.now(),
                                      });
                                    }}
                                  >
                                    {formatClockSeconds(s.startSec)}
                                  </button>
                                )}{' '}
                              {s.speaker} {s.text}
                            </p>
                          ))}
                        </section>
                      )}
                      {sources
                        .filter((s) => s.id === selectedItem.sourceId)
                        .map((s) => (
                          <label className="source-setting" key={s.id}>
                            <input
                              type="checkbox"
                              checked={!!s.muteFromAll}
                              onChange={() => muteSource(s)}
                            />
                            {displaySource(s.title, t)} · {t.mute}
                          </label>
                        ))}
                    </article>
                  </div>
                ) : (
                  <div className="empty">
                    <Orbit />
                    <h2>{heading}</h2>
                  </div>
                )}
              </>
            )}
            <PodcastAudioBar
              episode={activePodcastEpisode}
              seekRequest={podcastSeekRequest}
              playToggleNonce={podcastPlayToggleNonce}
              onClose={() => setActivePodcastEpisode(null)}
            />
          </main>
          {edge('right')}
          {panes.splitter('aside', handleSaveWorkbenchSettings)}
          <AssistantPane
            contextKey={activeCopilotKey}
            contexts={contexts}
            onCite={cite}
            jump={jump}
            children={briefButtons}
            isOpen={
              isHtmlFullscreen ? fullscreenPeek === 'right' : docked || visible('copilot-drawer')
            }
            isDrawerMode={!isHtmlFullscreen && isCompactViewport}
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
                  snippet: '',
                  scope: 'copilot',
                  targetId: expectedKey,
                },
              }));
              return api
                .askCopilot({
                  contextKind,
                  contextId,
                  question,
                  locale,
                  itemIds: contextKind === 'selection' ? selection.map((i) => i.id) : undefined,
                })
                .then((res) => {
                  if (expectedPurgeGen === copilotPurgeGenRef.current) {
                    setCopilotThreadState((prev) =>
                      activeCopilotKeyRef.current === expectedKey
                        ? { contextKey: expectedKey, messages: res.thread }
                        : prev
                    );
                  }
                  if (res.fallbackReason && expectedPurgeGen === copilotPurgeGenRef.current) {
                    showToast(text.current.local);
                  }
                  return true;
                })
                .catch((err) => {
                  if (expectedPurgeGen === copilotPurgeGenRef.current) {
                    showToast(text.current.failed);
                  }
                  return false;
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
            onClose={() => (isHtmlFullscreen ? setFullscreenPeek(null) : setIsCopilotOpen(false))}
          />

          {/* ─── Focus-Trapped Ordered Overlays (`P1-24`) ───────────────────── */}
        </div>
        <Dialog {...layer('side')} id="rail-dialog" title={t.streams}>
          {rail}
        </Dialog>
        {dialog && (
          <Dialog
            {...layer('dialog')}
            id={dialog === 'theme' ? 'theme-menu' : dialog}
            title={
              dialog === 'result'
                ? analysis
                  ? localizedResultTitle(analysis.title)
                  : pending
                    ? t.busy
                    : t.failed
                : t[dialog]
            }
          >
            {dialog === 'packs' && packs}
            {dialog === 'theme' &&
              themeList.map((v) => (
                <button
                  key={v.id}
                  data-testid={'theme-' + v.id}
                  aria-pressed={themeId === v.id}
                  onClick={() => {
                    switchTheme(v.id);
                    openDialog(null);
                  }}
                >
                  {v.name}
                </button>
              ))}
            {(dialog === 'edit' || dialog === 'newHub') && (
              <HubForm
                hubs={hubs}
                sources={sources}
                bridges={bridges}
                hub={dialog === 'edit' ? hub : undefined}
                done={(id) => {
                  openDialog(null);
                  navigate('all', id ? 'hub' : 'today', id);
                  if (id === hubId) void reloadItems();
                  void reloadCatalog().catch(fail);
                }}
              />
            )}
            {dialog === 'history' &&
              (history.length
                ? history.map((b) => (
                    <div className="row" key={b.id}>
                      <button
                        onClick={() => {
                          setAnalysis({
                            title: t[b.period],
                            result: b,
                            regenerate: (locale) =>
                              api.generateBriefing({ hubId: b.hubId, period: b.period, locale }),
                          });
                          openDialog('result');
                        }}
                      >
                        {t[b.period]} · {b.locale} ·{' '}
                        {b.dateRange ?? briefingRange(new Date(b.createdAt), b.period)}
                        <small> · {new Date(b.createdAt).toLocaleTimeString(locale)}</small>
                      </button>
                      <button
                        data-testid={'delete-' + b.id}
                        onClick={async () => {
                          if (deleteId !== b.id) return setDeleteId(b.id);
                          try {
                            if (!(await api.deleteBriefing({ id: b.id }))) return fail();
                            setHistory((list) => list.filter((entry) => entry.id !== b.id));
                            setDeleteId('');
                          } catch {
                            fail();
                          }
                        }}
                      >
                        {deleteId === b.id ? t.confirm : t.deleteBrief}
                      </button>
                    </div>
                  ))
                : t.noHistory)}
            {dialog === 'result' && analysis && (
              <>
                <div className="row">
                  {analysis.result.locale !== locale && analysis.regenerate && (
                    <button
                      onClick={() =>
                        void openResult(localizedResultTitle(analysis.title), analysis.regenerate!)
                      }
                    >
                      {t.regenerate}
                    </button>
                  )}
                  <small>
                    {analysis.result.locale} · {analysis.result.citations.length} {t.sources} ·{' '}
                    {analysis.result.provenance === 'dsh_live' ? t.live : t.local}
                  </small>
                  <button
                    className="push"
                    data-testid="export-result"
                    onClick={() =>
                      share({
                        title: analysis.title,
                        locale: analysis.result.locale,
                        markdown: analysis.result.markdown,
                        citations: analysis.result.citations,
                      })
                    }
                  >
                    <Download />
                    {t.export}
                  </button>
                </div>
                <MarkdownArticle
                  markdown={analysis.result.markdown}
                  citations={analysis.result.citations}
                  onCite={cite}
                />
              </>
            )}
          </Dialog>
        )}
        <Dialog {...layer('export')} title={t.export} id="export">
          {(['copy', 'file', 'archive'] as const).map((k) => (
            <button key={k} data-testid={'export-' + k} onClick={() => void exportNote(k)}>
              {t[k]}
            </button>
          ))}
        </Dialog>
        <SubscriptionWizard
          returnToLogin={returnToLogin}
          discovery={discovery}
          onCancelPicker={() => setDiscovery(undefined)}
          onImportSelection={(payload) => void handleSessionSync(payload.platform, false, payload)}
          onBatchUnsubscribe={async (ids) => {
            beginSyncActivity();
            let remaining = ids;
            try {
              const res = await api.unsubscribeSources({ sourceIds: ids });
              remaining = [];
              setUnreadCounts(res.unreadCounts);
            } catch {
              // A lost IPC response may follow a committed transaction. Recheck below.
            }
            try {
              const snapshot = await api.subscriptionSnapshot();
              setSources(snapshot.sources);
              setUnreadCounts(snapshot.unreadCounts);
              const subscribed = new Set(snapshot.sources.map((source) => source.id));
              remaining = ids.filter((id) => subscribed.has(id));
              showToast(remaining.length ? text.current.failed : text.current.done);
            } catch {
              await api
                .listSources(false)
                .then((list) => {
                  setSources(list);
                  remaining = ids.filter((id) => list.some((source) => source.id === id));
                })
                .catch(fail);
              fail();
            } finally {
              await reloadItems().catch(fail);
              endSyncActivity();
            }
            return remaining;
          }}
          hubs={hubs}
          sessions={sessions}
          reports={reports}
          progress={progress}
          packs={packs}
          onMute={muteSource}
          isOpen={visible('sources')}
          isTopmost={topmostOverlay === 'sources'}
          stackZIndex={getLayerZIndex('sources')}
          sources={sources}
          ambiguousPodcasts={ambiguousPodcasts}
          isBusy={isSyncing}
          onAddManualSource={async (payload) => {
            beginSyncActivity();
            try {
              const res = await api.subscribeSource(payload);
              setUnreadCounts(res.unreadCounts);
              const groupKey = `addSource:${res.source.id}`;
              const opGen = advanceDiagnosticGroupGen(groupKey);
              if (res.syncRes?.error) {
                updateSyncDiagnosticGroup(
                  groupKey,
                  [feedFailure(res.source, res.syncRes.error)],
                  { kind: 'syncSources', groupKey, sourceIds: [res.source.id] },
                  opGen
                );
                showToast(text.current.firstFailed);
              } else {
                updateSyncDiagnosticGroup(
                  groupKey,
                  [],
                  {
                    kind: 'syncSources',
                    groupKey,
                    sourceIds: [res.source.id],
                  },
                  opGen,
                  res.syncRes ? [res.source.id] : []
                );
                showToast(text.current.added);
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
              return subscriptionError(String(err), 'failed');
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
                showToast(text.current.done);
              })
              .catch((err) => showToast(text.current.failed));
          }}
          candidateErrors={candidateErrors}
          onRetrySession={(platform) => {
            const failed = reports[platform]?.failedSourceIds;
            if (failed?.length) void handleSyncSpecificSources('session:' + platform, failed);
          }}
          onSyncSession={(plat, login) => void handleSessionSync(plat, login)}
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
                feedEntries(res.syncErrors ?? [], immediateFailedIds, res.failures),
                immediateFailedIds.length > 0
                  ? { kind: 'syncSources', groupKey: importGroupKey, sourceIds: immediateFailedIds }
                  : { kind: 'importPayload', groupKey: importGroupKey, format, content },
                opGen,
                res.succeededSourceIds
              );
              try {
                const nextSources = await api.listSources(false);
                if (isDiagnosticGroupCurrent(importGroupKey, opGen)) {
                  setSources(nextSources);
                  setLastSyncedAt(deriveLatestSourceSyncTimestamp(nextSources));
                  if (res.failedSourceIds === undefined && (res.syncErrors?.length ?? 0) > 0) {
                    const fallbackFailedIds = nextSources
                      .filter((s) => Boolean(s.lastError))
                      .map((s) => s.id);
                    if (fallbackFailedIds.length > 0) {
                      updateSyncDiagnosticGroup(
                        importGroupKey,
                        feedEntries(res.syncErrors ?? [], fallbackFailedIds),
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
                showToast(text.current.notImported);
                return false;
              }
              showToast(
                syncTotals(text.current, admitted, res.syncFailed ?? res.syncErrors?.length)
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
              showToast(text.current.failed);
              return false;
            } finally {
              endDiagnosticGroupOp(importGroupKey);
              endSyncActivity();
            }
          }}
          onResolveAmbiguous={(candidateId, option) => {
            const candidate = ambiguousPodcasts.find((c) => c.candidateId === candidateId);
            const currentOption = candidate?.options.find((o) => o.feedUrl === option.feedUrl);
            if (!candidate || !currentOption) return;
            beginSyncActivity();
            void api
              .resolveAmbiguousPodcast({
                spotifyShowId: candidate.spotifyShowId,
                hubIds: candidate.hubIds,
                title: currentOption.title,
                feedUrl: currentOption.feedUrl,
                siteUrl: currentOption.siteUrl,
                artworkUrl: currentOption.artworkUrl,
              })
              .then(async (res) => {
                if (res.syncRes.error) throw new Error(res.syncRes.error);
                dismissCandidate(candidateId);
                setUnreadCounts(res.unreadCounts);
                setSources(await api.listSources(false));
                await reloadItems();
                showToast(text.current.added);
              })
              .catch((err) => {
                const message = err instanceof Error ? err.message : String(err);
                setCandidateErrors((prev) => ({ ...prev, [candidateId]: message }));
                showToast(syncProblem(message, text.current));
              })
              .finally(() => endSyncActivity());
          }}
          onDismissAmbiguous={dismissCandidate}
          onValidationError={(msg) => showToast(msg)}
          onClose={() => closeOverlayById('sources')}
        />

        <SettingsModal
          initialSection={settingsSection}
          bridgeHealth={bridgeHealth}
          onSelfTest={() =>
            void api
              .triggerDbusSelfTest()
              .then((res) => showToast(res.dispatched ? text.current.done : text.current.failed))
              .catch(fail)
          }
          onChooseFolder={() => void chooseFolder().catch(fail)}
          isOpen={visible('settings')}
          isTopmost={topmostOverlay === 'settings'}
          stackZIndex={getLayerZIndex('settings')}
          settings={settings}
          dshStatus={dshStatus}
          telegramVault={telegramVault}
          onSaveSettings={(patch) => handleSaveWorkbenchSettings(patch, true)}
          onSaveTelegramVault={async (creds) => {
            try {
              const status = await api.saveTelegramVault(creds);
              if (!status.configured || status.mode !== creds.mode) {
                showToast(text.current.failed);
                return false;
              }
              setTelegramVault(status);
              showToast(text.current.done);
              return true;
            } catch {
              showToast(text.current.failed);
              return false;
            }
          }}
          onClearTelegramVault={() => {
            void api.clearTelegramVault().then((status) => {
              setTelegramVault(status);
              showToast(text.current.done);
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
              showToast(text.current.done);
            });
          }}
          onClose={() => closeOverlayById('settings')}
        />

        <CommandPaletteModal
          isOpen={visible('palette')}
          isTopmost={topmostOverlay === 'palette'}
          stackZIndex={getLayerZIndex('palette')}
          commands={paletteCommands}
          items={items}
          onSelectItem={(item) => void cite(item.id)}
          onClose={() => setIsCommandPaletteOpen(false)}
        />

        {toastText && (
          <div className="toast-banner" role="status" aria-live="polite">
            {toastText}
          </div>
        )}
      </div>
    </Language.Provider>
  );
};
