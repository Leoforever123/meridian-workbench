import { contextBridge, ipcRenderer } from 'electron';
import type {
  BootstrapResponsePayload,
  CssSlotRectPayload,
  DshUiProgressPayload,
  GlobalShortcutAction,
  WorkbenchApi,
  StageStateSnapshotPayload,
  TelegramCredentialsInput,
  TelegramVaultStatusPayload,
} from '../shared/ipc-contract.js';
import type {
  BridgeHealth,
  CopilotMessage,
  DiscoverySettings,
  DshStatusInfo,
  FeedItem,
  MessagePlatform,
  MessageRecord,
  PartitionId,
  SessionSyncReport,
  SourceKind,
  SourceRecord,
  WorkbenchSettings,
} from '../shared/types.js';

interface PreloadLocationLike {
  href?: string;
  origin?: string;
  protocol?: string;
  hostname?: string;
  port?: string;
  pathname?: string;
  search?: string;
}

const TRUSTED_DOC_ARG_PREFIX = '--meridian-trusted-doc=';

export function isTrustedPreloadLocationForTarget(
  loc: PreloadLocationLike | undefined,
  argv: readonly string[]
): boolean {
  if (!loc || typeof loc.href !== 'string' || !loc.href) {
    return false;
  }
  const argEntry = argv.find((a) => a.startsWith(TRUSTED_DOC_ARG_PREFIX));
  if (!argEntry) {
    return false;
  }
  const expectedTarget = argEntry.slice(TRUSTED_DOC_ARG_PREFIX.length);
  if (!expectedTarget) {
    return false;
  }
  if (expectedTarget.startsWith('file://')) {
    const cleanHref = loc.href.split('#')[0] ?? '';
    return (
      loc.protocol === 'file:' && cleanHref === expectedTarget && (!loc.search || loc.search === '')
    );
  }
  if (/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(expectedTarget)) {
    return (
      loc.protocol === 'http:' &&
      loc.origin === expectedTarget &&
      (loc.pathname === '/' || loc.pathname === '/index.html')
    );
  }
  return false;
}

function isTrustedWorkbenchDocumentLocation(): boolean {
  const loc = (globalThis as { location?: PreloadLocationLike }).location;
  const argv = typeof process !== 'undefined' && Array.isArray(process.argv) ? process.argv : [];
  return isTrustedPreloadLocationForTarget(loc, argv);
}

const revisionBase = Date.now() * 1000;
let stageRevision = 0;
function nextRevision(revision?: number) {
  if (revision !== undefined) {
    stageRevision = Math.max(revision, stageRevision);
    return revisionBase + revision;
  }
  return revisionBase + ++stageRevision;
}

