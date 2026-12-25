import type { Store } from './db/store';
import { link } from './model';

export function sharedText(url?: string | null) {
  if (!url?.startsWith('meridian://share?')) return '';
  const params = new URL(url).searchParams;
  return [params.get('url'), params.get('text')].filter(Boolean).join('\n').trim();
}

// URL deduplication belongs to Store.capture. Use an exact content match for
// plain notes too, including old timestamp-keyed inbox entries after a restart.
export function receiveShare(store: Store, value: string) {
  const text = value.trim();
  if (!text) return;
  const url = link(text);
  if (url) {
    const caption = text.replace(/https?:\/\/[^\s<>「」]+/gi, '').trim();
    return store.capture(url, caption.slice(0, 140) || undefined, caption || undefined);
  }
  const existing = store.db.getFirstSync(
    "SELECT 1 FROM preferences WHERE id LIKE 'inbox:%' AND data=? LIMIT 1",
    JSON.stringify(text),
  );
  if (!existing) store.save('inbox:' + store.uuid(), text);
  return null;
}
