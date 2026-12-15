#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import zlib from 'node:zlib';

// Prevent Electron's ASAR fs wrapper from intercepting default_app.asar paths when run under ELECTRON_RUN_AS_NODE=1
process.noAsar = true;

const rootDir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const lockJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));

function parseArgs(argv) {
  const opts = {
    target: 'linux-local',
    platform: process.platform,
    arch: process.arch,
    electronZip: null,
    electronDir: '/usr/lib/electron40',
    outDir: path.join(rootDir, 'release'),
    releaseTag: process.env.MERIDIAN_RELEASE_TAG || `v${pkgJson.version}-alpha.0`,
    stageArchPkgdir: null,
    withArchPkg: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (a.startsWith('--target=')) opts.target = a.slice(9);
    else if (a === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (a.startsWith('--platform=')) opts.platform = a.slice(11);
    else if (a === '--arch' && argv[i + 1]) opts.arch = argv[++i];
    else if (a.startsWith('--arch=')) opts.arch = a.slice(7);
    else if (a === '--electron-zip' && argv[i + 1]) opts.electronZip = path.resolve(argv[++i]);
    else if (a.startsWith('--electron-zip=')) opts.electronZip = path.resolve(a.slice(15));
    else if (a === '--electron-dir' && argv[i + 1]) opts.electronDir = path.resolve(argv[++i]);
    else if (a.startsWith('--electron-dir=')) opts.electronDir = path.resolve(a.slice(15));
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
    else if (a.startsWith('--out-dir=')) opts.outDir = path.resolve(a.slice(10));
    else if (a === '--release-tag' && argv[i + 1]) opts.releaseTag = argv[++i];
    else if (a.startsWith('--release-tag=')) opts.releaseTag = a.slice(14);
    else if (a === '--stage-arch-pkgdir' && argv[i + 1]) opts.stageArchPkgdir = path.resolve(argv[++i]);
    else if (a.startsWith('--stage-arch-pkgdir=')) opts.stageArchPkgdir = path.resolve(a.slice(20));
    else if (a === '--with-arch-pkg') opts.withArchPkg = true;
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: node scripts/package-release.mjs [options]
  --target <linux-local|electron-zip>   Build local Linux multi-distro packages or package an Electron zip
  --platform <linux|darwin|win32>       Target OS when using --electron-zip
  --arch <x64|arm64>                    Target CPU architecture
  --electron-zip <path>                 Path to official prebuilt electron-v40.*-<platform>-<arch>.zip
  --electron-dir <path>                 Local system Electron 40 directory (default: /usr/lib/electron40)
  --release-tag <tag>                   Release version tag (default: v0.1.0-alpha.0)
  --out-dir <dir>                       Output directory for release artifacts (default: ./release)
  --stage-arch-pkgdir <dir>             Stage Arch Linux PKGBUILD pkgdir layout
  --with-arch-pkg                       Also build native Arch .pkg.tar.zst alongside --electron-zip`);
      process.exit(0);
    }
  }
  return opts;
}

function resolveScratchTmpRoot() {
  for (const cand of [process.env.MERIDIAN_TMP_DIR, process.env.TMPDIR, '/dev/shm', os.tmpdir()]) {
    if (!cand) continue;
    try {
      fs.accessSync(cand, fs.constants.W_OK);
      return cand;
    } catch {
      // try next
    }
  }
  return os.tmpdir();
}

function runChecked(cmd, args, options = {}) {
  const scratchDir = fs.mkdtempSync(path.join(resolveScratchTmpRoot(), 'meridian-cmd-'));
  const outLog = path.join(scratchDir, 'out.log');
  const errLog = path.join(scratchDir, 'err.log');
  const outFd = fs.openSync(outLog, 'w');
  const errFd = fs.openSync(errLog, 'w');
  let res;
  try {
    res = spawnSync(cmd, args, {
      ...options,
      stdio: ['ignore', outFd, errFd],
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.existsSync(outLog) ? fs.readFileSync(outLog, 'utf8') : '';
  const stderr = fs.existsSync(errLog) ? fs.readFileSync(errLog, 'utf8') : '';
  fs.rmSync(scratchDir, { recursive: true, force: true });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with ${res.status}:\n${stderr || stdout}`);
  }
  return { stdout, stderr };
}

