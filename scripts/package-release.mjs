#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';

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
  --stage-arch-pkgdir <dir>             Stage Arch Linux PKGBUILD pkgdir layout`);
      process.exit(0);
    }
  }
  return opts;
}

function runChecked(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'pipe',
    encoding: 'utf8',
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with ${res.status}:\n${res.stderr || res.stdout}`);
  }
  return res;
}

function verifyBuiltArtifactsExist() {
  const required = [
    'dist/index.html',
    'dist-electron/electron/main.js',
    'dist-electron/electron/preload.cjs',
    'dist-electron/core/ledger-worker.js',
    'dist-electron/core/dsh-runner.js',
    'src/dsh-plugin/zero-tool-guard.mjs',
  ];
  for (const rel of required) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full) || fs.statSync(full).size <= 0) {
      throw new Error(`Missing production build artifact: ${rel} (run "npm run build" first)`);
    }
  }
}

function stageProductionAppPayload(destAppDir) {
  verifyBuiltArtifactsExist();
  fs.mkdirSync(destAppDir, { recursive: true });

  fs.cpSync(path.join(rootDir, 'dist'), path.join(destAppDir, 'dist'), { recursive: true });
  fs.cpSync(path.join(rootDir, 'dist-electron'), path.join(destAppDir, 'dist-electron'), { recursive: true });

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
  fs.writeFileSync(path.join(destAppDir, 'package.json'), `${JSON.stringify(prodManifest, null, 2)}\n`);

  const lockPackages = lockJson.packages ?? {};
  for (const [lockKey, meta] of Object.entries(lockPackages)) {
    if (!lockKey.startsWith('node_modules/') || meta?.dev === true) continue;
    const srcModDir = path.join(rootDir, lockKey);
    if (!fs.existsSync(srcModDir)) continue;
    const dstModDir = path.join(destAppDir, lockKey);
    fs.mkdirSync(path.dirname(dstModDir), { recursive: true });
    fs.cpSync(srcModDir, dstModDir, {
      recursive: true,
      dereference: false,
      filter: (srcPath) => path.basename(srcPath) !== 'node_modules',
    });
  }
}

function stageArchPkgDir(pkgDir) {
  const appLibDir = path.join(pkgDir, 'usr/lib/meridian-workbench');
  const binDir = path.join(pkgDir, 'usr/bin');
  const desktopDir = path.join(pkgDir, 'usr/share/applications');
  const iconDir = path.join(pkgDir, 'usr/share/icons/hicolor/scalable/apps');

  stageProductionAppPayload(appLibDir);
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
}

function copyElectronRuntimeFromDir(srcElectronDir, dstRuntimeDir) {
  fs.mkdirSync(dstRuntimeDir, { recursive: true });
  for (const ent of fs.readdirSync(srcElectronDir, { withFileTypes: true })) {
    const srcPath = path.join(srcElectronDir, ent.name);
    const dstPath = path.join(dstRuntimeDir, ent.name);
    if (ent.name === 'resources') {
      fs.mkdirSync(dstPath, { recursive: true });
      for (const rEnt of fs.readdirSync(srcPath)) {
        if (rEnt === 'default_app.asar' || rEnt === 'app') continue;
        fs.cpSync(path.join(srcPath, rEnt), path.join(dstPath, rEnt), { recursive: true });
      }
    } else {
      fs.cpSync(srcPath, dstPath, { recursive: true });
    }
  }
  const sandboxPath = path.join(dstRuntimeDir, 'chrome-sandbox');
  if (fs.existsSync(sandboxPath)) {
    fs.chmodSync(sandboxPath, 0o755);
  }
  const electronBin = path.join(dstRuntimeDir, 'electron');
  if (fs.existsSync(electronBin)) {
    fs.chmodSync(electronBin, 0o755);
  }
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

function createZipArchive(cwdDir, itemName, outZipPath) {
  fs.rmSync(outZipPath, { force: true });
  if (process.platform === 'darwin') {
    runChecked('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', itemName, outZipPath], { cwd: cwdDir });
  } else if (process.platform === 'win32') {
    runChecked('tar.exe', ['-a', '-cf', outZipPath, itemName], { cwd: cwdDir });
  } else {
    runChecked('bsdtar', ['--format', 'zip', '-cf', outZipPath, itemName], { cwd: cwdDir });
  }
}

