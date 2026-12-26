import type { AiEngineStatus } from '../core/ai/types.js';
import type { AiProvenance, FeedItemDetail, ItemFullTranslation, Locale } from './types.js';
import type { LedgerApi } from '../core/pipelines/actions.js';
import type { MarkdownInput, QuestionInput, Citation } from './workbench.js';
import type {
  CopilotMessage,
  DiscoverySettings,
  DshStatusInfo,
  FeedItem,
  MediaProgressInput,
  PartitionId,
  SeedSyncReport,
  SessionSyncReport,
  SessionSelection,
  SessionDiscoveryReport,
  SourceKind,
  SourceRecord,
  WorkbenchSettings,
} from './types.js';

export type GlobalShortcutAction = 'toggle-command-palette' | 'toggle-copilot' | 'escape-embedded-focus';

export interface CssSlotRectPayload {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface EmbeddedLoadOptions {
  inlineVideo?: boolean;
  durationSec?: number;
  itemId?: string;
  title?: string;
  platform?: string;
  allowGoogleAuth?: boolean;
  expectedEpoch?: number;
}

export interface MediaTabSummary {
  id: string;
  itemId: string | null;
  title: string;
  url: string;
  platform: string;
  isLoading: boolean;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
  resumedFromSec: number | null;
}

export interface StageStateSnapshotPayload {
  /** Main-process ownership epoch. IPC replies can arrive after newer stage events. */
  ownerEpoch?: number;
  activeTabId: string | null;
  tabs: MediaTabSummary[];
  navigationError?: string;
  playbackProgress?: MediaProgressInput;
  htmlFullscreen?: boolean;
  activeTarget: 'media' | 'pdf' | null;
  currentUrl: string | null;
  isLoading: boolean;
  lastBlockedUrl: string | null;
  visible: boolean;
  embeddedFocused: boolean;
  committed?: boolean;
  stageResetToReader?: boolean;
  superseded?: boolean;
}

export interface DshUiProgressPayload {
  phase: 'starting' | 'thinking' | 'text' | 'completed' | 'fallback';
  snippet?: string;
  scope?: 'digest' | 'copilot' | 'discovery';
  targetId?: string;
}

export type SeedSyncReportPayload = SeedSyncReport;

export interface BootstrapResponsePayload {
  seedReport: SeedSyncReportPayload;
  unreadCounts: Record<PartitionId, number>;
  settings: WorkbenchSettings;
  discoverySettings: DiscoverySettings;
  dshStatus: DshStatusInfo;
}

export interface MeridianBridgeApi extends Partial<LedgerApi>, Partial<NativeApi> {
  bootstrap(forceSync?: boolean): Promise<BootstrapResponsePayload>;
  listSources(includeUnsubscribed?: boolean): Promise<SourceRecord[]>;
  addSource(payload: { kind: SourceKind; urlOrHandle: string; title?: string }): Promise<{
    source: SourceRecord;
    syncRes: { sourceId: string; count: number; error: string | null };
    unreadCounts: Record<PartitionId, number>;
  }>;
  unsubscribeSource(sourceId: string): Promise<{
    ok: boolean;
    unreadCounts: Record<PartitionId, number>;
  }>;
  syncAllSources(): Promise<{
    report: SeedSyncReportPayload;
    unreadCounts: Record<PartitionId, number>;
  }>;
  syncSources?(sourceIds: string[]): Promise<{
    syncedOk: number;
    syncFailed: number;
    failures?: import('./types.js').SyncFailure[];
    succeededSourceIds?: string[];
    syncErrors: string[];
    failedSourceIds: string[];
    unreadCounts: Record<PartitionId, number>;
  }>;
  importOpmlOrCsv(
    format: 'opml' | 'youtube_csv',
    content: string
  ): Promise<{
    imported: number;
    updated: number;
    skipped: number;
    totalParsed: number;
    syncedOk?: number;
    syncFailed?: number;
    failures?: import('./types.js').SyncFailure[];
    syncErrors?: string[];
    failedSourceIds?: string[];
    succeededSourceIds?: string[];
    unreadCounts: Record<PartitionId, number>;
  }>;
  syncSessionSubscriptions(
    platform: 'bilibili' | 'youtube' | 'spotify'
  ): Promise<SessionSyncReport>;
  resolveAmbiguousPodcast(payload: {
    spotifyShowId?: string;
    hubIds?: string[];
    title: string;
    feedUrl: string;
    siteUrl: string;
    artworkUrl?: string | null;
  }): Promise<{
    source: SourceRecord;
    syncRes: { sourceId: string; count: number; error: string | null };
    unreadCounts: Record<PartitionId, number>;
  }>;
  listItems(filter: {
    partition?: PartitionId;
    venue?: string;
    unreadOnly?: boolean;
    starredOnly?: boolean;
    includeFilteredDiscovery?: boolean;
    searchQuery?: string;
    limit?: number;
  }): Promise<FeedItem[]>;
  getItem(itemId: string): Promise<FeedItemDetail | null>;
  listEngines(payload?: { forceRefresh?: boolean }): Promise<AiEngineStatus[]>;
  translateFull(payload: { itemId: string; targetLocale?: Locale; force?: boolean }): Promise<ItemFullTranslation>;
  markItemRead(
    itemId: string,
    isRead?: boolean
  ): Promise<{
    item: FeedItem | null;
    unreadCounts: Record<PartitionId, number>;
  }>;
  toggleItemStar(itemId: string): Promise<{ item: FeedItem | null }>;
  summarizeItem(itemId: string): Promise<{
    item: FeedItem | null;
    fallbackReason?: string;
  }>;
  fetchItemFullWebpage(itemId: string, targetUrl?: string): Promise<FeedItem | null>;
  fetchAndExtractPaperPdf(itemId: string): Promise<{
    item: FeedItem | null;
    sha256: string;
    pagesCount: number;
    meridianPdfUrl: string;
  }>;
  refreshDiscovery(payload: {
    settings?: Partial<DiscoverySettings>;
    includeFilteredDiscovery?: boolean;
  }): Promise<{
    items: FeedItem[];
    settings: DiscoverySettings;
    unreadCounts: Record<PartitionId, number>;
  }>;
  saveDiscoverySettings(settings: Partial<DiscoverySettings>): Promise<DiscoverySettings>;
  getCopilotThread(
    contextKind: QuestionInput['contextKind'],
    contextId: string
  ): Promise<CopilotMessage[]>;
  askCopilot(payload: QuestionInput): Promise<{
    citations?: Citation[];
    thread: CopilotMessage[];
    provenance: AiProvenance;
    modelId?: string | null;
    fallbackReason?: string;
  }>;
  purgeCopilotHistory(): Promise<{ ok: boolean }>;
  getSettings(): Promise<{
    workbench: WorkbenchSettings;
    discovery: DiscoverySettings;
  }>;
  saveWorkbenchSettings(settings: Partial<WorkbenchSettings>): Promise<WorkbenchSettings>;
  getDshStatus(): Promise<DshStatusInfo>;
  loadEmbeddedStage(target: 'media' | 'pdf', url: string, options?: EmbeddedLoadOptions): Promise<StageStateSnapshotPayload>;
  switchTab(tabId: string): Promise<StageStateSnapshotPayload>;
  closeTab(tabId: string): Promise<StageStateSnapshotPayload>;
  syncStageGeometry(payload: {
    rect: CssSlotRectPayload;
    stageMode: 'reader' | 'embed';
    activeTarget: 'media' | 'pdf' | null;
    occlusionCount: number;
    navigationSeq?: number;
    revision?: number;
  }): Promise<StageStateSnapshotPayload>;
  exitEmbeddedFullscreen(): Promise<StageStateSnapshotPayload>;
  closeEmbeddedStage(): Promise<StageStateSnapshotPayload>;
  openExternalSafe(url: string): Promise<{ opened: boolean }>;
  onDshProgress(listener: (payload: DshUiProgressPayload) => void): () => void;
  onStageState(listener: (state: StageStateSnapshotPayload) => void): () => void;
  onGlobalShortcut(listener: (action: GlobalShortcutAction) => void): () => void;
}

export type Provider = 'bilibili' | 'youtube' | 'spotify';
export interface SessionStatus {
  platform: Provider;
  cookieHint: boolean;
  verification: 'unknown' | 'checking' | 'verified' | 'unauthenticated' | 'failed';
}
export interface SyncProgress {
  platform: Provider | 'feeds';
  phase: 'starting' | 'fetching' | 'importing' | 'completed' | 'failed';
  count?: number;
  unreadCounts?: Record<PartitionId, number>;
  report?: SeedSyncReport;
}

export interface NativeApi {
  discoverSessionSubscriptions(
    platform: Provider,
    options?: { autoLogin?: boolean }
  ): Promise<SessionDiscoveryReport>;
  importSelectedSessionSubscriptions(payload: SessionSelection): Promise<SessionSyncReport>;
  getSessionStatus(platform: Provider): Promise<SessionStatus>;
  openProviderLogin(platform: Provider): Promise<StageStateSnapshotPayload>;
  setStageOcclusion(occlusionCount: number, revision?: number): StageStateSnapshotPayload | null;
  onSyncProgress(listener: (payload: SyncProgress) => void): () => void;
  onSessionStatus(listener: (payload: SessionStatus) => void): () => void;
  onDshStatus(listener: (payload: DshStatusInfo) => void): () => void;
  copyMarkdown(input: MarkdownInput): Promise<boolean>;
  saveMarkdown(input: MarkdownInput): Promise<string | null>;
  chooseNotesDirectory(): Promise<string | null>;
  archiveMarkdown(input: MarkdownInput): Promise<string>;
}
export type WorkbenchApi = MeridianBridgeApi & NativeApi & LedgerApi;