function resolveDeterministicSourceEpoch() {
  const rawEnv = process.env.SOURCE_DATE_EPOCH;
  if (typeof rawEnv === 'string' && /^\d+$/.test(rawEnv.trim())) {
    return Number(rawEnv.trim());
  }
  try {
    const { stdout } = runChecked('git', ['log', '-1', '--format=%ct'], { cwd: rootDir });
    const parsed = Number(stdout.trim());
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  } catch {
    // Fallback for git-archive source trees without .git
  }
  try {
    return Math.floor(fs.statSync(path.join(rootDir, 'package.json')).mtimeMs / 1000);
  } catch {
    return 1765756800;
  }
}

function normalizeTreeTimestamps(targetPath, epochSec) {
  const lst = fs.lstatSync(targetPath);
  if (lst.isSymbolicLink()) {
    if (typeof fs.lutimesSync === 'function') {
      try {
        fs.lutimesSync(targetPath, epochSec, epochSec);
      } catch {
        // ignore platform lutimes limitation
      }
    }
    return;
  }
  if (lst.isDirectory()) {
    for (const name of fs.readdirSync(targetPath).sort()) {
      normalizeTreeTimestamps(path.join(targetPath, name), epochSec);
    }
  }
  fs.utimesSync(targetPath, epochSec, epochSec);
}

function writeDeterministicGzipFile(rawBuffer, outGzPath) {
  const gz = zlib.gzipSync(rawBuffer, { level: 6 });
  // Zero RFC 1952 GZIP header MTIME (bytes 4..7) and normalize OS byte (byte 9 = 3 Unix)
  if (gz.length >= 10 && gz[0] === 0x1f && gz[1] === 0x8b) {
    gz.writeUInt32LE(0, 4);
    gz[9] = 3;
  }
  fs.writeFileSync(outGzPath, gz);
}

function writeDeterministicTarGz(cwdDir, topEntries, outTarGzPath, epochSec, tmpBase) {
  const tmpTar = path.join(
    tmpBase,
    `det-${crypto.randomBytes(6).toString('hex')}.tar`
  );
  fs.rmSync(outTarGzPath, { force: true });
  runChecked(
    'tar',
    [
      '--sort=name',
      `--mtime=@${epochSec}`,
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-cf',
      tmpTar,
      ...topEntries,
    ],
    { cwd: cwdDir }
  );
  // Gzip in 16 MiB streaming chunks or single buffer with zeroed GZIP header MTIME
  const rawTar = fs.readFileSync(tmpTar);
  fs.rmSync(tmpTar, { force: true });
  writeDeterministicGzipFile(rawTar, outTarGzPath);
}

let bundlesVerifiedOnce = false;
async function verifyBuiltArtifactsComplete() {
  if (bundlesVerifiedOnce) return;
  const startShPath = path.join(rootDir, 'start.sh');
  // Normalize CRLF -> LF so Windows git autocrlf checkouts extract the embedded verifier cleanly
  const startSh = fs.readFileSync(startShPath, 'utf8').replace(/\r\n/g, '\n');
  const markerOpen = "<<'NODE_EOF'\n";
  const markerClose = '\nNODE_EOF';
  const iOpen = startSh.indexOf(markerOpen);
  const iClose = startSh.indexOf(markerClose, iOpen);
  if (iOpen < 0 || iClose < 0) {
    throw new Error('Unable to locate production bundle verifier inside start.sh');
  }
  const rawVerifier = startSh.slice(iOpen + markerOpen.length, iClose);
  const body = rawVerifier.slice(
    rawVerifier.indexOf('const missing ='),
    rawVerifier.lastIndexOf('if (missing.length > 0)')
  );
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  const runVerifier = new AsyncFn(
    'fs',
    'path',
    'fileURLToPath',
    'pathToFileURL',
    'rootDir',
    `${body}\nreturn Array.from(new Set(missing));`
  );
  const missing = await runVerifier(fs, path, url.fileURLToPath, url.pathToFileURL, rootDir);
  if (missing.length > 0) {
    throw new Error(
      `[Meridian] Incomplete production build (${missing.length} missing): ${missing.slice(0, 6).join(', ')}`
    );
  }
  bundlesVerifiedOnce = true;
}

