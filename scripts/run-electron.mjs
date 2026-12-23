import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const rootDir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

function resolveElectronBinary() {
  const candidates = [
    process.env.MERIDIAN_ELECTRON_BIN,
    '/usr/lib/electron40/electron',
    '/usr/lib/electron41/electron',
    path.join(rootDir, 'node_modules/.bin/electron'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'electron';
}

const cleanEnv = { ...process.env };
delete cleanEnv.ELECTRON_RUN_AS_NODE;
delete cleanEnv.NODE_OPTIONS;

const electronBin = resolveElectronBinary();
const extraArgs = process.argv.slice(2);
const displayFlags = extraArgs.some((arg) => arg.startsWith('--ozone-platform'))
  ? []
  : process.env.WAYLAND_DISPLAY
    ? ['--ozone-platform=wayland', '--enable-wayland-ime', '--wayland-text-input-version=3']
    : ['--ozone-platform-hint=auto'];
if (displayFlags.includes('--ozone-platform=wayland') &&
    !extraArgs.some((arg) => arg.startsWith('--disable-features'))) {
  displayFlags.push('--disable-features=Vulkan');
}
const args = [...displayFlags, rootDir, ...extraArgs];

const child = spawn(electronBin, args, {
  cwd: rootDir,
  env: cleanEnv,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) {
    if (signal === 'SIGINT') {
      process.exit(130);
    }
    if (signal === 'SIGTERM') {
      process.exit(143);
    }
    console.error(`[Meridian] Electron process exited with signal ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 0);
});
