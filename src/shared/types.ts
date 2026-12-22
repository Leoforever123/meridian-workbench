import { z } from 'zod';

export const PartitionSchema = z.enum([
  'all',
  'video',
  'podcast',
  'newsletter',
  'paper',
  'discovery',
  'messages',
]);
export type PartitionId = z.infer<typeof PartitionSchema>;

export type ItemPartition = Exclude<PartitionId, 'all' | 'messages'>;

export const SourceKindSchema = z.enum(['video', 'podcast', 'newsletter', 'paper', 'discovery']);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const FulltextStatusSchema = z.enum(['abstract_only', 'markdown_full', 'pdf_extracted']);
export type FulltextStatus = z.infer<typeof FulltextStatusSchema>;

export const TranscriptKindSchema = z.enum(['none', 'timed', 'untimed_guide']);
export type TranscriptKind = z.infer<typeof TranscriptKindSchema>;

export const AiProvenanceSchema = z.enum(['none', 'dsh_live', 'local_extractive']);
export type AiProvenance = z.infer<typeof AiProvenanceSchema>;

export const MediumSchema = z.enum(['video', 'article', 'audio', 'paper', 'document']);
export type Medium = z.infer<typeof MediumSchema>;
export const LocaleSchema = z.enum(['zh-CN', 'en-US']);
export type Locale = z.infer<typeof LocaleSchema>;