async function stageProductionAppPayload(destAppDir) {
  await verifyBuiltArtifactsComplete();
  fs.mkdirSync(destAppDir, { recursive: true });

  fs.cpSync(path.join(rootDir, 'dist'), path.join(destAppDir, 'dist'), { recursive: true });
  fs.cpSync(path.join(rootDir, 'dist-electron'), path.join(destAppDir, 'dist-electron'), {
    recursive: true,
  });

  const guardDstDir = path.join(destAppDir, 'src/dsh-plugin');
  fs.mkdirSync(guardDstDir, { recursive: true });
  fs.copyFileSync(
    path.join(rootDir, 'src/dsh-plugin/zero-tool-guard.mjs'),
    path.join(guardDstDir, 'zero-tool-guard.mjs')
  );

  const prodManifest = {
    name: pkgJson.name,
    productName: 'Meridian Workbench',
    version: pkgJson.version,
    private: true,
    description: pkgJson.description,
    type: pkgJson.type,
    main: pkgJson.main,
    dependencies: pkgJson.dependencies,
  };
  fs.writeFileSync(
    path.join(destAppDir, 'package.json'),
    `${JSON.stringify(prodManifest, null, 2)}\n`
  );

  const lockPackages = lockJson.packages ?? {};
  for (const depName of Object.keys(pkgJson.dependencies ?? {}).sort()) {
    const depPkgJson = path.join(rootDir, 'node_modules', depName, 'package.json');
    if (!fs.existsSync(depPkgJson) || !fs.statSync(depPkgJson).isFile()) {
      throw new Error(`Missing required production dependency in node_modules: ${depName}`);
    }
  }
  for (const lockKey of Object.keys(lockPackages).sort()) {
    const meta = lockPackages[lockKey];
    if (!lockKey.startsWith('node_modules/') || meta?.dev === true) continue;
    const srcModDir = path.join(rootDir, lockKey);
    const srcModPkg = path.join(srcModDir, 'package.json');
    if (!fs.existsSync(srcModDir) || !fs.existsSync(srcModPkg)) {
      if (meta?.optional === true) continue;
      throw new Error(`Missing required production package in node_modules: ${lockKey}`);
    }
    const dstModDir = path.join(destAppDir, lockKey);
    fs.mkdirSync(path.dirname(dstModDir), { recursive: true });
    fs.cpSync(srcModDir, dstModDir, {
      recursive: true,
      dereference: false,
      filter: (srcPath) => path.basename(srcPath) !== 'node_modules',
    });
  }
}

