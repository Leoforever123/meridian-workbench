import type { Store, Delta } from '../db/store';
import type { Item } from '../model';
import { rpc, type Access, InvalidMutation } from './transport';
export { type Access, InvalidMutation, beginPairing, parseInvitation } from './transport';
export class Bridge {
  constructor(
    readonly store: Store,
    readonly access: Access,
  ) {}
  async api<T>(path: string, data?: unknown): Promise<T> {
    return rpc<T>(this.access, path, data);
  }
  private generations = new Map<string, number>();
  async detail(item: Item) {
    const generation = (this.generations.get(item.id) ?? 0) + 1;
    this.generations.set(item.id, generation);
    const row = await this.api<Item>('items/' + encodeURIComponent(item.remoteId ?? item.id));
    if (
      this.generations.get(item.id) === generation &&
      this.store.pref('pairedDevice', this.access.deviceId) === this.access.deviceId
    )
      this.store.mergeDetail(row);
  }
  async synchronize() {
    const status = await this.api<{ protocolVersion: number; desktopName: string; aiEngine: string }>(
      'status',
    );
    if (status.protocolVersion !== 2) throw Error('版本不兼容，请更新桌面');
    const s = this.store;
    // An acknowledgement is not a read cursor. Desktop edits can interleave with uploads.
    while (s.pending().length) {
      const batch = s.pending().slice(0, 50);
      while (batch.length > 1 && JSON.stringify(batch).length > 220000) batch.pop();
      const upload = async (ops: typeof batch): Promise<void> => {
        try {
          const { receipts } = await this.api<{ receipts: Parameters<Store['acknowledge']>[0] }>(
            'mutations',
            { mutations: ops },
          );
          if (!ops.every((op) => receipts.some((r) => r.operationId === op.operationId)))
            throw Error('回执缺失');
          s.acknowledge(receipts);
        } catch (e) {
          if (!(e instanceof InvalidMutation)) throw e;
          if (ops.length === 1) {
            s.isolate(ops[0], e.message);
            return;
          }
          const mid = Math.floor(ops.length / 2);
          await upload(ops.slice(0, mid));
          await upload(ops.slice(mid));
        }
      };
      await upload(batch);
    }
    let cursor = s.pref<number | null>('cursor', null);
    for (;;) {
      if (cursor === null) {
        let token: Delta['nextPage'];
        do {
          const page: Delta = await this.api(
            'snapshot?limit=100' + (token ? '&page=' + encodeURIComponent(JSON.stringify(token)) : ''),
          );
          if (page.reset) {
            cursor = null;
            break;
          }
          cursor ??= page.nextCursor;
          token = page.nextPage;
          s.merge(page, token ? undefined : cursor);
        } while (token);
        if (cursor === null) continue;
      }
      const changes: Delta = await this.api('changes?limit=100&cursor=' + cursor);
      if (changes.reset) {
        cursor = null;
        continue;
      }
      s.merge(changes, changes.nextCursor);
      cursor = changes.nextCursor;
      if (!changes.hasMore) break;
    }
    return status;
  }
}
