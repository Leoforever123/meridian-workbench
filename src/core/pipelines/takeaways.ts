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

const abbreviation = /\b(?:[PA]\.M|U\.[SK]|E\.U|Dr|Mr|Ms|St|vs|e\.g|i\.e|Fig|No|Inc|Ltd)\./gi;
const promo =
  /(?:\b(?:check out|sign up for|start a free|no credit card|sponsored by|use (?:my |the )?(?:promo|discount|coupon|referral) code|patreon|affiliate|free trial|get \$[\d,]+ .*credits)\b|^let['’]s break it down[.!]?$|^\d{1,2}:\d{2}\b)/i;
const sponsorIntro =
  /\b(?:free and unlimited|code reviews? now come included|in your chatgpt|try it (?:for )?free|all your coding agents|coding agent a design canvas|coding agents? side by side|built on open models)\b/i;

const couponCode = /\b[Uu]se\s+(?:(?:my|the)\s+)?code\s+[A-Z0-9_-]{3,}\b/;
const redemption =
  /\buse\s+(?:(?:my|the)\s+)?code\b[^.!?]{0,40}(?:%|\b(?:off|discount|save|trial|checkout)\b)/i;

function sentences(raw: string) {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .split(/\r?\n/)
    .flatMap((line) =>
      cleanText(line)
        .replace(abbreviation, (word) => word.replaceAll('.', '\uE000'))
        .split(/(?<=[。！？])|(?<=[.!?])\s+|\s+[-•]\s+/)
        .map((part) => part.replaceAll('\uE000', '.').trim())
        .filter(Boolean)
    );
}

export function coverExcerpt(item: FeedItem) {
  const candidates = sentences(item.summaryText)
    .map((line) => skipGreeting(line.replace(/https?:\/\/\S+/gi, '').trim()))
    .filter(
      (line) =>
        !promo.test(line.replace(/^[^\p{L}\p{N}]+/u, '')) &&
        !sponsorIntro.test(line) &&
        !couponCode.test(line) &&
        !redemption.test(line) &&
        ((line.match(/\p{Script=Latin}/gu)?.length ?? 0) >= 16 ||
          (line.match(/\p{Script=Han}/gu)?.length ?? 0) >= 8)
    );
  const preferred = candidates.find((s) =>
    /improv|reduc|faster|break|change|result|impact|降低|提升|改变|影响/i.test(s)
  );
  return (preferred || candidates[0] || cleanText(item.title))
    .slice(0, 200)
    .replace(/[.。!?！？]+$/, '');
}

export function excerpt(raw: string, fallback = '', pattern?: RegExp) {
  const parts = sentences(raw);
  const chosen = pattern ? parts.find((s) => pattern.test(s)) : parts[0];
  return (chosen?.trim() || fallback).slice(0, 200).replace(/[.。!?！？]+$/, '');
}

export function itemTakeaway(ledger: MeridianDatabase, item: FeedItem, locale: Locale) {
  const revision = 'v4:' + (item.revision ?? 1);
  const args = [item.id, locale, revision];
  const cached = ledger.db
    .prepare(
      `SELECT result_json FROM syntheses WHERE scope_kind='item'
    AND scope_id=? AND kind='takeaway' AND locale=? AND input_hash=?`
    )
    .get(...args);
  if (cached) return JSON.parse(String(cached.result_json)) as string;
  const focus = coverExcerpt(item);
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