async function stageArchPkgDir(pkgDir, epochSec) {
  const appLibDir = path.join(pkgDir, 'usr/lib/meridian-workbench');
  const binDir = path.join(pkgDir, 'usr/bin');
  const desktopDir = path.join(pkgDir, 'usr/share/applications');
  const iconDir = path.join(pkgDir, 'usr/share/icons/hicolor/scalable/apps');

  await stageProductionAppPayload(appLibDir);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.mkdirSync(iconDir, { recursive: true });

  const launcherPath = path.join(binDir, 'meridian-workbench');
  fs.writeFileSync(
    launcherPath,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'unset ELECTRON_RUN_AS_NODE',
      'unset NODE_OPTIONS',
      'ELECTRON_BIN="${MERIDIAN_ELECTRON_BIN:-/usr/lib/electron40/electron}"',
      'exec "$ELECTRON_BIN" --ozone-platform-hint=auto /usr/lib/meridian-workbench "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );

  fs.copyFileSync(
    path.join(rootDir, 'packaging/linux/meridian-workbench.desktop'),
    path.join(desktopDir, 'meridian-workbench.desktop')
  );
  fs.copyFileSync(
    path.join(rootDir, 'packaging/linux/meridian-workbench.svg'),
    path.join(iconDir, 'meridian-workbench.svg')
  );
  normalizeTreeTimestamps(pkgDir, epochSec);
}

function copyElectronRuntimeFromDir(srcElectronDir, dstRuntimeDir) {
  fs.mkdirSync(dstRuntimeDir, { recursive: true });
  for (const name of fs.readdirSync(srcElectronDir).sort()) {
    const srcPath = path.join(srcElectronDir, name);
    const dstPath = path.join(dstRuntimeDir, name);
    if (name === 'resources') {
      fs.mkdirSync(dstPath, { recursive: true });
      for (const rEnt of fs.readdirSync(srcPath).sort()) {
        if (rEnt === 'default_app.asar' || rEnt === 'app') continue;
        fs.cpSync(path.join(srcPath, rEnt), path.join(dstPath, rEnt), { recursive: true });
      }
    } else {
      fs.cpSync(srcPath, dstPath, { recursive: true });
    }
  }
  const sandboxPath = path.join(dstRuntimeDir, 'chrome-sandbox');
  if (fs.existsSync(sandboxPath)) fs.chmodSync(sandboxPath, 0o755);
  const electronBin = path.join(dstRuntimeDir, 'electron');
  if (fs.existsSync(electronBin)) fs.chmodSync(electronBin, 0o755);
}

function extractZipPreservingLinks(zipPath, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  if (process.platform === 'darwin') {
    runChecked('ditto', ['-x', '-k', zipPath, dstDir]);
  } else {
    try {
      runChecked('bsdtar', ['-xf', zipPath, '-C', dstDir]);
    } catch {
      if (process.platform === 'win32') {
        runChecked('tar.exe', ['-xf', zipPath, '-C', dstDir]);
      } else {
        runChecked('unzip', ['-q', '-y', zipPath, '-d', dstDir]);
      }
    }
  }
}

function collectSortedRelativeEntries(baseDir, prefix = '') {
  const out = [];
  for (const name of fs.readdirSync(baseDir).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const full = path.join(baseDir, name);
    out.push(rel);
    const lst = fs.lstatSync(full);
    if (!lst.isSymbolicLink() && lst.isDirectory()) {
      out.push(...collectSortedRelativeEntries(full, rel));
    }
  }
  return out;
}

function createDeterministicZipArchive(cwdDir, itemName, outZipPath, epochSec, tmpBase) {
  normalizeTreeTimestamps(path.join(cwdDir, itemName), epochSec);
  fs.rmSync(outZipPath, { force: true });
  if (process.platform === 'darwin') {
    runChecked('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', itemName, outZipPath], {
      cwd: cwdDir,
    });
  } else if (process.platform === 'win32') {
    runChecked('tar.exe', ['-a', '-cf', outZipPath, itemName], { cwd: cwdDir });
  } else {
    const listFile = path.join(tmpBase, `zip-entries-${crypto.randomBytes(4).toString('hex')}.txt`);
    const entries = [itemName, ...collectSortedRelativeEntries(path.join(cwdDir, itemName), itemName)];
    fs.writeFileSync(listFile, `${entries.join('\n')}\n`);
    runChecked('bsdtar', ['--format', 'zip', '--no-recursion', '-cf', outZipPath, '-T', listFile], {
      cwd: cwdDir,
    });
    fs.rmSync(listFile, { force: true });
  }
}

