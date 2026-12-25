#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import zlib from 'node:zlib';
import { POST_ELECTRON40_BUILTIN_EXPORTS, verifyProductionBundles } from './verify-production-bundles.mjs';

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
    releaseTag: process.env.MERIDIAN_RELEASE_TAG || `v${pkgJson.version}`,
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
  --release-tag <tag>                   Release version tag (default: v${pkgJson.version})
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
  const inFd = options.stdinFile ? fs.openSync(options.stdinFile, 'r') : null;
  const spawnOpts = { ...options };
  delete spawnOpts.stdinFile;
  let res;
  try {
    res = spawnSync(cmd, args, {
      ...spawnOpts,
      stdio: [inFd ?? 'ignore', outFd, errFd],
    });
  } finally {
    if (inFd !== null) fs.closeSync(inFd);
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.existsSync(outLog) ? fs.readFileSync(outLog, 'utf8') : '';
  const stderr = fs.existsSync(errLog) ? fs.readFileSync(errLog, 'utf8') : '';
  fs.rmSync(scratchDir, { recursive: true, force: true });
  if (res.error) throw res.error;
  if (res.signal) {
    throw new Error(`${cmd} ${args.join(' ')} terminated by signal ${res.signal}:\n${stderr || stdout}`);
  }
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
async function verifyBuiltArtifactsComplete(targetDir, { platform, arch }) {
  const normDir = path.resolve(targetDir);
  const key = JSON.stringify([normDir, platform, arch]);
  if (verifiedBundleRoots.has(key)) return verifiedBundleRoots.get(key);
  const esmResolve =
    fs.realpathSync(normDir) === fs.realpathSync(rootDir)
      ? (spec) => import.meta.resolve(spec)
      : null;
  const { missing, specs } = await verifyProductionBundles(normDir, { esmResolve, platform, arch });
  if (missing.length > 0) {
    throw new Error(
      `[Meridian] Incomplete production build (${missing.length} missing): ${missing.slice(0, 6).join(', ')}`
    );
  }
  verifiedBundleRoots.set(key, specs);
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

const probedElectronBins = new Map();
function resolveHostElectronProbeBin(preferredElectronBin = null) {
  const candidates = [
    preferredElectronBin,
    process.env.MERIDIAN_ELECTRON_BIN || null,
    process.platform === 'linux' && process.arch === 'x64' ? '/usr/lib/electron40/electron' : null,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    if (probedElectronBins.has(cand)) {
      if (probedElectronBins.get(cand)) return cand;
      continue;
    }
    let ok = false;
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        fs.accessSync(cand, fs.constants.X_OK);
        const res = spawnSync(cand, ['-e', 'process.exit(0)'], {
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            NODE_OPTIONS: '',
          },
          timeout: 8000,
        });
        ok = res.status === 0;
      }
    } catch {
      ok = false;
    }
    probedElectronBins.set(cand, ok);
    if (ok) return cand;
  }
  return process.execPath;
}

