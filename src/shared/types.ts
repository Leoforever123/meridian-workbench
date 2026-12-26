import { z } from 'zod';

export const PartitionSchema = z.enum([
  'all',
  'video',
  'podcast',
  'newsletter',
  'paper',
  'discovery',
]);
export type PartitionId = z.infer<typeof PartitionSchema>;

export type ItemPartition = Exclude<PartitionId, 'all'>;

export const SourceKindSchema = z.enum(['video', 'podcast', 'newsletter', 'paper', 'discovery']);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const FulltextStatusSchema = z.enum(['abstract_only', 'markdown_full', 'pdf_extracted']);
export type FulltextStatus = z.infer<typeof FulltextStatusSchema>;

export const TranscriptKindSchema = z.enum(['none', 'timed', 'untimed_guide']);
export type TranscriptKind = z.infer<typeof TranscriptKindSchema>;

export const READ_ONLY_CLI_ENGINES = ['codex', 'agy', 'gemini'] as const;
export const AI_ENGINES = ['dsh', 'claude', ...READ_ONLY_CLI_ENGINES] as const;
export const AiProvenanceSchema = z.enum([
  ...AI_ENGINES, 'fast-translate', 'local-extractive', 'none',
  'dsh_live', 'local_extractive', 'dsh-v4-flash', 'dsh-v4-pro',
]);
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
  provenance?: AiProvenance;
  modelId?: string | null;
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
  samplingMode?: 'ai_14p_1700c' | 'dsh_14p_1700c' | 'local_extractive_3p' | 'none';
  localPdfPath: string | null;
  generatedAt: string;
}

export type DesktopQueueState = 'none' | 'queued' | 'completed';

export interface MediaProgressInput {
  partId?: string;
  sessionId?: string;
  sequence?: number;
  deviceId?: string;
  recordedAt?: string;
  baseUpdatedAt?: string;
  resolveConflict?: boolean;
  itemId: string;
  positionSec: number;
  durationSec: number;
}

export interface MediaProgress extends MediaProgressInput {
  conflict?: MediaProgressInput;
  updatedAt: string;
}

export interface TranslationBlock {
  index: number;
  kind: 'heading' | 'paragraph' | 'blockquote' | 'list' | 'code' | 'math' | 'hr';
  source: string;
  translated: string | null;
  translatable: boolean;
}

export interface ItemFullTranslation {
  itemId: string;
  revision: number;
  targetLocale: Locale;
  blocks: TranslationBlock[];
  translatedMd: string;
  provenance: AiProvenance;
  modelId: string | null;
  updatedAt: string;
}

export interface FeedItemDetail extends FeedItem {
  fullTranslation?: ItemFullTranslation;
}

export interface FeedItem {
  desktopQueueState?: DesktopQueueState;
  desktopQueuedAt?: string | null;
  desktopCompletedAt?: string | null;
  playbackPositionSec?: number;
  playbackDurationSec?: number;
  playbackUpdatedAt?: string | null;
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
  webpageExtracted?: boolean;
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
  mobileBridgeEnabled: z.boolean().default(false),
  mobileBridgePort: z.number().int().min(1).max(65535).default(43120),
  theme: z.enum(['dark', 'paper', 'matcha']),
  locale: LocaleSchema.default('zh-CN'),
  groupBy: z.enum(['date', 'source', 'timeline']).default('date'),
  density: z.enum(['comfortable', 'compact']).default('comfortable'),
  landingView: z.enum(['today', 'all']).default('today'),
  customThemeId: z.string().min(1).max(100).nullable().default(null),
  notesDirectory: z.string().min(1).max(4096).nullable().default(null),
  sidebarCollapsed: z.boolean().default(false),
  assistantOpen: z.boolean().default(false),
  allowRemoteImages: z.boolean().default(true),
  autoTranslateCover: z.boolean().default(true),
  sidebarWidth: z.number().int().min(176).max(340).nullable().default(null),
  streamWidth: z.number().int().min(260).max(620).nullable().default(null),
  assistantWidth: z.number().int().min(280).max(540).nullable().default(null),
  aiEngine: z.enum(['auto', ...AI_ENGINES]).default('auto'),
  aiModel: z.string().trim().min(1).max(160).regex(/^[\w][\w./:@+-]*$/).nullable().default(null),
  translationEngine: z.enum(['ai', 'fast']).default('ai'),
  dshProvider: z.enum(['deepseek-account', 'deepseek-official']),
  dshModel: z.enum(['deepseek-flash', 'deepseek-v4-pro']),
});
export type WorkbenchSettings = z.input<typeof WorkbenchSettingsSchema>;

// Older settings may pair Auto with a model chosen for a different provider.
export function modelOverride(
  settings: WorkbenchSettings,
  engine: (typeof AI_ENGINES)[number] | undefined,
  models: readonly string[] = []
) {
  const { aiEngine = 'auto', aiModel } = settings;
  if (!aiModel || !engine) return null;
  return aiEngine === engine || (aiEngine === 'auto' && models.includes(aiModel)) ? aiModel : null;
}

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
  modelId?: string | null;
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