async function buildStandaloneLinuxTarball(runtimeSourceDir, arch, releaseTag, outDir, tmpBase, epochSec) {
  const bundleName = `meridian-workbench-${releaseTag}-linux-${arch}`;
  const stageRoot = path.join(tmpBase, bundleName);
  copyElectronRuntimeFromDir(runtimeSourceDir, stageRoot);
  await stageProductionAppPayload(path.join(stageRoot, 'resources/app'));

  fs.writeFileSync(
    path.join(stageRoot, 'meridian-workbench'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
      'unset ELECTRON_RUN_AS_NODE',
      'unset NODE_OPTIONS',
      'exec "$HERE/electron" --ozone-platform-hint=auto "$HERE/resources/app" "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  fs.copyFileSync(
    path.join(rootDir, 'packaging/linux/meridian-workbench.desktop'),
    path.join(stageRoot, 'meridian-workbench.desktop')
  );
  fs.copyFileSync(
    path.join(rootDir, 'packaging/linux/meridian-workbench.svg'),
    path.join(stageRoot, 'meridian-workbench.svg')
  );

  normalizeTreeTimestamps(stageRoot, epochSec);
  const outTarGz = path.join(outDir, `${bundleName}.tar.gz`);
  writeDeterministicTarGz(tmpBase, [bundleName], outTarGz, epochSec, tmpBase);
  return { stageRoot, outTarGz };
}

function directoryInstalledSizeKiB(dirPath) {
  let bytes = 0;
  const walk = (p) => {
    for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
      const child = path.join(p, ent.name);
      const lst = fs.lstatSync(child);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) walk(child);
      else bytes += lst.size;
    }
  };
  walk(dirPath);
  return Math.max(1, Math.ceil(bytes / 1024));
}

