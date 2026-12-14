import {
  BookOpen,
  Bot,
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

const PAPER_VENUE_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: '全部论文' },
  { id: 'OSDI', label: 'OSDI' },
  { id: 'NSDI', label: 'NSDI' },
  { id: 'arXiv', label: 'arXiv' },
];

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

export const App: React.FC = () => {
  const api = getMeridianApi();

  const [booting, setBooting] = React.useState(true);
  const [activePartition, setActivePartition] = React.useState<PartitionId>('all');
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
  const [dshProgress, setDshProgress] = React.useState<DshUiProgressPayload | null>(null);
  const [bridgeHealth, setBridgeHealth] =
    React.useState<Record<MessagePlatform, BridgeHealth>>(DEFAULT_BRIDGE_HEALTH);
  const [telegramVault, setTelegramVault] = React.useState<TelegramVaultStatusPayload>({
    configured: false,
    mode: 'none',
    keyringAvailable: false,
    backend: 'unknown',
  });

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
  const [messages, setMessages] = React.useState<MessageRecord[]>([]);
  const [selectedMessageId, setSelectedMessageId] = React.useState<string | null>(null);
  const [sources, setSources] = React.useState<SourceRecord[]>([]);
  const [ambiguousPodcasts, setAmbiguousPodcasts] = React.useState<AmbiguousPodcastCandidate[]>(
    []
  );

  // Stage & Embedded WebContentsView state
  const [stageMode, setStageMode] = React.useState<'reader' | 'embed'>('reader');
  const [activeEmbedTarget, setActiveEmbedTarget] = React.useState<'media' | 'pdf' | null>(null);
  const [stageSnapshot, setStageSnapshot] = React.useState<StageStateSnapshotPayload>({
    activeTarget: null,
    currentUrl: null,
    isLoading: false,
    lastBlockedUrl: null,
    visible: false,
  });
  const embedSlotRef = React.useRef<HTMLDivElement | null>(null);
  const streamCardRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());

  // Persistent bottom podcast player
  const [activePodcastEpisode, setActivePodcastEpisode] = React.useState<FeedItem | null>(null);
  const [podcastSeekRequest, setPodcastSeekRequest] = React.useState<{
    sec: number;
    nonce: number;
  } | null>(null);
  const [podcastPlayToggleNonce, setPodcastPlayToggleNonce] = React.useState(0);

  // Copilot & Overlays
  const [isCopilotOpen, setIsCopilotOpen] = React.useState(true);
  const [isCompactViewport, setIsCompactViewport] = React.useState(
    typeof window !== 'undefined' ? window.innerWidth < 1360 : false
  );
  const [copilotContextMode, setCopilotContextMode] = React.useState<'item' | 'global'>('item');
  const [copilotThread, setCopilotThread] = React.useState<CopilotMessage[]>([]);
  const [isAskingCopilot, setIsAskingCopilot] = React.useState(false);

  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = React.useState(false);
  const [isSourcesModalOpen, setIsSourcesModalOpen] = React.useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = React.useState(false);

  // Busy & Toast states
  const [isSyncing, setIsSyncing] = React.useState(false);
  const [isSummarizing, setIsSummarizing] = React.useState(false);
  const [isFetchingPdf, setIsFetchingPdf] = React.useState(false);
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
    }, 4400);
  }, []);

  // Apply `data-theme="dark" | "paper"` immediately to `<html>`
  React.useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  // Track `< 1360px` drawer viewport breakpoint
  React.useEffect(() => {
    const onResize = () => {
      const compact = window.innerWidth < 1360;
      setIsCompactViewport((prev) => {
        if (!prev && compact) {
          // Auto-collapse drawer when shrinking below 1360px so stage isn't unexpectedly covered
          setIsCopilotOpen(false);
        }
        return compact;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Ref-counted `occlusionCount` (`docs/ARCHITECTURE.md` §3.2)
  const occlusionCount =
    (isCommandPaletteOpen ? 1 : 0) +
    (isSourcesModalOpen ? 1 : 0) +
    (isSettingsModalOpen ? 1 : 0) +
    (isCopilotOpen && isCompactViewport ? 1 : 0);

  const selectedItem = React.useMemo(
    () => items.find((it) => it.id === selectedItemId) ?? items[0] ?? null,
    [items, selectedItemId]
  );

  const selectedMessage = React.useMemo(
    () => messages.find((m) => m.id === selectedMessageId) ?? messages[0] ?? null,
    [messages, selectedMessageId]
  );

  const reloadItems = React.useCallback(async () => {
    if (activePartition === 'messages') {
      const list = await api.listMessages(
        messagePlatformFilter === 'all' ? undefined : messagePlatformFilter
      );
      setMessages(list);
      setSelectedMessageId((prev) =>
        prev && list.some((m) => m.id === prev) ? prev : (list[0]?.id ?? null)
      );
      return;
    }

    const list = await api.listItems({
      partition: activePartition,
      venue:
        activePartition === 'paper' && paperVenueFilter !== 'all' ? paperVenueFilter : undefined,
      unreadOnly,
      starredOnly,
      includeFilteredDiscovery:
        activePartition === 'discovery' ? includeFilteredDiscovery : false,
      searchQuery: searchQuery.trim() || undefined,
      limit: 120,
    });
    setItems(list);
    setSelectedItemId((prev) =>
      prev && list.some((it) => it.id === prev) ? prev : (list[0]?.id ?? null)
    );
  }, [
    activePartition,
    api,
    includeFilteredDiscovery,
    messagePlatformFilter,
    paperVenueFilter,
    searchQuery,
    starredOnly,
    unreadOnly,
  ]);

  // Initial bootstrap + live IPC event subscriptions
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const boot = await api.bootstrap(false);
        if (cancelled) return;
        setUnreadCounts(boot.unreadCounts);
        setSettings(boot.settings);
        setDiscoverySettings(boot.discoverySettings);
        setBridgeHealth(boot.bridgeHealth);
        setTelegramVault(boot.telegramVault);
        setDshStatus(boot.dshStatus);
        const srcList = await api.listSources(false);
        if (!cancelled) {
          setSources(srcList);
        }
      } catch (err) {
        if (!cancelled) {
          showToast(`初始化账本提示: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (!cancelled) {
          setBooting(false);
        }
      }
    })();

    const unsubProgress = api.onDshProgress((p) => setDshProgress(p));
    const unsubHealth = api.onBridgeHealth((h) => setBridgeHealth(h));
    const unsubIncoming = api.onIncomingMessage((payload) => {
      if (payload.unreadCounts) {
        setUnreadCounts(payload.unreadCounts);
      }
      setMessages((prev) => {
        const filtered = prev.filter((m) => m.id !== payload.record.id);
        return [payload.record, ...filtered];
      });
      setSelectedMessageId((prev) => prev ?? payload.record.id);
    });
    const unsubStage = api.onStageState((s) => setStageSnapshot(s));

    return () => {
      cancelled = true;
      unsubProgress();
      unsubHealth();
      unsubIncoming();
      unsubStage();
    };
  }, [api, showToast]);

  React.useEffect(() => {
    if (!booting) {
      void reloadItems();
    }
  }, [booting, reloadItems]);

  // Auto-load discovery candidates when visiting Discovery tab if empty
  const autoDiscoveryTriggeredRef = React.useRef(false);
  React.useEffect(() => {
    if (
      !booting &&
      activePartition === 'discovery' &&
      items.length === 0 &&
      !autoDiscoveryTriggeredRef.current &&
      !isRefreshingDiscovery
    ) {
      autoDiscoveryTriggeredRef.current = true;
      setIsRefreshingDiscovery(true);
      void api
        .refreshDiscovery({ includeFilteredDiscovery })
        .then((res) => {
          setItems(res.items);
          setSelectedItemId(res.items[0]?.id ?? null);
          setUnreadCounts(res.unreadCounts);
        })
        .catch(() => undefined)
        .finally(() => setIsRefreshingDiscovery(false));
    }
  }, [
    activePartition,
    api,
    booting,
    includeFilteredDiscovery,
    isRefreshingDiscovery,
    items.length,
  ]);

  // Load Copilot conversation thread for pinned item or global workbench
  React.useEffect(() => {
    const contextKind = copilotContextMode === 'item' && selectedItem ? 'item' : 'global';
    const contextId = contextKind === 'item' && selectedItem ? selectedItem.id : 'global';
    void api
      .getCopilotThread(contextKind, contextId)
      .then((msgs) => setCopilotThread(msgs))
      .catch(() => setCopilotThread([]));
  }, [api, copilotContextMode, selectedItem?.id]);

  // Return stage to Editorial Reader whenever partition switches to `messages` or `discovery`
  React.useEffect(() => {
    if (activePartition === 'messages') {
      setStageMode('reader');
      void api.closeEmbeddedStage();
    }
  }, [activePartition, api]);

  // Sync `#stage-embed-slot` CSS coordinates -> Main DIP bounds + occlusion lock
  const pushStageGeometry = React.useCallback(() => {
    const el = embedSlotRef.current;
    if (!el || stageMode !== 'embed' || activePartition === 'messages') {
      void api.syncStageGeometry({
        rect: { x: 0, y: 0, width: 0, height: 0, visible: false },
        stageMode: 'reader',
        activeTarget: activeEmbedTarget,
        occlusionCount,
      });
      return;
    }
    const r = el.getBoundingClientRect();
    void api.syncStageGeometry({
      rect: {
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
        visible: r.width >= 16 && r.height >= 16,
      },
      stageMode,
      activeTarget: activeEmbedTarget,
      occlusionCount,
    });
  }, [activeEmbedTarget, activePartition, api, occlusionCount, stageMode]);

  React.useEffect(() => {
    pushStageGeometry();
    const el = embedSlotRef.current;
    const ro = el ? new ResizeObserver(() => pushStageGeometry()) : null;
    if (el && ro) {
      ro.observe(el);
    }
    window.addEventListener('resize', pushStageGeometry);
    window.addEventListener('scroll', pushStageGeometry, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', pushStageGeometry);
      window.removeEventListener('scroll', pushStageGeometry, true);
    };
  }, [pushStageGeometry, isCopilotOpen]);

  // Global shortcut events forwarded from embedded `WebContentsView`
  React.useEffect(() => {
    return api.onGlobalShortcut((action) => {
      if (action === 'toggle-command-palette') {
        setIsCommandPaletteOpen((v) => !v);
      } else if (action === 'toggle-copilot') {
        setIsCopilotOpen((v) => !v);
      } else if (action === 'escape-embedded-focus') {
        setStageMode('reader');
        void api.closeEmbeddedStage();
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
      setSelectedItemId(item.id);
      if (stageMode === 'embed') {
        setStageMode('reader');
        void api.closeEmbeddedStage();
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
    [api, stageMode]
  );

  const handleSelectMessage = React.useCallback(
    async (msg: MessageRecord) => {
      setSelectedMessageId(msg.id);
      if (msg.isUnread) {
        try {
          const res = await api.markMessageRead(msg.id);
          setUnreadCounts(res.unreadCounts);
          if (res.message) {
            setMessages((prev) => prev.map((x) => (x.id === msg.id ? res.message! : x)));
          }
        } catch {
          // ignore
        }
      }
    },
    [api]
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
    async (item: FeedItem) => {
      if (isSummarizing) return;
      setIsSummarizing(true);
      setDshProgress({ phase: 'starting', snippet: '启动零工具沙箱分析…' });
      try {
        const res = await api.summarizeItem(item.id);
        if (res.item) {
          setItems((prev) => prev.map((x) => (x.id === item.id ? res.item! : x)));
        }
        if (res.fallbackReason) {
          showToast(`已使用本地确定性抽取生成摘要 (${res.fallbackReason})`);
        } else {
          showToast('DSH 结构化摘要生成完成');
        }
      } catch (err) {
        showToast(`摘要生成失败: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setIsSummarizing(false);
        setDshProgress(null);
      }
    },
    [api, isSummarizing, showToast]
  );

  const handleFetchAndExtractPdf = React.useCallback(
    async (item: FeedItem) => {
      if (isFetchingPdf) return null;
      setIsFetchingPdf(true);
      showToast('正在下载论文 PDF 并执行 pdftotext 页级结构化提取…');
      try {
        const res = await api.fetchAndExtractPaperPdf(item.id);
        if (res.item) {
          setItems((prev) => prev.map((x) => (x.id === item.id ? res.item! : x)));
        }
        showToast(`已缓存并提取全文 PDF（共 ${res.pagesCount} 页），现已支持 [p. N] 页码核验与无痕内嵌阅读`);
        return res;
      } catch (err) {
        showToast(`PDF 提取提示: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      } finally {
        setIsFetchingPdf(false);
      }
    },
    [api, isFetchingPdf, showToast]
  );

  const handleOpenEmbeddedStage = React.useCallback(
    async (item: FeedItem, pdfPage?: number) => {
      try {
        if (item.partition === 'paper') {
          let targetPdfUrl = resolveEmbeddedPdfTargetUrl(item, pdfPage);
          if (!targetPdfUrl || (!item.localPdfPath && item.pdfUrl)) {
            const fetched = await handleFetchAndExtractPdf(item);
            if (fetched) {
              const frag = pdfPage && pdfPage >= 1 ? `#page=${Math.floor(pdfPage)}` : '';
              targetPdfUrl = `${fetched.meridianPdfUrl}${frag}`;
            }
          }
          if (!targetPdfUrl) {
            showToast('该论文暂无可用直链 PDF，将在外部浏览器打开会议详情页');
            await api.openExternalSafe(item.url);
            return;
          }
          setActiveEmbedTarget('pdf');
          setStageMode('embed');
          await api.loadEmbeddedStage('pdf', targetPdfUrl);
          return;
        }

        if (item.partition === 'video') {
          setActiveEmbedTarget('media');
          setStageMode('embed');
          await api.loadEmbeddedStage('media', item.url);
          return;
        }

        // Newsletters / Podcasts / Discovery external links open safely in user's browser
        await api.openExternalSafe(item.url);
      } catch (err) {
        setStageMode('reader');
        showToast(`内嵌视图安全拦截: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, handleFetchAndExtractPdf, showToast]
  );

  const handleToggleStageMode = React.useCallback(() => {
    if (!selectedItem) return;
    if (stageMode === 'embed') {
      setStageMode('reader');
      void api.closeEmbeddedStage();
      return;
    }
    if (selectedItem.partition === 'video' || selectedItem.partition === 'paper') {
      void handleOpenEmbeddedStage(selectedItem);
    } else {
      void api.openExternalSafe(selectedItem.url);
    }
  }, [api, handleOpenEmbeddedStage, selectedItem, stageMode]);

  const handleSyncAllSources = React.useCallback(async () => {
    if (isSyncing) return;
    setIsSyncing(true);
    showToast('正在同步订阅源与学术会议流…');
    try {
      const res = await api.syncAllSources();
      setUnreadCounts(res.unreadCounts);
      const srcList = await api.listSources(false);
      setSources(srcList);
      await reloadItems();
      showToast(
        `同步完成：已刷新 ${res.report.syncedSources} 个订阅源，更新 ${res.report.upsertedItems} 条内容`
      );
    } catch (err) {
      showToast(`同步失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsSyncing(false);
    }
  }, [api, isSyncing, reloadItems, showToast]);

  const handleSessionSync = React.useCallback(
    async (platform: 'bilibili' | 'youtube' | 'spotify') => {
      setIsSyncing(true);
      try {
        const report = await api.syncSessionSubscriptions(platform);
        if (!report.authenticated) {
          setIsSourcesModalOpen(false);
          setActiveEmbedTarget('media');
          setStageMode('embed');
          showToast(report.warnings[0] ?? `请先在内嵌媒体视图登录 ${platform}`);
          return;
        }
        if (report.ambiguous.length > 0) {
          setAmbiguousPodcasts((prev) => [...report.ambiguous, ...prev]);
        }
        const srcList = await api.listSources(false);
        setSources(srcList);
        await reloadItems();
        showToast(
          `${platform.toUpperCase()} 会话同步完成：新增 ${report.imported} 个源，更新 ${report.updated} 个源${
            report.ambiguous.length > 0 ? `，${report.ambiguous.length} 个播客待确认` : ''
          }`
        );
      } catch (err) {
        showToast(`会话订阅同步异常: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setIsSyncing(false);
      }
    },
    [api, reloadItems, showToast]
  );

  const handleSaveWorkbenchSettings = React.useCallback(
    async (patch: Partial<WorkbenchSettings>) => {
      try {
        const saved = await api.saveWorkbenchSettings(patch);
        setSettings(saved);
        const nextDsh = await api.getDshStatus();
        setDshStatus(nextDsh);
      } catch (err) {
        showToast(`设置保存失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [api, showToast]
  );

  // Renderer keyboard routing (global Ctrl+K / Ctrl+J + focus-scoped single-key shortcuts)
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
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

      if (e.key === 'Escape') {
        if (isCommandPaletteOpen) {
          e.preventDefault();
          setIsCommandPaletteOpen(false);
          return;
        }
        if (isSourcesModalOpen) {
          e.preventDefault();
          setIsSourcesModalOpen(false);
          return;
        }
        if (isSettingsModalOpen) {
          e.preventDefault();
          setIsSettingsModalOpen(false);
          return;
        }
        if (isCopilotOpen && isCompactViewport) {
          e.preventDefault();
          setIsCopilotOpen(false);
          return;
        }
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
          embeddedStageFocused: stageMode === 'embed' && stageSnapshot.visible,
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
          if (messages.length === 0) return;
          const curIdx = Math.max(
            0,
            messages.findIndex((m) => m.id === selectedMessage?.id)
          );
          const next = messages[Math.max(0, Math.min(messages.length - 1, curIdx + delta))];
          if (next) {
            void handleSelectMessage(next);
            streamCardRefs.current.get(next.id)?.scrollIntoView({ block: 'nearest' });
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
            streamCardRefs.current.get(next.id)?.scrollIntoView({ block: 'nearest' });
          }
        }
        return;
      }

      if (e.key === 'a') {
        e.preventDefault();
        if (activePartition === 'messages' && selectedMessage) {
          void api.triageMessage(selectedMessage.id).then((res) => {
            if (res.message) {
              setMessages((prev) =>
                prev.map((m) => (m.id === res.message!.id ? res.message! : m))
              );
            }
          });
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
    handleRunItemDigest,
    handleSelectFeedItem,
    handleSelectMessage,
    handleToggleStageMode,
    isCommandPaletteOpen,
    isCompactViewport,
    isCopilotOpen,
    isSettingsModalOpen,
    isSourcesModalOpen,
    items,
    messages,
    occlusionCount,
    selectedItem,
    selectedMessage,
    stageMode,
    stageSnapshot.visible,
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

      {/* ─── Zone 2: Stream Column (324px) ──────────────────────────────── */}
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

          {activePartition !== 'messages' ? (
            <>
              <div className="search-input-wrap">
                <Search size={13} className="search-icon" />
                <input
                  type="search"
                  className="search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="FTS5 全文检索标题、作者、正文…"
                  aria-label="FTS5 全文检索"
                />
                <span className="keycap search-kbd">J/K</span>
              </div>

              <div className="filter-pill-bar">
                <button
                  type="button"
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
                  className={`filter-pill ${unreadOnly ? 'active' : ''}`}
                  onClick={() => setUnreadOnly((v) => !v)}
                >
                  未读
                </button>
                <button
                  type="button"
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
                      className={`filter-pill ${paperVenueFilter === vf.id ? 'active' : ''}`}
                      onClick={() => setPaperVenueFilter(vf.id)}
                    >
                      {vf.label}
                    </button>
                  ))}
              </div>
            </>
          ) : (
            <div className="filter-pill-bar">
              {(['all', 'wechat', 'telegram', 'whatsapp'] as const).map((plat) => (
                <button
                  key={plat}
                  type="button"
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
              setIsRefreshingDiscovery(true);
              void api
                .refreshDiscovery({
                  settings: discoverySettings,
                  includeFilteredDiscovery,
                })
                .then((res) => {
                  setItems(res.items);
                  setSelectedItemId(res.items[0]?.id ?? null);
                  setDiscoverySettings(res.settings);
                  setUnreadCounts(res.unreadCounts);
                  showToast(`自主推荐已按单纯形权重重排（共 ${res.items.length} 条候选）`);
                })
                .catch((err) =>
                  showToast(`推荐刷新异常: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => setIsRefreshingDiscovery(false));
            }}
          />
        )}

        <div className="stream-list">
          {booting ? (
            <div style={{ padding: '24px 16px', color: 'var(--ink-tertiary)', fontSize: '13px' }}>
              正在校验 SQLite WAL + FTS5 账本并同步初始源…
            </div>
          ) : activePartition === 'messages' ? (
            messages.length === 0 ? (
              <div style={{ padding: '24px 16px', color: 'var(--ink-tertiary)', fontSize: '13px' }}>
                <Inbox size={18} style={{ marginBottom: '6px' }} />
                <div>当前暂无捕获消息。可在右侧点击「发送 Linux D-Bus 自检通知」立即体验端到端捕获。</div>
              </div>
            ) : (
              messages.map((msg) => {
                const selected = selectedMessage?.id === msg.id;
                return (
                  <button
                    key={msg.id}
                    ref={(el) => {
                      if (el) streamCardRefs.current.set(msg.id, el);
                      else streamCardRefs.current.delete(msg.id);
                    }}
                    type="button"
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
              <div style={{ marginTop: '10px', display: 'flex', gap: '8px' }}>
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
                  导入订阅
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
              setIsSyncing(true);
              void api
                .syncTelegramNow()
                .then(async (res) => {
                  await reloadItems();
                  showToast(
                    `Telegram 同步完成：检查 ${res.syncedChannels} 个公开频道，新增 ${res.ingestedMessages} 条消息`
                  );
                })
                .catch((err) =>
                  showToast(`Telegram 同步异常: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => setIsSyncing(false));
            }}
            onTriageMessage={(messageId) => {
              setIsSyncing(true);
              void api
                .triageMessage(messageId)
                .then((res) => {
                  if (res.message) {
                    setMessages((prev) =>
                      prev.map((m) => (m.id === res.message!.id ? res.message! : m))
                    );
                  }
                  setUnreadCounts(res.unreadCounts);
                })
                .catch((err) =>
                  showToast(`消息分拣异常: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => setIsSyncing(false));
            }}
            onCopyAndFocus={(plat, draftText) => {
              void api.copyDraftAndFocus(plat, draftText).then((res) => {
                showToast(res.toastMessage);
              });
            }}
            onSendTelegramBotReply={(text) => {
              setIsSyncing(true);
              void api
                .sendTelegramBotReply(text)
                .then((res) => showToast(`Telegram Bot 已发送回复 (message_id=${res.messageId})`))
                .catch((err) =>
                  showToast(`Telegram 发送失败: ${err instanceof Error ? err.message : String(err)}`)
                )
                .finally(() => setIsSyncing(false));
            }}
            onSendWhatsAppReply={(chatId, text) => {
              setIsSyncing(true);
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
                .finally(() => setIsSyncing(false));
            }}
            onOpenBridgeSettings={() => setIsSettingsModalOpen(true)}
          />
        ) : (
          <>
            <header className="stage-toolbar">
              <div className="stage-toolbar-group">
                {selectedItem &&
                (selectedItem.partition === 'video' || selectedItem.partition === 'paper') ? (
                  <div className="segmented-control" role="tablist" aria-label="阅读与内嵌视图切换">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={stageMode === 'reader'}
                      className={`segmented-btn ${stageMode === 'reader' ? 'active' : ''}`}
                      onClick={() => {
                        setStageMode('reader');
                        void api.closeEmbeddedStage();
                      }}
                    >
                      <BookOpen size={13} />
                      {selectedItem.partition === 'paper' ? '学术导读与页级拆解' : 'AI 摘要与笔记'}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={stageMode === 'embed'}
                      className={`segmented-btn ${stageMode === 'embed' ? 'active' : ''}`}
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

                {selectedItem?.partition === 'video' && (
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
                    {selectedItem.mediaUrl && (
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
                  <button
                    type="button"
                    className="btn btn-compact"
                    disabled={isFetchingPdf}
                    onClick={() => void handleFetchAndExtractPdf(selectedItem)}
                    title="下载原版 PDF 并通过 pdftotext -layout 提取页级文本"
                  >
                    <Download size={12} />
                    {isFetchingPdf
                      ? '提取 PDF 中…'
                      : selectedItem.fulltextStatus === 'pdf_extracted'
                        ? `重提取全文 (${selectedItem.pagesCount} 页)`
                        : '下载并提取全文 PDF'}
                  </button>
                )}
              </div>

              <div className="stage-toolbar-group">
                {selectedItem && (
                  <>
                    <button
                      type="button"
                      className="btn btn-compact btn-primary"
                      disabled={isSummarizing}
                      onClick={() => void handleRunItemDigest(selectedItem)}
                      title="调用零工具沙箱 DeepSeek Harness 提炼核心要点 (快捷键 A)"
                    >
                      <Sparkles size={12} />
                      {isSummarizing ? 'DSH 分析中…' : 'DSH 深度摘要'}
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
              {stageMode === 'embed' && selectedItem ? (
                <div className="embed-stage-wrapper">
                  <div className="embed-url-strip">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                      <span
                        className={`prov-pill ${
                          activeEmbedTarget === 'pdf' ? 'info' : 'verified'
                        }`}
                      >
                        {activeEmbedTarget === 'pdf'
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
                        {stageSnapshot.currentUrl ?? selectedItem.url}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      {stageSnapshot.lastBlockedUrl && (
                        <span className="prov-pill danger">
                          已拦截跨域跳转
                        </span>
                      )}
                      <span className="keycap" title="返回工作台焦点">
                        Ctrl+Shift+Esc
                      </span>
                    </div>
                  </div>
                  <div
                    id="stage-embed-slot"
                    ref={embedSlotRef}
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
                            selectedItem.transcriptKind === 'timed' ? 'verified' : 'info'
                          }`}
                        >
                          {selectedItem.transcriptKind === 'timed'
                            ? 'Timed Transcript · 精确时间戳同步'
                            : 'Untimed Show-Notes Guide · 节目单导读'}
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
                            自主推荐透明评分拆解 ({selectedItem.discovery.mode === 'topic_guided' ? '话题定向' : '无预设破圈'})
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

                    {/* Grounded DSH / Local Extractive Digest Callout */}
                    {(selectedItem.aiDigestMd || isSummarizing) && (
                      <section className="digest-callout" aria-label="AI 结构化核心提炼">
                        <div className="digest-callout-header">
                          <strong style={{ fontSize: '13.5px' }}>
                            ⚡ 结构化技术提炼
                          </strong>
                          {isSummarizing ? (
                            <span className="prov-pill caution tabular">
                              DSH {dshProgress?.phase ?? 'running'}…
                            </span>
                          ) : (
                            <span
                              className={`prov-pill ${
                                describeAiProvenance(
                                  selectedItem.aiProvenance,
                                  settings.dshModel
                                ).tone
                              }`}
                            >
                              {
                                describeAiProvenance(
                                  selectedItem.aiProvenance,
                                  settings.dshModel
                                ).label
                              }
                            </span>
                          )}
                        </div>

                        {selectedItem.aiDigestMd ? (
                          <MarkdownArticle
                            markdown={selectedItem.aiDigestMd}
                            onJumpToPdfPage={
                              selectedItem.partition === 'paper'
                                ? (pageNum) => void handleOpenEmbeddedStage(selectedItem, pageNum)
                                : undefined
                            }
                          />
                        ) : (
                          <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                            正在零工具只读沙箱中分析文本… {dshProgress?.snippet ?? ''}
                          </div>
                        )}

                        <div className="digest-disclaimer">
                          内容溯源声明：以上提炼基于{' '}
                          {selectedItem.fulltextStatus === 'pdf_extracted'
                            ? `本地提取的 ${selectedItem.pagesCount} 页 PDF 全文（[p. N] 页码已通过边界核验，点击页码可直跳 PDF 对应页）`
                            : '当前订阅源公开元数据/正文'}{' '}
                          自动生成，关键研究结论请核对原文献。
                        </div>
                      </section>
                    )}

                    {/* Primary Purified Markdown Body */}
                    <MarkdownArticle
                      markdown={
                        selectedItem.contentMd ||
                        selectedItem.summaryText ||
                        '*当前条目暂无扩展正文，可切换至顶部「内嵌视图 / 原网页」查看完整多媒体内容。*'
                      }
                      onJumpToPdfPage={
                        selectedItem.partition === 'paper'
                          ? (pageNum) => void handleOpenEmbeddedStage(selectedItem, pageNum)
                          : undefined
                      }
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
                                seg.startSec !== null ? (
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
        selectedItem={selectedItem}
        contextMode={copilotContextMode}
        thread={copilotThread}
        dshStatus={dshStatus}
        dshProgress={dshProgress}
        settings={settings}
        isAsking={isAskingCopilot}
        onChangeContextMode={setCopilotContextMode}
        onChangeModel={(model) => void handleSaveWorkbenchSettings({ dshModel: model })}
        onAskQuestion={(question) => {
          const contextKind = copilotContextMode === 'item' && selectedItem ? 'item' : 'global';
          const contextId = contextKind === 'item' && selectedItem ? selectedItem.id : 'global';
          setIsAskingCopilot(true);
          setDshProgress({ phase: 'starting', snippet: '零工具研究副驾准备中…' });
          void api
            .askCopilot({ contextKind, contextId, question })
            .then((res) => {
              setCopilotThread(res.thread);
              if (res.fallbackReason) {
                showToast(`副驾已由本地确定性引擎回答 (${res.fallbackReason})`);
              }
            })
            .catch((err) =>
              showToast(`副驾提问异常: ${err instanceof Error ? err.message : String(err)}`)
            )
            .finally(() => {
              setIsAskingCopilot(false);
              setDshProgress(null);
            });
        }}
        onClose={() => setIsCopilotOpen(false)}
      />

      {/* ─── Focus-Trapped Overlays (Incrementing `occlusionCount`) ─────── */}
      <CommandPaletteModal
        isOpen={isCommandPaletteOpen}
        commands={paletteCommands}
        items={items}
        onSelectItem={(item) => void handleSelectFeedItem(item)}
        onClose={() => setIsCommandPaletteOpen(false)}
      />

      <SourcesImportModal
        isOpen={isSourcesModalOpen}
        sources={sources}
        ambiguousPodcasts={ambiguousPodcasts}
        isBusy={isSyncing}
        onAddManualSource={(payload) => {
          setIsSyncing(true);
          void api
            .addSource(payload)
            .then(async (res) => {
              setUnreadCounts(res.unreadCounts);
              setSources(await api.listSources(false));
              await reloadItems();
              showToast(`已接入并同步订阅源：${res.source.title}`);
            })
            .catch((err) =>
              showToast(`添加订阅源失败: ${err instanceof Error ? err.message : String(err)}`)
            )
            .finally(() => setIsSyncing(false));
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
        onImportOpmlOrCsv={(format, content) => {
          setIsSyncing(true);
          void api
            .importOpmlOrCsv(format, content)
            .then(async (res) => {
              setUnreadCounts(res.unreadCounts);
              setSources(await api.listSources(false));
              await reloadItems();
              showToast(
                `批量导入完成：新增 ${res.imported} 个源，更新 ${res.updated} 个源（跳过 ${res.skipped} 项）`
              );
            })
            .catch((err) =>
              showToast(`批量导入异常: ${err instanceof Error ? err.message : String(err)}`)
            )
            .finally(() => setIsSyncing(false));
        }}
        onResolveAmbiguous={(spotifyTitle, option) => {
          setIsSyncing(true);
          void api
            .resolveAmbiguousPodcast({
              title: option.title,
              feedUrl: option.feedUrl,
              siteUrl: option.siteUrl,
              artworkUrl: option.artworkUrl,
            })
            .then(async (res) => {
              setAmbiguousPodcasts((prev) =>
                prev.filter((c) => c.spotifyTitle !== spotifyTitle)
              );
              setUnreadCounts(res.unreadCounts);
              setSources(await api.listSources(false));
              await reloadItems();
              showToast(`已确认并接入播客 RSS：${option.title}`);
            })
            .catch((err) =>
              showToast(`确认播客 RSS 失败: ${err instanceof Error ? err.message : String(err)}`)
            )
            .finally(() => setIsSyncing(false));
        }}
        onDismissAmbiguous={(spotifyTitle) =>
          setAmbiguousPodcasts((prev) => prev.filter((c) => c.spotifyTitle !== spotifyTitle))
        }
        onClose={() => setIsSourcesModalOpen(false)}
      />

      <SettingsModal
        isOpen={isSettingsModalOpen}
        settings={settings}
        dshStatus={dshStatus}
        telegramVault={telegramVault}
        onSaveSettings={(patch) => {
          void handleSaveWorkbenchSettings(patch);
          showToast('设置已保存并立即生效');
        }}
        onSaveTelegramVault={(creds) => {
          void api
            .saveTelegramVault(creds)
            .then((status) => {
              setTelegramVault(status);
              showToast(`Telegram 凭据已通过系统密钥环 (${status.backend}) 0600 加密保存`);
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
          void api.purgeCopilotHistory().then(() => {
            setCopilotThread([]);
            showToast('已彻底清空本地 SQLite 中的 AI 副驾对话历史');
          });
        }}
        onClose={() => setIsSettingsModalOpen(false)}
      />

      {toastText && (
        <div className="toast-banner" role="status" aria-live="polite">
          {toastText}
        </div>
      )}
    </div>
  );
};