export interface SourceRecord {
  connectorId?: string;
  muteFromAll?: boolean;
  config?: Record<string, unknown>;
  id: string;
  kind: SourceKind;
  platform: string;
  canonicalHandle: string;
  title: string;
  feedUrl: string | null;
  siteUrl: string;
  avatarUrl: string | null;
  subscribed: boolean;
  enabled: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface TranscriptSegment {
  startSec: number | null;
  endSec?: number | null;
  speaker?: string;
  text: string;
}

export interface PaperPage {
  page: number;
  text: string;
}

export interface DiscoveryMeta {
  mode: 'topic_guided' | 'zero_topic_serendipity';
  matchedTopics: string[];
  scores: {
    depth: number;
    recency: number;
    novelty: number;
    composite: number;
  };
  weights: {
    depth: number;
    recency: number;
    novelty: number;
  };
  dshVerdict: 'kept' | 'filtered_out' | 'not_run';
  dshRationale: string;
}

export interface ItemDigestGrounding {
  locale?: Locale;
  fulltextStatus: FulltextStatus;
  pagesCount: number;
  nonBlankPagesCount?: number;
  suppliedPagesCount?: number;
  suppliedPageNumbers?: number[];
  samplingMode?: 'dsh_14p_1700c' | 'local_extractive_3p' | 'none';
  localPdfPath: string | null;
  generatedAt: string;
}

export interface FeedItem {
  medium?: Medium;
  revision?: number;
  detailLoaded?: boolean;
  takeaway?: string;
  translatedTitle?: string | null;
  translatedTakeaway?: string | null;
  id: string;
  sourceId: string | null;
  sourceTitle?: string;
  platform: string;
  canonicalExternalId: string;
  partition: ItemPartition;
  venue: string | null;
  title: string;
  author: string | null;
  url: string;
  mediaUrl: string | null;
  pdfUrl: string | null;
  localPdfPath: string | null;
  thumbnailUrl: string | null;
  publishedAt: string;
  durationSec: number | null;
  summaryText: string;
  contentMd: string;
  fulltextStatus: FulltextStatus;
  pagesCount: number;
  transcriptKind: TranscriptKind;
  transcript: TranscriptSegment[];
  tags: string[];
  metrics: Record<string, number | string>;
  discovery: DiscoveryMeta | null;
  aiDigestMd: string | null;
  aiProvenance: AiProvenance;
  aiModelId?: string | null;
  aiGrounding?: ItemDigestGrounding | null;
  isRead: boolean;
  isStarred: boolean;
  createdAt: string;
}

export type MessagePlatform = 'wechat' | 'telegram' | 'whatsapp';

export type BridgeStatusState =
  | 'active'
  | 'bus_unavailable'
  | 'monitoring_denied'
  | 'notifications_redacted'
  | 'auth_required'
  | 'disabled';

export interface BridgeHealth {
  platform: MessagePlatform;
  bridgeType: string;
  state: BridgeStatusState;
  detail: string;
  capturedCount: number;
  lastEventAt: string | null;
}

export interface MessageRecord {
  /** SQLite insertion order for messages with the same receivedAt. */
  seq?: number;
  /** Additional unread messages outside the inbox preview window. */
  earlierUnread?: number;
  bridgeSourceId?: string | null;
  id: string;
  platform: MessagePlatform;
  bridgeType: string;
  threadName: string;
  senderName: string;
  body: string;
  isRedacted: boolean;
  receivedAt: string;
  isUnread: boolean;
  priority: 'normal' | 'high' | 'low';
  aiLocale?: Locale;
  aiSummary: string | null;
  aiDraftReply: string | null;
  aiProvenance: AiProvenance;
  aiModelId?: string | null;
  dedupeKey: string;
  meta: Record<string, unknown>;
}

export const DiscoverySettingsSchema = z.object({
  mode: z.enum(['topic_guided', 'zero_topic_serendipity']),
  topics: z.array(z.string().trim().min(1).max(64)).max(16),
  depthSlider: z.number().int().min(0).max(100),
  recencySlider: z.number().int().min(0).max(100),
  noveltySlider: z.number().int().min(0).max(100),
  runDshFilter: z.boolean(),
});
export type DiscoverySettings = z.infer<typeof DiscoverySettingsSchema>;

export const WorkbenchSettingsSchema = z.object({
  theme: z.enum(['dark', 'paper', 'matcha']),
  locale: LocaleSchema.default('zh-CN'),
  groupBy: z.enum(['date', 'source', 'timeline']).default('date'),
  density: z.enum(['comfortable', 'compact']).default('comfortable'),
  landingView: z.enum(['today', 'all']).default('today'),
  customThemeId: z.string().min(1).max(100).nullable().default(null),
  notesDirectory: z.string().min(1).max(4096).nullable().default(null),
  sidebarCollapsed: z.boolean().default(false),
  assistantOpen: z.boolean().default(false),
  autoTranslateCover: z.boolean().default(true),
  sidebarWidth: z.number().int().min(176).max(340).nullable().default(null),
  streamWidth: z.number().int().min(260).max(620).nullable().default(null),
  assistantWidth: z.number().int().min(280).max(540).nullable().default(null),
  dshProvider: z.enum(['deepseek-account', 'deepseek-official']),
  dshModel: z.enum(['deepseek-flash', 'deepseek-v4-pro']),
  imCloudAiConsent: z.boolean(),
  whatsappSidecarEnabled: z.boolean(),
  whatsappSidecarUrl: z.string(),
  telegramPublicChannels: z.array(z.string()),
});
export type WorkbenchSettings = z.input<typeof WorkbenchSettingsSchema>;

export type ResolvedSettings = z.output<typeof WorkbenchSettingsSchema>;

export interface AmbiguousPodcastCandidate {
  candidateId: string;
  spotifyShowId?: string;
  hubIds?: string[];
  spotifyTitle: string;
  spotifyPublisher: string;
  options: Array<{
    title: string;
    author: string;
    feedUrl: string;
    siteUrl: string;
    artworkUrl: string | null;
    confidence: number;
  }>;
}

export type SessionPlatform = 'bilibili' | 'youtube' | 'spotify';
export interface DiscoveredSubscriptionCandidate {
  id: string;
  platform: SessionPlatform;
  title: string;
  subtitle?: string | null;
  alreadySubscribed: boolean;
  uid?: string;
  channelId?: string;
  feedUrl?: string;
  siteUrl?: string;
  publisher?: string;
}
export interface SessionDiscoveryReport {
  platform: SessionPlatform;
  authenticated: boolean;
  loginStageOpened?: boolean;
  superseded?: boolean;
  stageResetToReader?: boolean;
  failureKind?: 'unauthenticated' | 'invalid_surface' | 'blocked';
  totalReported?: number | null;
  candidates: DiscoveredSubscriptionCandidate[];
  warnings: string[];
}
export interface SessionSelection {
  platform: SessionPlatform;
  candidates: DiscoveredSubscriptionCandidate[];
  hubIds?: string[];
}

export interface SyncFailure {
  sourceId?: string;
  provider: string;
  cause: string;
  label: string;
  raw: string;
}

export function feedFailure(source: SourceRecord, cause: string): SyncFailure {
  return {
    sourceId: source.id,
    provider: source.platform,
    cause,
    label: source.title,
    raw: source.title + ': ' + cause,
  };
}

export interface SessionSyncReport {
  failures?: SyncFailure[];
  /** Only feeds that actually completed, excluding skipped subscriptions. */
  succeededSourceIds?: string[];
  platform: 'bilibili' | 'youtube' | 'spotify' | 'manual';
  authenticated: boolean;
  loginStageOpened?: boolean;
  superseded?: boolean;
  stageResetToReader?: boolean;
  failed?: number;
  failedSourceIds?: string[];
  /** Subset of warnings resolved by retrying feeds, independent of provider discovery. */
  feedErrors?: string[];
  failureKind?: 'unauthenticated' | 'invalid_surface' | 'blocked';
  imported: number;
  updated: number;
  skipped: number;
  ambiguous: AmbiguousPodcastCandidate[];
  warnings: string[];
  unreadCounts?: Record<PartitionId, number>;
}

export interface SeedSyncReport {
  failures?: SyncFailure[];
  succeededSourceIds?: string[];
  seededSources: number;
  syncedSources: number;
  totalItems: number;
  upsertedItems: number;
  errors: string[];
}

export interface CopilotMessage {
  locale?: Locale;
  pdfPath?: string | null;
  suppliedPages?: number[];
  id: string;
  citations?: import('./workbench.js').Citation[];
  originalId?: string;
  role: 'user' | 'assistant';
  content: string;
  provenance?: AiProvenance;
  modelId?: string;
  createdAt: string;
}

export interface DshStatusInfo {
  available: boolean;
  version: string | null;
  zeroToolVerified: boolean;
  provider: string;
  model: string;
  accountReady: boolean;
  detail: string;
}

export interface MediaBoundsPayload {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  mode: 'media' | 'pdf';
}
