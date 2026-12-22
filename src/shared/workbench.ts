import { z } from 'zod';
import { LocaleSchema, MediumSchema, type FeedItem, type Locale } from './types.js';

export const id = z.string().trim().min(1).max(256);
export const ids = z.array(id).max(1000);
export const hubInput = z
  .object({
    title: id,
    titleEn: id.nullable().optional(),
    description: z.string().max(2000).optional(),
    sourceIds: ids.optional(),
    bridgeSourceIds: z.array(z.string().min(1).max(4096)).max(1000).optional(),
  })
  .strict();
export type HubInput = z.infer<typeof hubInput>;
export interface InterestHub extends HubInput {
  id: string;
  position: number;
  sourceIds: string[];
  bridgeSourceIds: string[];
}
export const streamScope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }).strict(),
  z.object({ kind: z.literal('today') }).strict(),
  z.object({ kind: z.literal('medium'), medium: MediumSchema }).strict(),
  z.object({ kind: z.literal('hub'), hubId: id }).strict(),
  z.object({ kind: z.literal('source'), sourceId: id }).strict(),
  z.object({ kind: z.literal('venue'), venue: id }).strict(),
  z.object({ kind: z.literal('starred') }).strict(),
]);
export const streamQuery = z
  .object({
    scope: streamScope,
    groupBy: z.enum(['date', 'source', 'timeline']).optional(),
    sourceGroup: z.string().max(4096).optional(),
    cursor: z.string().max(4096).nullable().optional(),
    limit: z.number().int().min(1).max(300).optional(),
    unreadOnly: z.boolean().optional(),
    starredOnly: z.boolean().optional(),
    searchQuery: z.string().max(256).optional(),
    locale: LocaleSchema.optional(),
  })
  .strict();
export type StreamQuery = z.infer<typeof streamQuery>;
export type StreamScope = StreamQuery['scope'];
export interface StreamPage {
  messageUnread?: number;
  sourceGroups?: string[];
  sourceLabels?: Record<string, string>;
  groups: Array<{ key: string; total: number; unread: number; items: FeedItem[] }>;
  total: number;
  unread: number;
  nextCursor: string | null;
}

export const highlightQuery = streamQuery
  .pick({ sourceGroup: true, searchQuery: true, unreadOnly: true, starredOnly: true })
  .extend({
    allowTranslate: z.boolean().optional(),
    scope: z.union([streamScope.options[1], streamScope.options[3], streamScope.options[5]]),
    locale: LocaleSchema.optional(),
  })
  .strict();
export type HighlightQuery = z.infer<typeof highlightQuery>;
export const contextKind = z.enum(['conversation', 'item', 'global', 'hub', 'venue', 'selection']);
export const questionInput = z
  .object({
    contextKind,
    contextId: z.string().trim().min(1).max(4096),
    question: z.string().trim().min(1).max(8000),
    itemIds: z.array(id).min(1).max(50).optional(),
    locale: LocaleSchema.optional(),
  })
  .strict()
  .refine((q) => q.contextKind !== 'selection' || q.itemIds?.length, 'Select one or more items');
export type QuestionInput = z.infer<typeof questionInput>;
export const citation = z.object({ itemId: id, title: z.string(), url: z.string() }).strict();
export type Citation = z.infer<typeof citation>;
export interface Analysis {
  markdown: string;
  citations: Citation[];
  locale: Locale;
  provenance: 'local_extractive' | 'dsh_live';
}
export interface Briefing extends Analysis {
  id: string;
  hubId: string;
  period: 'daily' | 'weekly';
  createdAt: string;
  dateRange?: string;
}
export const markdownInput = z
  .object({
    title: id,
    markdown: z.string().max(5000000),
    citations: z.array(citation).max(1000).optional(),
    locale: LocaleSchema.optional(),
  })
  .strict();
export type MarkdownInput = z.infer<typeof markdownInput>;