function buildStandaloneLinuxTarball(runtimeSourceDir, arch, releaseTag, outDir, tmpBase) {
  const bundleName = `meridian-workbench-${releaseTag}-linux-${arch}`;
  const stageRoot = path.join(tmpBase, bundleName);
  copyElectronRuntimeFromDir(runtimeSourceDir, stageRoot);
  stageProductionAppPayload(path.join(stageRoot, 'resources/app'));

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

  const outTarGz = path.join(outDir, `${bundleName}.tar.gz`);
  fs.rmSync(outTarGz, { force: true });
  runChecked('tar', ['--owner=0', '--group=0', '-czf', outTarGz, bundleName], { cwd: tmpBase });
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

function buildDebianPackage(populatedLinuxBundleDir, arch, releaseTag, outDir, tmpBase) {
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

  fs.cpSync(populatedLinuxBundleDir, path.join(dataRoot, 'opt/meridian-workbench'), { recursive: true });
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

  const debianBinary = path.join(debWork, 'debian-binary');
  const controlTarGz = path.join(debWork, 'control.tar.gz');
  const dataTarGz = path.join(debWork, 'data.tar.gz');
  fs.writeFileSync(debianBinary, '2.0\n');
  runChecked('tar', ['--owner=0', '--group=0', '-czf', controlTarGz, '.'], { cwd: ctrlRoot });
  runChecked('tar', ['--owner=0', '--group=0', '-czf', dataTarGz, '.'], { cwd: dataRoot });

  const outDeb = path.join(outDir, `meridian-workbench_${cleanTagVer}_${debArch}.deb`);
  fs.rmSync(outDeb, { force: true });
  runChecked('ar', ['rcs', outDeb, debianBinary, controlTarGz, dataTarGz]);
  return outDeb;
}

function buildArchPacmanPackage(releaseTag, outDir, tmpBase) {
  const pkgVer = releaseTag.replace(/^v/, '').replace(/-/g, '_');
  const archName = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const pkgRoot = path.join(tmpBase, 'arch-pkgroot');
  stageArchPkgDir(pkgRoot);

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
    `builddate = ${Math.floor(Date.now() / 1000)}`,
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

  const outPkg = path.join(outDir, `meridian-workbench-${pkgVer}-1-${archName}.pkg.tar.zst`);
  fs.rmSync(outPkg, { force: true });
  const entries = ['.PKGINFO', ...fs.readdirSync(pkgRoot).filter((n) => n !== '.PKGINFO').sort()];
  runChecked('bsdtar', ['--uid', '0', '--gid', '0', '--zstd', '-cf', outPkg, ...entries], { cwd: pkgRoot });
  return outPkg;
}

function packageFromElectronZip(opts, tmpBase) {
  const extractDir = path.join(tmpBase, `electron-${opts.platform}-${opts.arch}`);
  extractZipPreservingLinks(opts.electronZip, extractDir);
  const created = [];

  if (opts.platform === 'linux') {
    const defaultAsar = path.join(extractDir, 'resources/default_app.asar');
    if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });
    const { stageRoot, outTarGz } = buildStandaloneLinuxTarball(
      extractDir,
      opts.arch,
      opts.releaseTag,
      opts.outDir,
      tmpBase
    );
    created.push(outTarGz);
    created.push(buildDebianPackage(stageRoot, opts.arch, opts.releaseTag, opts.outDir, tmpBase));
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
    stageProductionAppPayload(path.join(dstApp, 'Contents/Resources/app'));

    const plistPath = path.join(dstApp, 'Contents/Info.plist');
    if (fs.existsSync(plistPath)) {
      let plist = fs.readFileSync(plistPath, 'utf8');
      plist = plist
        .replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/, '$1Meridian Workbench$2')
        .replace(/(<key>CFBundleName<\/key>\s*<string>)[^<]*(<\/string>)/, '$1Meridian Workbench$2')
        .replace(/(<key>CFBundleIdentifier<\/key>\s*<string>)[^<]*(<\/string>)/, '$1dev.meridian.workbench$2');
      fs.writeFileSync(plistPath, plist);
    }
    if (process.platform === 'darwin') {
      runChecked('codesign', ['--force', '--deep', '--sign', '-', dstApp]);
    }

    const outZip = path.join(opts.outDir, `meridian-workbench-${opts.releaseTag}-darwin-${opts.arch}.zip`);
    createZipArchive(macStage, dstAppName, outZip);
    created.push(outZip);

    if (process.platform === 'darwin') {
      const outDmg = path.join(opts.outDir, `meridian-workbench-${opts.releaseTag}-darwin-${opts.arch}.dmg`);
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
    stageProductionAppPayload(path.join(winStage, 'resources/app'));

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
    createZipArchive(winStageParent, bundleName, outZip);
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
if (opts.stageArchPkgdir) {
  stageArchPkgDir(opts.stageArchPkgdir);
  console.log(`[Meridian Packager] Staged Arch pkgdir at ${opts.stageArchPkgdir}`);
  process.exit(0);
}

fs.mkdirSync(opts.outDir, { recursive: true });
const tmpRoot = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
const tmpBase = fs.mkdtempSync(path.join(tmpRoot, 'meridian-pkg-'));

try {
  const built = [];
  if (opts.electronZip) {
    built.push(...packageFromElectronZip(opts, tmpBase));
    if (opts.withArchPkg) {
      built.push(buildArchPacmanPackage(opts.releaseTag, opts.outDir, tmpBase));
    }
  } else if (opts.target === 'linux-local') {
    if (!fs.existsSync(path.join(opts.electronDir, 'electron'))) {
      throw new Error(`System Electron 40 directory not found at ${opts.electronDir}`);
    }
    built.push(buildArchPacmanPackage(opts.releaseTag, opts.outDir, tmpBase));
    const { stageRoot, outTarGz } = buildStandaloneLinuxTarball(
      opts.electronDir,
      opts.arch,
      opts.releaseTag,
      opts.outDir,
      tmpBase
    );
    built.push(outTarGz);
    built.push(buildDebianPackage(stageRoot, opts.arch, opts.releaseTag, opts.outDir, tmpBase));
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
