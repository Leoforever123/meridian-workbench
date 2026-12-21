import type { FeedItem, Locale } from '../../shared/types.js';
import { skipGreeting, takeawaySentence } from '../../shared/reading.js';
import type { MeridianDatabase } from '../database.js';

export function cleanText(raw: string) {
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<[^>]*>|\[\d+\]|[#*_`>|[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function excerpt(raw: string, fallback = '', pattern?: RegExp) {
  const sentences = cleanText(raw)
    .split(/(?<=[。！？])|(?<=[.!?])\s+|\s+[-•]\s+/)
    .filter(Boolean);
  const chosen = pattern ? sentences.find((s) => pattern.test(s)) : sentences[0];
  return (chosen?.trim() || fallback).slice(0, 200).replace(/[.。!?！？]+$/, '');
}

export function itemTakeaway(ledger: MeridianDatabase, item: FeedItem, locale: Locale) {
  const revision = 'v2:' + (item.revision ?? 1);
  const args = [item.id, locale, revision];
  const cached = ledger.db
    .prepare(
      `SELECT result_json FROM syntheses WHERE scope_kind='item'
    AND scope_id=? AND kind='takeaway' AND locale=? AND input_hash=?`
    )
    .get(...args);
  if (cached) return JSON.parse(String(cached.result_json)) as string;
  const raw = skipGreeting(cleanText(item.summaryText)) || item.title;
  const focus =
    excerpt(raw, '', /improv|reduc|faster|break|change|result|impact|降低|提升|改变|影响/i) ||
    excerpt(raw, cleanText(item.title));
  const value =
    (locale === 'zh-CN' ? '看点 · ' : 'Why it matters — ') + takeawaySentence(focus, locale);
  ledger.db
    .prepare(
      `INSERT OR IGNORE INTO syntheses(scope_kind,scope_id,kind,locale,input_hash,result_json)
    VALUES('item',?,'takeaway',?,?,?)`
    )
    .run(...args, JSON.stringify(value));
  return value;
}
