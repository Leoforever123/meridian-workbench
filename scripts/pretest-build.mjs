import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distIndex = path.join(rootDir, 'dist', 'index.html');
const distMain = path.join(rootDir, 'dist-electron', 'electron', 'main.js');
const tscBin = path.join(rootDir, 'node_modules', '.bin', 'tsc');
const viteBin = path.join(rootDir, 'node_modules', '.bin', 'vite');

let repoWritable = false;
try {
  fs.accessSync(rootDir, fs.constants.W_OK);
  if (fs.existsSync(path.join(rootDir, 'dist-electron'))) {
    fs.accessSync(path.join(rootDir, 'dist-electron'), fs.constants.W_OK);
  }
  repoWritable = true;
} catch {
  repoWritable = false;
}

if (repoWritable) {
  if (!fs.existsSync(distIndex)) {
    const viteRes = spawnSync(viteBin, ['build'], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    if ((viteRes.status ?? 1) !== 0) {
      process.exit(viteRes.status ?? 1);
    }
  }
  const res = spawnSync(tscBin, ['-p', 'tsconfig.electron.json'], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  process.exit(res.status ?? 1);
}

// Read-only checkout (e.g. seccomp review sandbox): verify prebuilt dist-electron exists and run in-memory typecheck!
if (!fs.existsSync(distMain)) {
  console.error('[pretest] Read-only checkout lacks prebuilt dist-electron/electron/main.js');
  process.exit(1);
}
const checkRes = spawnSync(tscBin, ['--noEmit', '-p', 'tsconfig.electron.json'], {
  cwd: rootDir,
  stdio: 'inherit',
});
process.exit(checkRes.status ?? 1);
