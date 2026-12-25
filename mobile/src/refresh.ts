import { loadSource, importRows } from './sync/feeds';
import { store, bridge, sync, google } from './runtime';
import type { Source } from './model';
export async function refreshSources(sources: Source[]) {
  const locale = store.pref('language', 'zh-CN');
  let n = 0;
  for (const source of sources.filter((s) => s.feedUrl)) {
    try {
      const rows = await loadSource(source);
      if (!rows.length) throw Error('源暂不可用');
      importRows(store, source, rows);
      n++;
      if (store.pref('cover', false)) {
        for (const i of rows.slice(0, 4)) {
          try {
            store.save('cover:' + locale + ':' + i.id + i.revision, {
              title: await google(i.title, locale),
              text: i.summaryText ? await google(i.summaryText, locale) : '',
            });
          } catch {
            break;
          }
        }
      }
    } catch (e) {
      store.put('sources', { ...source, error: String(e) });
    }
  }
  store.save(
    'publicState',
    n
      ? '已更新 ' +
          n +
          ' 个源 · ' +
          new Date().toLocaleString(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
      : '离线或源不可用 · 浏览缓存',
  );
  if (bridge()) await sync();
}