async function verifyStagedAppRuntimeDependencies(
  isolatedAppDir,
  isoParent,
  expectedDeps,
  mainRelPath,
  collectedSpecs,
  preferredElectronBin = null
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
  const postE40ExcludedObj = Object.fromEntries(
    Object.entries(POST_ELECTRON40_BUILTIN_EXPORTS).map(([k, v]) => [k, Array.from(v)])
  );
  const guardCjsPath = path.join(isoParent, 'cjs-containment-guard.cjs');
  const probeScriptPath = path.join(isoParent, 'meridian-stage-probe.mjs');
  const probeConfigPath = path.join(isoParent, 'meridian-stage-probe.json');
  const probeDoneFile = path.join(isoParent, 'meridian-stage-probe.done');
  const probeDoneToken = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(
    guardCjsPath,
    `'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const appRoot = ${JSON.stringify(canonicalAppDir)};
const appPrefix = appRoot + path.sep;
const nmRoot = path.join(appRoot, 'node_modules');
const e40Unpref = new Set(${JSON.stringify(Array.from(ELECTRON40_UNPREFIXED_BUILTINS))});
const e40PrefOnly = new Set(${JSON.stringify(Array.from(ELECTRON40_PREFIX_ONLY_BUILTINS))});
const isE40 = (s) =>
  s === 'electron' || s === 'electron/main' || s === 'electron/renderer' || s === 'electron/common' ||
  (s.startsWith('node:') ? (e40PrefOnly.has(s) || e40Unpref.has(s.slice(5))) : e40Unpref.has(s));
const isOrigFsRequest = (req) =>
  req === 'original-fs' ||
  req === 'node:original-fs' ||
  req === 'original-fs/promises' ||
  req === 'node:original-fs/promises';
const origIsBuiltin = Module.isBuiltin.bind(Module);
globalThis.__meridianE40SyncCallbacks = globalThis.__meridianE40SyncCallbacks || [];
const postE40Excl = ${JSON.stringify(postE40ExcludedObj)};
if (!process.versions.electron) {
  const origGetBuiltin = typeof process.getBuiltinModule === 'function'
    ? process.getBuiltinModule.bind(process)
    : (id) => require(id);
  for (const [bName, props] of Object.entries(postE40Excl)) {
    try {
      const bMod = origGetBuiltin('node:' + bName);
      if (bMod && (typeof bMod === 'object' || typeof bMod === 'function')) {
        for (const p of props) {
          try { delete bMod[p]; } catch {}
        }
      }
    } catch {}
  }
  const fnWrapMap = new WeakMap();
  const cbWrapMap = new WeakMap();
  const protoRemap = new WeakMap();
  const fnInternalKeys = new Set(['length', 'name', 'prototype', 'arguments', 'caller']);
  const remapFsResult = (val) => {
    if (!val || (typeof val !== 'object' && typeof val !== 'function')) return val;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) remapFsResult(val[i]);
      return val;
    }
    if (typeof val.then === 'function') {
      return val.then((resolved) => remapFsResult(resolved));
    }
    try {
      const curProto = Object.getPrototypeOf(val);
      const mappedProto = curProto ? protoRemap.get(curProto) : null;
      if (mappedProto) {
        Object.setPrototypeOf(val, mappedProto);
      }
    } catch {}
    return val;
  };
  const wrapOrigFn = (origFn, srcReceiver = null, cloneReceiver = null) => {
    const cached = fnWrapMap.get(origFn);
    if (cached) return cached;
    const wrapped = function (...fnArgs) {
      if (new.target) {
        return remapFsResult(
          Reflect.construct(origFn, fnArgs, new.target === wrapped ? wrapped : new.target)
        );
      }
      const adjArgs = fnArgs.slice();
      for (let ai = 0; ai < adjArgs.length; ai += 1) {
        if (typeof adjArgs[ai] === 'function') {
          const userCb = adjArgs[ai];
          let wrappedCb = cbWrapMap.get(userCb);
          if (!wrappedCb) {
            wrappedCb = function (...cbArgs) {
              for (let ci = 0; ci < cbArgs.length; ci += 1) remapFsResult(cbArgs[ci]);
              return Reflect.apply(userCb, this, cbArgs);
            };
            cbWrapMap.set(userCb, wrappedCb);
          }
          adjArgs[ai] = wrappedCb;
        }
      }
      const recv = cloneReceiver && this === cloneReceiver ? srcReceiver : this;
      return remapFsResult(Reflect.apply(origFn, recv, adjArgs));
    };
    fnWrapMap.set(origFn, wrapped);
    try {
      const subDescs = Object.getOwnPropertyDescriptors(origFn);
      for (const sk of Reflect.ownKeys(subDescs)) {
        const sDesc = subDescs[sk];
        if (!sDesc) continue;
        if (sk === 'prototype' && 'value' in sDesc && sDesc.value && typeof sDesc.value === 'object') {
          const origProto = sDesc.value;
          let protoClone = protoRemap.get(origProto);
          if (!protoClone) {
            protoClone = Object.create(
              Object.getPrototypeOf(origProto),
              Object.getOwnPropertyDescriptors(origProto)
            );
            protoRemap.set(origProto, protoClone);
            const rawProtoCtor = origProto.constructor;
            const mappedProtoCtor =
              rawProtoCtor === origFn
                ? wrapped
                : typeof rawProtoCtor === 'function'
                  ? wrapOrigFn(rawProtoCtor)
                  : wrapped;
            try {
              Object.defineProperty(protoClone, 'constructor', {
                value: mappedProtoCtor,
                writable: true,
                enumerable: false,
                configurable: true,
              });
            } catch {}
          }
          try {
            Object.defineProperty(wrapped, 'prototype', { ...sDesc, value: protoClone });
          } catch {}
        } else if (!fnInternalKeys.has(sk) && 'value' in sDesc && typeof sDesc.value === 'function') {
          Object.defineProperty(wrapped, sk, { ...sDesc, value: wrapOrigFn(sDesc.value) });
        } else {
          try {
            Object.defineProperty(wrapped, sk, sDesc);
          } catch {}
        }
      }
    } catch {}
    return wrapped;
  };
  const cloneOriginalFsNamespace = (srcObj, extraProps = null) => {
    const clone = Object.create(Object.getPrototypeOf(srcObj));
    const descs = Object.getOwnPropertyDescriptors(srcObj);
    for (const k of Reflect.ownKeys(descs)) {
      const desc = descs[k];
      if (!desc) continue;
      if ('value' in desc) {
        if (typeof desc.value === 'function' && k !== 'Utf8Stream') {
          Object.defineProperty(clone, k, {
            ...desc,
            value: wrapOrigFn(desc.value, srcObj, clone),
          });
        } else {
          Object.defineProperty(clone, k, desc);
        }
      } else if (typeof desc.get === 'function') {
        let overridden = false;
        let overrideVal;
        Object.defineProperty(clone, k, {
          enumerable: desc.enumerable,
          configurable: desc.configurable,
          get() {
            if (overridden) return overrideVal;
            if (
              (k === 'F_OK' || k === 'R_OK' || k === 'W_OK' || k === 'X_OK') &&
              srcObj.constants &&
              k in srcObj.constants
            ) {
              return srcObj.constants[k];
            }
            const v = desc.get.call(srcObj);
            return typeof v === 'function' && k !== 'Utf8Stream'
              ? wrapOrigFn(v, srcObj, clone)
              : v;
          },
          ...(desc.set
            ? {
                set(nv) {
                  overridden = true;
                  overrideVal = nv;
                },
              }
            : {}),
        });
      } else {
        Object.defineProperty(clone, k, desc);
      }
    }
    if (extraProps) {
      for (const [ek, ev] of Object.entries(extraProps)) {
        Object.defineProperty(clone, ek, {
          value: ev,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    return clone;
  };
  const rawFs = origGetBuiltin('node:fs');
  const rawFsPromises = origGetBuiltin('node:fs/promises');
  const origFsPromisesClone = cloneOriginalFsNamespace(rawFsPromises);
  const origFsClone = cloneOriginalFsNamespace(rawFs, { promises: origFsPromisesClone });
  for (const ctorName of ['Stats', 'Dirent', 'Dir', 'ReadStream', 'WriteStream', 'StatWatcher', 'FSWatcher']) {
    try { void origFsClone[ctorName]; } catch {}
  }
  try {
    const sampleBigSt = rawFs.statSync(appRoot, { bigint: true });
    if (sampleBigSt && typeof sampleBigSt.constructor === 'function') {
      wrapOrigFn(sampleBigSt.constructor);
    }
  } catch {}
  globalThis.__meridianOrigFs = origFsClone;
  globalThis.__meridianOrigFsPromises = origFsPromisesClone;
  Module.isBuiltin = function (id) {
    if (typeof id !== 'string') return false;
    if (isOrigFsRequest(id)) return true;
    if (!isE40(id)) return false;
    return origIsBuiltin(id);
  };
  if (typeof Module.syncBuiltinESMExports === 'function') {
    const origSync = Module.syncBuiltinESMExports.bind(Module);
    Module.syncBuiltinESMExports = function () {
      const res = origSync();
      for (const fn of globalThis.__meridianE40SyncCallbacks || []) {
        try { fn(); } catch {}
      }
      return res;
    };
    try { Module.syncBuiltinESMExports(); } catch {}
  }
  if (typeof process.getBuiltinModule === 'function') {
    process.getBuiltinModule = function (id) {
      if (typeof id !== 'string' || !isE40(id)) return undefined;
      if (id === 'original-fs' || id === 'node:original-fs') return origFsClone;
      if (id === 'original-fs/promises' || id === 'node:original-fs/promises') return origFsPromisesClone;
      return origGetBuiltin(id.startsWith('node:') ? id : 'node:' + id);
    };
  }
  const origGuardLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'original-fs' || request === 'node:original-fs') return origFsClone;
    if (request === 'original-fs/promises' || request === 'node:original-fs/promises') return origFsPromisesClone;
    return origGuardLoad.call(this, request, parent, isMain);
  };
}
Module.globalPaths.length = 0;
const origPaths = Module._nodeModulePaths;
Module._nodeModulePaths = function (from) {
  return origPaths.call(this, from).filter((p) => p === nmRoot || p.startsWith(appPrefix));
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (
    typeof request === 'string' &&
    (/^node:/i.test(request) || (!request.startsWith('.') && !path.isAbsolute(request) && origIsBuiltin(request))) &&
    !isE40(request)
  ) {
    const err = new Error("Cannot find module '" + request + "'");
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  }
  if (!process.versions.electron && typeof request === 'string' && isOrigFsRequest(request)) {
    return request;
  }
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
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const e40Unpref = new Set(${JSON.stringify(Array.from(ELECTRON40_UNPREFIXED_BUILTINS))});
const e40PrefOnly = new Set(${JSON.stringify(Array.from(ELECTRON40_PREFIX_ONLY_BUILTINS))});
const postE40Excluded = Object.fromEntries(
  Object.entries(${JSON.stringify(postE40ExcludedObj)}).map(([k, arr]) => [k, new Set(arr)])
);
const isE40 = (s) =>
  s === 'electron' || s === 'electron/main' || s === 'electron/renderer' || s === 'electron/common' ||
  (s.startsWith('node:') ? (e40PrefOnly.has(s) || e40Unpref.has(s.slice(5))) : e40Unpref.has(s));
const cleanE40Builtin = (s) => {
  const c = s.startsWith('node:') ? s.slice(5) : s;
  if (!process.versions.electron && c === 'original-fs') return 'fs';
  if (!process.versions.electron && c === 'original-fs/promises') return 'fs/promises';
  return c;
};

const appDir = fs.realpathSync(process.cwd());
const appRootHref = pathToFileURL(appDir + path.sep).href;
const nmRootPath = path.join(appDir, 'node_modules') + path.sep;
const nmRootUrl = pathToFileURL(nmRootPath).href;
const __probeWriteFileSync = fs.writeFileSync.bind(fs);
const __probeRmSync = fs.rmSync.bind(fs);
const __probeCfgFile = process.argv[process.argv.length - 1];
const {
  directDeps,
  esmBareSpecs,
  cjsBareSpecs,
  esmDetails,
  mainRelPath,
  guardCjsPath,
  probeDoneFile,
  probeDoneToken,
} = JSON.parse(fs.readFileSync(__probeCfgFile, 'utf8'));
try {
  __probeRmSync(__probeCfgFile, { force: true });
} catch {}

const reqFromApp = createRequire(path.join(appDir, 'package.json'));
const resolvedMain = fs.realpathSync(reqFromApp.resolve('./'));
if (!resolvedMain.startsWith(appDir + path.sep) || !fs.statSync(resolvedMain).isFile()) {
  throw new Error(\`Invalid staged package main entry: \${mainRelPath}\`);
}
const resolvedMainEsm = fs.realpathSync(fileURLToPath(import.meta.resolve(pathToFileURL(resolvedMain).href)));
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
  if (!detail?.spec) continue;
  if (isE40(detail.spec)) {
    if (detail.spec !== 'electron' && !detail.spec.startsWith('electron/')) {
      const mappedClean = cleanE40Builtin(detail.spec);
      const excl = postE40Excluded[mappedClean];
      const bHref = process.versions.electron
        ? (detail.spec.startsWith('node:') ? detail.spec : 'node:' + detail.spec)
        : 'node:' + mappedClean;
      for (const n of detail.importedNames ?? []) {
        if (!process.versions.electron && excl && excl.has(n)) {
          throw new SyntaxError(\`The requested module '\${detail.spec}' does not provide an export named '\${n}' in Electron 40\`);
        }
        let s = linkByHref.get(bHref);
        if (!s) { s = new Set(); linkByHref.set(bHref, s); }
        s.add(n);
      }
    }
    continue;
  }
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
await import(pathToFileURL(path.join(appDir, 'src/dsh-plugin/memory-session-data.mjs')).href);
await import(pathToFileURL(path.join(appDir, 'src/dsh-plugin/allowed-tools.mjs')).href);

await new Promise((resolve, reject) => {
  const w = new Worker(path.join(appDir, 'dist-electron/core/ledger-worker.js'), {
    execArgv: ['--require', guardCjsPath],
    workerData: { dataDir: os.tmpdir(), dbFilename: ':memory:' },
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

// Sandboxed V8/Electron 40 live module-graph link & import verification of staged entrypoints
{
  const eNames = [
    'BaseWindow','BrowserView','BrowserWindow','Menu','MenuItem','MessageChannelMain','Notification',
    'ShareMenu','TouchBar','Tray','View','WebContentsView','app','autoUpdater','clipboard',
    'contentTracing','contextBridge','crashReporter','desktopCapturer','dialog','globalShortcut',
    'inAppPurchase','ipcMain','ipcRenderer','nativeImage','nativeTheme','net','netLog','powerMonitor',
    'powerSaveBlocker','protocol','pushNotifications','safeStorage','screen','session','shell',
    'systemPreferences','utilityProcess','webContents','webFrame','webFrameMain','webUtils'
  ];
  const makeProxy = () =>
    new Proxy(function () { return makeProxy(); }, {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        if (prop === Symbol.toPrimitive) return () => '';
        return makeProxy();
      },
      construct() { return makeProxy(); },
    });
  const appStub = new Proxy(makeProxy(), {
    get(_t, prop) {
      if (prop === 'isPackaged') return true;
      if (prop === 'isReady') return () => false;
      if (prop === 'whenReady') return () => new Promise(() => {});
      if (prop === 'getPath') return () => os.tmpdir();
      if (prop === 'getAppPath') return () => appDir;
      if (prop === 'getVersion') return () => ${JSON.stringify(pkgJson.version)};
      if (prop === 'getName') return () => 'meridian-workbench';
      if (prop === 'then') return undefined;
      return makeProxy();
    },
  });
  const stubObj = Object.fromEntries(eNames.map((n) => [n, n === 'app' ? appStub : makeProxy()]));
  globalThis.__meridianElectronStub = stubObj;
  globalThis.__meridianE40Builtins = Object.create(null);
  globalThis.__meridianE40BuiltinDefaults = Object.create(null);
  const loadedEsmUrls = new Set();
  const settledEsmUrls = new Set();
  const auditProbePrefix = 'meridian-probe-audit:' + probeDoneToken + ':';
  const auditTargetByWrapper = new Map();
  let auditSeq = 0;
  let allEntryTargetsFinished = false;
  const rawProbeIsBuiltin = Module.isBuiltin.bind(Module);
  const electronStubCode =
    eNames.map((n) => \`export const \${n} = globalThis.__meridianElectronStub[\${JSON.stringify(n)}];\`).join('\\n') +
    '\\nexport default globalThis.__meridianElectronStub;\\n';

  if (typeof Module.registerHooks === 'function') {
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (typeof specifier === 'string' && specifier.startsWith(auditProbePrefix)) {
          return { url: specifier, shortCircuit: true };
        }
        if (specifier === 'electron' || specifier === 'electron/main' || specifier === 'electron/renderer' || specifier === 'electron/common') {
          return { url: 'meridian-stub:electron', shortCircuit: true };
        }
        if (/^node:/i.test(specifier) && !isE40(specifier)) {
          const e = new Error(\`ERR_UNKNOWN_BUILTIN_MODULE: Unsupported Electron 40 builtin '\${specifier}'\`);
          e.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
          throw e;
        }
        const isCjsResolve =
          Array.isArray(context?.conditions) &&
          context.conditions.includes('require') &&
          !context.conditions.includes('import');
        if (!process.versions.electron && isE40(specifier)) {
          const mapped = cleanE40Builtin(specifier);
          const rawClean = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
          if (isCjsResolve) {
            if (rawClean === 'original-fs' || rawClean === 'original-fs/promises') {
              return { url: specifier, shortCircuit: true };
            }
          } else if (rawClean === 'original-fs' || rawClean === 'original-fs/promises') {
            return { url: 'node:' + rawClean, shortCircuit: true };
          } else if (postE40Excluded[mapped]) {
            return { url: 'meridian-e40-builtin:' + rawClean, shortCircuit: true };
          }
        }
        const res = nextResolve(specifier, context);
        if (res.url.startsWith('node:') && !isE40(res.url)) {
          const e = new Error(\`ERR_UNKNOWN_BUILTIN_MODULE: Unsupported Electron 40 builtin '\${res.url}'\`);
          e.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
          throw e;
        }
        if (!process.versions.electron && !isCjsResolve && res.url.startsWith('node:')) {
          const rawClean = res.url.slice(5);
          const mapped = cleanE40Builtin(res.url);
          if (rawClean === 'original-fs' || rawClean === 'original-fs/promises') {
            return { url: 'node:' + rawClean, shortCircuit: true };
          }
          if (postE40Excluded[mapped]) {
            return { url: 'meridian-e40-builtin:' + rawClean, shortCircuit: true };
          }
        }
        if (res.url.startsWith('file:')) {
          const rp = fs.realpathSync(fileURLToPath(res.url));
          if (rp !== appDir && !rp.startsWith(appDir + path.sep)) {
            const e = new Error(\`ERR_MODULE_NOT_FOUND: Escaped staged app root '\${specifier}' -> \${rp}\`);
            e.code = 'ERR_MODULE_NOT_FOUND';
            throw e;
          }
        }
        return res;
      },
      load(url, context, nextLoad) {
        if (url.startsWith(auditProbePrefix)) {
          const targetUrl = auditTargetByWrapper.get(url);
          if (!targetUrl) {
            throw new Error(\`Unknown probe audit wrapper URL: \${url}\`);
          }
          return {
            format: 'module',
            source: \`import \${JSON.stringify(targetUrl)};\\nexport default 0;\\n\`,
            shortCircuit: true,
          };
        }
        if (url === 'meridian-stub:electron') {
          return { format: 'module', source: electronStubCode, shortCircuit: true };
        }
        if (
          !process.versions.electron &&
          (url === 'node:original-fs' ||
            url === 'node:original-fs/promises' ||
            url.startsWith('meridian-e40-builtin:'))
        ) {
          const keyClean = url.startsWith('meridian-e40-builtin:')
            ? url.slice('meridian-e40-builtin:'.length)
            : url.slice(5);
          const exclKey = cleanE40Builtin(keyClean);
          const rawMod =
            keyClean === 'original-fs'
              ? globalThis.__meridianOrigFs
              : keyClean === 'original-fs/promises'
                ? globalThis.__meridianOrigFsPromises
                : process.getBuiltinModule('node:' + exclKey);
          const excl = postE40Excluded[exclKey] || new Set();
          globalThis.__meridianE40Builtins[keyClean] = rawMod;
          const fnInternal = typeof rawMod === 'function' ? new Set(['length', 'name', 'prototype', 'arguments', 'caller']) : null;
          const keys = Reflect.ownKeys(rawMod).filter(
            (k) => typeof k === 'string' && k !== 'default' && !excl.has(k) && (!fnInternal || !fnInternal.has(k))
          );
          const bRef = \`globalThis.__meridianE40Builtins[\${JSON.stringify(keyClean)}]\`;
          const decls = keys
            .map((k, i) => \`let _e\${i} = \${bRef}[\${JSON.stringify(k)}];\`)
            .join('\\n');
          const syncUpdates = keys
            .map((k, i) => \`_e\${i} = \${bRef}[\${JSON.stringify(k)}];\`)
            .join(' ');
          const exps = keys.map((k, i) => \`_e\${i} as \${JSON.stringify(k)}\`).join(', ');
          const src = \`\${decls}\\nglobalThis.__meridianE40SyncCallbacks.push(() => { \${syncUpdates} });\\nexport { \${exps} };\\nexport default \${bRef};\\n\`;
          return { format: 'module', source: src, shortCircuit: true };
        }
        const loaded = nextLoad(url, context);
        if (loaded && loaded.format === 'module' && url.startsWith('file:')) {
          loadedEsmUrls.add(url);
        }
        return loaded;
      },
    });
    if (!process.versions.electron) {
      const postHookResolve = Module._resolveFilename;
      Module._resolveFilename = function (request, parent, isMain, options) {
        if (
          typeof request === 'string' &&
          (request === 'original-fs' ||
            request === 'node:original-fs' ||
            request === 'original-fs/promises' ||
            request === 'node:original-fs/promises')
        ) {
          return request;
        }
        return postHookResolve.call(this, request, parent, isMain, options);
      };
    }
  }
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron' || request === 'electron/main' || request === 'electron/renderer' || request === 'electron/common') {
      return stubObj;
    }
    if (!process.versions.electron) {
      if (request === 'original-fs' || request === 'node:original-fs') return globalThis.__meridianOrigFs;
      if (request === 'original-fs/promises' || request === 'node:original-fs/promises') return globalThis.__meridianOrigFsPromises;
    }
    if (
      typeof request === 'string' &&
      (/^node:/i.test(request) || (!request.startsWith('.') && !path.isAbsolute(request))) &&
      !isE40(request) &&
      (request.startsWith('node:') || rawProbeIsBuiltin('node:' + request))
    ) {
      const e = new Error(\`ERR_UNKNOWN_BUILTIN_MODULE: Unsupported Electron 40 builtin '\${request}'\`);
      e.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
      throw e;
    }
    return origLoad.call(this, request, parent, isMain);
  };

  process.env.MERIDIAN_IMPORT_ONLY = '1';
  process.argv = [process.execPath, resolvedMain];

  const __origProcessExit = process.exit.bind(process);
  let explicitProcessExitCalled = false;
  process.exit = function (code) {
    explicitProcessExitCalled = true;
    return __origProcessExit(code);
  };

  process.on('unhandledRejection', (reason) => {
    process.exitCode = 1;
    const e = reason instanceof Error ? reason : new Error(String(reason));
    console.error(e);
    __origProcessExit(1);
  });
  process.on('uncaughtException', (err) => {
    process.exitCode = 1;
    console.error(err);
    __origProcessExit(1);
  });
  let settlementAuditRunning = false;
  process.on('beforeExit', async () => {
    if (settlementAuditRunning) return;
    if (!allEntryTargetsFinished) {
      console.error(new Error('Staged entrypoint probe exited before completing all entryTargets'));
      __origProcessExit(1);
    }
    const candidates = Array.from(loadedEsmUrls).filter((u) => !settledEsmUrls.has(u));
    if (candidates.length > 0) {
      settlementAuditRunning = true;
      const probed = new Set();
      while (true) {
        const nextWave = Array.from(loadedEsmUrls).filter(
          (u) => !settledEsmUrls.has(u) && !probed.has(u)
        );
        if (nextWave.length === 0) break;
        for (const u of nextWave) {
          probed.add(u);
          const wrapperUrl = auditProbePrefix + String(++auditSeq);
          auditTargetByWrapper.set(wrapperUrl, u);
          import(wrapperUrl).then(
            () => {
              settledEsmUrls.add(u);
            },
            () => {
              settledEsmUrls.add(u);
            }
          );
        }
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setImmediate(r));
      }
      settlementAuditRunning = false;
      const unsettled = Array.from(loadedEsmUrls).filter((u) => !settledEsmUrls.has(u));
      if (unsettled.length > 0) {
        console.error(
          new Error(\`Unsettled staged ESM module evaluation: \${unsettled.join(', ')}\`)
        );
        __origProcessExit(1);
      }
    }
  });
  process.on('exit', (code) => {
    if (
      code === 0 &&
      !explicitProcessExitCalled &&
      allEntryTargetsFinished &&
      !settlementAuditRunning &&
      Array.from(loadedEsmUrls).every((u) => settledEsmUrls.has(u))
    ) {
      try {
        __probeWriteFileSync(probeDoneFile, probeDoneToken);
      } catch {}
    }
  });

  setTimeout(() => {
    console.error(new Error('Timed out waiting for staged entrypoint module-graph probe to settle'));
    __origProcessExit(1);
  }, 4000).unref();

  const entryTargets = [resolvedMain];
  const stdMain = path.join(appDir, 'dist-electron/electron/main.js');
  const stdPreload = path.join(appDir, 'dist-electron/electron/preload.cjs');
  if (fs.existsSync(stdMain) && fs.realpathSync(stdMain) !== resolvedMain) entryTargets.push(stdMain);
  if (fs.existsSync(stdPreload) && fs.realpathSync(stdPreload) !== resolvedMain) entryTargets.push(stdPreload);

  for (const targetFile of entryTargets) {
    await import(pathToFileURL(targetFile).href);
  }
  allEntryTargetsFinished = true;
}
`;
  fs.writeFileSync(probeScriptPath, probeScript);
  fs.writeFileSync(
    probeConfigPath,
    JSON.stringify({
      directDeps: expectedDeps,
      esmBareSpecs,
      cjsBareSpecs,
      esmDetails,
      mainRelPath,
      guardCjsPath,
      probeDoneFile,
      probeDoneToken,
    })
  );
  const probeRuntime = resolveHostElectronProbeBin(preferredElectronBin);
  runChecked(
    probeRuntime,
    ['--require', guardCjsPath, '--input-type=module', '-', probeConfigPath],
    {
      cwd: canonicalAppDir,
      stdinFile: probeScriptPath,
      timeout: 8000,
      killSignal: 'SIGKILL',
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
  let actualDoneToken = '';
  try {
    actualDoneToken = fs.readFileSync(probeDoneFile, 'utf8');
  } catch {}
  if (actualDoneToken !== probeDoneToken) {
    throw new Error(
      'Staged entrypoint probe exited prematurely before completing all entrypoint and module-settlement checks'
    );
  }
}

async function stageProductionAppPayload(destAppDir, { platform, arch }, preferredElectronBin = null) {
  const livePkgJson = readAndValidatePackageJson(path.join(rootDir, 'package.json'), 'root package.json');
  const liveLockJson = readAndValidatePackageJson(path.join(rootDir, 'package-lock.json'), 'root package-lock.json');
  if (typeof livePkgJson.main !== 'string' || !livePkgJson.main.trim()) {
    throw new Error('Invalid root package.json: missing non-empty "main" entry');
  }
  let mainAbs = path.resolve(rootDir, livePkgJson.main);
  if (!fs.existsSync(mainAbs) || !fs.statSync(mainAbs).isFile()) {
    try {
      const rootReq = url.fileURLToPath ? (await import('node:module')).createRequire(path.join(rootDir, 'package.json')) : null;
      if (rootReq) mainAbs = rootReq.resolve('./');
    } catch {
      // fall through to validation error below
    }
  }
  const canonicalRoot = fs.realpathSync(rootDir);
  let canonicalMain = mainAbs;
  try {
    canonicalMain = fs.realpathSync(mainAbs);
  } catch {}
  if (
    !canonicalMain.startsWith(canonicalRoot + path.sep) ||
    !fs.existsSync(canonicalMain) ||
    !fs.statSync(canonicalMain).isFile()
  ) {
    throw new Error(`Missing root package.json "main" build artifact: ${livePkgJson.main}`);
  }
  const target = { platform, arch: normalizeArchName(arch) };
  await verifyBuiltArtifactsComplete(rootDir, target);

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
    for (const plugin of ['zero-tool-guard.mjs', 'memory-session-data.mjs', 'allowed-tools.mjs']) {
      fs.copyFileSync(path.join(rootDir, 'src/dsh-plugin', plugin), path.join(guardDstDir, plugin));
    }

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
    // The Expo tree has an independent lockfile and toolchain. Fail closed on staging drift.
    if (fs.existsSync(path.join(isoAppDir, 'mobile'))) throw new Error('Unexpected mobile project in Electron archive');
    const stagedSpecs = await verifyBuiltArtifactsComplete(isoAppDir, target);
    await verifyStagedAppRuntimeDependencies(
      isoAppDir,
      isoParent,
      directDepNames,
      livePkgJson.main,
      stagedSpecs,
      preferredElectronBin
    );

    fs.mkdirSync(destAppDir, { recursive: true });
    for (const entryName of fs.readdirSync(isoAppDir).sort()) {
      copyTreePortableSync(path.join(isoAppDir, entryName), path.join(destAppDir, entryName));
    }
  } finally {
    fs.rmSync(isoParent, { recursive: true, force: true });
  }
}

const linuxDisplayFlags = [
  'if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then',
  '  display_flags=(--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3 --disable-features=Vulkan)',
  'else',
  '  display_flags=(--ozone-platform-hint=auto)',
  'fi',
  'for arg in "$@"; do',
  '  if [[ "$arg" == --ozone-platform* ]]; then display_flags=(); break; fi',
  '  if [[ "$arg" == --disable-features* ]]; then display_flags=("${display_flags[@]:0:3}"); fi',
  'done',
];

async function stageArchPkgDir(pkgDir, epochSec, arch, preferredElectronBin = null) {
  const appLibDir = path.join(pkgDir, 'usr/lib/meridian-workbench');
  const binDir = path.join(pkgDir, 'usr/bin');
  const desktopDir = path.join(pkgDir, 'usr/share/applications');
  const iconDir = path.join(pkgDir, 'usr/share/icons/hicolor/scalable/apps');

  await stageProductionAppPayload(appLibDir, { platform: 'linux', arch }, preferredElectronBin);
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
      ...linuxDisplayFlags,
      'exec "$ELECTRON_BIN" ${display_flags[@]+"${display_flags[@]}"} /usr/lib/meridian-workbench "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );

  fs.symlinkSync('meridian-workbench', path.join(binDir, 'meridian'));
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

function resolveWindowsTar() {
  // Git Bash puts GNU tar ahead of Windows' ZIP-capable libarchive tar on PATH.
  const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(systemTar) ? systemTar : 'tar.exe';
}

function extractZipPreservingLinks(zipPath, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  if (process.platform === 'darwin') {
    runChecked('ditto', ['-x', '-k', zipPath, dstDir]);
  } else if (process.platform === 'win32') {
    runChecked(resolveWindowsTar(), ['-xf', zipPath, '-C', dstDir]);
  } else {
    try {
      runChecked('bsdtar', ['-xf', zipPath, '-C', dstDir]);
    } catch {
      runChecked('unzip', ['-q', zipPath, '-d', dstDir]);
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

function normalizeZipExtraFieldInPlace(buf, start, len, epochSec, isCentralDir) {
  const clampedEpoch = Math.max(0, Math.min(0x7fffffff, Math.trunc(epochSec)));
  // Windows FILETIME: 100-ns intervals since 1601-01-01 UTC
  const ntfsFiletime = (BigInt(clampedEpoch) + 11644473600n) * 10000000n;
  let pos = start;
  const end = start + len;
  while (pos + 4 <= end) {
    const headerId = buf.readUInt16LE(pos);
    const dataSize = buf.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    if (dataStart + dataSize > end) break;
    if (headerId === 0x5455 && dataSize >= 1) {
      // Info-ZIP Extended Timestamp ("UT"): flags byte + 32-bit Unix timestamps (mtime, atime, ctime)
      let off = dataStart + 1;
      while (off + 4 <= dataStart + dataSize) {
        buf.writeInt32LE(clampedEpoch, off);
        off += 4;
      }
    } else if (headerId === 0x5855 && dataSize >= 8) {
      // Old Info-ZIP Unix ("UX"): AcTime (4), ModTime (4), optional UID (2), GID (2)
      buf.writeInt32LE(clampedEpoch, dataStart);
      buf.writeInt32LE(clampedEpoch, dataStart + 4);
      if (!isCentralDir && dataSize >= 12) {
        buf.writeUInt16LE(0, dataStart + 8);
        buf.writeUInt16LE(0, dataStart + 10);
      }
    } else if (headerId === 0x7855 && dataSize >= 4) {
      // Info-ZIP Unix UID/GID ("Ux"): UID (2), GID (2)
      buf.writeUInt16LE(0, dataStart);
      buf.writeUInt16LE(0, dataStart + 2);
    } else if (headerId === 0x7875 && dataSize >= 3) {
      // Info-ZIP New Unix ("ux"): Version (1), UIDSize (1), UID (UIDSize), GIDSize (1), GID (GIDSize)
      const ver = buf[dataStart];
      if (ver === 1) {
        const uidSize = buf[dataStart + 1];
        const gidLenPos = dataStart + 2 + uidSize;
        if (gidLenPos < dataStart + dataSize) {
          buf.fill(0, dataStart + 2, gidLenPos);
          const gidSize = buf[gidLenPos];
          if (gidLenPos + 1 + gidSize <= dataStart + dataSize) {
            buf.fill(0, gidLenPos + 1, gidLenPos + 1 + gidSize);
          }
        }
      }
    } else if (headerId === 0x000a && dataSize >= 32) {
      // NTFS Extra Field: Reserved (4), then Tag1=0x0001 Size1=24 Mtime(8) Atime(8) Ctime(8)
      let tPos = dataStart + 4;
      while (tPos + 4 <= dataStart + dataSize) {
        const attrTag = buf.readUInt16LE(tPos);
        const attrSize = buf.readUInt16LE(tPos + 2);
        if (tPos + 4 + attrSize > dataStart + dataSize) break;
        if (attrTag === 0x0001 && attrSize >= 24) {
          buf.writeBigUInt64LE(ntfsFiletime, tPos + 4);
          buf.writeBigUInt64LE(ntfsFiletime, tPos + 12);
          buf.writeBigUInt64LE(ntfsFiletime, tPos + 20);
        }
        tPos += 4 + attrSize;
      }
    }
    pos = dataStart + dataSize;
  }
}

function normalizeZipArchiveDeterminism(zipPath, epochSec) {
  const buf = fs.readFileSync(zipPath);
  const d = new Date(Math.max(epochSec, 315532800) * 1000);
  const dosTime =
    ((d.getUTCHours() & 0x1f) << 11) |
    ((d.getUTCMinutes() & 0x3f) << 5) |
    ((d.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((d.getUTCFullYear() - 1980) & 0x7f) << 9) |
    (((d.getUTCMonth() + 1) & 0x0f) << 5) |
    (d.getUTCDate() & 0x1f);

  // Locate End of Central Directory (EOCD: 0x06054b50) within last 64 KiB + 22 bytes
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOff = -1;
  for (let p = buf.length - 22; p >= minEocd; p -= 1) {
    if (buf.readUInt32LE(p) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(p + 20);
      if (p + 22 + commentLen === buf.length) {
        eocdOff = p;
        break;
      }
    }
  }
  if (eocdOff < 0) return;

  let totalEntries = buf.readUInt16LE(eocdOff + 10);
  let cdOffset = buf.readUInt32LE(eocdOff + 16);

  // Support ZIP64 EOCD Locator (0x07064b50) right before EOCD
  if (eocdOff >= 20 && buf.readUInt32LE(eocdOff - 20) === 0x07064b50) {
    const z64EocdOff = Number(buf.readBigUInt64LE(eocdOff - 12));
    if (z64EocdOff >= 0 && z64EocdOff + 56 <= buf.length && buf.readUInt32LE(z64EocdOff) === 0x06064b50) {
      totalEntries = Number(buf.readBigUInt64LE(z64EocdOff + 32));
      cdOffset = Number(buf.readBigUInt64LE(z64EocdOff + 48));
    }
  }

  let pos = cdOffset;
  for (let i = 0; i < totalEntries && pos + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    buf.writeUInt16LE(dosTime, pos + 12);
    buf.writeUInt16LE(dosDate, pos + 14);

    const compSize32 = buf.readUInt32LE(pos + 20);
    const uncompSize32 = buf.readUInt32LE(pos + 24);
    const fnLen = buf.readUInt16LE(pos + 28);
    const exLen = buf.readUInt16LE(pos + 30);
    const cmLen = buf.readUInt16LE(pos + 32);
    const disk32 = buf.readUInt16LE(pos + 34);
    let lhOff = buf.readUInt32LE(pos + 42);

    const exStart = pos + 46 + fnLen;
    if (exStart + exLen <= buf.length) {
      if (lhOff === 0xffffffff) {
        let ep = exStart;
        while (ep + 4 <= exStart + exLen) {
          const hid = buf.readUInt16LE(ep);
          const dsz = buf.readUInt16LE(ep + 2);
          if (hid === 0x0001) {
            let zOff = ep + 4;
            if (uncompSize32 === 0xffffffff) zOff += 8;
            if (compSize32 === 0xffffffff) zOff += 8;
            if (zOff + 8 <= ep + 4 + dsz) {
              lhOff = Number(buf.readBigUInt64LE(zOff));
            }
            void disk32;
            break;
          }
          ep += 4 + dsz;
        }
      }
      normalizeZipExtraFieldInPlace(buf, exStart, exLen, epochSec, true);
    }

    if (lhOff >= 0 && lhOff + 30 <= buf.length && buf.readUInt32LE(lhOff) === 0x04034b50) {
      buf.writeUInt16LE(dosTime, lhOff + 10);
      buf.writeUInt16LE(dosDate, lhOff + 12);
      const lfnLen = buf.readUInt16LE(lhOff + 26);
      const lexLen = buf.readUInt16LE(lhOff + 28);
      const lexStart = lhOff + 30 + lfnLen;
      if (lexStart + lexLen <= buf.length) {
        normalizeZipExtraFieldInPlace(buf, lexStart, lexLen, epochSec, false);
      }
    }

    pos += 46 + fnLen + exLen + cmLen;
  }

  fs.writeFileSync(zipPath, buf);
}

function createDeterministicZipArchive(cwdDir, itemName, outZipPath, epochSec, tmpBase) {
  normalizeTreeTimestamps(path.join(cwdDir, itemName), epochSec);
  fs.rmSync(outZipPath, { force: true });
  const zipEnv = { ...process.env, TZ: 'UTC' };
  if (process.platform === 'darwin') {
    runChecked('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', itemName, outZipPath], {
      cwd: cwdDir,
      env: zipEnv,
    });
  } else if (process.platform === 'win32') {
    runChecked(resolveWindowsTar(), ['-a', '-cf', outZipPath, itemName], { cwd: cwdDir, env: zipEnv });
  } else {
    const listFile = path.join(tmpBase, `zip-entries-${crypto.randomBytes(4).toString('hex')}.txt`);
    const entries = [itemName, ...collectSortedRelativeEntries(path.join(cwdDir, itemName), itemName)];
    fs.writeFileSync(listFile, `${entries.join('\n')}\n`);
    runChecked('bsdtar', ['--format', 'zip', '--no-recursion', '-cf', outZipPath, '-T', listFile], {
      cwd: cwdDir,
      env: zipEnv,
    });
    fs.rmSync(listFile, { force: true });
  }
  normalizeZipArchiveDeterminism(outZipPath, epochSec);
}

async function buildStandaloneLinuxTarball(runtimeSourceDir, arch, releaseTag, outDir, tmpBase, epochSec) {
  const bundleName = `meridian-workbench-${releaseTag}-linux-${arch}`;
  const stageRoot = path.join(tmpBase, bundleName);
  copyElectronRuntimeFromDir(runtimeSourceDir, stageRoot);
  const candidateBin =
    process.platform === 'linux' && normalizeArchName(arch) === normalizeArchName(process.arch)
      ? path.join(stageRoot, 'electron')
      : null;
  await stageProductionAppPayload(path.join(stageRoot, 'resources/app'), { platform: 'linux', arch }, candidateBin);

  fs.writeFileSync(
    path.join(stageRoot, 'meridian-workbench'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
      'unset ELECTRON_RUN_AS_NODE',
      'unset NODE_OPTIONS',
      ...linuxDisplayFlags,
      'exec "$HERE/electron" ${display_flags[@]+"${display_flags[@]}"} "$HERE/resources/app" "$@"',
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

  fs.symlinkSync('meridian-workbench', path.join(stageRoot, 'meridian'));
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
  fs.symlinkSync('meridian-workbench', path.join(dataRoot, 'usr/bin', 'meridian'));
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
    'Recommends: poppler-utils',
    'Maintainer: Leo <https://github.com/Leoforever123/meridian-workbench>',
    'Homepage: https://github.com/Leoforever123/meridian-workbench',
    'Description: Local-first workbench for personal information, media, and research',
    ' Read feeds, play media, and research papers in a local SQLite library',
    ' with optional analysis from DeepSeek Harness.',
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

async function buildArchPacmanPackage(arch, releaseTag, outDir, tmpBase, epochSec, preferredElectronBin = null) {
  const pkgVer = toArchPkgVer(releaseTag);
  const archName = arch === 'arm64' || arch === 'aarch64' ? 'aarch64' : 'x86_64';
  const pkgRoot = path.join(tmpBase, `arch-pkgroot-${archName}`);
  await stageArchPkgDir(pkgRoot, epochSec, arch, preferredElectronBin);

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
    'pkgdesc = Local-first workbench for personal information, media, and research powered by Electron 40+ and DeepSeek Harness',
    'url = https://github.com/Leoforever123/meridian-workbench',
    `builddate = ${epochSec}`,
    'packager = Meridian Release Builder <https://github.com/Leoforever123/meridian-workbench>',
    `size = ${sizeBytes}`,
    `arch = ${archName}`,
    'license = MIT',
    'depend = electron40',
    'depend = nodejs',
    'optdepend = poppler: PDF page-grounded academic paper digests (pdftotext)',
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
      if (eShnum > 0) {
        const shTableBytes = eShnum * eShentsize;
        const shBuf = Buffer.alloc(shTableBytes);
        fs.readSync(fd, shBuf, 0, shTableBytes, Number(eShoff));
        const execShAddrRanges = [];
        for (let s = 0; s < eShnum; s += 1) {
          const sBase = s * eShentsize;
          const shType = shBuf.readUInt32LE(sBase + 4);
          const shFlags = shBuf.readBigUInt64LE(sBase + 8);
          const shAddr = shBuf.readBigUInt64LE(sBase + 16);
          const shOffset = shBuf.readBigUInt64LE(sBase + 24);
          const shSize = shBuf.readBigUInt64LE(sBase + 32);
          // SHT_NULL = 0, SHT_NOBITS = 8 (.bss)
          if (shType !== 0 && shType !== 8 && shSize > 0n && shOffset + shSize > BigInt(st.size)) {
            throw new Error(`Truncated ELF64 section ${s} data in '${binPath}'`);
          }
          if ((shFlags & 0x4n) !== 0n && shType !== 0 && shType !== 8 && shSize > 0n) {
            execShAddrRanges.push([shAddr, shAddr + shSize]);
          }
        }
        if (execShAddrRanges.length === 0 || !execShAddrRanges.some(([lo, hi]) => eEntry >= lo && eEntry < hi)) {
          throw new Error(
            `ELF64 executable '${binPath}' lacks a non-empty SHF_EXECINSTR section covering e_entry`
          );
        }
      }
      const phTableBytes = ePhnum * ePhentsize;
      const phEndOff = ePhoff + BigInt(phTableBytes);
      const shEndOff = eShnum > 0 ? eShoff + BigInt(eShnum * eShentsize) : 0n;
      const phBuf = Buffer.alloc(phTableBytes);
      fs.readSync(fd, phBuf, 0, phTableBytes, Number(ePhoff));
      let hasExecLoadCoveringEntry = false;
      for (let i = 0; i < ePhnum; i += 1) {
        const pBase = i * ePhentsize;
        const pType = phBuf.readUInt32LE(pBase);
        const pFlags = phBuf.readUInt32LE(pBase + 4);
        const pOffset = phBuf.readBigUInt64LE(pBase + 8);
        const pVaddr = phBuf.readBigUInt64LE(pBase + 16);
        const pFilesz = phBuf.readBigUInt64LE(pBase + 32);
        const pMemsz = phBuf.readBigUInt64LE(pBase + 40);
        if (pFilesz > 0n && pOffset + pFilesz > BigInt(st.size)) {
          throw new Error(`Truncated ELF64 program segment ${i} in '${binPath}'`);
        }
        if (pType === 1) {
          if (pMemsz < pFilesz) {
            throw new Error(`Malformed ELF64 PT_LOAD segment ${i} (memsz < filesz) in '${binPath}'`);
          }
          if ((pFlags & 1) !== 0 && pFilesz > 0n && eEntry >= pVaddr && eEntry < pVaddr + pFilesz) {
            const entryFileOff = pOffset + (eEntry - pVaddr);
            const inElfHdr = entryFileOff < BigInt(eEhsize);
            const inPhdrTable = entryFileOff >= ePhoff && entryFileOff < phEndOff;
            const inShdrTable = eShnum > 0 && entryFileOff >= eShoff && entryFileOff < shEndOff;
            if (!inElfHdr && !inPhdrTable && !inShdrTable && entryFileOff < BigInt(st.size)) {
              hasExecLoadCoveringEntry = true;
            }
          }
        }
      }
      if (!hasExecLoadCoveringEntry) {
        throw new Error(
          `ELF64 executable '${binPath}' lacks a non-empty executable PT_LOAD segment covering e_entry`
        );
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
      const secTableOff = peOff + 24 + sizeOfOpt;
      const secTableEnd = secTableOff + numSections * 40;
      if (
        numSections < 1 ||
        numSections > 96 ||
        sizeOfOpt < 112 ||
        secTableEnd > st.size ||
        (characteristics & 0x0002) === 0 ||
        (characteristics & 0x2000) !== 0 ||
        optMagic !== 0x020b
      ) {
        throw new Error(
          `Non-executable or truncated PE32+ image/section table (sections=${numSections}, optSize=${sizeOfOpt}, size=${st.size}, chars=0x${characteristics.toString(16)}, magic=0x${optMagic.toString(16)}) in '${binPath}'`
        );
      }
      const optAndSecBuf = Buffer.alloc(sizeOfOpt + numSections * 40);
      fs.readSync(fd, optAndSecBuf, 0, optAndSecBuf.length, peOff + 24);
      const entryRva = optAndSecBuf.readUInt32LE(16);
      const sizeOfImage = optAndSecBuf.readUInt32LE(56);
      const sizeOfHeaders = optAndSecBuf.readUInt32LE(60);
      if (
        entryRva < sizeOfHeaders ||
        entryRva >= sizeOfImage ||
        sizeOfHeaders < secTableEnd ||
        sizeOfHeaders > st.size ||
        sizeOfImage <= sizeOfHeaders
      ) {
        throw new Error(
          `Corrupt or out-of-image PE32+ optional header bounds (entryRva=0x${entryRva.toString(16)}, sizeOfHeaders=${sizeOfHeaders}, sizeOfImage=${sizeOfImage}, size=${st.size}) in '${binPath}'`
        );
      }
      let hasExecSectionCoveringEntry = false;
      for (let s = 0; s < numSections; s += 1) {
        const sBase = sizeOfOpt + s * 40;
        const virtualSize = optAndSecBuf.readUInt32LE(sBase + 8);
        const virtualAddr = optAndSecBuf.readUInt32LE(sBase + 12);
        const sizeOfRawData = optAndSecBuf.readUInt32LE(sBase + 16);
        const ptrToRawData = optAndSecBuf.readUInt32LE(sBase + 20);
        const secChars = optAndSecBuf.readUInt32LE(sBase + 36);
        const secVirtSpan = virtualSize > 0 ? virtualSize : sizeOfRawData;
        if (
          secVirtSpan > 0 &&
          (virtualAddr < sizeOfHeaders ||
            virtualAddr >= sizeOfImage ||
            virtualAddr + secVirtSpan > sizeOfImage)
        ) {
          throw new Error(
            `Out-of-image PE32+ section ${s} virtual bounds (rva=0x${virtualAddr.toString(16)}, span=${secVirtSpan}, sizeOfImage=${sizeOfImage}) in '${binPath}'`
          );
        }
        if (sizeOfRawData > 0) {
          if (ptrToRawData < secTableEnd || ptrToRawData + sizeOfRawData > st.size) {
            throw new Error(
              `Truncated PE32+ section ${s} raw data (offset=${ptrToRawData}, rawSize=${sizeOfRawData}, fileSize=${st.size}) in '${binPath}'`
            );
          }
        }
        // Windows loader requires IMAGE_SCN_MEM_EXECUTE (0x20000000) for executable section mapping under DEP/NX
        const isExecSec = (secChars & 0x20000000) !== 0;
        if (
          isExecSec &&
          sizeOfRawData > 0 &&
          entryRva >= virtualAddr &&
          entryRva < virtualAddr + sizeOfRawData &&
          (virtualSize === 0 || entryRva < virtualAddr + virtualSize)
        ) {
          hasExecSectionCoveringEntry = true;
        }
      }
      if (!hasExecSectionCoveringEntry) {
        throw new Error(
          `PE32+ executable '${binPath}' lacks raw-backed executable section data covering AddressOfEntryPoint`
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
        const headerAndCmdBytes = BigInt(32 + sizeofcmds);
        const sliceSizeBig = BigInt(sliceBytes);
        const execSegments = [];
        const execInstSections = [];
        let execSegmentHadSections = false;
        let hasEntryCmd = false;
        let lcMainEntryOff = null;
        let lcThreadEntryVm = null;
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
          // LC_SEGMENT_64 = 0x19
          if (cmd === 0x19) {
            if (cmdSize < 72) {
              throw new Error(`Malformed Mach-O LC_SEGMENT_64 size (${cmdSize}) in ${label} of '${binPath}'`);
            }
            const segName = cmdBuf
              .subarray(cmdCursor + 8, cmdCursor + 24)
              .toString('latin1')
              .replace(/\0.*$/, '');
            const vmaddr = cmdBuf.readBigUInt64LE(cmdCursor + 24);
            const vmsize = cmdBuf.readBigUInt64LE(cmdCursor + 32);
            const fileoff = cmdBuf.readBigUInt64LE(cmdCursor + 40);
            const filesize = cmdBuf.readBigUInt64LE(cmdCursor + 48);
            const initprot = cmdBuf.readUInt32LE(cmdCursor + 60);
            const nsects = cmdBuf.readUInt32LE(cmdCursor + 64);
            if (nsects > 4096 || cmdSize !== 72 + nsects * 80) {
              throw new Error(
                `Malformed Mach-O LC_SEGMENT_64 '${segName}' section count (${nsects}) in ${label} of '${binPath}'`
              );
            }
            if (fileoff + filesize > sliceSizeBig || (segName !== '__PAGEZERO' && filesize > 0n && vmsize < filesize)) {
              throw new Error(
                `Truncated Mach-O segment '${segName}' (fileoff=${fileoff}, filesize=${filesize}, sliceBytes=${sliceBytes}) in ${label} of '${binPath}'`
              );
            }
            for (let s = 0; s < nsects; s += 1) {
              const secBase = cmdCursor + 72 + s * 80;
              const secAddr = cmdBuf.readBigUInt64LE(secBase + 32);
              const secSize = cmdBuf.readBigUInt64LE(secBase + 40);
              const secOff = BigInt(cmdBuf.readUInt32LE(secBase + 48));
              const secFlags = cmdBuf.readUInt32LE(secBase + 64);
              const secType = secFlags & 0xff;
              const isZeroFill = secType === 0x1 || secType === 0xc || secType === 0x12;
              if (!isZeroFill && secSize > 0n) {
                if (
                  secOff < headerAndCmdBytes ||
                  secOff + secSize > sliceSizeBig ||
                  secOff < fileoff ||
                  secOff + secSize > fileoff + filesize ||
                  secAddr < vmaddr ||
                  secAddr + secSize > vmaddr + vmsize ||
                  secAddr - vmaddr !== secOff - fileoff
                ) {
                  throw new Error(
                    `Truncated, out-of-bounds, or unmapped Mach-O section ${s} in segment '${segName}' of ${label} in '${binPath}'`
                  );
                }
                if (((secFlags & 0x80000000) !== 0 || (secFlags & 0x00000400) !== 0) && (initprot & 4) !== 0) {
                  execInstSections.push({
                    fileLo: secOff,
                    fileHi: secOff + secSize,
                    vmLo: secAddr,
                    vmHi: secAddr + secSize,
                  });
                }
              }
            }
            if ((initprot & 4) !== 0 && filesize > 0n && fileoff + filesize > headerAndCmdBytes) {
              execSegments.push({ vmaddr, vmsize, fileoff, filesize });
              if (nsects > 0) execSegmentHadSections = true;
            }
          } else if (cmd === 0x80000028) {
            // LC_MAIN
            if (cmdSize < 24) {
              throw new Error(`Malformed Mach-O LC_MAIN command in ${label} of '${binPath}'`);
            }
            hasEntryCmd = true;
            lcMainEntryOff = cmdBuf.readBigUInt64LE(cmdCursor + 8);
          } else if (cmd === 0x5) {
            // LC_UNIXTHREAD: cmd(4) + cmdsize(4) + flavor(4) + count(4) + state(count * 4)
            if (cmdSize < 20) {
              throw new Error(`Malformed Mach-O LC_UNIXTHREAD command (cmdsize=${cmdSize}) in ${label} of '${binPath}'`);
            }
            const flavor = cmdBuf.readUInt32LE(cmdCursor + 8);
            const regCount = cmdBuf.readUInt32LE(cmdCursor + 12);
            if (regCount < 1 || cmdSize !== 16 + regCount * 4) {
              throw new Error(
                `Malformed Mach-O LC_UNIXTHREAD register state (flavor=${flavor}, count=${regCount}, cmdsize=${cmdSize}) in ${label} of '${binPath}'`
              );
            }
            if (cpu === 0x01000007) {
              // x86_THREAD_STATE64: flavor=4, count=42 (168 bytes), rip at +16 + 16*8
              if (flavor !== 4 || regCount !== 42) {
                throw new Error(
                  `Invalid x86_64 LC_UNIXTHREAD state (flavor=${flavor}, count=${regCount}) in ${label} of '${binPath}'`
                );
              }
              lcThreadEntryVm = cmdBuf.readBigUInt64LE(cmdCursor + 16 + 128);
            } else if (cpu === 0x0100000c) {
              // ARM_THREAD_STATE64: flavor=6, count=68 (272 bytes), pc at +16 + 32*8
              if (flavor !== 6 || regCount !== 68) {
                throw new Error(
                  `Invalid arm64 LC_UNIXTHREAD state (flavor=${flavor}, count=${regCount}) in ${label} of '${binPath}'`
                );
              }
              lcThreadEntryVm = cmdBuf.readBigUInt64LE(cmdCursor + 16 + 256);
            }
            hasEntryCmd = true;
          }
          cmdCursor += cmdSize;
        }
        if (cmdCursor !== sizeofcmds) {
          throw new Error(
            `Mach-O load command size mismatch (${cmdCursor} !== ${sizeofcmds}) in ${label} of '${binPath}'`
          );
        }
        if (execSegments.length === 0 || !hasEntryCmd) {
          throw new Error(
            `Mach-O executable ${label} in '${binPath}' lacks backed executable segment data or entrypoint command`
          );
        }
        if (
          lcMainEntryOff !== null &&
          (lcMainEntryOff < headerAndCmdBytes ||
            lcMainEntryOff >= sliceSizeBig ||
            !execSegments.some((seg) => lcMainEntryOff >= seg.fileoff && lcMainEntryOff < seg.fileoff + seg.filesize) ||
            (execSegmentHadSections &&
              !execInstSections.some((sec) => lcMainEntryOff >= sec.fileLo && lcMainEntryOff < sec.fileHi)))
        ) {
          throw new Error(
            `Mach-O LC_MAIN entryoff (${lcMainEntryOff}) falls outside executable segment/section data in ${label} of '${binPath}'`
          );
        }
        if (
          lcThreadEntryVm !== null &&
          (!execSegments.some(
            (seg) =>
              lcThreadEntryVm >= seg.vmaddr &&
              lcThreadEntryVm < seg.vmaddr + seg.filesize &&
              seg.fileoff + (lcThreadEntryVm - seg.vmaddr) >= headerAndCmdBytes &&
              seg.fileoff + (lcThreadEntryVm - seg.vmaddr) < sliceSizeBig
          ) ||
            (execSegmentHadSections &&
              !execInstSections.some((sec) => lcThreadEntryVm >= sec.vmLo && lcThreadEntryVm < sec.vmHi)))
        ) {
          throw new Error(
            `Mach-O LC_UNIXTHREAD entrypoint (0x${lcThreadEntryVm.toString(16)}) falls outside executable segment/section data in ${label} of '${binPath}'`
          );
        }
        if (execSegmentHadSections && execInstSections.length === 0) {
          throw new Error(
            `Mach-O executable ${label} in '${binPath}' lacks non-empty instruction sections in executable segment`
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
    const candidateMacBin =
      process.platform === 'darwin' && normalizeArchName(opts.arch) === normalizeArchName(process.arch)
        ? path.join(dstApp, 'Contents/MacOS/Electron')
        : null;
    await stageProductionAppPayload(path.join(dstApp, 'Contents/Resources/app'), opts, candidateMacBin);

    const plistPath = path.join(dstApp, 'Contents/Info.plist');
    if (fs.existsSync(plistPath)) {
      // Electron may ship a binary plist. Convert it before editing as UTF-8.
      if (process.platform === 'darwin') runChecked('plutil', ['-convert', 'xml1', plistPath]);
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
        macStage,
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
    const candidateWinBin =
      process.platform === 'win32' && normalizeArchName(opts.arch) === normalizeArchName(process.arch)
        ? path.join(winStage, 'electron.exe')
        : null;
    await stageProductionAppPayload(path.join(winStage, 'resources/app'), opts, candidateWinBin);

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
  await stageArchPkgDir(opts.stageArchPkgdir, sourceEpoch, opts.arch);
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
      const extractedLinuxBin =
        opts.platform === 'linux' &&
        process.platform === 'linux' &&
        normalizeArchName(opts.arch) === normalizeArchName(process.arch)
          ? path.join(tmpBase, `electron-${opts.platform}-${opts.arch}`, 'electron')
          : null;
      built.push(
        await buildArchPacmanPackage(
          opts.arch,
          opts.releaseTag,
          opts.outDir,
          tmpBase,
          sourceEpoch,
          extractedLinuxBin
        )
      );
    }
  } else if (opts.target === 'linux-local') {
    verifyElectronRuntimeLayout(opts.electronDir, 'linux', opts.arch);
    const localElectronBin =
      process.platform === 'linux' && normalizeArchName(opts.arch) === normalizeArchName(process.arch)
        ? path.join(opts.electronDir, 'electron')
        : null;
    built.push(
      await buildArchPacmanPackage(
        opts.arch,
        opts.releaseTag,
        opts.outDir,
        tmpBase,
        sourceEpoch,
        localElectronBin
      )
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