function buildDebianPackage(populatedLinuxBundleDir, arch, releaseTag, outDir, tmpBase, epochSec) {
  const debArch = arch === 'arm64' ? 'arm64' : 'amd64';
  const cleanTagVer = releaseTag.replace(/^v/, '').replace(/-/g, '~');
  const debWork = path.join(tmpBase, `deb-${debArch}`);
  const dataRoot = path.join(debWork, 'data');
  const ctrlRoot = path.join(debWork, 'control');
  fs.mkdirSync(path.join(dataRoot, 'opt/meridian-workbench'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'usr/bin'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'usr/share/applications'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'usr/share/icons/hicolor/scalable/apps'), { recursive: true });
  fs.mkdirSync(ctrlRoot, { recursive: true });

  fs.cpSync(populatedLinuxBundleDir, path.join(dataRoot, 'opt/meridian-workbench'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(dataRoot, 'usr/bin/meridian-workbench'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'exec /opt/meridian-workbench/meridian-workbench "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  fs.copyFileSync(
    path.join(rootDir, 'packaging/linux/meridian-workbench.desktop'),
    path.join(dataRoot, 'usr/share/applications/meridian-workbench.desktop')
  );
  fs.copyFileSync(
    path.join(rootDir, 'packaging/linux/meridian-workbench.svg'),
    path.join(dataRoot, 'usr/share/icons/hicolor/scalable/apps/meridian-workbench.svg')
  );

  const installedKiB = directoryInstalledSizeKiB(dataRoot);
  const controlText = [
    'Package: meridian-workbench',
    `Version: ${cleanTagVer}`,
    'Section: utils',
    'Priority: optional',
    `Architecture: ${debArch}`,
    `Installed-Size: ${installedKiB}`,
    'Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libasound2 | libasound2t64, libgbm1, libdrm2',
    'Recommends: poppler-utils, dbus, wl-clipboard',
    'Maintainer: Leo <https://github.com/Leoforever123/meridian-workbench>',
    'Homepage: https://github.com/Leoforever123/meridian-workbench',
    'Description: Local-first sovereign research, media, and messaging workbench',
    ' Meridian Workbench unifies Bilibili/YouTube/Podcast/Newsletter/Paper streams,',
    ' passive desktop IM triage, and a 0-Tool DeepSeek Harness sandbox in SQLite.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ctrlRoot, 'control'), controlText, { mode: 0o644 });

  normalizeTreeTimestamps(ctrlRoot, epochSec);
  normalizeTreeTimestamps(dataRoot, epochSec);

  const debianBinary = path.join(debWork, 'debian-binary');
  const controlTarGz = path.join(debWork, 'control.tar.gz');
  const dataTarGz = path.join(debWork, 'data.tar.gz');
  fs.writeFileSync(debianBinary, '2.0\n');
  fs.utimesSync(debianBinary, epochSec, epochSec);
  writeDeterministicTarGz(ctrlRoot, ['.'], controlTarGz, epochSec, tmpBase);
  writeDeterministicTarGz(dataRoot, ['.'], dataTarGz, epochSec, tmpBase);

  const outDeb = path.join(outDir, `meridian-workbench_${cleanTagVer}_${debArch}.deb`);
  fs.rmSync(outDeb, { force: true });
  runChecked('ar', ['Drcs', outDeb, debianBinary, controlTarGz, dataTarGz]);
  return outDeb;
}

async function buildArchPacmanPackage(arch, releaseTag, outDir, tmpBase, epochSec) {
  const pkgVer = releaseTag.replace(/^v/, '').replace(/-/g, '_');
  const archName = arch === 'arm64' || arch === 'aarch64' ? 'aarch64' : 'x86_64';
  const pkgRoot = path.join(tmpBase, `arch-pkgroot-${archName}`);
  await stageArchPkgDir(pkgRoot, epochSec);

  let sizeBytes = 0;
  const sumBytes = (p) => {
    for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
      const c = path.join(p, ent.name);
      const lst = fs.lstatSync(c);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) sumBytes(c);
      else sizeBytes += lst.size;
    }
  };
  sumBytes(pkgRoot);

  const pkgInfo = [
    '# Generated by Meridian Workbench packager for Arch / CachyOS pacman',
    'pkgname = meridian-workbench',
    'pkgbase = meridian-workbench',
    `pkgver = ${pkgVer}-1`,
    'pkgdesc = Local-first sovereign personal research, media, and messaging workbench powered by Electron 40+ and DeepSeek Harness',
    'url = https://github.com/Leoforever123/meridian-workbench',
    `builddate = ${epochSec}`,
    'packager = Meridian Release Builder <https://github.com/Leoforever123/meridian-workbench>',
    `size = ${sizeBytes}`,
    `arch = ${archName}`,
    'license = MIT',
    'depend = electron40',
    'depend = nodejs',
    'optdepend = poppler: PDF page-grounded academic paper digests (pdftotext)',
    'optdepend = dbus: Passive OS session D-Bus desktop IM notification capture',
    'optdepend = wl-clipboard: Wayland clipboard fallback for reply drafts',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(pkgRoot, '.PKGINFO'), pkgInfo, { mode: 0o644 });
  normalizeTreeTimestamps(pkgRoot, epochSec);

  const allEntries = collectSortedRelativeEntries(pkgRoot).filter((e) => e !== '.PKGINFO');
  const listFile = path.join(tmpBase, `arch-entries-${archName}.txt`);
  fs.writeFileSync(listFile, `${['.PKGINFO', ...allEntries].join('\n')}\n`);

  const outPkg = path.join(outDir, `meridian-workbench-${pkgVer}-1-${archName}.pkg.tar.zst`);
  fs.rmSync(outPkg, { force: true });
  runChecked(
    'bsdtar',
    ['--uid', '0', '--gid', '0', '--numeric-owner', '--no-recursion', '--zstd', '-cf', outPkg, '-T', listFile],
    { cwd: pkgRoot }
  );
  return outPkg;
}

function verifyElectronRuntimeLayout(runtimeDir, platform) {
  const mustExistFiles =
    platform === 'win32'
      ? ['electron.exe']
      : platform === 'darwin'
        ? ['Electron.app/Contents/MacOS/Electron', 'Electron.app/Contents/Info.plist']
        : ['electron'];
  for (const rel of mustExistFiles) {
    const full = path.join(runtimeDir, rel);
    let ok = false;
    try {
      const st = fs.statSync(full);
      ok = st.isFile() && st.size > 0;
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(
        `Incomplete Electron ${platform} runtime in ${runtimeDir}: missing required executable '${rel}'`
      );
    }
  }
  const resourcesRel =
    platform === 'darwin' ? 'Electron.app/Contents/Resources' : 'resources';
  const resourcesFull = path.join(runtimeDir, resourcesRel);
  let resOk = false;
  try {
    resOk = fs.statSync(resourcesFull).isDirectory();
  } catch {
    resOk = false;
  }
  if (!resOk) {
    throw new Error(
      `Incomplete Electron ${platform} runtime in ${runtimeDir}: missing required directory '${resourcesRel}'`
    );
  }
}

async function packageFromElectronZip(opts, tmpBase, epochSec) {
  const extractDir = path.join(tmpBase, `electron-${opts.platform}-${opts.arch}`);
  extractZipPreservingLinks(opts.electronZip, extractDir);
  verifyElectronRuntimeLayout(extractDir, opts.platform);
  const created = [];

  if (opts.platform === 'linux') {
    const defaultAsar = path.join(extractDir, 'resources/default_app.asar');
    if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });
    const { stageRoot, outTarGz } = await buildStandaloneLinuxTarball(
      extractDir,
      opts.arch,
      opts.releaseTag,
      opts.outDir,
      tmpBase,
      epochSec
    );
    created.push(outTarGz);
    created.push(
      buildDebianPackage(stageRoot, opts.arch, opts.releaseTag, opts.outDir, tmpBase, epochSec)
    );
    return created;
  }

  if (opts.platform === 'darwin') {
    const macStage = path.join(tmpBase, `mac-${opts.arch}`);
    fs.mkdirSync(macStage, { recursive: true });
    const srcApp = path.join(extractDir, 'Electron.app');
    const dstAppName = 'Meridian Workbench.app';
    const dstApp = path.join(macStage, dstAppName);
    if (process.platform === 'darwin') {
      runChecked('ditto', [srcApp, dstApp]);
    } else {
      fs.cpSync(srcApp, dstApp, { recursive: true, dereference: false });
    }
    const defaultAsar = path.join(dstApp, 'Contents/Resources/default_app.asar');
    if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });
    await stageProductionAppPayload(path.join(dstApp, 'Contents/Resources/app'));

    const plistPath = path.join(dstApp, 'Contents/Info.plist');
    if (fs.existsSync(plistPath)) {
      let plist = fs.readFileSync(plistPath, 'utf8');
      plist = plist
        .replace(
          /(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/,
          '$1Meridian Workbench$2'
        )
        .replace(
          /(<key>CFBundleName<\/key>\s*<string>)[^<]*(<\/string>)/,
          '$1Meridian Workbench$2'
        )
        .replace(
          /(<key>CFBundleIdentifier<\/key>\s*<string>)[^<]*(<\/string>)/,
          '$1dev.meridian.workbench$2'
        );
      fs.writeFileSync(plistPath, plist);
    }
    if (process.platform === 'darwin') {
      runChecked('codesign', ['--force', '--deep', '--sign', '-', dstApp]);
    }

    const outZip = path.join(
      opts.outDir,
      `meridian-workbench-${opts.releaseTag}-darwin-${opts.arch}.zip`
    );
    createDeterministicZipArchive(macStage, dstAppName, outZip, epochSec, tmpBase);
    created.push(outZip);

    if (process.platform === 'darwin') {
      const outDmg = path.join(
        opts.outDir,
        `meridian-workbench-${opts.releaseTag}-darwin-${opts.arch}.dmg`
      );
      fs.rmSync(outDmg, { force: true });
      runChecked('hdiutil', [
        'create',
        '-volname',
        'Meridian Workbench',
        '-srcfolder',
        dstApp,
        '-ov',
        '-format',
        'UDZO',
        outDmg,
      ]);
      created.push(outDmg);
    }
    return created;
  }

  if (opts.platform === 'win32') {
    const bundleName = `meridian-workbench-${opts.releaseTag}-win32-${opts.arch}`;
    const winStageParent = path.join(tmpBase, 'win-parent');
    const winStage = path.join(winStageParent, bundleName);
    fs.mkdirSync(winStageParent, { recursive: true });
    fs.cpSync(extractDir, winStage, { recursive: true });
    const defaultAsar = path.join(winStage, 'resources/default_app.asar');
    if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });
    await stageProductionAppPayload(path.join(winStage, 'resources/app'));

    fs.writeFileSync(
      path.join(winStage, 'MeridianWorkbench.cmd'),
      [
        '@echo off',
        'setlocal',
        'set "ELECTRON_RUN_AS_NODE="',
        'set "NODE_OPTIONS="',
        'start "" "%~dp0electron.exe" "%~dp0resources\\app" %*',
        '',
      ].join('\r\n')
    );

    const outZip = path.join(opts.outDir, `${bundleName}.zip`);
    createDeterministicZipArchive(winStageParent, bundleName, outZip, epochSec, tmpBase);
    created.push(outZip);
    return created;
  }

  throw new Error(`Unsupported target platform: ${opts.platform}`);
}

