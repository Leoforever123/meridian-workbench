import { randomUUID } from 'node:crypto';
import type { MeridianDatabase } from '../database.js';
import type { HubInput, InterestHub } from '../../shared/workbench.js';

export function listHubs(ledger: MeridianDatabase): InterestHub[] {
  const rows = ledger.db
    .prepare(
      `SELECT id,title,title_en AS titleEn,description,position,
    (SELECT json_group_array(source_id) FROM hub_sources WHERE hub_id=h.id) AS sourceIds,
    (SELECT json_group_array(bridge_source_id) FROM hub_bridge_sources WHERE hub_id=h.id) AS bridgeSourceIds
    FROM interest_hubs h ORDER BY position,id`
    )
    .all();
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    titleEn: row.titleEn as string | null,
    description: String(row.description),
    position: Number(row.position),
    sourceIds: JSON.parse(String(row.sourceIds)),
    bridgeSourceIds: JSON.parse(String(row.bridgeSourceIds)),
  }));
}

export function getHub(ledger: MeridianDatabase, id: string) {
  const hub = listHubs(ledger).find((h) => h.id === id);
  if (!hub) throw new Error('Unknown interest hub');
  return hub;
}

export function saveHub(ledger: MeridianDatabase, input: Partial<HubInput>, id?: string) {
  return ledger.transaction(() => {
    const existing = id ? getHub(ledger, id) : undefined;
    const next = { ...existing, ...input };
    const hubId = id ?? randomUUID();
    if (!next.title?.trim()) throw new Error('Hub title required');
    ledger.db
      .prepare(
        `INSERT INTO interest_hubs(id,title,title_en,description,position)
      VALUES (?,?,?,?, (SELECT COALESCE(MAX(position),-1)+1 FROM interest_hubs))
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,title_en=excluded.title_en,description=excluded.description`
      )
      .run(hubId, next.title.trim(), next.titleEn ?? null, next.description ?? '');
    for (const [table, ids] of [
      ['hub_sources', input.sourceIds],
      ['hub_bridge_sources', input.bridgeSourceIds],
    ] as const) {
      if (!ids) continue;
      ledger.db.prepare(`DELETE FROM ${table} WHERE hub_id=?`).run(hubId);
      const insert = ledger.db.prepare(`INSERT INTO ${table} VALUES (?,?)`);
      for (const source of new Set(ids)) insert.run(hubId, source);
    }
    return getHub(ledger, hubId);
  });
}

export function reorderHubs(ledger: MeridianDatabase, ids: string[]) {
  return ledger.transaction(() => {
    const hubs = listHubs(ledger);
    if (ids.length !== hubs.length || hubs.some((h) => !ids.includes(h.id)))
      throw new Error('Expected every hub exactly once');
    const move = ledger.db.prepare('UPDATE interest_hubs SET position=? WHERE id=?');
    ids.forEach((id, position) => move.run(position, id));
    return listHubs(ledger);
  });
}

export function deleteHub(ledger: MeridianDatabase, id: string) {
  return ledger.transaction(() => {
    ledger.db.prepare('DELETE FROM briefings WHERE hub_id=?').run(id);
    return Boolean(ledger.db.prepare('DELETE FROM interest_hubs WHERE id=?').run(id).changes);
  });
}

export function hubMessages(
  ledger: MeridianDatabase,
  hubId: string,
  filters: {
    searchQuery?: string;
    unreadOnly?: boolean;
  } = {}
) {
  const rows = ledger.db
    .prepare(
      `SELECT m.id FROM messages m JOIN hub_bridge_sources b
    ON b.bridge_source_id=m.bridge_source_id WHERE b.hub_id=?
    AND (?=0 OR m.is_unread=1)
    AND instr(lower(m.thread_name || ' ' || m.sender_name || ' ' ||
      CASE WHEN m.is_redacted THEN '' ELSE m.body END), lower(?)) > 0
    ORDER BY m.received_at DESC, m.rowid DESC LIMIT 200`
    )
    .all(hubId, Number(!!filters.unreadOnly), filters.searchQuery?.trim() ?? '');
  return rows.map((r) => ledger.getMessageById(String(r.id))!);
}
