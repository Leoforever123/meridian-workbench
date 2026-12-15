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

function hasAncestorNodeModules(dirPath) {
  let cur = path.resolve(dirPath);
  try {
    cur = fs.realpathSync(cur);
  } catch {
    // non-existent leaf; walk resolved path
  }
  for (;;) {
    if (fs.existsSync(path.join(cur, 'node_modules'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function resolveIsolatedStageTmpRoot() {
  for (const cand of [process.env.MERIDIAN_TMP_DIR, process.env.TMPDIR, '/dev/shm', os.tmpdir(), '/tmp']) {
    if (!cand) continue;
    try {
      fs.accessSync(cand, fs.constants.W_OK);
      if (!hasAncestorNodeModules(cand)) return cand;
    } catch {
      // try next
    }
  }
  throw new Error('Unable to locate a writable scratch directory without ancestor node_modules for isolated staging');
}

const ELECTRON40_UNPREFIXED_BUILTINS = new Set(
  '_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap _stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net original-fs original-fs/promises os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib'.split(
    ' '
  )
);
const ELECTRON40_PREFIX_ONLY_BUILTINS = new Set([
  'node:sea',
  'node:sqlite',
  'node:test',
  'node:test/reporters',
]);

function isElectron40RuntimeBuiltin(spec) {
  if (
    spec === 'electron' ||
    spec === 'electron/main' ||
    spec === 'electron/renderer' ||
    spec === 'electron/common'
  ) {
    return true;
  }
  if (spec.startsWith('node:')) {
    return (
      ELECTRON40_PREFIX_ONLY_BUILTINS.has(spec) ||
      ELECTRON40_UNPREFIXED_BUILTINS.has(spec.slice(5))
    );
  }
  return ELECTRON40_UNPREFIXED_BUILTINS.has(spec);
}

function copyTreePortableSync(src, dst, filter = null) {
  const lst = fs.lstatSync(src);
  if (lst.isSymbolicLink()) {
    const rawTarget = fs.readlinkSync(src);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.symlinkSync(rawTarget, dst);
    return;
  }
  fs.cpSync(src, dst, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    ...(filter ? { filter } : {}),
  });
}

function verifyPortableStagedSymlinks(appRootDir) {
  const canonRoot = fs.realpathSync(appRootDir);
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(full);
        if (path.isAbsolute(rawTarget)) {
          throw new Error(`Non-portable absolute symlink in staged payload: ${full} -> ${rawTarget}`);
        }
        let resolved;
        try {
          resolved = fs.realpathSync(full);
        } catch {
          throw new Error(`Dangling symlink in staged payload: ${full} -> ${rawTarget}`);
        }
        if (resolved !== canonRoot && !resolved.startsWith(canonRoot + path.sep)) {
          throw new Error(
            `Escaping symlink in staged payload: ${full} -> ${rawTarget} (${resolved})`
          );
        }
      } else if (lst.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(canonRoot);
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

const verifiedBundleRoots = new Map();
async function verifyBuiltArtifactsComplete(targetDir = rootDir) {
  const normDir = path.resolve(targetDir);
  if (verifiedBundleRoots.has(normDir)) return verifiedBundleRoots.get(normDir);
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
  const imResolve =
    fs.realpathSync(normDir) === fs.realpathSync(rootDir)
      ? (spec) => import.meta.resolve(spec)
      : null;
  const runVerifier = new AsyncFn(
    'fs',
    'path',
    'fileURLToPath',
    'pathToFileURL',
    'rootDir',
    'imResolve',
    `${body}\nreturn { missing: Array.from(new Set(missing)), specs: globalThis.__meridianBackendBareSpecs ?? { esm: [], cjs: [], esmDetails: [] } };`
  );
  const { missing, specs } = await runVerifier(
    fs,
    path,
    url.fileURLToPath,
    url.pathToFileURL,
    normDir,
    imResolve
  );
  if (missing.length > 0) {
    throw new Error(
      `[Meridian] Incomplete production build (${missing.length} missing): ${missing.slice(0, 6).join(', ')}`
    );
  }
  verifiedBundleRoots.set(normDir, specs);
  return specs;
}

function stripUtf8Bom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function readAndValidatePackageJson(pkgJsonPath, label) {
  let raw;
  try {
    const st = fs.statSync(pkgJsonPath);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${pkgJsonPath}`);
    }
    raw = fs.readFileSync(pkgJsonPath, 'utf8');
  } catch (err) {
    throw new Error(`Missing required package.json for ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stripUtf8Bom(raw));
  } catch (err) {
    throw new Error(
      `ERR_INVALID_PACKAGE_CONFIG: Malformed package.json in ${label} (${pkgJsonPath}): ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`ERR_INVALID_PACKAGE_CONFIG: Non-object package.json in ${label} (${pkgJsonPath})`);
  }
  return parsed;
}

async function verifyStagedAppRuntimeDependencies(
  isolatedAppDir,
  isoParent,
  expectedDeps,
  mainRelPath,
  collectedSpecs
) {
  const canonicalAppDir = fs.realpathSync(isolatedAppDir);
  const esmBareSpecs = Array.from(new Set(collectedSpecs?.esm ?? [])).sort();
  const cjsBareSpecs = Array.from(new Set(collectedSpecs?.cjs ?? [])).sort();
  const esmDetails = Array.isArray(collectedSpecs?.esmDetails) ? collectedSpecs.esmDetails : [];

  for (const spec of [...esmBareSpecs, ...cjsBareSpecs]) {
    if (isElectron40RuntimeBuiltin(spec)) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) {
      throw new Error(`ERR_UNKNOWN_BUILTIN_MODULE: Unsupported Electron 40 specifier '${spec}'`);
    }
  }

  const emptyHome = path.join(isoParent, 'empty-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  const guardCjsPath = path.join(isoParent, 'cjs-containment-guard.cjs');
  fs.writeFileSync(
    guardCjsPath,
    `'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const appRoot = ${JSON.stringify(canonicalAppDir)};
const appPrefix = appRoot + path.sep;
const nmRoot = path.join(appRoot, 'node_modules');
Module.globalPaths.length = 0;
const origPaths = Module._nodeModulePaths;
Module._nodeModulePaths = function (from) {
  return origPaths.call(this, from).filter((p) => p === nmRoot || p.startsWith(appPrefix));
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  const resolved = origResolve.call(this, request, parent, isMain, options);
  if (typeof resolved === 'string' && path.isAbsolute(resolved)) {
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch {}
    if (real !== appRoot && !real.startsWith(appPrefix)) {
      const err = new Error("Cannot find module '" + request + "' (escaped staged app root)");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
  }
  return resolved;
};
`
  );

  const probeScript = `
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const e40Unpref = new Set(${JSON.stringify(Array.from(ELECTRON40_UNPREFIXED_BUILTINS))});
const e40PrefOnly = new Set(${JSON.stringify(Array.from(ELECTRON40_PREFIX_ONLY_BUILTINS))});
const isE40 = (s) =>
  s === 'electron' || s === 'electron/main' || s === 'electron/renderer' || s === 'electron/common' ||
  (s.startsWith('node:') ? (e40PrefOnly.has(s) || e40Unpref.has(s.slice(5))) : e40Unpref.has(s));

const appDir = fs.realpathSync(process.cwd());
const appRootHref = pathToFileURL(appDir + path.sep).href;
const nmRootPath = path.join(appDir, 'node_modules') + path.sep;
const nmRootUrl = pathToFileURL(nmRootPath).href;
const { directDeps, esmBareSpecs, cjsBareSpecs, esmDetails, mainRelPath, guardCjsPath } = JSON.parse(process.argv[1]);

const reqFromApp = createRequire(path.join(appDir, 'package.json'));
const resolvedMain = fs.realpathSync(reqFromApp.resolve('./'));
if (!resolvedMain.startsWith(appDir + path.sep) || !fs.statSync(resolvedMain).isFile()) {
  throw new Error(\`Invalid staged package main entry: \${mainRelPath}\`);
}
const resolvedMainEsm = fs.realpathSync(fileURLToPath(import.meta.resolve('./' + mainRelPath.replace(/^\\/+/, ''))));
if (!resolvedMainEsm.startsWith(appDir + path.sep) || !fs.statSync(resolvedMainEsm).isFile()) {
  throw new Error(\`Missing staged ESM main entry: \${mainRelPath}\`);
}

const esmSet = new Set(esmBareSpecs);
for (const dep of directDeps) {
  if (dep.startsWith('@types/') || dep.startsWith('@fontsource')) continue;
  const dp = JSON.parse(fs.readFileSync(path.join(appDir, 'node_modules', dep, 'package.json'), 'utf8'));
  const hasDotExport =
    typeof dp.exports === 'string' ||
    (dp.exports && typeof dp.exports === 'object' && ('.' in dp.exports || 'import' in dp.exports || 'default' in dp.exports || 'node' in dp.exports));
  if (hasDotExport || (typeof dp.main === 'string' && /\\.(?:[mc]?js)$/i.test(dp.main)) || fs.existsSync(path.join(appDir, 'node_modules', dep, 'index.js'))) {
    esmSet.add(dep);
  }
}

for (const spec of esmSet) {
  if (isE40(spec)) continue;
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) {
    throw new Error(\`ERR_UNKNOWN_BUILTIN_MODULE: Invalid Electron 40 builtin specifier '\${spec}'\`);
  }
  let resolvedHref;
  try {
    resolvedHref = import.meta.resolve(spec);
  } catch (err) {
    throw new Error(\`Staged ESM dependency resolution failed for '\${spec}': \${err.message}\`);
  }
  if (!resolvedHref.startsWith(nmRootUrl) || !resolvedHref.startsWith(appRootHref)) {
    throw new Error(\`Staged dependency '\${spec}' escaped staged node_modules: \${resolvedHref}\`);
  }
  const resolvedPath = fs.realpathSync(fileURLToPath(resolvedHref));
  if (!resolvedPath.startsWith(nmRootPath) || !fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(\`ERR_MODULE_NOT_FOUND: Missing entry file for '\${spec}' at \${resolvedPath}\`);
  }
}

const linkByHref = new Map();
for (const detail of esmDetails ?? []) {
  if (!detail?.spec || isE40(detail.spec)) continue;
  const rHref = import.meta.resolve(detail.spec);
  if (!rHref.startsWith(nmRootUrl) || !rHref.startsWith(appRootHref)) {
    throw new Error(\`Staged ESM dependency '\${detail.spec}' escaped staged node_modules: \${rHref}\`);
  }
  const rPath = fs.realpathSync(fileURLToPath(rHref));
  if (!rPath.startsWith(nmRootPath) || !fs.statSync(rPath).isFile()) {
    throw new Error(\`Missing staged ESM target for '\${detail.spec}': \${rPath}\`);
  }
  if (/\\.json$/i.test(rPath)) {
    if (detail.importType !== 'json' && detail.importType !== 'dynamic') {
      throw new TypeError(\`ERR_IMPORT_ATTRIBUTE_MISSING: Module '\${detail.spec}' needs import attribute type: "json"\`);
    }
    JSON.parse(fs.readFileSync(rPath, 'utf8'));
    for (const imp of detail.importedNames ?? []) {
      if (imp !== 'default') {
        throw new SyntaxError(\`JSON module '\${detail.spec}' does not provide export '\${imp}'\`);
      }
    }
  } else {
    if (detail.importType === 'json') {
      throw new TypeError(\`ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE: Module '\${detail.spec}' is not JSON\`);
    }
    for (const n of detail.importedNames ?? []) {
      let s = linkByHref.get(rHref);
      if (!s) { s = new Set(); linkByHref.set(rHref, s); }
      s.add(n);
    }
  }
}
if (linkByHref.size > 0) {
  let idx = 0;
  const lines = [];
  for (const [href, names] of linkByHref) {
    const bindings = Array.from(names).map((n) => \`\${JSON.stringify(n)} as _i\${idx++}\`).join(', ');
    lines.push(\`import { \${bindings} } from \${JSON.stringify(href)};\`);
  }
  await import(\`data:text/javascript,\${encodeURIComponent(lines.join('\\n'))}\`);
}

for (const spec of cjsBareSpecs) {
  if (isE40(spec)) continue;
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) {
    throw new Error(\`ERR_UNKNOWN_BUILTIN_MODULE: Invalid Electron 40 CJS specifier '\${spec}'\`);
  }
  let resolvedCjs;
  try {
    resolvedCjs = fs.realpathSync(reqFromApp.resolve(spec));
  } catch (err) {
    throw new Error(\`Staged CJS dependency resolution failed for '\${spec}': \${err.message}\`);
  }
  if (!resolvedCjs.startsWith(nmRootPath) || !fs.existsSync(resolvedCjs) || !fs.statSync(resolvedCjs).isFile()) {
    throw new Error(\`Staged CJS dependency '\${spec}' escaped staged node_modules: \${resolvedCjs}\`);
  }
}

await import(pathToFileURL(path.join(appDir, 'src/dsh-plugin/zero-tool-guard.mjs')).href);

await new Promise((resolve, reject) => {
  const w = new Worker(path.join(appDir, 'dist-electron/core/ledger-worker.js'), {
    execArgv: ['--require', guardCjsPath],
    workerData: { dataDir: process.env.TMPDIR || '/tmp', dbFilename: ':memory:' },
  });
  let settled = false;
  w.on('message', (m) => {
    settled = true;
    w.terminate().then(() => (m && m.ok ? resolve() : reject(new Error('Ledger worker smoke failed'))), reject);
  });
  w.on('error', (err) => {
    settled = true;
    reject(err);
  });
  w.on('exit', (code) => {
    if (!settled && code !== 0) reject(new Error(\`Ledger worker exited early with code \${code}\`));
  });
  w.postMessage({ id: 1, method: 'shutdown', params: {} });
});
process.exit(0);
`;
  let probeRuntime = process.execPath;
  if (process.platform === 'linux' && process.arch === 'x64' && fs.existsSync('/usr/lib/electron40/electron')) {
    try {
      fs.accessSync('/usr/lib/electron40/electron', fs.constants.X_OK);
      probeRuntime = '/usr/lib/electron40/electron';
    } catch {
      // fall back to process.execPath
    }
  }
  runChecked(
    probeRuntime,
    [
      '--require',
      guardCjsPath,
      '--input-type=module',
      '-e',
      probeScript,
      JSON.stringify({
        directDeps: expectedDeps,
        esmBareSpecs,
        cjsBareSpecs,
        esmDetails,
        mainRelPath,
        guardCjsPath,
      }),
    ],
    {
      cwd: canonicalAppDir,
      env: {
        ...process.env,
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        ELECTRON_RUN_AS_NODE: '1',
        NODE_PATH: '',
        NODE_OPTIONS: '',
      },
    }
  );
}

async function stageProductionAppPayload(destAppDir) {
  const livePkgJson = readAndValidatePackageJson(path.join(rootDir, 'package.json'), 'root package.json');
  const liveLockJson = readAndValidatePackageJson(path.join(rootDir, 'package-lock.json'), 'root package-lock.json');
  if (typeof livePkgJson.main !== 'string' || !livePkgJson.main.trim()) {
    throw new Error('Invalid root package.json: missing non-empty "main" entry');
  }
  const mainAbs = path.resolve(rootDir, livePkgJson.main);
  if (
    !mainAbs.startsWith(rootDir + path.sep) ||
    !fs.existsSync(mainAbs) ||
    !fs.statSync(mainAbs).isFile()
  ) {
    throw new Error(`Missing root package.json "main" build artifact: ${livePkgJson.main}`);
  }
  await verifyBuiltArtifactsComplete(rootDir);

  // Stage and verify inside a clean scratch directory with ZERO ancestor node_modules
  // (preventing both ESM and CommonJS resolution from leaking into <repo>/node_modules,
  // and preserving compatibility when destAppDir traverses symlinks).
  const isoParent = fs.mkdtempSync(path.join(resolveIsolatedStageTmpRoot(), 'meridian-iso-stage-'));
  const isoAppDir = path.join(isoParent, 'app');
  try {
    fs.mkdirSync(isoAppDir, { recursive: true });

    copyTreePortableSync(path.join(rootDir, 'dist'), path.join(isoAppDir, 'dist'));
    copyTreePortableSync(path.join(rootDir, 'dist-electron'), path.join(isoAppDir, 'dist-electron'));

    const guardDstDir = path.join(isoAppDir, 'src/dsh-plugin');
    fs.mkdirSync(guardDstDir, { recursive: true });
    fs.copyFileSync(
      path.join(rootDir, 'src/dsh-plugin/zero-tool-guard.mjs'),
      path.join(guardDstDir, 'zero-tool-guard.mjs')
    );

    const prodManifest = {
      name: livePkgJson.name,
      productName: 'Meridian Workbench',
      version: livePkgJson.version,
      private: true,
      description: livePkgJson.description,
      type: livePkgJson.type,
      main: livePkgJson.main,
      dependencies: livePkgJson.dependencies,
    };
    fs.writeFileSync(
      path.join(isoAppDir, 'package.json'),
      `${JSON.stringify(prodManifest, null, 2)}\n`
    );

    const lockPackages = liveLockJson.packages ?? {};
    const directDepNames = Object.keys(livePkgJson.dependencies ?? {}).sort();
    for (const depName of directDepNames) {
      const lockEntry = lockPackages[`node_modules/${depName}`];
      if (!lockEntry || lockEntry.dev === true) {
        throw new Error(
          `Inconsistent package-lock.json: missing production lock entry for 'node_modules/${depName}'`
        );
      }
      readAndValidatePackageJson(
        path.join(rootDir, 'node_modules', depName, 'package.json'),
        `node_modules/${depName}`
      );
    }

    const stagedModManifests = new Map();
    for (const lockKey of Object.keys(lockPackages).sort()) {
      const meta = lockPackages[lockKey];
      if (!lockKey.startsWith('node_modules/') || meta?.dev === true) continue;
      const srcModDir = path.join(rootDir, lockKey);
      const srcModPkg = path.join(srcModDir, 'package.json');
      if (!fs.existsSync(srcModDir) || !fs.existsSync(srcModPkg)) {
        if (meta?.optional === true && !fs.existsSync(srcModDir)) continue;
        throw new Error(`Missing required production package in node_modules: ${lockKey}`);
      }
      const modPkg = readAndValidatePackageJson(srcModPkg, lockKey);
      if (typeof modPkg.main === 'string' && modPkg.main.trim()) {
        const mainBase = path.resolve(srcModDir, modPkg.main);
        const mainCandidates = [
          mainBase,
          `${mainBase}.js`,
          `${mainBase}.cjs`,
          `${mainBase}.mjs`,
          `${mainBase}.json`,
          path.join(mainBase, 'index.js'),
          path.join(mainBase, 'index.cjs'),
          path.join(mainBase, 'index.json'),
        ];
        if (!mainCandidates.some((c) => fs.existsSync(c) && fs.statSync(c).isFile())) {
          throw new Error(`ERR_MODULE_NOT_FOUND: Missing package main '${modPkg.main}' in ${lockKey}`);
        }
      }
      const dstModDir = path.join(isoAppDir, lockKey);
      fs.mkdirSync(path.dirname(dstModDir), { recursive: true });
      copyTreePortableSync(
        srcModDir,
        dstModDir,
        (srcPath) => path.basename(srcPath) !== 'node_modules'
      );
      stagedModManifests.set(lockKey, { dstModDir, modPkg });
    }

    for (const [lockKey, { dstModDir, modPkg }] of stagedModManifests.entries()) {
      const optDeps = modPkg.optionalDependencies ?? {};
      for (const transDep of Object.keys(modPkg.dependencies ?? {})) {
        if (Object.prototype.hasOwnProperty.call(optDeps, transDep)) continue;
        let foundInStaged = false;
        let curDir = dstModDir;
        while (curDir === isoAppDir || curDir.startsWith(isoAppDir + path.sep)) {
          const candPkg = path.join(curDir, 'node_modules', transDep, 'package.json');
          if (fs.existsSync(candPkg) && fs.statSync(candPkg).isFile()) {
            foundInStaged = true;
            break;
          }
          if (curDir === isoAppDir) break;
          curDir = path.dirname(curDir);
        }
        if (!foundInStaged) {
          throw new Error(
            `Inconsistent package-lock.json / incomplete staging: missing transitive dependency '${transDep}' required by '${lockKey}'`
          );
        }
      }
    }

    verifyPortableStagedSymlinks(isoAppDir);
    const stagedSpecs = await verifyBuiltArtifactsComplete(isoAppDir);
    await verifyStagedAppRuntimeDependencies(
      isoAppDir,
      isoParent,
      directDepNames,
      livePkgJson.main,
      stagedSpecs
    );

    fs.mkdirSync(destAppDir, { recursive: true });
    for (const entryName of fs.readdirSync(isoAppDir).sort()) {
      copyTreePortableSync(path.join(isoAppDir, entryName), path.join(destAppDir, entryName));
    }
  } finally {
    fs.rmSync(isoParent, { recursive: true, force: true });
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
        copyTreePortableSync(path.join(srcPath, rEnt), path.join(dstPath, rEnt));
      }
    } else {
      copyTreePortableSync(srcPath, dstPath);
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
  const debArch = normalizeArchName(arch) === 'arm64' ? 'arm64' : 'amd64';
  const cleanTagVer = releaseTag.replace(/^v/, '').replace(/-/g, '~');
  const debWork = path.join(tmpBase, `deb-${debArch}`);
  const dataRoot = path.join(debWork, 'data');
  const ctrlRoot = path.join(debWork, 'control');
  fs.mkdirSync(path.join(dataRoot, 'opt/meridian-workbench'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'usr/bin'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'usr/share/applications'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'usr/share/icons/hicolor/scalable/apps'), { recursive: true });
  fs.mkdirSync(ctrlRoot, { recursive: true });

  copyTreePortableSync(populatedLinuxBundleDir, path.join(dataRoot, 'opt/meridian-workbench'));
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

function toArchPkgVer(releaseTag) {
  // Arch Wiki PKGBUILD#pkgver: pre-release alpha/beta/rc suffixes attach without '_'
  // so pacman `vercmp '0.1.0-1' '0.1.0alpha.0-1'` > 0 allows normal stable upgrades.
  return releaseTag
    .replace(/^v/, '')
    .replace(/-(?=(?:alpha|beta|rc|pre|dev)\b)/gi, '')
    .replace(/-/g, '_');
}

async function buildArchPacmanPackage(arch, releaseTag, outDir, tmpBase, epochSec) {
  const pkgVer = toArchPkgVer(releaseTag);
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

function normalizeArchName(rawArch) {
  if (rawArch === 'arm64' || rawArch === 'aarch64') return 'arm64';
  if (rawArch === 'x64' || rawArch === 'x86_64' || rawArch === 'amd64') return 'x64';
  return rawArch;
}

function detectBinaryArch(binPath, platform) {
  const fd = fs.openSync(binPath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const readLen = Math.min(st.size, 64);
    const head = Buffer.alloc(64);
    if (readLen > 0) fs.readSync(fd, head, 0, readLen, 0);

    const hasElfPrefix =
      (readLen >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) ||
      (readLen >= 1 && readLen < 4 && head[0] === 0x7f);
    const hasMzMagic = readLen >= 2 && head[0] === 0x4d && head[1] === 0x5a;
    const magicLE = readLen >= 4 ? head.readUInt32LE(0) : 0;
    const magicBE = readLen >= 4 ? head.readUInt32BE(0) : 0;
    const hasMachOMagic =
      readLen >= 4 &&
      (magicLE === 0xfeedfacf ||
        magicLE === 0xfeedface ||
        magicBE === 0xfeedfacf ||
        magicBE === 0xfeedface ||
        magicBE === 0xcafebabe);

    if (hasElfPrefix) {
      if (platform !== 'linux') {
        throw new Error(`Invalid Electron ${platform} executable '${binPath}': unexpected ELF binary`);
      }
      if (st.size < 64 || head[1] !== 0x45 || head[2] !== 0x4c || head[3] !== 0x46) {
        throw new Error(`Corrupt or truncated ELF executable header in '${binPath}' (${st.size} bytes)`);
      }
      if (head[4] !== 2 || head[5] !== 1 || head[6] !== 1) {
        throw new Error(
          `Unsupported or non-64-bit-LE ELF class/endianness/version (${head[4]}/${head[5]}/${head[6]}) in '${binPath}'`
        );
      }
      const eType = head.readUInt16LE(16);
      const eMachine = head.readUInt16LE(18);
      const eVersion = head.readUInt32LE(20);
      const eEntry = head.readBigUInt64LE(24);
      const ePhoff = head.readBigUInt64LE(32);
      const eEhsize = head.readUInt16LE(52);
      const ePhentsize = head.readUInt16LE(54);
      const ePhnum = head.readUInt16LE(56);
      const eShentsize = head.readUInt16LE(58);
      const eShnum = head.readUInt16LE(60);
      const eShoff = head.readBigUInt64LE(40);
      if (
        (eType !== 2 && eType !== 3) ||
        eVersion !== 1 ||
        eEntry <= 0n ||
        eEhsize !== 64 ||
        ePhentsize !== 56 ||
        ePhnum < 1 ||
        ePhnum > 256 ||
        ePhoff < 64n ||
        ePhoff + BigInt(ePhnum) * BigInt(ePhentsize) > BigInt(st.size) ||
        (eShnum > 0 &&
          (eShentsize !== 64 ||
            eShoff < 64n ||
            eShoff + BigInt(eShnum) * BigInt(eShentsize) > BigInt(st.size)))
      ) {
        throw new Error(
          `Non-executable or truncated ELF64 header/table bounds (type=${eType}, phnum=${ePhnum}, size=${st.size}) in '${binPath}'`
        );
      }
      const phTableBytes = ePhnum * ePhentsize;
      const phBuf = Buffer.alloc(phTableBytes);
      fs.readSync(fd, phBuf, 0, phTableBytes, Number(ePhoff));
      let hasLoadSegment = false;
      for (let i = 0; i < ePhnum; i += 1) {
        const pBase = i * ePhentsize;
        const pType = phBuf.readUInt32LE(pBase);
        const pOffset = phBuf.readBigUInt64LE(pBase + 8);
        const pFilesz = phBuf.readBigUInt64LE(pBase + 32);
        if (pFilesz > 0n && pOffset + pFilesz > BigInt(st.size)) {
          throw new Error(`Truncated ELF64 program segment ${i} in '${binPath}'`);
        }
        if (pType === 1) hasLoadSegment = true;
      }
      if (!hasLoadSegment) {
        throw new Error(`ELF64 executable '${binPath}' lacks a PT_LOAD program segment`);
      }
      if (eMachine === 62) return { format: 'elf', arch: 'x64' };
      if (eMachine === 183) return { format: 'elf', arch: 'arm64' };
      throw new Error(`Unsupported ELF machine type (${eMachine}) in '${binPath}'`);
    }

    if (hasMzMagic) {
      if (platform !== 'win32') {
        throw new Error(`Invalid Electron ${platform} executable '${binPath}': unexpected Windows PE binary`);
      }
      if (st.size < 256) {
        throw new Error(`Corrupt or truncated Windows PE executable in '${binPath}' (${st.size} bytes)`);
      }
      const peOff = head.readUInt32LE(0x3c);
      if (peOff < 0x40 || peOff + 26 > st.size) {
        throw new Error(`Corrupt or truncated Windows PE COFF header at offset ${peOff} in '${binPath}'`);
      }
      const peBuf = Buffer.alloc(26);
      fs.readSync(fd, peBuf, 0, 26, peOff);
      if (peBuf[0] !== 0x50 || peBuf[1] !== 0x45 || peBuf[2] !== 0 || peBuf[3] !== 0) {
        throw new Error(`Missing PE\\0\\0 signature in Windows executable '${binPath}'`);
      }
      const machine = peBuf.readUInt16LE(4);
      const numSections = peBuf.readUInt16LE(6);
      const sizeOfOpt = peBuf.readUInt16LE(20);
      const characteristics = peBuf.readUInt16LE(22);
      const optMagic = peBuf.readUInt16LE(24);
      if (
        numSections < 1 ||
        numSections > 96 ||
        sizeOfOpt < 112 ||
        peOff + 24 + sizeOfOpt + numSections * 40 > st.size ||
        (characteristics & 0x0002) === 0 ||
        (characteristics & 0x2000) !== 0 ||
        optMagic !== 0x020b
      ) {
        throw new Error(
          `Non-executable or truncated PE32+ image/section table (sections=${numSections}, optSize=${sizeOfOpt}, size=${st.size}, chars=0x${characteristics.toString(16)}, magic=0x${optMagic.toString(16)}) in '${binPath}'`
        );
      }
      if (machine === 0x8664) return { format: 'pe', arch: 'x64' };
      if (machine === 0xaa64) return { format: 'pe', arch: 'arm64' };
      throw new Error(`Unsupported Windows PE machine (0x${machine.toString(16)}) in '${binPath}'`);
    }

    if (hasMachOMagic) {
      if (platform !== 'darwin') {
        throw new Error(`Invalid Electron ${platform} executable '${binPath}': unexpected Mach-O binary`);
      }
      if (st.size < 32) {
        throw new Error(`Corrupt or truncated Mach-O executable in '${binPath}' (${st.size} bytes)`);
      }
      const validateMachOSlice64 = (hdrBuf, sliceOffset, sliceBytes, label) => {
        if (hdrBuf.readUInt32LE(0) !== 0xfeedfacf) {
          throw new Error(`Invalid Mach-O 64-bit magic in ${label} of '${binPath}'`);
        }
        const cpu = hdrBuf.readUInt32LE(4);
        const filetype = hdrBuf.readUInt32LE(12);
        const ncmds = hdrBuf.readUInt32LE(16);
        const sizeofcmds = hdrBuf.readUInt32LE(20);
        if (
          filetype !== 2 ||
          ncmds < 1 ||
          ncmds > 4096 ||
          sizeofcmds < ncmds * 8 ||
          32 + sizeofcmds > sliceBytes
        ) {
          throw new Error(
            `Non-executable or malformed Mach-O header in ${label} (filetype=${filetype}, ncmds=${ncmds}, sizeofcmds=${sizeofcmds}, sliceBytes=${sliceBytes}) of '${binPath}'`
          );
        }
        const cmdBuf = Buffer.alloc(sizeofcmds);
        fs.readSync(fd, cmdBuf, 0, sizeofcmds, sliceOffset + 32);
        let cmdCursor = 0;
        for (let c = 0; c < ncmds; c += 1) {
          if (cmdCursor + 8 > sizeofcmds) {
            throw new Error(`Truncated Mach-O load command ${c} in ${label} of '${binPath}'`);
          }
          const cmd = cmdBuf.readUInt32LE(cmdCursor);
          const cmdSize = cmdBuf.readUInt32LE(cmdCursor + 4);
          if (cmd === 0 || cmdSize < 8 || cmdSize % 8 !== 0 || cmdCursor + cmdSize > sizeofcmds) {
            throw new Error(
              `Invalid Mach-O load command ${c} (cmd=0x${cmd.toString(16)}, cmdsize=${cmdSize}) in ${label} of '${binPath}'`
            );
          }
          cmdCursor += cmdSize;
        }
        if (cmdCursor !== sizeofcmds) {
          throw new Error(
            `Mach-O load command size mismatch (${cmdCursor} !== ${sizeofcmds}) in ${label} of '${binPath}'`
          );
        }
        if (cpu === 0x01000007) return 'x64';
        if (cpu === 0x0100000c) return 'arm64';
        throw new Error(`Unsupported Mach-O CPU type (0x${cpu.toString(16)}) in ${label} of '${binPath}'`);
      };
      if (magicLE === 0xfeedfacf) {
        const arch = validateMachOSlice64(head, 0, st.size, 'thin binary');
        return { format: 'macho', arch };
      }
      if (magicBE === 0xcafebabe) {
        const nfat = head.readUInt32BE(4);
        if (nfat < 1 || nfat > 16 || st.size < 8 + nfat * 20) {
          throw new Error(`Corrupt or empty Universal Mach-O fat_header (nfat_arch=${nfat}) in '${binPath}'`);
        }
        const fatTable = Buffer.alloc(nfat * 20);
        fs.readSync(fd, fatTable, 0, fatTable.length, 8);
        const sliceArchs = new Set();
        for (let i = 0; i < nfat; i += 1) {
          const base = i * 20;
          const cpu = fatTable.readUInt32BE(base);
          const off = fatTable.readUInt32BE(base + 8);
          const sz = fatTable.readUInt32BE(base + 12);
          if (sz < 32 || off < 8 + nfat * 20 || off + sz > st.size) {
            throw new Error(`Corrupt Universal Mach-O slice ${i} bounds in '${binPath}'`);
          }
          if (cpu === 0x01000007 || cpu === 0x0100000c) {
            const sliceHead = Buffer.alloc(32);
            fs.readSync(fd, sliceHead, 0, 32, off);
            if (sliceHead.readUInt32LE(4) !== cpu) {
              throw new Error(`Mismatched Universal Mach-O slice ${i} CPU type at offset ${off} in '${binPath}'`);
            }
            sliceArchs.add(validateMachOSlice64(sliceHead, off, sz, `fat slice ${i}`));
          }
        }
        if (sliceArchs.size === 0) {
          throw new Error(`Universal Mach-O binary '${binPath}' contains no supported x64/arm64 slices`);
        }
        return { format: 'macho', arch: 'universal', sliceArchs };
      }
      throw new Error(`Unsupported 32-bit or big-endian Mach-O header in '${binPath}'`);
    }

    throw new Error(
      `Invalid or unrecognized ${platform} executable header in '${binPath}' (${st.size} bytes)`
    );
  } finally {
    fs.closeSync(fd);
  }
}

function verifyElectronRuntimeLayout(runtimeDir, platform, targetArch) {
  const wantArch = normalizeArchName(targetArch);
  const mainExeRel =
    platform === 'win32'
      ? 'electron.exe'
      : platform === 'darwin'
        ? 'Electron.app/Contents/MacOS/Electron'
        : 'electron';
  const mustExistFiles =
    platform === 'darwin'
      ? [mainExeRel, 'Electron.app/Contents/Info.plist']
      : [mainExeRel];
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

  const mainExeFull = path.join(runtimeDir, mainExeRel);
  const binInfo = detectBinaryArch(mainExeFull, platform);
  if (
    (binInfo.arch === 'universal' && !binInfo.sliceArchs?.has(wantArch)) ||
    (binInfo.arch !== 'universal' && binInfo.arch !== wantArch)
  ) {
    throw new Error(
      `Electron runtime architecture mismatch in ${runtimeDir}: binary is '${binInfo.arch}' (${binInfo.format}) but requested --arch is '${targetArch}'`
    );
  }
    const companionFiles =
      platform === 'linux'
        ? [
            'libffmpeg.so',
            'libEGL.so',
            'libGLESv2.so',
            'resources.pak',
            'chrome_100_percent.pak',
            'v8_context_snapshot.bin',
          ]
        : platform === 'win32'
          ? ['ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll', 'resources.pak', 'icudtl.dat']
          : [];
    for (const comp of companionFiles) {
      const compPath = path.join(runtimeDir, comp);
      let compOk = false;
      try {
        const st = fs.statSync(compPath);
        compOk = st.isFile() && st.size > 0;
      } catch {
        compOk = false;
      }
      if (!compOk) {
        throw new Error(
          `Incomplete Electron ${platform} runtime in ${runtimeDir}: missing required runtime library/asset '${comp}'`
        );
      }
    }
    if (platform === 'darwin') {
      const fwPath = path.join(
        runtimeDir,
        'Electron.app/Contents/Frameworks/Electron Framework.framework'
      );
      if (!fs.existsSync(fwPath)) {
        throw new Error(
          `Incomplete Electron darwin runtime in ${runtimeDir}: missing 'Electron Framework.framework'`
        );
      }
    }
    if (
      platform === 'linux' &&
      process.platform === 'linux' &&
      binInfo.arch === normalizeArchName(process.arch)
    ) {
      try {
        fs.accessSync(mainExeFull, fs.constants.X_OK);
      } catch {
        fs.chmodSync(mainExeFull, 0o755);
      }
      runChecked(mainExeFull, ['--version'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    }
}

async function packageFromElectronZip(opts, tmpBase, epochSec) {
  const extractDir = path.join(tmpBase, `electron-${opts.platform}-${opts.arch}`);
  extractZipPreservingLinks(opts.electronZip, extractDir);
  verifyElectronRuntimeLayout(extractDir, opts.platform, opts.arch);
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
      copyTreePortableSync(srcApp, dstApp);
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
    copyTreePortableSync(extractDir, winStage);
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
    verifyElectronRuntimeLayout(opts.electronDir, 'linux', opts.arch);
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
