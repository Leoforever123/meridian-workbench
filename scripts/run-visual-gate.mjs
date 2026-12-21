#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';

const rootDir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const rawVisualOutEnv =
  typeof process.env.MERIDIAN_VISUAL_GATE_OUT_DIR === 'string'
    ? process.env.MERIDIAN_VISUAL_GATE_OUT_DIR.trim()
    : '';
const outDir = path.resolve(
  rawVisualOutEnv.length > 0 ? rawVisualOutEnv : path.join(rootDir, 'docs/visual-gate')
);
const baseTmp = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
const tempDataDir = fs.mkdtempSync(path.join(baseTmp, 'meridian-visual-gate-ledger-'));
fs.writeFileSync(
  path.join(tempDataDir, '.meridian-disposable-visual-gate'),
  'disposable-visual-gate\n',
  { mode: 0o600 }
);

const profile = fs.mkdtempSync(path.join(baseTmp, 'meridian-visual-profile-'));
const graphical = process.env.MERIDIAN_GRAPHICAL_GATE === '1';
const appRoot = path.resolve(process.env.MERIDIAN_GATE_APP || rootDir);
const env = {
  ...process.env,
  MERIDIAN_DATA_DIR: tempDataDir,
  MERIDIAN_VISUAL_GATE_OUT_DIR: outDir,
  MERIDIAN_OZONE_HEADLESS: graphical ? '0' : '1',
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const electronBin = fs.existsSync('/usr/lib/electron40/electron')
  ? '/usr/lib/electron40/electron'
  : path.join(rootDir, 'node_modules/.bin/electron');

const args = [
  ...(graphical ? ['--ozone-platform=x11'] : ['--ozone-platform=headless', '--ozone-override-screen-size=1920,1200']),
  '--user-data-dir=' + profile,
  appRoot,
];

try {
  const res = spawnSync(electronBin, args, {
    cwd: appRoot,
    env,
    encoding: 'utf8',
    timeout: graphical ? 210_000 : 150_000,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`[Visual Gate Exit ${res.status} signal=${res.signal}]`);
    process.exitCode = res.status ?? 1;
  } else {
    console.log(`[Visual Gate OK] Evidence written to ${outDir}`);
  }
} finally {
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
