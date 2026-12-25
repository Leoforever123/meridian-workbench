import type { Store } from './db/store';
import type { Hub, Item } from './model';
import type { Tr } from './i18n';

export const starterHubs: Hub[] = [
  { id: 'systems', title: '系统与 AI 科研', sourceIds: ['starter0', 'starter1', 'starter7'] },
  { id: 'developers', title: '开发者与开源前沿', sourceIds: ['starter2', 'starter3', 'starter4'] },
];

export function hubTitle(h: Hub, tr: Tr) {
  if (h.id === 'systems' && h.title === starterHubs[0].title)
    return tr(h.title, 'Systems & AI Research');
  if (h.id === 'developers' && h.title === starterHubs[1].title)
    return tr(h.title, 'Developer & Open Source');
  return h.title;
}

// Upgrade only the original, unedited demo. Never recreate deleted hubs.
export function upgradeStarterHubs(store: Store) {
  if (!store.pref('seeded', false) || store.pref('starterHubsV2', false)) return;
  const hubs = store.all<Hub>('hubs');
  const old = hubs.find((h) => h.id === 'systems');
  store.db.withTransactionSync(() => {
    if (
      old?.title === '系统与基础设施' &&
      old.sourceIds.join(',') === 'starter0,starter1,starter3,starter4'
    ) {
      store.put('hubs', starterHubs[0]);
      if (!hubs.some((h) => h.id === 'developers')) store.put('hubs', starterHubs[1]);
    }
    store.save('starterHubsV2', true);
  });
}

export function shelves(items: Item[]) {
  return {
    starred: items.filter((i) => i.isStarred),
    desktop: items.filter(
      (i) => i.desktopQueueState === 'queued' || i.desktopQueueState === 'completed',
    ),
    pdf: items.filter((i) => i.pdfUri),
  };
}
export const shelfLabels = (tr: Tr) => ({
  starred: tr('已星标（全局）', 'Starred (All)'),
  desktop: tr('留待桌面', 'For Desktop'),
  pdf: tr('离线下载', 'Offline PDFs'),
  notes: tr('简报与笔记', 'Briefings & Notes'),
});
export type ShelfKey = keyof ReturnType<typeof shelfLabels>;
export function notes(store: Store) {
  return store.db.getAllSync<{ id: string; data: string }>(
    "SELECT * FROM preferences WHERE (id LIKE 'inbox:%' OR id LIKE 'note:%') AND trim(json_extract(data,'$')) <> '' ORDER BY rowid DESC",
  );
}