function writeSha256Manifest(outDir) {
  const files = fs
    .readdirSync(outDir)
    .filter((f) => f !== 'SHA256SUMS.txt' && fs.statSync(path.join(outDir, f)).isFile())
    .sort();
  const lines = files.map((file) => {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(path.join(outDir, file), 'r');
    const buf = Buffer.alloc(1024 * 1024);
    try {
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, bytesRead));
      }
    } finally {
      fs.closeSync(fd);
    }
    return `${hash.digest('hex')}  ${file}`;
  });
  const manifestPath = path.join(outDir, 'SHA256SUMS.txt');
  fs.writeFileSync(manifestPath, `${lines.join('\n')}\n`);
  return manifestPath;
}

const opts = parseArgs(process.argv.slice(2));
const sourceEpoch = resolveDeterministicSourceEpoch();

if (opts.stageArchPkgdir) {
  await stageArchPkgDir(opts.stageArchPkgdir, sourceEpoch);
  console.log(`[Meridian Packager] Staged Arch pkgdir at ${opts.stageArchPkgdir}`);
  process.exit(0);
}

fs.mkdirSync(opts.outDir, { recursive: true });
const tmpBase = fs.mkdtempSync(path.join(resolveScratchTmpRoot(), 'meridian-pkg-'));

try {
  const built = [];
  if (opts.electronZip) {
    built.push(...(await packageFromElectronZip(opts, tmpBase, sourceEpoch)));
    if (opts.withArchPkg) {
      built.push(
        await buildArchPacmanPackage(opts.arch, opts.releaseTag, opts.outDir, tmpBase, sourceEpoch)
      );
    }
  } else if (opts.target === 'linux-local') {
    verifyElectronRuntimeLayout(opts.electronDir, 'linux');
    built.push(
      await buildArchPacmanPackage(opts.arch, opts.releaseTag, opts.outDir, tmpBase, sourceEpoch)
    );
    const { stageRoot, outTarGz } = await buildStandaloneLinuxTarball(
      opts.electronDir,
      opts.arch,
      opts.releaseTag,
      opts.outDir,
      tmpBase,
      sourceEpoch
    );
    built.push(outTarGz);
    built.push(
      buildDebianPackage(stageRoot, opts.arch, opts.releaseTag, opts.outDir, tmpBase, sourceEpoch)
    );
  } else {
    throw new Error(`Unknown packaging target: ${opts.target}`);
  }
  const sums = writeSha256Manifest(opts.outDir);
  for (const artifact of built) {
    const sizeMiB = (fs.statSync(artifact).size / (1024 * 1024)).toFixed(2);
    console.log(`[Meridian Packager] Built ${path.basename(artifact)} (${sizeMiB} MiB)`);
  }
  console.log(`[Meridian Packager] Wrote checksums: ${sums}`);
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}
