import { content, normalize, type Item, type Hub } from './model';
export type Tune = { values: number[]; topic: string; hub: string; free: boolean; ai: boolean };
export type Rank = { id: string; score: number; filtered: boolean; why?: string };
export const defaults: Tune = { values: [45, 30, 25], topic: '', hub: '', free: false, ai: false };

export function rankItems(items: Item[], hubs: Hub[], tune: Tune, now = Date.now()): Rank[] {
  const [depthWeight, recencyWeight, noveltyWeight] = normalize(tune.values);
  const hub = hubs.find((h) => h.id === tune.hub);
  return items
    .map((item) => {
      const relevant =
        tune.free ||
        (hub
          ? hub.sourceIds.includes(item.sourceId || '')
          : item.title.toLowerCase().includes(tune.topic.toLowerCase()));
      const depth = Math.min(1, content(item).length / 1800);
      const age = now - Date.parse(item.publishedAt);
      const recent = Number.isFinite(age) ? Math.exp(-Math.max(0, age) / 604800000) : 0;
      return {
        id: item.id,
        score: depthWeight * depth + recencyWeight * recent + (item.isRead ? 0 : noveltyWeight),
        filtered: !relevant,
        why: relevant ? undefined : '不匹配当前话题',
      };
    })
    .sort((a, b) => b.score - a.score);
}