function subscribe<T>(channel: string, listener: (value: T) => void) {
  const wrapped = (_event: Electron.IpcRendererEvent, value: T) => {
    if (isTrustedWorkbenchDocumentLocation()) listener(value);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

// Sandboxed preloads cannot require local modules. Keep this allowlist checked
// against the worker's method names and signatures at compile time.
const meridianApi = Object.freeze<WorkbenchApi>({
  subscriptionSnapshot: () => ipcRenderer.invoke('meridian:v2:subscriptionSnapshot', {}),
  unsubscribeSources: (payload) => ipcRenderer.invoke('meridian:v2:unsubscribeSources', payload),
  markThreadRead: (payload) => ipcRenderer.invoke('meridian:v2:markThreadRead', payload),
  syncWhatsAppNow: () => ipcRenderer.invoke('meridian:bridges:syncWhatsApp', {}),
  listConnectors: () => ipcRenderer.invoke('meridian:v2:listConnectors', {}),
  previewSource: (payload) => ipcRenderer.invoke('meridian:v2:previewSource', payload),
  subscribeSource: (payload) => ipcRenderer.invoke('meridian:v2:subscribeSource', payload),
  previewOpml: (payload) => ipcRenderer.invoke('meridian:v2:previewOpml', payload),
  setSourceMuted: (payload) => ipcRenderer.invoke('meridian:v2:setSourceMuted', payload),
  listHubs: () => ipcRenderer.invoke('meridian:v2:listHubs', {}),
  getHub: (payload) => ipcRenderer.invoke('meridian:v2:getHub', payload),
  createHub: (payload) => ipcRenderer.invoke('meridian:v2:createHub', payload),
  updateHub: (payload) => ipcRenderer.invoke('meridian:v2:updateHub', payload),
  setHubSources: (payload) => ipcRenderer.invoke('meridian:v2:setHubSources', payload),
  deleteHub: (payload) => ipcRenderer.invoke('meridian:v2:deleteHub', payload),
  reorderHubs: (payload) => ipcRenderer.invoke('meridian:v2:reorderHubs', payload),
  listBridgeSources: () => ipcRenderer.invoke('meridian:v2:listBridgeSources', {}),
  listHubMessages: (payload) => ipcRenderer.invoke('meridian:v2:listHubMessages', payload),
  listVenues: () => ipcRenderer.invoke('meridian:v2:listVenues', {}),
  translateVisibleItems: (payload) => ipcRenderer.invoke('meridian:v2:translateVisibleItems', payload),
  queryStream: (payload) => ipcRenderer.invoke('meridian:v2:queryStream', payload),
  markGroupRead: (payload) => ipcRenderer.invoke('meridian:v2:markGroupRead', payload),
  getHighlights: (payload) => ipcRenderer.invoke('meridian:v2:getHighlights', payload),
  refreshHighlights: (payload) => ipcRenderer.invoke('meridian:v2:refreshHighlights', payload),
  getItemTakeaways: (payload) => ipcRenderer.invoke('meridian:v2:getItemTakeaways', payload),
  compareItems: (payload) => ipcRenderer.invoke('meridian:v2:compareItems', payload),
  generateBriefing: (payload) => ipcRenderer.invoke('meridian:v2:generateBriefing', payload),
  listBriefings: (payload) => ipcRenderer.invoke('meridian:v2:listBriefings', payload),
  getBriefing: (payload) => ipcRenderer.invoke('meridian:v2:getBriefing', payload),
  deleteBriefing: (payload) => ipcRenderer.invoke('meridian:v2:deleteBriefing', payload),
  runDomainAction: (payload) => ipcRenderer.invoke('meridian:v2:runDomainAction', payload),
  extractPaperBatch: (payload) => ipcRenderer.invoke('meridian:v2:extractPaperBatch', payload),
  previewPlugin: (payload) => ipcRenderer.invoke('meridian:v2:previewPlugin', payload),
  installPlugin: (payload) => ipcRenderer.invoke('meridian:v2:installPlugin', payload),
  listPlugins: () => ipcRenderer.invoke('meridian:v2:listPlugins', {}),
  setPluginEnabled: (payload) => ipcRenderer.invoke('meridian:v2:setPluginEnabled', payload),
  removePlugin: (payload) => ipcRenderer.invoke('meridian:v2:removePlugin', payload),
  exportInterestPack: (payload) => ipcRenderer.invoke('meridian:v2:exportInterestPack', payload),
  importTheme: (payload) => ipcRenderer.invoke('meridian:v2:importTheme', payload),
  listThemes: () => ipcRenderer.invoke('meridian:v2:listThemes', {}),
  getSessionStatus: (platform) => ipcRenderer.invoke('meridian:session:status', { platform }),
  openProviderLogin: (platform) => ipcRenderer.invoke('meridian:session:login', { platform }),
  onSessionStatus: (listener) => subscribe('meridian:event:sessionStatus', listener),
  onSyncProgress: (listener) => subscribe('meridian:event:syncProgress', listener),
  onDshStatus: (listener) => subscribe('meridian:event:dshStatus', listener),
  copyMarkdown: (input) => ipcRenderer.invoke('meridian:notes:copy', input),
  saveMarkdown: (input) => ipcRenderer.invoke('meridian:notes:save', input),
  archiveMarkdown: (input) => ipcRenderer.invoke('meridian:notes:archive', input),
  chooseNotesDirectory: () => ipcRenderer.invoke('meridian:notes:choose', {}),
  setStageOcclusion(occlusionCount, revision) {
    return ipcRenderer.sendSync('meridian:stage:occlusion', {
      occlusionCount,
      revision: nextRevision(revision),
    });
  },
  bootstrap(forceSync = false): Promise<BootstrapResponsePayload> {
    return ipcRenderer.invoke('meridian:bootstrap', { forceSync });
  },

  listSources(includeUnsubscribed = false): Promise<SourceRecord[]> {
    return ipcRenderer.invoke('meridian:sources:list', { includeUnsubscribed });
  },

  addSource(payload: { kind: SourceKind; urlOrHandle: string; title?: string }): Promise<{
    source: SourceRecord;
    syncRes: { sourceId: string; count: number; error: string | null };
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:sources:add', payload);
  },

  unsubscribeSource(sourceId: string): Promise<{
    ok: boolean;
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:sources:unsubscribe', { sourceId });
  },

  syncAllSources(): Promise<{
    report: BootstrapResponsePayload['seedReport'];
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:sources:syncAll', {});
  },

  syncSources(sourceIds: string[]): Promise<{
    syncedOk: number;
    syncFailed: number;
    syncErrors: string[];
    failedSourceIds: string[];
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:sources:syncBatch', { sourceIds });
  },

  importOpmlOrCsv(
    format: 'opml' | 'youtube_csv',
    content: string
  ): Promise<{
    imported: number;
    updated: number;
    skipped: number;
    totalParsed: number;
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:sources:importOpmlOrCsv', { format, content });
  },

  discoverSessionSubscriptions: (platform, options) =>
    ipcRenderer.invoke('meridian:sources:discoverSession', {
      platform,
      autoLogin: options?.autoLogin,
    }),
  importSelectedSessionSubscriptions: (payload) =>
    ipcRenderer.invoke('meridian:sources:importSelectedSession', payload),
  syncSessionSubscriptions(
    platform: 'bilibili' | 'youtube' | 'spotify'
  ): Promise<SessionSyncReport> {
    return ipcRenderer.invoke('meridian:sources:syncSession', { platform });
  },

  resolveAmbiguousPodcast(payload: {
    title: string;
    feedUrl: string;
    siteUrl: string;
    artworkUrl?: string | null;
  }): Promise<{
    source: SourceRecord;
    syncRes: { sourceId: string; count: number; error: string | null };
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:sources:resolveAmbiguousPodcast', payload);
  },

  listItems(filter: {
    partition?: PartitionId;
    venue?: string;
    unreadOnly?: boolean;
    starredOnly?: boolean;
    includeFilteredDiscovery?: boolean;
    searchQuery?: string;
    limit?: number;
  }): Promise<FeedItem[]> {
    return ipcRenderer.invoke('meridian:items:list', filter);
  },

  getItem(itemId: string): Promise<FeedItem | null> {
    return ipcRenderer.invoke('meridian:items:get', { itemId });
  },

  markItemRead(
    itemId: string,
    isRead = true
  ): Promise<{
    item: FeedItem | null;
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:items:markRead', { itemId, isRead });
  },

  toggleItemStar(itemId: string): Promise<{ item: FeedItem | null }> {
    return ipcRenderer.invoke('meridian:items:toggleStar', { itemId });
  },

  summarizeItem(itemId: string): Promise<{
    item: FeedItem | null;
    fallbackReason?: string;
  }> {
    return ipcRenderer.invoke('meridian:items:summarize', { itemId });
  },

  fetchAndExtractPaperPdf(itemId: string): Promise<{
    item: FeedItem | null;
    sha256: string;
    pagesCount: number;
    meridianPdfUrl: string;
  }> {
    return ipcRenderer.invoke('meridian:papers:fetchPdf', { itemId });
  },

  refreshDiscovery(payload: {
    settings?: Partial<DiscoverySettings>;
    includeFilteredDiscovery?: boolean;
  }): Promise<{
    items: FeedItem[];
    settings: DiscoverySettings;
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:discovery:refresh', payload);
  },

  saveDiscoverySettings(settings: Partial<DiscoverySettings>): Promise<DiscoverySettings> {
    return ipcRenderer.invoke('meridian:discovery:saveSettings', { settings });
  },

  listMessages(platform?: MessagePlatform): Promise<MessageRecord[]> {
    return ipcRenderer.invoke('meridian:messages:list', platform ? { platform } : {});
  },

  markMessageRead(messageId: string): Promise<{
    message: MessageRecord | null;
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:messages:markRead', { messageId });
  },

  triageMessage(messageId: string, thread?: boolean): Promise<{
    message: MessageRecord | null;
    unreadCounts: Record<PartitionId, number>;
  }> {
    return ipcRenderer.invoke('meridian:messages:triage', { messageId, ...(thread ? { thread } : {}) });
  },

  getBridgeHealth(): Promise<Record<MessagePlatform, BridgeHealth>> {
    return ipcRenderer.invoke('meridian:bridges:health', {});
  },

  triggerDbusSelfTest(): Promise<{
    dispatched: boolean;
    method: 'gdbus' | 'notify-send' | 'none';
    detail: string;
  }> {
    return ipcRenderer.invoke('meridian:bridges:selfTestDbus', {});
  },

  copyDraftAndFocus(
    platform: MessagePlatform,
    draftText: string,
    messageId?: string
  ): Promise<{
    echo?: MessageRecord | null;
    copied: boolean;
    windowFocused: boolean;
    toastMessage: string;
  }> {
    return ipcRenderer.invoke('meridian:bridges:copyAndFocus', { platform, draftText, messageId });
  },

  syncTelegramNow(): Promise<{
    syncedChannels: number;
    ingestedMessages: number;
    errors: string[];
  }> {
    return ipcRenderer.invoke('meridian:bridges:syncTelegram', {});
  },

  getTelegramVaultStatus(): Promise<TelegramVaultStatusPayload> {
    return ipcRenderer.invoke('meridian:bridges:telegramVaultStatus', {});
  },

  saveTelegramVault(credentials: TelegramCredentialsInput): Promise<TelegramVaultStatusPayload> {
    return ipcRenderer.invoke('meridian:bridges:saveTelegramVault', { credentials });
  },

  clearTelegramVault(): Promise<TelegramVaultStatusPayload> {
    return ipcRenderer.invoke('meridian:bridges:clearTelegramVault', {});
  },

  sendTelegramBotReply(payload: {
    messageId: string;
    expectedChatId: string;
    text: string;
  }): Promise<{ messageId: string; echo?: MessageRecord | null }> {
    return ipcRenderer.invoke('meridian:bridges:sendTelegramBotReply', payload);
  },

  sendWhatsAppReply(
    chatId: string,
    text: string,
    messageId: string
  ): Promise<{
    ok: true;
    delivery: 'ws_transport_submitted' | 'http_remote_confirmed';
    echo?: MessageRecord | null;
    remoteConfirmed: boolean;
  }> {
    return ipcRenderer.invoke('meridian:bridges:sendWhatsAppReply', { chatId, text, messageId });
  },

  getCopilotThread(
    contextKind: import('../shared/workbench.js').QuestionInput['contextKind'],
    contextId: string
  ): Promise<CopilotMessage[]> {
    return ipcRenderer.invoke('meridian:copilot:getThread', { contextKind, contextId });
  },

  askCopilot(payload) {
    return ipcRenderer.invoke('meridian:copilot:ask', payload);
  },

  purgeCopilotHistory(): Promise<{ ok: boolean }> {
    return ipcRenderer.invoke('meridian:copilot:purgeHistory', {});
  },

  getSettings(): Promise<{
    workbench: WorkbenchSettings;
    discovery: DiscoverySettings;
  }> {
    return ipcRenderer.invoke('meridian:settings:get', {});
  },

  saveWorkbenchSettings(settings: Partial<WorkbenchSettings>): Promise<WorkbenchSettings> {
    return ipcRenderer.invoke('meridian:settings:saveWorkbench', { settings });
  },

  getDshStatus(): Promise<DshStatusInfo> {
    return ipcRenderer.invoke('meridian:dsh:status', {});
  },

  loadEmbeddedStage(target: 'media' | 'pdf', url: string): Promise<StageStateSnapshotPayload> {
    return ipcRenderer.invoke('meridian:stage:loadEmbedded', { target, url });
  },

  syncStageGeometry(payload: {
    rect: CssSlotRectPayload;
    stageMode: 'reader' | 'embed';
    activeTarget: 'media' | 'pdf' | null;
    occlusionCount: number;
    navigationSeq?: number;
    revision?: number;
  }): Promise<StageStateSnapshotPayload> {
    return ipcRenderer.invoke('meridian:stage:syncGeometry', {
      ...payload,
      revision: nextRevision(payload.revision),
    });
  },

  exitEmbeddedFullscreen(): Promise<StageStateSnapshotPayload> {
    return ipcRenderer.invoke('meridian:stage:exitFullscreen', {});
  },

  closeEmbeddedStage(): Promise<StageStateSnapshotPayload> {
    return ipcRenderer.invoke('meridian:stage:closeEmbedded', {});
  },

  openExternalSafe(url: string): Promise<{ opened: boolean }> {
    return ipcRenderer.invoke('meridian:shell:openExternal', { url });
  },

  onDshProgress(listener: (payload: DshUiProgressPayload) => void): () => void {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: DshUiProgressPayload) => {
      if (!isTrustedWorkbenchDocumentLocation()) return;
      listener(payload);
    };
    ipcRenderer.on('meridian:event:dshProgress', wrapped);
    return () => {
      ipcRenderer.removeListener('meridian:event:dshProgress', wrapped);
    };
  },

  onBridgeHealth(listener: (health: Record<MessagePlatform, BridgeHealth>) => void): () => void {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      health: Record<MessagePlatform, BridgeHealth>
    ) => {
      if (!isTrustedWorkbenchDocumentLocation()) return;
      listener(health);
    };
    ipcRenderer.on('meridian:event:bridgeHealth', wrapped);
    return () => {
      ipcRenderer.removeListener('meridian:event:bridgeHealth', wrapped);
    };
  },

  onIncomingMessage(
    listener: (payload: { record: MessageRecord; unreadCounts?: Record<PartitionId, number> }) => void
  ): () => void {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: { record: MessageRecord; unreadCounts?: Record<PartitionId, number> }
    ) => {
      if (!isTrustedWorkbenchDocumentLocation()) return;
      listener(payload);
    };
    ipcRenderer.on('meridian:event:incomingMessage', wrapped);
    return () => {
      ipcRenderer.removeListener('meridian:event:incomingMessage', wrapped);
    };
  },

  onStageState(listener: (state: StageStateSnapshotPayload) => void): () => void {
    const wrapped = (_event: Electron.IpcRendererEvent, state: StageStateSnapshotPayload) => {
      if (!isTrustedWorkbenchDocumentLocation()) return;
      listener(state);
    };
    ipcRenderer.on('meridian:event:stageState', wrapped);
    return () => {
      ipcRenderer.removeListener('meridian:event:stageState', wrapped);
    };
  },

  onGlobalShortcut(listener: (action: GlobalShortcutAction) => void): () => void {
    const wrapped = (_event: Electron.IpcRendererEvent, action: GlobalShortcutAction) => {
      if (!isTrustedWorkbenchDocumentLocation()) return;
      listener(action);
    };
    ipcRenderer.on('meridian:event:globalShortcut', wrapped);
    return () => {
      ipcRenderer.removeListener('meridian:event:globalShortcut', wrapped);
    };
  },
});

export type MeridianPreloadApi = typeof meridianApi;

// Only expose `window.meridian` when preload runs inside the trusted Workbench document origin (`P0-01`)
if (isTrustedWorkbenchDocumentLocation()) {
  contextBridge.exposeInMainWorld('meridian', meridianApi);
}
