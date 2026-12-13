import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const schemaFile = path.resolve(process.cwd(), 'docs/ARCHITECTURE.md');

function runVerification(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    const wal = db.prepare('PRAGMA journal_mode = WAL;').get();
    const md = fs.readFileSync(schemaFile, 'utf8');
    const ddl = md.match(/```sql\n([\s\S]*?)```/)?.[1];
    assert.ok(ddl, 'SQL DDL block found in docs/ARCHITECTURE.md');
    db.exec(ddl);

    db.prepare(
      'INSERT INTO sources(id, kind, platform, canonical_handle, title, site_url) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('s_osdi', 'paper', 'usenix', 'venue:osdi', 'USENIX OSDI', 'https://www.usenix.org');

    db.prepare(
      `INSERT INTO items(id, source_id, platform, canonical_external_id, partition, venue, title, author, url, published_at, summary_text, is_starred)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'i_osdi_1',
      's_osdi',
      'usenix',
      'osdi25:ebpf',
      'paper',
      'OSDI',
      'OSDI Kernel Scheduling via eBPF',
      'Systems Group',
      'https://www.usenix.org/paper1',
      '2026-07-10T00:00:00Z',
      'Low-latency scheduling',
      1
    );

    const ftsHit = db
      .prepare(
        "SELECT i.id FROM items_fts f JOIN items i ON i.rowid = f.rowid WHERE items_fts MATCH 'eBPF'"
      )
      .get();
    assert.equal(ftsHit?.id, 'i_osdi_1');
    return {
      electron: process.versions.electron ?? null,
      node: process.versions.node,
      wal: wal.journal_mode,
      ftsOk: true,
    };
  } finally {
    db.close();
  }
}

if (!isMainThread) {
  const res = runVerification(workerData.dbPath);
  parentPort.postMessage(res);
} else {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-electron-sqlite-'));
  try {
    const mainRes = runVerification(path.join(tmpDir, 'main.sqlite'));
    const workerRes = await new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { dbPath: path.join(tmpDir, 'worker.sqlite') },
      });
      w.once('message', resolve);
      w.once('error', reject);
    });
    console.log('ELECTRON_SQLITE_MAIN_AND_WORKER_PASS', { mainRes, workerRes });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
