import { createHash } from 'node:crypto';
import { needsChineseTranslation, protectedTerm, takeawayBody } from '../../shared/reading.js';
import type { FeedItem, Locale } from '../../shared/types.js';
import type { MeridianDatabase } from '../database.js';
import { itemTakeaway } from './takeaways.js';

export { needsChineseTranslation };
type Cover = { title?: string; takeaway?: string };
type Covers = Record<string, Cover & { revision: number }>;
type Transport = (url: string, init: RequestInit) => Promise<Response>;

export function maskProtectedTerms(text: string) {
  const tokens = new Map<string, string>();
  const reserved = new Set(text.toUpperCase().match(/Q\d{4,}/g));
  let next = 9001;
  const masked = text.replace(protectedTerm, (original) => {
    while (reserved.has('Q' + next)) next++;
    const key = 'Q' + next++;
    tokens.set(key, original);
    return key;
  });
  return { masked, tokens };
}

function normalizePlaceholders(text: string) {
  return text.replace(/q[ \t]*(\d{4,})/gi, 'Q$1').replace(/(Q\d{4,})(?=Q\d{4,})/g, '$1 ');
}

export function unmaskProtectedTerms(text: string, tokens: Map<string, string>) {
  return normalizePlaceholders(text)
    .replace(/Q\d{4,}/g, (key) => tokens.get(key) ?? key)
    .replace(/(\p{Script=Han})([a-zA-Z0-9])/gu, '$1 $2')
    .replace(/([a-zA-Z0-9])(\p{Script=Han})/gu, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

const MAX_BYTES = 128 * 1024;
export async function requestTranslation(
  input: string, transport: Transport, signal: AbortSignal, locale: Locale = 'zh-CN'
) {
  const { masked, tokens } = maskProtectedTerms(input);
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' +
    (locale === 'en-US' ? 'en' : 'zh-CN') + '&dt=t&q=' +
    encodeURIComponent(masked);
  const res = await transport(url, {
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!res.ok || Number(res.headers.get('content-length')) > MAX_BYTES || !res.body) {
    void res.body?.cancel().catch(() => undefined);
    return;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BYTES) {
      void reader.cancel().catch(() => undefined);
      return;
    }
    chunks.push(value);
  }
  const segments: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.[0];
  if (
    !Array.isArray(segments) ||
    !segments.every((s) => Array.isArray(s) && typeof s[0] === 'string')
  )
    return;
  const output = segments.map((s) => s[0]).join('');
  // Never persist damaged placeholders, markup, or fabricated citations.
  if (!output || output.length > 4096 || /[<>\r\n]|\[\d+\]|https?:\/\//i.test(output)) return;
  const found = normalizePlaceholders(output).match(/Q\d{4,}/g) ?? [];
  if (
    found.length !== tokens.size ||
    new Set(found).size !== tokens.size ||
    found.some((key) => !tokens.has(key))
  )
    return;
  return unmaskProtectedTerms(output, tokens) || undefined;
}

// One pool per ledger worker, shared across simultaneous stream, reader and highlight calls.
export function createTranslator(transport: Transport, enabled = () => true) {
  type Job = {
    text: string;
    promise: Promise<string | undefined>;
    resolve: (value?: string) => void;
    controller?: AbortController;
  };
  const pending = new Map<string, Job>();
  const waiting: Job[] = [];
  let active = 0;
  let retryAfter = 0;

  async function run(job: Job) {
    const { text } = job;
    const controller = new AbortController();
    job.controller = controller;
    active++;
    try {
      if (Date.now() < retryAfter || !enabled()) return job.resolve();
      const value = await requestTranslation(text, transport, controller.signal);
      job.resolve(!controller.signal.aborted && enabled() ? value : undefined);
    } catch {
      // User cancellation must not put a newly enabled pool into network backoff.
      if (!controller.signal.aborted) retryAfter = Date.now() + 10_000;
      job.resolve();
    } finally {
      if (pending.get(text) === job) {
        pending.delete(text);
        active--;
        if (waiting.length) queueMicrotask(pump);
      }
    }
  }
  function pump() {
    while (active < 3 && waiting.length) void run(waiting.shift()!);
  }
  function cancel() {
    waiting.length = 0;
    const jobs = [...pending.values()];
    pending.clear();
    active = 0;
    retryAfter = 0;
    for (const job of jobs) {
      job.controller?.abort();
      job.resolve();
    }
  }
  function translate(text: string) {
    const existing = pending.get(text);
    if (existing) return existing.promise;
    if (!needsChineseTranslation(text) || text.length > 1500 || pending.size >= 240)
      return Promise.resolve(undefined);
    let resolve!: Job['resolve'];
    const promise = new Promise<string | undefined>((done) => {
      resolve = done;
    });
    const job = { text, promise, resolve };
    pending.set(text, job);
    waiting.push(job);
    if (waiting.length === 1) queueMicrotask(pump);
    return promise;
  }
  return Object.assign(translate, { cancel });
}

export function translationEnabled(db: MeridianDatabase) {
  return db.locale === 'zh-CN' && db.getWorkbenchSettings().autoTranslateCover !== false;
}

const clients = new WeakMap<AbortSignal, ReturnType<typeof createTranslator>>();
export function ledgerTranslator(db: MeridianDatabase) {
  const epoch = db.translationSignal;
  let client = clients.get(epoch);
  if (!client) {
    client = createTranslator(
      (url, init) => fetch(url, init),
      () => !epoch.aborted && translationEnabled(db)
    );
    epoch.addEventListener('abort', client.cancel, { once: true });
    clients.set(epoch, client);
  }
  return client;
}

function lostProtectedTerm(original: string, translated: string) {
  return original.match(protectedTerm)?.some((term) => !translated.includes(term));
}

function cacheInput(db: MeridianDatabase, item: FeedItem) {
  const body = takeawayBody(item.takeaway ?? itemTakeaway(db, item, 'zh-CN'));
  const hash =
    'v1:' +
    (item.revision ?? 1) +
    ':' +
    createHash('sha256')
      .update(item.title + '\n' + body)
      .digest('hex');
  const row = db.db
    .prepare(
      "SELECT result_json FROM syntheses WHERE scope_kind='item' AND scope_id=? AND kind='zh_cover' AND locale='zh-CN' AND input_hash=?"
    )
    .get(item.id, hash);
  const cover: Cover = row ? JSON.parse(String(row.result_json)) : {};
  // A new protected name should invalidate only translations that lost it.
  if (cover.title && lostProtectedTerm(item.title, cover.title)) delete cover.title;
  if (cover.takeaway && lostProtectedTerm(body, cover.takeaway)) delete cover.takeaway;
  return { body, hash, cover };
}

export function hydrateCover(
  db: MeridianDatabase,
  item: FeedItem,
  locale: Locale,
  enabled: boolean
) {
  item.takeaway = itemTakeaway(db, item, locale);
  if (locale === 'zh-CN' && enabled) {
    const { cover } = cacheInput(db, item);
    if (cover.title) item.translatedTitle = cover.title;
    if (cover.takeaway) item.translatedTakeaway = cover.takeaway;
  }
  return item;
}

export async function translateVisibleItems(
  db: MeridianDatabase,
  { itemIds, locale }: { itemIds: string[]; locale: Locale },
  translate = ledgerTranslator(db),
  allowTranslate = true
): Promise<Covers> {
  const result: Covers = {};
  const epoch = db.translationSignal;
  const current = () => !epoch.aborted && translationEnabled(db);
  if (locale !== 'zh-CN' || !current()) return result;
  // The shared ledger client is already subscribed for its lifetime.
  const cancel = () => translate.cancel();
  if (translate !== clients.get(epoch)) epoch.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.all(
      [...new Set(itemIds.slice(0, 40))].map(async (id) => {
        const item = db.getItemById(id, 'card');
        if (!item) return;
        const { body, hash, cover } = cacheInput(db, item);
        const [title, takeaway] = await Promise.all([
          cover.title ??
            (allowTranslate && needsChineseTranslation(item.title)
              ? translate(item.title)
              : undefined),
          cover.takeaway ??
            (allowTranslate && needsChineseTranslation(body) ? translate(body) : undefined),
        ]);
        if ((!title && !takeaway) || !current()) return;
        const revision = item.revision ?? 1;
        if (db.db.prepare('SELECT revision FROM items WHERE id=?').get(id)?.revision !== revision)
          return;
        const value = { title, takeaway };
        if (title !== cover.title || takeaway !== cover.takeaway) {
          db.db
            .prepare(
              "INSERT OR REPLACE INTO syntheses(scope_kind,scope_id,kind,locale,input_hash,result_json) VALUES('item',?,'zh_cover','zh-CN',?,?)"
            )
            .run(id, hash, JSON.stringify(value));
        }
        result[id] = { ...value, revision };
      })
    );
    return current() ? result : {};
  } finally {
    epoch.removeEventListener('abort', cancel);
  }
}
