import type { LedgerApi } from '../core/pipelines/actions.js';
import type { MarkdownInput, QuestionInput, Citation } from './workbench.js';
import type {
  BridgeHealth,
  CopilotMessage,
  DiscoverySettings,
  DshStatusInfo,
  FeedItem,
  MessagePlatform,
  MessageRecord,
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

export interface StageStateSnapshotPayload {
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
  scope?: 'digest' | 'copilot' | 'discovery' | 'message';
  targetId?: string;
}

export interface TelegramVaultStatusPayload {
  configured: boolean;
  mode: 'none' | 'bot' | 'mtproto';
  keyringAvailable: boolean;
  backend: string;
  allowedChatId?: string | null;
  botId?: string | null;
}

export type TelegramCredentialsInput =
  | {
      mode: 'bot';
      botToken: string;
      allowedChatId: string;
    }
  | {
      mode: 'mtproto';
      apiId: number;
      apiHash: string;
      sessionString: string;
    };

export type SeedSyncReportPayload = SeedSyncReport;

export interface BootstrapResponsePayload {
  seedReport: SeedSyncReportPayload;
  unreadCounts: Record<PartitionId, number>;
  settings: WorkbenchSettings;
  discoverySettings: DiscoverySettings;
  bridgeHealth: Record<MessagePlatform, BridgeHealth>;
  telegramVault: TelegramVaultStatusPayload;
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
  getItem(itemId: string): Promise<FeedItem | null>;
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
  listMessages(platform?: MessagePlatform): Promise<MessageRecord[]>;
  markMessageRead(messageId: string): Promise<{
    message: MessageRecord | null;
    unreadCounts: Record<PartitionId, number>;
  }>;
  triageMessage(messageId: string, thread?: boolean): Promise<{
    message: MessageRecord | null;
    unreadCounts: Record<PartitionId, number>;
  }>;
  getBridgeHealth(): Promise<Record<MessagePlatform, BridgeHealth>>;
  triggerDbusSelfTest(): Promise<{
    dispatched: boolean;
    method: 'gdbus' | 'notify-send' | 'none';
    detail: string;
  }>;
  copyDraftAndFocus(
    platform: MessagePlatform,
    draftText: string,
    messageId?: string
  ): Promise<{
    echo?: MessageRecord | null;
    copied: boolean;
    windowFocused: boolean;
    toastMessage: string;
  }>;
  syncTelegramNow(): Promise<{
    syncedChannels: number;
    ingestedMessages: number;
    errors: string[];
  }>;
  getTelegramVaultStatus(): Promise<TelegramVaultStatusPayload>;
  saveTelegramVault(credentials: TelegramCredentialsInput): Promise<TelegramVaultStatusPayload>;
  clearTelegramVault(): Promise<TelegramVaultStatusPayload>;
  sendTelegramBotReply(payload: {
    messageId: string;
    expectedChatId: string;
    text: string;
  }): Promise<{ messageId: string; echo?: MessageRecord | null }>;
  sendWhatsAppReply(
    chatId: string,
    text: string,
    messageId: string
  ): Promise<{
    ok: true;
    delivery: 'ws_transport_submitted' | 'http_remote_confirmed';
    echo?: MessageRecord | null;
    remoteConfirmed: boolean;
  }>;
  getCopilotThread(
    contextKind: QuestionInput['contextKind'],
    contextId: string
  ): Promise<CopilotMessage[]>;
  askCopilot(payload: QuestionInput): Promise<{
    citations?: Citation[];
    thread: CopilotMessage[];
    provenance: 'none' | 'dsh_live' | 'local_extractive';
    fallbackReason?: string;
  }>;
  purgeCopilotHistory(): Promise<{ ok: boolean }>;
  getSettings(): Promise<{
    workbench: WorkbenchSettings;
    discovery: DiscoverySettings;
  }>;
  saveWorkbenchSettings(settings: Partial<WorkbenchSettings>): Promise<WorkbenchSettings>;
  getDshStatus(): Promise<DshStatusInfo>;
  loadEmbeddedStage(target: 'media' | 'pdf', url: string): Promise<StageStateSnapshotPayload>;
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
  onBridgeHealth(listener: (health: Record<MessagePlatform, BridgeHealth>) => void): () => void;
  onIncomingMessage(
    listener: (payload: { record: MessageRecord; unreadCounts?: Record<PartitionId, number> }) => void
  ): () => void;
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
  syncWhatsAppNow(): Promise<number>;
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
