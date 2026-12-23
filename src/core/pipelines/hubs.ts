import { randomUUID } from 'node:crypto';
import type { MeridianDatabase } from '../database.js';
import type { HubInput, InterestHub } from '../../shared/workbench.js';

export function listHubs(ledger: MeridianDatabase): InterestHub[] {
  const rows = ledger.db
    .prepare(
      `SELECT id,title,title_en AS titleEn,description,position,
    (SELECT json_group_array(source_id) FROM hub_sources WHERE hub_id=h.id) AS sourceIds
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
    if (input.sourceIds) {
      ledger.db.prepare('DELETE FROM hub_sources WHERE hub_id=?').run(hubId);
      const insert = ledger.db.prepare('INSERT INTO hub_sources(hub_id, source_id) VALUES (?,?)');
      for (const source of new Set(input.sourceIds)) insert.run(hubId, source);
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
