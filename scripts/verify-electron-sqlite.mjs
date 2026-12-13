import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { MeridianDatabase } from '../dist-electron/core/database.js';
import { verifyRuntimeAndSqliteCapabilities } from '../dist-electron/core/schema.js';

function runProductionLedgerProbe(dataDir, filename) {
  const expectedWal = filename === ':memory:' ? 'memory' : 'wal';
  const dbPath = filename === ':memory:' ? ':memory:' : path.join(dataDir, filename);
  const cap = verifyRuntimeAndSqliteCapabilities(dbPath);
  assert.equal(cap.walMode, expectedWal, `Expected journal_mode ${expectedWal}, got ${cap.walMode}`);
  assert.equal(cap.fts5Enabled, true);

  const db = new MeridianDatabase(dataDir, filename);
  try {
    const src = db.upsertSource({
      kind: 'paper',
      platform: 'usenix',
      canonicalHandle: 'venue:osdi',
      title: 'USENIX OSDI',
      siteUrl: 'https://www.usenix.org',
    });

    const item = db.upsertItem({
      sourceId: src.record.id,
      platform: 'usenix',
      canonicalExternalId: 'osdi25:ebpf',
      partition: 'paper',
      venue: 'OSDI',
      title: 'OSDI Kernel Scheduling via eBPF',
      author: 'Systems Group',
      url: 'https://www.usenix.org/paper1',
      publishedAt: '2026-07-10T00:00:00Z',
      summaryText: 'Low-latency scheduling',
    });
    db.toggleItemStar(item.id);

    const hits = db.listItems({ searchQuery: 'eBPF\u0000', partition: 'paper' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, item.id);

    return {
      electron: cap.electronVersion,
      node: cap.nodeVersion,
      sqlite: cap.sqliteVersion,
      wal: cap.walMode,
      ftsOk: true,
    };
  } finally {
    db.close();
  }
}

if (!isMainThread) {
  const res = runProductionLedgerProbe(workerData.dataDir, workerData.filename);
  parentPort.postMessage(res);
} else {
  const baseTmp = process.env.MERIDIAN_TMP_DIR || os.tmpdir();
  let tmpDir = null;
  let filename = 'meridian-probe.sqlite';
  try {
    tmpDir = fs.mkdtempSync(path.join(baseTmp, 'meridian-electron-sqlite-'));
  } catch (err) {
    if (err && err.code === 'EROFS' && process.env.MERIDIAN_ALLOW_MEMORY_FALLBACK === '1') {
      tmpDir = '/tmp';
      filename = ':memory:';
    } else {
      throw err;
    }
  }

  try {
    const mainRes = runProductionLedgerProbe(tmpDir, filename);
    const workerFilename = filename === ':memory:' ? ':memory:' : 'meridian-worker-probe.sqlite';
    const workerRes = await new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { dataDir: tmpDir, filename: workerFilename },
      });
      w.once('message', resolve);
      w.once('error', reject);
    });
    console.log('ELECTRON_SQLITE_MAIN_AND_WORKER_PASS', { mainRes, workerRes });
  } finally {
    if (tmpDir && filename !== ':memory:') {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
