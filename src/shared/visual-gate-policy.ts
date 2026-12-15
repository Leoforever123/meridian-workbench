import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LINUX_O_TMPFILE_FLAG =
  ((fs.constants as Record<string, number>).O_TMPFILE ?? 0o20000000) |
  ((fs.constants as Record<string, number>).O_DIRECTORY ?? 0o200000);

const rawFsReadSync = fs.readSync.bind(fs);
const rawFsWriteSync = fs.writeSync.bind(fs);
const rawFsFstatSync = fs.fstatSync.bind(fs);
const rawFsReadlinkSync = fs.readlinkSync.bind(fs);
const rawCpSpawn = cp.spawn.bind(cp);

export const VISUAL_GATE_DISPOSABLE_SENTINEL = '.meridian-disposable-visual-gate';
export const VISUAL_GATE_DIR_PREFIX = 'meridian-visual-gate-ledger-';

/**
 * Validates that a SQLite database filename is strictly a single path component within its parent directory
 * (never `.`, `..`, absolute, or containing `/` / `\` / NUL separators).
 */
export function isValidSingleDatabaseFilename(filename: string): boolean {
  if (typeof filename !== 'string' || filename.trim().length === 0) {
    return false;
  }
  if (filename === '.' || filename === '..' || filename === ':memory:') {
    return false;
  }
  if (filename.includes('/') || filename.includes('\\') || filename.includes('\0')) {
    return false;
  }
  return path.basename(filename) === filename;
}

/**
 * Single authoritative predicate determining whether visual-gate mode is active (`MERIDIAN_VISUAL_GATE_OUT_DIR`).
 * Whitespace-only values evaluate to `null` (inactive) identically across Main startup, directory resolution,
 * and Ledger worker authorization.
 */
export function resolveActiveVisualGateOutDir(rawEnvValue: string | undefined): string | null {
  if (typeof rawEnvValue !== 'string') {
    return null;
  }
  const trimmed = rawEnvValue.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return path.resolve(trimmed);
}

/**
 * Resolves a path component-by-component in strict POSIX kernel lookup order (left-to-right),
 * expanding symbolic links immediately as each component is traversed BEFORE interpreting any
 * subsequent `..` parent-directory components, while allowing a non-existent trailing tail.
 */
export function resolveCanonicalPathAllowingNonExistentLeaf(
  targetPath: string,
  maxSymlinkHops = 40,
  baseDir: string = process.cwd()
): string | null {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    return null;
  }

  let curSegments: string[];
  if (path.isAbsolute(targetPath)) {
    curSegments = [];
  } else {
    const canonicalBase = resolveCanonicalPathAllowingNonExistentLeaf(baseDir, maxSymlinkHops, '/');
    if (!canonicalBase) {
      return null;
    }
    curSegments = canonicalBase.split(path.sep).filter(Boolean);
  }

  const queue = targetPath.split(path.sep).filter(Boolean);
  let hops = 0;
  let nonexistentDepth = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '.' || seg === '') {
      continue;
    }
    if (seg === '..') {
      if (curSegments.length > 0) {
        curSegments.pop();
      }
      if (nonexistentDepth > 0) {
        nonexistentDepth -= 1;
      }
      continue;
    }

    if (nonexistentDepth > 0) {
      curSegments.push(seg);
      nonexistentDepth += 1;
      continue;
    }

    const candidatePath = `${path.sep}${curSegments.concat(seg).join(path.sep)}`;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(candidatePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        curSegments.push(seg);
        nonexistentDepth = 1;
        continue;
      }
      return null;
    }

    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > maxSymlinkHops) {
        return null;
      }
      let rawLinkTarget: string;
      try {
        rawLinkTarget = fs.readlinkSync(candidatePath);
      } catch {
        return null;
      }
      if (!rawLinkTarget || rawLinkTarget.includes('\0')) {
        return null;
      }
      if (path.isAbsolute(rawLinkTarget)) {
        curSegments = [];
        nonexistentDepth = 0;
      }
      const linkSegments = rawLinkTarget.split(path.sep).filter(Boolean);
      queue.unshift(...linkSegments);
      continue;
    }

    curSegments.push(seg);
  }

  return `${path.sep}${curSegments.join(path.sep)}`;
}

function isPathInsideOrEqual(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function pathsOverlapOrContain(pathA: string, pathB: string): boolean {
  return isPathInsideOrEqual(pathA, pathB) || isPathInsideOrEqual(pathB, pathA);
}

function resolveSymlinkTargetCanonicalPath(symlinkPath: string): string | null {
  return resolveCanonicalPathAllowingNonExistentLeaf(symlinkPath);
}

const verifiedRawDurableRootRegistry = new Set<string>();
const verifiedExactProtectedDirRegistry = new Set<string>();
const verifiedProtectedInodeRegistry = new Map<string, { dev: number; ino: number }>();
const activeDurableRootScopes: Array<readonly string[]> = [];

function anchorToCurrentCwdWithoutCollapse(raw: string): string {
  const trimmedCheck = raw.trim();
  if (trimmedCheck.length === 0) return '';
  if (raw.startsWith('/')) {
    return raw.replace(/\/+$/, '') || '/';
  }
  let cwd = process.cwd();
  try {
    cwd =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(cwd)
        : fs.realpathSync(cwd);
  } catch {
    // keep lexical cwd if realpath fails
  }
  const cwdPrefix = cwd === '/' ? '' : cwd.replace(/\/+$/, '');
  const joined = `${cwdPrefix}/${raw}`;
  return joined.replace(/\/+$/, '') || '/';
}

function recordProtectedPathInodes(p: string): void {
  try {
    const st = fs.statSync(p);
    verifiedProtectedInodeRegistry.set(`${st.dev}:${st.ino}`, { dev: st.dev, ino: st.ino });
  } catch {
    // ignore ENOENT / broken target
  }
  try {
    const lst = fs.lstatSync(p);
    if (!lst.isSymbolicLink()) {
      verifiedProtectedInodeRegistry.set(`${lst.dev}:${lst.ino}`, { dev: lst.dev, ino: lst.ino });
    }
  } catch {
    // ignore ENOENT
  }
}

function isExistingNonDirectoryPath(p: string): boolean {
  try {
    return !fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function registerVerifiedTopLevelDurableRoots(roots: readonly string[]): void {
  for (const raw of roots) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const clean = anchorToCurrentCwdWithoutCollapse(raw);
    if (!clean) continue;
    verifiedRawDurableRootRegistry.add(clean);
    recordProtectedPathInodes(clean);
    const rp = resolveCanonicalPathAllowingNonExistentLeaf(clean);
    if (rp) {
      const rpClean = rp.replace(/\/+$/, '') || '/';
      verifiedExactProtectedDirRegistry.add(rpClean);
      recordProtectedPathInodes(rpClean);
      if (!isExistingNonDirectoryPath(rpClean)) {
        const rpLedger = resolveCanonicalPathAllowingNonExistentLeaf(
          `${rpClean === '/' ? '' : rpClean}/ledger`
        );
        if (rpLedger) {
          const rpLedgerClean = rpLedger.replace(/\/+$/, '') || '/';
          verifiedExactProtectedDirRegistry.add(rpLedgerClean);
          recordProtectedPathInodes(rpLedgerClean);
          if (!isExistingNonDirectoryPath(rpLedgerClean)) {
            const rpPdfs = resolveCanonicalPathAllowingNonExistentLeaf(
              `${rpLedgerClean === '/' ? '' : rpLedgerClean}/pdfs`
            );
            if (rpPdfs) {
              const rpPdfsClean = rpPdfs.replace(/\/+$/, '') || '/';
              verifiedExactProtectedDirRegistry.add(rpPdfsClean);
              recordProtectedPathInodes(rpPdfsClean);
            }
          }
        }
      }
    }
  }
}

function registerVerifiedExactProtectedDirs(dirs: readonly string[]): void {
  for (const raw of dirs) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const clean = anchorToCurrentCwdWithoutCollapse(raw);
    if (!clean) continue;
    verifiedExactProtectedDirRegistry.add(clean);
    recordProtectedPathInodes(clean);
    const rp = resolveCanonicalPathAllowingNonExistentLeaf(clean);
    if (rp) {
      const rpClean = rp.replace(/\/+$/, '') || '/';
      verifiedExactProtectedDirRegistry.add(rpClean);
      recordProtectedPathInodes(rpClean);
    }
  }
}

/**
 * Verifies canonical filesystem and SQLite database-file isolation for a disposable visual-gate ledger directory:
 * - Candidate directory must exist, not be a symlink, and have canonical basename `meridian-visual-gate-ledger-*`.
 * - Sentinel `.meridian-disposable-visual-gate` must exist inside the canonical directory as a regular non-symlink file.
 * - Any existing SQLite database or WAL/SHM sidecar must be a regular non-symlink file with link count `1` (blocking hardlinks).
 * - Canonical path and `(dev, ino)` identities must be completely disjoint from all durable `userData` roots and durable DB files.
 */
export function verifyCanonicalDisposableVisualGateDir(options: {
  candidateDir: string;
  durableRoots?: string[];
  dbFilename?: string;
}): { ok: boolean; canonicalDir: string | null; reason?: string } {
  const rawCandidate = options.candidateDir;
  if (typeof rawCandidate !== 'string' || rawCandidate.trim().length === 0) {
    return { ok: false, canonicalDir: null, reason: 'missing or blank candidate directory' };
  }

  const dbFilename = options.dbFilename ?? 'meridian.sqlite';
  if (!isValidSingleDatabaseFilename(dbFilename)) {
    return {
      ok: false,
      canonicalDir: null,
      reason: 'dbFilename must be a valid single filename component within candidateDir',
    };
  }

  // Strip trailing slashes (preserving '/') WITHOUT calling lexical `path.resolve` so intermediate symlinks
  // preceding `..` are traversed by the OS kernel in true POSIX lookup order (`P1-01`).
  const untrimmedCandidateNoTrailingSlash = rawCandidate.replace(/\/+$/, '') || '/';
  let candLstat: fs.Stats;
  try {
    candLstat = fs.lstatSync(untrimmedCandidateNoTrailingSlash);
  } catch {
    return { ok: false, canonicalDir: null, reason: 'candidate directory does not exist' };
  }
  if (candLstat.isSymbolicLink() || !candLstat.isDirectory()) {
    return {
      ok: false,
      canonicalDir: null,
      reason: 'candidate directory must be a real non-symlink directory',
    };
  }

  let canonicalDir: string;
  let canonicalDirStat: fs.Stats;
  try {
    const resolvedByPosixWalker = resolveCanonicalPathAllowingNonExistentLeaf(
      untrimmedCandidateNoTrailingSlash
    );
    const resolvedByNativeRealpath =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(untrimmedCandidateNoTrailingSlash)
        : resolvedByPosixWalker;
    if (
      !resolvedByPosixWalker ||
      !resolvedByNativeRealpath ||
      resolvedByPosixWalker !== resolvedByNativeRealpath
    ) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate canonicalization disagreed across POSIX component walk and native realpath',
      };
    }
    canonicalDir = resolvedByNativeRealpath;
    canonicalDirStat = fs.statSync(canonicalDir);
    if (candLstat.dev !== canonicalDirStat.dev || candLstat.ino !== canonicalDirStat.ino) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate directory identity mismatched canonical directory inode',
      };
    }
  } catch {
    return { ok: false, canonicalDir: null, reason: 'failed to resolve canonical directory' };
  }

  if (!path.basename(canonicalDir).startsWith(VISUAL_GATE_DIR_PREFIX)) {
    return {
      ok: false,
      canonicalDir: null,
      reason: 'canonical directory basename lacks visual-gate prefix',
    };
  }

  const sentinelPath = path.join(canonicalDir, VISUAL_GATE_DISPOSABLE_SENTINEL);
  try {
    const sentLstat = fs.lstatSync(sentinelPath);
    if (sentLstat.isSymbolicLink() || !sentLstat.isFile() || sentLstat.nlink !== 1) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'disposable sentinel must be an unlinked regular non-symlink file',
      };
    }
  } catch {
    return { ok: false, canonicalDir: null, reason: 'missing disposable sentinel file' };
  }

  // Recursively inspect EVERY entry in canonicalDir (including nested `pdfs/` and any subdirectories)
  // to reject any symbolic link, multiply-linked file, or special file, and collect all `(dev, ino)` identities (`P1-01`).
  const candidateInodes: Array<{ dev: number; ino: number }> = [
    { dev: canonicalDirStat.dev, ino: canonicalDirStat.ino },
  ];
  const MAX_DISPOSABLE_TREE_DEPTH = 16;
  const MAX_DISPOSABLE_TREE_ENTRIES = 4096;
  let inspectedEntries = 0;

  const inspectCandidateSubtree = (dirPath: string, relPrefix: string, depth: number): string | null => {
    if (depth > MAX_DISPOSABLE_TREE_DEPTH) {
      return 'disposable visual-gate directory exceeded maximum nesting depth';
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(dirPath);
    } catch {
      return `unable to read candidate directory entries at ${relPrefix || '.'}`;
    }
    for (const entryName of entries) {
      inspectedEntries += 1;
      if (inspectedEntries > MAX_DISPOSABLE_TREE_ENTRIES) {
        return 'disposable visual-gate directory exceeded maximum entry count';
      }
      const relEntry = relPrefix ? `${relPrefix}/${entryName}` : entryName;
      const entryPath = path.join(dirPath, entryName);
      let entryLstat: fs.Stats;
      try {
        entryLstat = fs.lstatSync(entryPath);
      } catch {
        return `unable to lstat directory entry ${relEntry}`;
      }
      if (entryLstat.isSymbolicLink()) {
        return `symbolic link ${relEntry} is forbidden inside disposable visual-gate directory`;
      }
      if (entryLstat.isFile()) {
        if (entryLstat.nlink !== 1) {
          return `hardlinked file ${relEntry} (nlink=${entryLstat.nlink}) is forbidden inside disposable visual-gate directory`;
        }
        candidateInodes.push({ dev: entryLstat.dev, ino: entryLstat.ino });
      } else if (entryLstat.isDirectory()) {
        candidateInodes.push({ dev: entryLstat.dev, ino: entryLstat.ino });
        const subErr = inspectCandidateSubtree(entryPath, relEntry, depth + 1);
        if (subErr) {
          return subErr;
        }
      } else {
        return `special non-file/non-directory entry ${relEntry} is forbidden inside disposable visual-gate directory`;
      }
    }
    return null;
  };

  const treeErr = inspectCandidateSubtree(canonicalDir, '', 0);
  if (treeErr) {
    return { ok: false, canonicalDir: null, reason: treeErr };
  }

  const candidateDbFiles = [
    dbFilename,
    `${dbFilename}-wal`,
    `${dbFilename}-shm`,
    `${dbFilename}-journal`,
  ];
  for (const fname of candidateDbFiles) {
    const fpath = path.join(canonicalDir, fname);
    try {
      const flstat = fs.lstatSync(fpath);
      if (flstat.isSymbolicLink() || !flstat.isFile() || flstat.nlink !== 1) {
        return {
          ok: false,
          canonicalDir: null,
          reason: `database file ${fname} must be an unlinked regular non-symlink file`,
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        continue;
      }
      return { ok: false, canonicalDir: null, reason: `unable to inspect database file ${fname}` };
    }
  }

  const standardDurableDbNames = new Set<string>([
    'meridian.sqlite',
    'meridian.sqlite-wal',
    'meridian.sqlite-shm',
    'meridian.sqlite-journal',
    ...candidateDbFiles,
  ]);

  const inspectDurableEntryForAlias = (durEntryPath: string): string | null => {
    let dlstat: fs.Stats;
    try {
      dlstat = fs.lstatSync(durEntryPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      return `unable to lstat durable entry ${durEntryPath}`;
    }

    if (dlstat.isSymbolicLink()) {
      const canonLinkTarget = resolveSymlinkTargetCanonicalPath(durEntryPath);
      if (!canonLinkTarget) {
        return `unable to resolve durable symbolic link ${durEntryPath}`;
      }
      if (pathsOverlapOrContain(canonicalDir, canonLinkTarget)) {
        return `durable symbolic link ${durEntryPath} points into disposable visual-gate directory`;
      }
      try {
        const targetStat = fs.statSync(durEntryPath);
        if (
          candidateInodes.some(
            (id) => id.dev === targetStat.dev && id.ino === targetStat.ino
          )
        ) {
          return `durable symbolic link target ${durEntryPath} shares inode with disposable ledger`;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return `failed to stat durable symbolic link target ${durEntryPath}`;
        }
      }
      return null;
    }

    if (candidateInodes.some((id) => id.dev === dlstat.dev && id.ino === dlstat.ino)) {
      return `durable entry ${durEntryPath} shares inode with disposable ledger`;
    }
    return null;
  };

  // Check candidate & all its canonical ancestors against previously verified durable storage inodes (protects renamed/moved durable directories):
  if (
    candidateInodes.some((id) => verifiedProtectedInodeRegistry.has(`${id.dev}:${id.ino}`))
  ) {
    return {
      ok: false,
      canonicalDir: null,
      reason: 'candidate directory shares inode with previously verified durable storage',
    };
  }
  {
    let ancCur = canonicalDir;
    for (let step = 0; step < 4096; step += 1) {
      try {
        const ast = fs.lstatSync(ancCur);
        if (verifiedProtectedInodeRegistry.has(`${ast.dev}:${ast.ino}`)) {
          return {
            ok: false,
            canonicalDir: null,
            reason: 'candidate directory overlaps previously verified durable storage inode',
          };
        }
      } catch {
        return {
          ok: false,
          canonicalDir: null,
          reason: 'unable to inspect candidate ancestor directory',
        };
      }
      if (ancCur === '/') break;
      const nxt = path.dirname(ancCur);
      if (nxt === ancCur) break;
      ancCur = nxt;
    }
  }

  const isExistingNonDirectory = (p: string): boolean => {
    try {
      return !fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };

  const explicitDurableInputs = [
    ...(options.durableRoots ?? []),
    ...activeDurableRootScopes.flat(),
  ];
  const hasExplicitRoots = options.durableRoots !== undefined;

  for (const exactHist of verifiedExactProtectedDirRegistry) {
    if (pathsOverlapOrContain(canonicalDir, exactHist)) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate directory overlaps previously verified durable storage path',
      };
    }
    let exactLstatErrCode: string | undefined;
    try {
      fs.lstatSync(exactHist);
    } catch (err) {
      exactLstatErrCode = (err as NodeJS.ErrnoException)?.code;
    }
    if (exactLstatErrCode === 'ENOENT' || exactLstatErrCode === 'ENOTDIR') {
      continue;
    }
    const exactSelfErr = inspectDurableEntryForAlias(exactHist);
    if (exactSelfErr && (!hasExplicitRoots || exactSelfErr.includes('disposable'))) {
      return { ok: false, canonicalDir: null, reason: exactSelfErr };
    }
    const canonExact = resolveCanonicalPathAllowingNonExistentLeaf(exactHist);
    if (canonExact) {
      if (pathsOverlapOrContain(canonicalDir, canonExact)) {
        return {
          ok: false,
          canonicalDir: null,
          reason: 'candidate directory overlaps previously verified durable storage path',
        };
      }
      if (!hasExplicitRoots && !isExistingNonDirectory(canonExact)) {
        try {
          const exSt = fs.lstatSync(canonExact);
          if (!exSt.isSymbolicLink() && exSt.isDirectory()) {
            const exNames = new Set<string>(standardDurableDbNames);
            for (const dName of fs.readdirSync(canonExact)) {
              exNames.add(dName);
            }
            for (const dName of exNames) {
              const aliasErr = inspectDurableEntryForAlias(
                `${canonExact === '/' ? '' : canonExact}/${dName}`
              );
              if (aliasErr) {
                return { ok: false, canonicalDir: null, reason: aliasErr };
              }
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            return {
              ok: false,
              canonicalDir: null,
              reason: 'failed to inspect previously verified durable storage directory',
            };
          }
        }
      }
    }
  }

  const durableCheckEntries: Array<{
    raw: string;
    strictRequired: boolean;
    recordOnSuccess: boolean;
  }> = [];
  const seenDurableInputs = new Set<string>();
  for (const raw of explicitDurableInputs) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const key = `req:${raw}`;
    if (seenDurableInputs.has(key)) continue;
    seenDurableInputs.add(key);
    durableCheckEntries.push({ raw, strictRequired: true, recordOnSuccess: true });
  }
  for (const hist of verifiedRawDurableRootRegistry) {
    const key = `hist:${hist}`;
    if (seenDurableInputs.has(key) || seenDurableInputs.has(`req:${hist}`)) continue;
    seenDurableInputs.add(key);
    let existsNow = false;
    try {
      fs.lstatSync(hist);
      existsNow = true;
    } catch {
      existsNow = false;
    }
    if (!existsNow) continue;
    durableCheckEntries.push({
      raw: hist,
      strictRequired: !hasExplicitRoots,
      recordOnSuccess: false,
    });
  }

  const newlyVerifiedTopRoots: string[] = [];
  for (const { raw: rawDurable, strictRequired, recordOnSuccess } of durableCheckEntries) {
    // Use `.trim()` strictly to detect blank strings; preserve exact path characters (including trailing spaces)
    // and avoid pre-symlink lexical `path.resolve` so `sym_dir/..` follows POSIX kernel order (`P1-01`)!
    if (typeof rawDurable !== 'string' || rawDurable.trim().length === 0) continue;
    const rawDurableNoTrailingSlash = anchorToCurrentCwdWithoutCollapse(rawDurable);
    const rawSelfAliasErr = inspectDurableEntryForAlias(rawDurableNoTrailingSlash);
    if (rawSelfAliasErr) {
      if (strictRequired || rawSelfAliasErr.includes('disposable')) {
        return { ok: false, canonicalDir: null, reason: rawSelfAliasErr };
      }
      continue;
    }

    const canonicalDurable = resolveCanonicalPathAllowingNonExistentLeaf(rawDurableNoTrailingSlash);
    if (!canonicalDurable) {
      if (strictRequired) {
        return {
          ok: false,
          canonicalDir: null,
          reason: 'unable to resolve canonical durable storage path',
        };
      }
      continue;
    }
    if (pathsOverlapOrContain(canonicalDir, canonicalDurable)) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate directory overlaps durable storage path',
      };
    }

    const durableDirsToInspect: string[] = [];
    let canonicalNestedLedger: string | null = null;
    let nestedDurablePdfs: string | null = null;
    if (!isExistingNonDirectory(canonicalDurable)) {
      durableDirsToInspect.push(canonicalDurable);
      const nestedLedgerRaw = `${canonicalDurable === '/' ? '' : canonicalDurable}/ledger`;
      const nestedLedgerSelfErr = inspectDurableEntryForAlias(nestedLedgerRaw);
      if (nestedLedgerSelfErr) {
        if (strictRequired || nestedLedgerSelfErr.includes('disposable')) {
          return { ok: false, canonicalDir: null, reason: nestedLedgerSelfErr };
        }
        continue;
      }
      canonicalNestedLedger = resolveCanonicalPathAllowingNonExistentLeaf(nestedLedgerRaw);
      if (!canonicalNestedLedger) {
        if (strictRequired) {
          return {
            ok: false,
            canonicalDir: null,
            reason: 'unable to resolve canonical durable ledger subdirectory',
          };
        }
        continue;
      }
      if (pathsOverlapOrContain(canonicalDir, canonicalNestedLedger)) {
        return {
          ok: false,
          canonicalDir: null,
          reason: 'candidate directory overlaps durable ledger subdirectory',
        };
      }
      if (!isExistingNonDirectory(canonicalNestedLedger)) {
        if (canonicalNestedLedger !== canonicalDurable) {
          durableDirsToInspect.push(canonicalNestedLedger);
        }
        nestedDurablePdfs = resolveCanonicalPathAllowingNonExistentLeaf(
          `${canonicalNestedLedger === '/' ? '' : canonicalNestedLedger}/pdfs`
        );
        if (nestedDurablePdfs && !durableDirsToInspect.includes(nestedDurablePdfs)) {
          if (pathsOverlapOrContain(canonicalDir, nestedDurablePdfs)) {
            return {
              ok: false,
              canonicalDir: null,
              reason: 'candidate directory overlaps durable pdf cache directory',
            };
          }
          if (!isExistingNonDirectory(nestedDurablePdfs)) {
            durableDirsToInspect.push(nestedDurablePdfs);
          }
        }
      }
    }

    for (const durDir of durableDirsToInspect) {
      const dirSelfAliasErr = inspectDurableEntryForAlias(durDir);
      if (dirSelfAliasErr) {
        if (strictRequired || dirSelfAliasErr.includes('disposable')) {
          return { ok: false, canonicalDir: null, reason: dirSelfAliasErr };
        }
        continue;
      }

      const namesToInspect = new Set<string>(standardDurableDbNames);
      try {
        const durStat = fs.lstatSync(durDir);
        if (!durStat.isSymbolicLink() && durStat.isDirectory()) {
          for (const dName of fs.readdirSync(durDir)) {
            namesToInspect.add(dName);
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          if (strictRequired) {
            return { ok: false, canonicalDir: null, reason: 'failed to inspect durable storage directory' };
          }
          continue;
        }
      }

      for (const dName of namesToInspect) {
        const aliasErr = inspectDurableEntryForAlias(`${durDir === '/' ? '' : durDir}/${dName}`);
        if (aliasErr) {
          if (strictRequired || aliasErr.includes('disposable')) {
            return { ok: false, canonicalDir: null, reason: aliasErr };
          }
        }
      }
    }
    if (
      recordOnSuccess &&
      !verifiedExactProtectedDirRegistry.has(rawDurableNoTrailingSlash) &&
      !verifiedExactProtectedDirRegistry.has(canonicalDurable)
    ) {
      newlyVerifiedTopRoots.push(rawDurableNoTrailingSlash);
    }
  }

  registerVerifiedTopLevelDurableRoots(newlyVerifiedTopRoots);
  return { ok: true, canonicalDir };
}

/**
 * Safely writes a fixture file strictly inside a verified disposable visual-gate directory (`P1-01`).
 * Never opens existing files with `O_TRUNC`: validates any existing destination via `O_RDONLY | O_NOFOLLOW`
 * and `fstatSync` (`nlink === 1`) BEFORE mutating anything, writes exclusively to a newly created sibling
 * temporary file (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`), verifies parent directory `(dev, ino)` stability,
 * and atomically renames into place.
 */
const noFollowFlagDefault = fs.constants.O_NOFOLLOW ?? 0;
const directoryFlagDefault = fs.constants.O_DIRECTORY ?? 0;

interface VerifiedFixtureParentDirHandle {
  curDir: string;
  parentStat: fs.Stats;
  parentDirFd: number;
  boundPath: (childLeafName: string) => string;
  assertChainIntact: () => void;
  close: () => void;
}

/**
 * Walks every directory component from `canonicalRoot` to `dirname(target)` verifying each ancestor is a real
 * non-symlink directory, opens a kernel-pinned `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` descriptor on the parent
 * directory, binds child mutations through `/proc/self/fd/<dirfd>/<leaf>` on Linux (`openat`/`renameat`/`unlinkat`
 * VFS pinning), and provides `assertChainIntact()` to detect any late ancestor/parent identity swap (`P1-01`).
 */
function openVerifiedFixtureParentDirectorySync(
  canonicalRoot: string,
  segments: string[],
  opLabel: 'write' | 'cleanup'
): VerifiedFixtureParentDirHandle {
  const expectedChainStats: Array<{ dirPath: string; dev: number; ino: number }> = [];
  let curDir = canonicalRoot;
  let parentDirStat = fs.lstatSync(curDir);
  if (parentDirStat.isSymbolicLink() || !parentDirStat.isDirectory()) {
    throw new Error(
      `Refusing to traverse non-directory or symlink fixture root during ${opLabel}: ${curDir}`
    );
  }
  expectedChainStats.push({ dirPath: curDir, dev: parentDirStat.dev, ino: parentDirStat.ino });

  for (let i = 0; i < segments.length - 1; i++) {
    curDir = path.join(curDir, segments[i]!);
    parentDirStat = fs.lstatSync(curDir);
    if (parentDirStat.isSymbolicLink() || !parentDirStat.isDirectory()) {
      throw new Error(
        `Refusing to traverse non-directory or symlink fixture parent during ${opLabel}: ${curDir}`
      );
    }
    expectedChainStats.push({ dirPath: curDir, dev: parentDirStat.dev, ino: parentDirStat.ino });
  }

  const parentDirFd = fs.openSync(
    curDir,
    fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
  );
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      fs.closeSync(parentDirFd);
    }
  };

  try {
    const fdStat = fs.fstatSync(parentDirFd);
    if (
      !fdStat.isDirectory() ||
      fdStat.dev !== parentDirStat.dev ||
      fdStat.ino !== parentDirStat.ino
    ) {
      throw new Error(
        `Fixture parent directory descriptor identity mismatch during ${opLabel}: ${curDir}`
      );
    }

    const procFdDir = `/proc/self/fd/${parentDirFd}`;
    let procStat: fs.Stats;
    try {
      procStat = fs.statSync(procFdDir);
    } catch (procErr) {
      throw new Error(
        `Failed to establish descriptor-bound directory handle (${procFdDir}) during ${opLabel}: ${
          procErr instanceof Error ? procErr.message : String(procErr)
        }`
      );
    }
    if (
      !procStat.isDirectory() ||
      procStat.dev !== parentDirStat.dev ||
      procStat.ino !== parentDirStat.ino
    ) {
      throw new Error(
        `Descriptor-bound directory handle (${procFdDir}) mismatched parent identity during ${opLabel}: ${curDir}`
      );
    }
    const boundDirPrefix = procFdDir;

    const assertChainIntact = () => {
      const liveFdStat = fs.fstatSync(parentDirFd);
      if (
        !liveFdStat.isDirectory() ||
        liveFdStat.dev !== parentDirStat.dev ||
        liveFdStat.ino !== parentDirStat.ino
      ) {
        throw new Error(
          `Pinned parent directory descriptor changed identity during ${opLabel}: ${curDir}`
        );
      }
      let liveProcStat: fs.Stats;
      try {
        liveProcStat = fs.statSync(procFdDir);
      } catch (procErr) {
        throw new Error(
          `Descriptor-bound directory path (${procFdDir}) became unavailable during ${opLabel}: ${
            procErr instanceof Error ? procErr.message : String(procErr)
          }`
        );
      }
      if (
        !liveProcStat.isDirectory() ||
        liveProcStat.dev !== parentDirStat.dev ||
        liveProcStat.ino !== parentDirStat.ino
      ) {
        throw new Error(
          `Descriptor-bound directory path (${procFdDir}) changed identity during ${opLabel}: ${curDir}`
        );
      }
      for (const item of expectedChainStats) {
        const liveSt = fs.lstatSync(item.dirPath);
        if (
          liveSt.isSymbolicLink() ||
          !liveSt.isDirectory() ||
          liveSt.dev !== item.dev ||
          liveSt.ino !== item.ino
        ) {
          throw new Error(
            `Fixture directory ancestor changed identity during ${opLabel}: ${item.dirPath}`
          );
        }
      }
    };

    assertChainIntact();

    return {
      curDir,
      parentStat: parentDirStat,
      parentDirFd,
      boundPath: (childLeafName: string) => `${boundDirPrefix}/${childLeafName}`,
      assertChainIntact,
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}

const linuxOPathFlag = 0o10000000;

function truncateUtf8AtCodePointBoundary(input: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  let usedBytes = 0;
  let out = '';
  for (const codePointStr of input) {
    const cpBytes = Buffer.byteLength(codePointStr, 'utf8');
    if (usedBytes + cpBytes > maxBytes) {
      break;
    }
    out += codePointStr;
    usedBytes += cpBytes;
  }
  return out;
}

function boundedAirlockPrefix(leafName: string): string {
  const truncated = truncateUtf8AtCodePointBoundary(leafName, 32).replace(/[/\\\0]/g, '_');
  return truncated.length > 0 ? truncated : 'fixture';
}

type MinimalRollbackStat = {
  dev: number;
  ino: number;
  nlink: number;
  isFile: () => boolean;
  isSymbolicLink: () => boolean;
};

function inspectRollbackStatSync(
  p: string,
  relFd?: number,
  relLeaf?: string
): MinimalRollbackStat | null {
  try {
    return fs.lstatSync(p);
  } catch {
    let pfd = -1;
    try {
      pfd = fs.openSync(p, fs.constants.O_RDONLY | noFollowFlagDefault);
      return fs.fstatSync(pfd);
    } catch {
      if (typeof relFd === 'number' && relFd >= 0 && relLeaf) {
        try {
          const stRes = cp.spawnSync(
            '/usr/bin/stat',
            ['-c', '%d|%i|%h|%F', `/proc/self/fd/3/${relLeaf}`],
            {
              stdio: ['ignore', 'pipe', 'pipe', relFd],
              encoding: 'utf8',
            }
          );
          if (stRes.status === 0 && typeof stRes.stdout === 'string') {
            const [devStr, inoStr, nlinkStr, kindRaw] = stRes.stdout.trim().split('|');
            const dev = Number(devStr);
            const ino = Number(inoStr);
            const nlink = Number(nlinkStr);
            const kind = (kindRaw ?? '').toLowerCase();
            if (Number.isFinite(dev) && Number.isFinite(ino) && Number.isFinite(nlink)) {
              const isSym = kind.includes('symbolic link');
              const isReg = !isSym && kind.includes('regular');
              return {
                dev,
                ino,
                nlink,
                isFile: () => isReg,
                isSymbolicLink: () => isSym,
              };
            }
          }
        } catch {
          // ignore kernel stat helper failure
        }
      }
      return null;
    } finally {
      if (pfd >= 0) {
        try {
          fs.closeSync(pfd);
        } catch {
          // ignore
        }
      }
    }
  }
}

function hasExclusiveDirectoryDescriptorSync(
  ownDirFd: number,
  expectedDev: number,
  expectedIno: number
): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc/self/fd');
  } catch {
    return false;
  }
  for (const entry of entries) {
    const fdNum = Number(entry);
    if (!Number.isInteger(fdNum) || fdNum < 0 || fdNum === ownDirFd) continue;
    let st: { dev: number; ino: number } | null = null;
    try {
      const fst = fs.fstatSync(fdNum);
      st = { dev: fst.dev, ino: fst.ino };
    } catch {
      try {
        const pst = fs.statSync(`/proc/self/fd/${fdNum}`);
        st = { dev: pst.dev, ino: pst.ino };
      } catch {
        st = null;
      }
    }
    if (st && st.dev === expectedDev && st.ino === expectedIno) {
      return false;
    }
  }
  return true;
}

function buildBoundedCollisionFreeLeaf(baseName: string, tag = 'alt'): string {
  const suffix = `.${tag}-${crypto.randomBytes(6).toString('hex')}`;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const maxPrefixBytes = Math.max(1, 255 - suffixBytes);
  let prefix = truncateUtf8AtCodePointBoundary(baseName, maxPrefixBytes);
  if (prefix.length === 0) {
    prefix = 'entry';
  }
  return `${prefix}${suffix}`;
}

const PY_KERNEL_INOTIFY_RENAME_WATCH = [
  'import ctypes, os, struct, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'ifd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)',
  'if ifd < 0:',
  '  os.close(3)',
  '  os.close(4)',
  '  os.write(1, b"UNAVAIL\\n")',
  '  sys.exit(0)',
  'w_src = libc.inotify_add_watch(ifd, b"/proc/self/fd/3", 0x40)',
  'w_dst = libc.inotify_add_watch(ifd, b"/proc/self/fd/4", 0x200003c0)',
  'os.close(3)',
  'if w_src < 0 or w_dst < 0:',
  '  os.close(4)',
  '  os.write(1, b"UNAVAIL\\n")',
  '  sys.exit(0)',
  'src_name = os.fsencode(sys.argv[1])',
  'dst_name = os.fsencode(sys.argv[2])',
  'events = []',
  'def drain():',
  '  raw = b""',
  '  while True:',
  '    try:',
  '      chunk = os.read(ifd, 65536)',
  '      if not chunk:',
  '        break',
  '      raw += chunk',
  '    except BlockingIOError:',
  '      break',
  '  ev = []',
  '  off = 0',
  '  while off + 16 <= len(raw):',
  '    wd, mask, cookie, length = struct.unpack_from("iIII", raw, off)',
  '    off += 16',
  '    nm = raw[off:off+length].split(b"\\x00", 1)[0]',
  '    off += length',
  '    ev.append((wd, mask, cookie, nm))',
  '  return ev',
  'def evaluate():',
  '  events.extend(drain())',
  '  from_cookies = {c for (wd, mask, c, nm) in events if c != 0 and wd == w_src and (mask & 0x40) and nm == src_name}',
  '  arr_idx = -1',
  '  for idx, (wd, mask, c, nm) in enumerate(events):',
  '    if wd == w_dst and (mask & 0x80) and nm == dst_name and c in from_cookies:',
  '      arr_idx = idx',
  '      break',
  '  if arr_idx < 0:',
  '    return b"NOOP\\n"',
  '  cur_name = dst_name',
  '  still_in_dst = True',
  '  pos = arr_idx + 1',
  '  while pos < len(events):',
  '    wd, mask, c, nm = events[pos]',
  '    if wd == w_dst and nm == cur_name:',
  '      if (mask & 0x40) and c != 0:',
  '        moved_to_idx = -1',
  '        for j in range(pos + 1, len(events)):',
  '          wd2, mask2, c2, nm2 = events[j]',
  '          if wd2 == w_dst and (mask2 & 0x80) and c2 == c:',
  '            moved_to_idx = j',
  '            cur_name = nm2',
  '            break',
  '        if moved_to_idx < 0:',
  '          still_in_dst = False',
  '          break',
  '        pos = moved_to_idx + 1',
  '        continue',
  '      elif mask & (0x40 | 0x80 | 0x100 | 0x200):',
  '        still_in_dst = False',
  '        break',
  '    pos += 1',
  '  if not still_in_dst:',
  '    return b"SUBSTITUTED\\n"',
  '  pre_len = len(events)',
  '  try:',
  '    st = os.lstat(cur_name, dir_fd=4)',
  '  except OSError:',
  '    st = None',
  '  events.extend(drain())',
  '  if st is None or any(wd == w_dst and nm == cur_name and (mask & 0x3c0) for (wd, mask, _c, nm) in events[pre_len:]):',
  '    return b"SUBSTITUTED\\n"',
  '  return f"MOVED {st.st_dev} {st.st_ino} {cur_name.hex()}\\n".encode("ascii")',
  'os.write(1, b"READY\\n")',
  'in_buf = b""',
  'while True:',
  '  try:',
  '    cmd_chunk = os.read(0, 64)',
  '  except OSError:',
  '    break',
  '  if not cmd_chunk:',
  '    break',
  '  in_buf += cmd_chunk',
  '  while b"\\n" in in_buf:',
  '    line, in_buf = in_buf.split(b"\\n", 1)',
  '    cmd = line.strip()',
  '    if cmd == b"QUERY":',
  '      os.write(1, evaluate())',
  '    elif cmd == b"QUIT":',
  '      os.close(4)',
  '      sys.exit(0)',
  'os.close(4)',
].join('\n');

interface VerifiedMovedEntryIdentity {
  dev: number;
  ino: number;
  currentLeaf: string;
}

type KernelRenameProvenanceResult =
  | { kind: 'moved'; identity: VerifiedMovedEntryIdentity }
  | { kind: 'substituted' }
  | { kind: 'noop' };

interface KernelRenameProvenanceWatch {
  querySync: () => KernelRenameProvenanceResult | null;
  cleanupSync: () => void;
}

function readPipeLineRawSync(fd: number, maxPolls = 2000): string | null {
  if (fd < 0) return null;
  const buf = Buffer.alloc(64);
  let acc = '';
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  for (let poll = 0; poll < maxPolls; poll++) {
    try {
      const n = rawFsReadSync(fd, buf, 0, buf.length, null);
      if (n === 0) {
        return acc.length > 0 ? acc.trim() : null;
      }
      acc += buf.subarray(0, n).toString('utf8');
      const nl = acc.indexOf('\n');
      if (nl >= 0) {
        return acc.slice(0, nl).trim();
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') {
        Atomics.wait(waitCell, 0, 0, 1);
        continue;
      }
      return null;
    }
  }
  return null;
}

function writePipeRawSync(fd: number, payload: string): boolean {
  if (fd < 0) return false;
  const buf = Buffer.from(payload, 'utf8');
  const waitCell = new Int32Array(new SharedArrayBuffer(4));
  let offset = 0;
  for (let poll = 0; poll < 500 && offset < buf.length; poll++) {
    try {
      offset += rawFsWriteSync(fd, buf, offset, buf.length - offset, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') {
        Atomics.wait(waitCell, 0, 0, 1);
        continue;
      }
      return false;
    }
  }
  return offset >= buf.length;
}

function startKernelRenameProvenanceWatchSync(
  srcFd: number,
  srcLeaf: string,
  dstFd: number,
  dstLeaf: string
): KernelRenameProvenanceWatch | null {
  let child: cp.ChildProcess | null = null;
  try {
    child = rawCpSpawn(
      '/usr/bin/python3',
      ['-c', PY_KERNEL_INOTIFY_RENAME_WATCH, srcLeaf, dstLeaf],
      {
        stdio: ['pipe', 'pipe', 'ignore', srcFd, dstFd],
      }
    );
    child.on('error', () => {
      // Prevent asynchronous ENOENT/EACCES watcher startup failures from terminating the process
    });
    child.stdin?.on('error', () => {
      // Ignore asynchronous stream teardown errors
    });
    child.stdout?.on('error', () => {
      // Ignore asynchronous stream teardown errors
    });
    child.unref();
  } catch {
    return null;
  }
  const activeChild = child;
  const extractStreamFd = (s: unknown): number => {
    const h = (s as { _handle?: { fd?: number } } | null | undefined)?._handle;
    return typeof h?.fd === 'number' ? h.fd : -1;
  };
  const inFd = extractStreamFd(activeChild.stdin);
  const outFd = extractStreamFd(activeChild.stdout);
  let cleaned = false;
  const cleanupSync = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (inFd >= 0 && typeof activeChild.pid === 'number' && activeChild.pid > 0) {
      try {
        writePipeRawSync(inFd, 'QUIT\n');
      } catch {
        // ignore
      }
    }
    try {
      activeChild.stdin?.destroy();
    } catch {
      // ignore
    }
    try {
      activeChild.stdout?.destroy();
    } catch {
      // ignore
    }
    if (
      typeof activeChild.pid === 'number' &&
      activeChild.pid > 0 &&
      activeChild.exitCode === null
    ) {
      try {
        activeChild.kill();
      } catch {
        // ignore
      }
    }
    try {
      activeChild.unref();
    } catch {
      // ignore
    }
  };
  if (typeof activeChild.pid !== 'number' || activeChild.pid <= 0 || inFd < 0 || outFd < 0) {
    cleanupSync();
    return null;
  }
  const banner = readPipeLineRawSync(outFd);
  if (banner !== 'READY') {
    cleanupSync();
    return null;
  }
  return {
    querySync: (): KernelRenameProvenanceResult | null => {
      if (cleaned) return null;
      if (!writePipeRawSync(inFd, 'QUERY\n')) {
        cleanupSync();
        return null;
      }
      const verdict = readPipeLineRawSync(outFd);
      if (!verdict) {
        cleanupSync();
        return null;
      }
      if (verdict.startsWith('MOVED ')) {
        const parts = verdict.split(' ');
        const dev = Number(parts[1]);
        const ino = Number(parts[2]);
        const hexLeaf = parts[3] ?? '';
        if (Number.isFinite(dev) && Number.isFinite(ino) && hexLeaf.length > 0) {
          return {
            kind: 'moved',
            identity: {
              dev,
              ino,
              currentLeaf: Buffer.from(hexLeaf, 'hex').toString('utf8'),
            },
          };
        }
        return null;
      }
      if (verdict === 'SUBSTITUTED') return { kind: 'substituted' };
      if (verdict === 'NOOP') return { kind: 'noop' };
      return null;
    },
    cleanupSync,
  };
}

type NoClobberMoveOutcome = 'moved' | 'collision_noop' | 'ambiguous';

interface NoClobberMoveResult {
  outcome: NoClobberMoveOutcome;
  helperFaulted: boolean;
  movedIdentity: VerifiedMovedEntryIdentity | null;
  slotSubstitutedAfterMove: boolean;
}

const PY_FALLBACK_RENAMEAT2 = [
  'import ctypes, os, struct, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'src = os.fsencode(sys.argv[1])',
  'dst = os.fsencode(sys.argv[2])',
  'exp_dev_s = os.environ.get("MERIDIAN_EXP_DEV")',
  'exp_ino_s = os.environ.get("MERIDIAN_EXP_INO")',
  'if exp_dev_s and exp_ino_s:',
  '  exp_dev = int(exp_dev_s)',
  '  exp_ino = int(exp_ino_s)',
  '  ifd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)',
  '  w_src = libc.inotify_add_watch(ifd, b"/proc/self/fd/3", 0x40) if ifd >= 0 else -1',
  '  w_dst = libc.inotify_add_watch(ifd, b"/proc/self/fd/4", 0x200003c0) if ifd >= 0 else -1',
  '  if ifd < 0 or w_src < 0 or w_dst < 0:',
  '    if ifd >= 0:',
  '      try: os.close(ifd)',
  '      except OSError: pass',
  '    sys.exit(18)',
  '  try:',
  '    st0 = os.lstat(src, dir_fd=3)',
  '  except OSError as ex:',
  '    if ifd >= 0:',
  '      try: os.close(ifd)',
  '      except OSError: pass',
  '    sys.exit(17 if ex.errno in (2, 17) else 1)',
  '  if st0.st_dev != exp_dev or st0.st_ino != exp_ino:',
  '    if ifd >= 0:',
  '      try: os.close(ifd)',
  '      except OSError: pass',
  '    sys.exit(18)',
  '  rc = libc.renameat2(3, src, 4, dst, 1)',
  '  e = ctypes.get_errno()',
  '  if rc != 0:',
  '    if ifd >= 0:',
  '      try: os.close(ifd)',
  '      except OSError: pass',
  '    sys.exit(17 if e in (2, 17) else 1)',
  '  if ifd >= 0 and w_src >= 0 and w_dst >= 0:',
  '    def drain():',
  '      raw = b""',
  '      while True:',
  '        try:',
  '          ch = os.read(ifd, 65536)',
  '          if not ch: break',
  '          raw += ch',
  '        except OSError:',
  '          break',
  '      ev = []',
  '      off = 0',
  '      while off + 16 <= len(raw):',
  '        wd, mask, cookie, ln = struct.unpack_from("=iIII", raw, off)',
  '        off += 16',
  '        nm = raw[off:off + ln].split(b"\\0", 1)[0]',
  '        off += ln',
  '        ev.append((wd, mask, cookie, nm))',
  '      return ev',
  '    events = drain()',
  '    from_cookies = {c for (wd, mask, c, nm) in events if c != 0 and wd == w_src and (mask & 0x40) and nm == src}',
  '    arr_idx = -1',
  '    for idx, (wd, mask, c, nm) in enumerate(events):',
  '      if wd == w_dst and (mask & 0x80) and nm == dst and c in from_cookies:',
  '        arr_idx = idx',
  '        break',
  '    if arr_idx >= 0:',
  '      cur_name = dst',
  '      still_in_dst = True',
  '      pos = arr_idx + 1',
  '      while pos < len(events):',
  '        wd, mask, c, nm = events[pos]',
  '        if wd == w_dst and nm == cur_name:',
  '          if (mask & 0x40) and c != 0:',
  '            moved_to_idx = -1',
  '            for j in range(pos + 1, len(events)):',
  '              wd2, mask2, c2, nm2 = events[j]',
  '              if wd2 == w_dst and (mask2 & 0x80) and c2 == c:',
  '                moved_to_idx = j',
  '                cur_name = nm2',
  '                break',
  '            if moved_to_idx < 0:',
  '              still_in_dst = False',
  '              break',
  '            pos = moved_to_idx + 1',
  '            continue',
  '          elif mask & (0x40 | 0x80 | 0x100 | 0x200):',
  '            still_in_dst = False',
  '            break',
  '        pos += 1',
  '      if not still_in_dst:',
  '        try: os.close(ifd)',
  '        except OSError: pass',
  '        os.write(1, b"SUBSTITUTED\\n")',
  '        sys.exit(0)',
  '      pre_len = len(events)',
  '      try:',
  '        st1 = os.lstat(cur_name, dir_fd=4)',
  '      except OSError:',
  '        st1 = None',
  '      events.extend(drain())',
  '      try: os.close(ifd)',
  '      except OSError: pass',
  '      if st1 is None or any(wd == w_dst and nm == cur_name and (mask & 0x3c0) for (wd, mask, _c, nm) in events[pre_len:]):',
  '        os.write(1, b"SUBSTITUTED\\n")',
  '        sys.exit(0)',
  '      os.write(1, f"MOVED {st1.st_dev} {st1.st_ino} {cur_name.hex()}\\n".encode("ascii"))',
  '      sys.exit(0)',
  '    try: os.close(ifd)',
  '    except OSError: pass',
  '  sys.exit(0)',
  'rc = libc.renameat2(3, src, 4, dst, 1)',
  'e = ctypes.get_errno()',
  'sys.exit(0 if rc == 0 else (17 if e in (2, 17) else 1))',
].join('\n');

function parseInlineKernelProvenanceLine(
  rawStdout: string | null | undefined
): KernelRenameProvenanceResult | null {
  if (typeof rawStdout !== 'string') return null;
  const line = rawStdout.trim();
  if (!line) return null;
  if (line === 'SUBSTITUTED') return { kind: 'substituted' };
  if (line === 'NOOP') return { kind: 'noop' };
  if (line.startsWith('MOVED ')) {
    const parts = line.split(' ');
    const dev = Number(parts[1]);
    const ino = Number(parts[2]);
    const hexLeaf = parts[3] ?? '';
    if (Number.isFinite(dev) && Number.isFinite(ino) && hexLeaf.length > 0) {
      return {
        kind: 'moved',
        identity: {
          dev,
          ino,
          currentLeaf: Buffer.from(hexLeaf, 'hex').toString('utf8'),
        },
      };
    }
  }
  return null;
}

function moveNoClobberBetweenDirsSync(
  srcFd: number,
  srcLeaf: string,
  dstFd: number,
  dstLeaf: string,
  trackProvenance = false,
  expectedSourceIdentity?: { dev: number; ino: number },
  requireSourceIdentityBeforeMove = false
): NoClobberMoveResult {
  const provWatch = trackProvenance
    ? startKernelRenameProvenanceWatchSync(srcFd, srcLeaf, dstFd, dstLeaf)
    : null;
  try {
    const skipUnguardedGnuMv = trackProvenance && provWatch === null;
    let kpMv: KernelRenameProvenanceResult | null = null;
    if (!skipUnguardedGnuMv) {
      let mvThrew = false;
      let mvRes: cp.SpawnSyncReturns<string> | null = null;
      try {
        mvRes = cp.spawnSync(
          '/usr/bin/mv',
          ['-n', '-v', '-T', `/proc/self/fd/3/${srcLeaf}`, `/proc/self/fd/4/${dstLeaf}`],
          {
            stdio: ['ignore', 'pipe', 'pipe', srcFd, dstFd],
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C' },
          }
        );
      } catch {
        mvThrew = true;
      }

      // Reconcile observed kernel rename provenance IMMEDIATELY after GNU `mv` before ever retrying against
      // a potentially changed source (`P1-01-A`)!
      kpMv = provWatch ? provWatch.querySync() : null;
      if (kpMv?.kind === 'moved') {
        return {
          outcome: 'moved',
          helperFaulted: mvThrew || !mvRes || mvRes.status !== 0,
          movedIdentity: kpMv.identity,
          slotSubstitutedAfterMove: false,
        };
      }
      if (kpMv?.kind === 'substituted') {
        return {
          outcome: 'moved',
          helperFaulted: mvThrew || !mvRes || mvRes.status !== 0,
          movedIdentity: null,
          slotSubstitutedAfterMove: true,
        };
      }

      if (!mvThrew && mvRes && mvRes.status === 0 && typeof mvRes.stdout === 'string') {
        const mvVerboseRenamed = mvRes.stdout.trim().length > 0;
        if (!mvVerboseRenamed) {
          return {
            outcome: 'collision_noop',
            helperFaulted: false,
            movedIdentity: null,
            slotSubstitutedAfterMove: false,
          };
        }
        return {
          outcome: 'moved',
          helperFaulted: false,
          movedIdentity: null,
          slotSubstitutedAfterMove: false,
        };
      }

      const mvExitedNonZeroCleanly =
        !mvThrew && mvRes !== null && typeof mvRes.status === 'number' && mvRes.status !== 0;
      const mvVerboseRenamedStdout =
        typeof mvRes?.stdout === 'string' && mvRes.stdout.trim().length > 0;
      const mvPostRenameVerboseWriteError =
        mvExitedNonZeroCleanly &&
        typeof mvRes?.stderr === 'string' &&
        /^(?:\/usr\/bin\/)?mv: write error(?:: [^'"\r\n]+)?\r?$/m.test(mvRes.stderr);
      const mvReportedPreRenameFailure =
        mvExitedNonZeroCleanly &&
        !mvVerboseRenamedStdout &&
        !mvPostRenameVerboseWriteError &&
        typeof mvRes?.stderr === 'string' &&
        mvRes.stderr.trim().length > 0;

      if (mvVerboseRenamedStdout || mvPostRenameVerboseWriteError) {
        return {
          outcome: 'moved',
          helperFaulted: mvThrew || !mvRes || mvRes.status !== 0,
          movedIdentity: null,
          slotSubstitutedAfterMove: false,
        };
      }

      if (inspectRollbackStatSync(`/proc/self/fd/${dstFd}/${dstLeaf}`, dstFd, dstLeaf) !== null) {
        if (kpMv?.kind === 'noop' || mvReportedPreRenameFailure) {
          return {
            outcome: 'collision_noop',
            helperFaulted: mvThrew || !mvRes || mvRes.status !== 0,
            movedIdentity: null,
            slotSubstitutedAfterMove: false,
          };
        }
        return {
          outcome: 'ambiguous',
          helperFaulted: true,
          movedIdentity: null,
          slotSubstitutedAfterMove: false,
        };
      }
    } else if (
      inspectRollbackStatSync(`/proc/self/fd/${dstFd}/${dstLeaf}`, dstFd, dstLeaf) !== null
    ) {
      return {
        outcome: 'collision_noop',
        helperFaulted: false,
        movedIdentity: null,
        slotSubstitutedAfterMove: false,
      };
    }

    if (trackProvenance && kpMv === null) {
      // Kernel `inotify` watcher is unavailable (`kpMv === null`): treat provenance as indeterminate
      // and prevent any unverified retry from moving a vanished or changed source (`P1-01-A`)!
      if (!expectedSourceIdentity) {
        return {
          outcome: 'ambiguous',
          helperFaulted: true,
          movedIdentity: null,
          slotSubstitutedAfterMove: false,
        };
      }
      const curSrcBeforeFallback = inspectRollbackStatSync(
        `/proc/self/fd/${srcFd}/${srcLeaf}`,
        srcFd,
        srcLeaf
      );
      if (
        !curSrcBeforeFallback ||
        curSrcBeforeFallback.dev !== expectedSourceIdentity.dev ||
        curSrcBeforeFallback.ino !== expectedSourceIdentity.ino
      ) {
        return {
          outcome: 'ambiguous',
          helperFaulted: true,
          movedIdentity: null,
          slotSubstitutedAfterMove: false,
        };
      }
    }

    // GNU `mv` did not complete a rename and `dstLeaf` is empty (including pre-rename GNU failure diagnostics
    // while source remains available, or identity-required restoration/evacuation with unavailable watcher):
    // keep `provWatch` active across the Python `renameat2` fallback (plus in-process `inotify` provenance
    // inside `PY_FALLBACK_RENAMEAT2`, NEVER restoring post-move mismatches directly from mutable `dir_fd=4`)!
    let pyThrew = false;
    let pyRes: cp.SpawnSyncReturns<string> | null = null;
    try {
      const pyEnv: NodeJS.ProcessEnv =
        trackProvenance && kpMv === null && expectedSourceIdentity
          ? {
              ...process.env,
              MERIDIAN_EXP_DEV: String(expectedSourceIdentity.dev),
              MERIDIAN_EXP_INO: String(expectedSourceIdentity.ino),
              ...(requireSourceIdentityBeforeMove ? { MERIDIAN_REQUIRE_INOTIFY: '1' } : {}),
            }
          : process.env;
      pyRes = cp.spawnSync('/usr/bin/python3', ['-c', PY_FALLBACK_RENAMEAT2, srcLeaf, dstLeaf], {
        stdio: ['ignore', 'pipe', 'pipe', srcFd, dstFd],
        encoding: 'utf8',
        env: pyEnv,
      });
    } catch {
      pyThrew = true;
    }

    const kpFallback =
      (provWatch ? provWatch.querySync() : null) ??
      (!pyThrew && pyRes ? parseInlineKernelProvenanceLine(pyRes.stdout) : null);
    if (kpFallback?.kind === 'moved') {
      return {
        outcome: 'moved',
        helperFaulted: pyThrew || !pyRes || pyRes.status !== 0,
        movedIdentity: kpFallback.identity,
        slotSubstitutedAfterMove: false,
      };
    }
    if (kpFallback?.kind === 'substituted') {
      return {
        outcome: 'moved',
        helperFaulted: pyThrew || !pyRes || pyRes.status !== 0,
        movedIdentity: null,
        slotSubstitutedAfterMove: true,
      };
    }
    if (!pyThrew && pyRes && pyRes.status === 18) {
      return {
        outcome: 'ambiguous',
        helperFaulted: true,
        movedIdentity: null,
        slotSubstitutedAfterMove: false,
      };
    }
    if (!pyThrew && pyRes && pyRes.status === 0) {
      return {
        outcome: 'moved',
        helperFaulted: false,
        movedIdentity: null,
        slotSubstitutedAfterMove: false,
      };
    }
    if (kpFallback?.kind === 'noop' || (!pyThrew && pyRes && pyRes.status === 17)) {
      return {
        outcome: 'collision_noop',
        helperFaulted: pyThrew || !pyRes || pyRes.status !== 17,
        movedIdentity: null,
        slotSubstitutedAfterMove: false,
      };
    }
    return {
      outcome: 'ambiguous',
      helperFaulted: true,
      movedIdentity: null,
      slotSubstitutedAfterMove: false,
    };
  } finally {
    provWatch?.cleanupSync();
  }
}

function setDirFdModeWithRetrySync(dirFd: number, targetMode: number): boolean {
  if (dirFd < 0) return false;
  const expected = targetMode & 0o777;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.fchmodSync(dirFd, expected);
      if ((fs.fstatSync(dirFd).mode & 0o777) === expected) {
        return true;
      }
    } catch {
      try {
        if ((fs.fstatSync(dirFd).mode & 0o777) === expected) {
          return true;
        }
      } catch {
        // retry transient `fchmodSync` failure before `/proc/self/fd` fallback
      }
    }
  }
  try {
    fs.chmodSync(`/proc/self/fd/${dirFd}`, expected);
    return (fs.fstatSync(dirFd).mode & 0o777) === expected;
  } catch {
    try {
      return (fs.fstatSync(dirFd).mode & 0o777) === expected;
    } catch {
      return false;
    }
  }
}

function setPathFdModeWithRetrySync(pathFd: number, targetMode: number): boolean {
  if (pathFd < 0) return false;
  const expected = targetMode & 0o777;
  const procPath = `/proc/self/fd/${pathFd}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.chmodSync(procPath, expected);
      if ((fs.statSync(procPath).mode & 0o777) === expected) {
        return true;
      }
    } catch {
      try {
        if ((fs.statSync(procPath).mode & 0o777) === expected) {
          return true;
        }
      } catch {
        // retry transient `chmodSync` failure
      }
    }
  }
  try {
    return (fs.statSync(procPath).mode & 0o777) === expected;
  } catch {
    return false;
  }
}

function fchmodFdToModeWithRetryOrRethrowSync(dirFd: number, targetMode: number): void {
  const expected = targetMode & 0o777;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.fchmodSync(dirFd, expected);
      if ((fs.fstatSync(dirFd).mode & 0o777) === expected) {
        return;
      }
    } catch (err) {
      lastErr = err;
      try {
        if ((fs.fstatSync(dirFd).mode & 0o777) === expected) {
          return;
        }
      } catch {
        // retry next attempt
      }
    }
  }
  if (setDirFdModeWithRetrySync(dirFd, expected)) {
    return;
  }
  throw lastErr ?? new Error(`Failed to set descriptor mode 0o${expected.toString(8)}`);
}

function chmodProcFdToModeWithRetryOrRethrowSync(
  targetFd: number,
  targetMode: number,
  useDirectFstat = false
): void {
  const expected = targetMode & 0o777;
  const procPath = `/proc/self/fd/${targetFd}`;
  const inspectActualModeSync = (): number =>
    useDirectFstat ? fs.fstatSync(targetFd).mode & 0o777 : fs.statSync(procPath).mode & 0o777;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.chmodSync(procPath, expected);
      if (inspectActualModeSync() === expected) {
        return;
      }
    } catch (err) {
      lastErr = err;
      try {
        if (inspectActualModeSync() === expected) {
          return;
        }
      } catch {
        // retry next attempt on descriptor-bound `/proc/self/fd/<fd>` path
      }
    }
  }
  throw lastErr ?? new Error(`Failed to set mode 0o${expected.toString(8)} on ${procPath}`);
}

export type DirectoryRetirementOutcome =
  | 'retired'
  | 'restored'
  | 'nonempty'
  | 'skipped'
  | 'incomplete_cleanup'
  | 'error';

const PY_PERSISTENT_RETIRE_DAEMON = [
  'import ctypes, errno, os, struct, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'def verify_non_dumpable():',
  '  if os.environ.get("MERIDIAN_TEST_FORCE_PRCTL_FAIL") == "1":',
  '    return False',
  '  try:',
  '    rc = libc.prctl(4, 0, 0, 0, 0)',
  '    dumpable = libc.prctl(3, 0, 0, 0, 0)',
  '  except Exception:',
  '    return False',
  '  if rc != 0 or dumpable != 0:',
  '    return False',
  '  try:',
  '    pst = os.lstat(f"/proc/{os.getpid()}/fd")',
  '    my_uid = os.getuid()',
  '    if (pst.st_mode & 0o077) != 0:',
  '      return False',
  '    if my_uid != 0 and pst.st_uid == my_uid:',
  '      return False',
  '  except OSError:',
  '    return False',
  '  return True',
  'if not verify_non_dumpable():',
  '  os.write(1, b"PRCTL_FAIL\\n")',
  '  sys.exit(0)',
  'O_PATH = getattr(os, "O_PATH", 0o10000000)',
  'parent_pid = int(sys.argv[1])',
  'sinks = {}',
  'all_sinks = []',
  'def read_cand_events(ifd_c):',
  '  raw = b""',
  '  while True:',
  '    try:',
  '      ch = os.read(ifd_c, 16384)',
  '      if not ch: break',
  '      raw += ch',
  '    except BlockingIOError:',
  '      break',
  '    except OSError:',
  '      return None',
  '  evs = []',
  '  off = 0',
  '  while off + 16 <= len(raw):',
  '    _wd, mask, _c, ln = struct.unpack_from("=iIII", raw, off)',
  '    off += 16',
  '    nm = raw[off:off + ln].split(b"\\0", 1)[0]',
  '    off += ln',
  '    if mask & 0x4000:',
  '      return None',
  '    evs.append((mask, nm))',
  '  return evs',
  'def drain_cand_taint(entry):',
  '  if entry["tainted"]:',
  '    return True',
  '  evs = read_cand_events(entry["ifd_cand"])',
  '  if evs is None:',
  '    entry["tainted"] = True',
  '    return True',
  '  outer_b = entry["outer_leaf"]',
  '  for mask, nm in evs:',
  '    if nm == outer_b and (mask & 0x3c0):',
  '      entry["tainted"] = True',
  '  try:',
  '    ost = os.lstat(outer_b, dir_fd=entry["cand_fd"])',
  '    if (ost.st_mode & 0o170000) != 0o040000 or ost.st_dev != entry["dev"] or ost.st_ino != entry["outer_ino"]:',
  '      entry["tainted"] = True',
  '  except OSError:',
  '    entry["tainted"] = True',
  '  return entry["tainted"]',
  'def seal_and_retire_tainted_sink(entry):',
  '  sfd = entry["sink_fd"]',
  '  if sfd >= 0:',
  '    if entry.get("s_owned"):',
  '      try: os.fchmod(sfd, 0o000)',
  '      except OSError: pass',
  '    try: os.close(sfd)',
  '    except OSError: pass',
  '    entry["sink_fd"] = -1',
  '  fd1 = entry["fd1"]',
  '  if fd1 >= 0:',
  '    if entry.get("owned"):',
  '      try: os.fchmod(fd1, 0o000)',
  '      except OSError: pass',
  '    try: os.close(fd1)',
  '    except OSError: pass',
  '    entry["fd1"] = -1',
  '  if entry["ifd_cand"] >= 0:',
  '    try: os.close(entry["ifd_cand"])',
  '    except OSError: pass',
  '    entry["ifd_cand"] = -1',
  '  if entry["cand_fd"] >= 0:',
  '    try: os.close(entry["cand_fd"])',
  '    except OSError: pass',
  '    entry["cand_fd"] = -1',
  'def resolve_posix_canonical(raw_p, max_hops=64):',
  '  if not raw_p or "\\0" in raw_p:',
  '    return None',
  '  if raw_p.startswith("/"):',
  '    cur_segs = []',
  '  else:',
  '    try:',
  '      cwd_rp = os.path.realpath(os.getcwd())',
  '    except OSError:',
  '      return None',
  '    cur_segs = [g for g in cwd_rp.split("/") if g]',
  '  queue = [g for g in raw_p.split("/") if g]',
  '  hops = 0',
  '  nonexist = 0',
  '  steps = 0',
  '  while queue:',
  '    steps += 1',
  '    if steps > 16384:',
  '      return None',
  '    seg = queue.pop(0)',
  '    if seg == "." or seg == "":',
  '      continue',
  '    if seg == "..":',
  '      if cur_segs:',
  '        cur_segs.pop()',
  '      if nonexist > 0:',
  '        nonexist -= 1',
  '      continue',
  '    if nonexist > 0:',
  '      cur_segs.append(seg)',
  '      nonexist += 1',
  '      continue',
  '    cand_p = "/" + "/".join(cur_segs + [seg])',
  '    try:',
  '      st = os.lstat(cand_p)',
  '    except OSError as ex:',
  '      if ex.errno == errno.ENOENT:',
  '        cur_segs.append(seg)',
  '        nonexist = 1',
  '        continue',
  '      return None',
  '    if (st.st_mode & 0o170000) == 0o120000:',
  '      hops += 1',
  '      if hops > max_hops:',
  '        return None',
  '      try:',
  '        target = os.readlink(cand_p)',
  '      except OSError:',
  '        return None',
  '      if not target or "\\0" in target:',
  '        return None',
  '      if target.startswith("/"):',
  '        cur_segs = []',
  '        nonexist = 0',
  '      t_segs = [g for g in target.split("/") if g]',
  '      queue = t_segs + queue',
  '      continue',
  '    if queue and (st.st_mode & 0o170000) != 0o040000:',
  '      return None',
  '    cur_segs.append(seg)',
  '  return "/" + "/".join(cur_segs)',
  'def is_existing_non_dir(p):',
  '  try:',
  '    return (os.stat(p).st_mode & 0o170000) != 0o040000',
  '  except OSError:',
  '    return False',
  'def build_forbid_sets(req_hex_csv, def_hex_csv, inodes_csv):',
  '  f_paths = set()',
  '  f_inodes = set()',
  '  if inodes_csv and inodes_csv != "-":',
  '    for pair_s in inodes_csv.split(","):',
  '      if ":" in pair_s:',
  '        ds, is_ = pair_s.split(":", 1)',
  '        try:',
  '          f_inodes.add((int(ds), int(is_)))',
  '        except ValueError:',
  '          pass',
  '  for is_req, csv_s in ((True, req_hex_csv), (False, def_hex_csv)):',
  '    if not csv_s or csv_s == "-":',
  '      continue',
  '    for h in csv_s.split(","):',
  '      if not h:',
  '        continue',
  '      exact_only = False',
  '      hex_part = h',
  '      if h.startswith("E:"):',
  '        exact_only = True',
  '        hex_part = h[2:]',
  '      elif h.startswith("R:"):',
  '        hex_part = h[2:]',
  '      try:',
  '        raw_s = bytes.fromhex(hex_part).decode("utf-8", "surrogateescape")',
  '      except ValueError:',
  '        if is_req:',
  '          return None, None',
  '        continue',
  '      if not raw_s:',
  '        continue',
  '      raw_clean = raw_s.rstrip("/") or "/"',
  '      rp_dur = resolve_posix_canonical(raw_clean)',
  '      if rp_dur is None:',
  '        if is_req:',
  '          return None, None',
  '        f_paths.add(raw_clean)',
  '        continue',
  '      if exact_only or is_existing_non_dir(rp_dur):',
  '        derived = [rp_dur]',
  '      else:',
  '        rp_ledger = resolve_posix_canonical(("" if rp_dur == "/" else rp_dur.rstrip("/")) + "/ledger")',
  '        if is_req and rp_ledger is None:',
  '          return None, None',
  '        if rp_ledger and not is_existing_non_dir(rp_ledger):',
  '          rp_pdfs = resolve_posix_canonical(("" if rp_ledger == "/" else rp_ledger.rstrip("/")) + "/pdfs")',
  '          if is_req and rp_pdfs is None:',
  '            return None, None',
  '          derived = [p for p in (rp_dur, rp_ledger, rp_pdfs) if p]',
  '        else:',
  '          derived = [p for p in (rp_dur, rp_ledger) if p]',
  '      for dp in derived:',
  '        f_paths.add(dp.rstrip("/") or "/")',
  '      for cand_p in [raw_clean] + derived:',
  '        try:',
  '          st = os.stat(cand_p)',
  '          f_inodes.add((st.st_dev, st.st_ino))',
  '        except OSError:',
  '          pass',
  '        try:',
  '          lst = os.lstat(cand_p)',
  '          if (lst.st_mode & 0o170000) != 0o120000:',
  '            f_inodes.add((lst.st_dev, lst.st_ino))',
  '        except OSError:',
  '          pass',
  '  return f_paths, f_inodes',
  'def is_cand_allowed(cand_fd, cst, f_paths, f_inodes):',
  '  if f_paths is None or f_inodes is None:',
  '    return False',
  '  if (cst.st_dev, cst.st_ino) in f_inodes:',
  '    return False',
  '  try:',
  '    resolved = os.readlink(f"/proc/self/fd/{cand_fd}")',
  '  except OSError:',
  '    return False',
  '  if not resolved.startswith("/") or resolved.endswith(" (deleted)"):',
  '    return False',
  '  try:',
  '    rp = os.path.realpath(resolved)',
  '    rst = os.stat(rp)',
  '    if rst.st_dev != cst.st_dev or rst.st_ino != cst.st_ino:',
  '      return False',
  '    root_st = os.stat("/")',
  '  except OSError:',
  '    return False',
  '  segs = [g for g in rp.split("/") if g]',
  '  if any(g.startswith("meridian-visual-gate-ledger-") for g in segs):',
  '    return False',
  '  walk_fd = -1',
  '  reached_root = False',
  '  try:',
  '    walk_fd = os.dup(cand_fd)',
  '    for _ in range(4096):',
  '      wst = os.fstat(walk_fd)',
  '      if (wst.st_dev, wst.st_ino) in f_inodes:',
  '        return False',
  '      try:',
  '        os.lstat(".meridian-disposable-visual-gate", dir_fd=walk_fd)',
  '        return False',
  '      except OSError as ex:',
  '        if ex.errno != errno.ENOENT:',
  '          return False',
  '      if wst.st_dev == root_st.st_dev and wst.st_ino == root_st.st_ino:',
  '        reached_root = True',
  '        break',
  '      nxt_fd = os.open("..", os.O_RDONLY | os.O_DIRECTORY, dir_fd=walk_fd)',
  '      os.close(walk_fd)',
  '      walk_fd = nxt_fd',
  '      nst = os.fstat(walk_fd)',
  '      if nst.st_dev == wst.st_dev and nst.st_ino == wst.st_ino:',
  '        if (nst.st_dev, nst.st_ino) in f_inodes:',
  '          return False',
  '        try:',
  '          os.lstat(".meridian-disposable-visual-gate", dir_fd=walk_fd)',
  '          return False',
  '        except OSError as ex:',
  '          if ex.errno != errno.ENOENT:',
  '            return False',
  '        if nst.st_dev == root_st.st_dev and nst.st_ino == root_st.st_ino:',
  '          reached_root = True',
  '        break',
  '  except OSError:',
  '    return False',
  '  finally:',
  '    if walk_fd >= 0:',
  '      try: os.close(walk_fd)',
  '      except OSError: pass',
  '  if not reached_root:',
  '    return False',
  '  for fp in f_paths:',
  '    if not fp:',
  '      continue',
  '    fp_clean = fp.rstrip("/") or "/"',
  '    if fp_clean == "/" or rp == fp_clean or rp.startswith(fp_clean + "/"):',
  '      return False',
  '  return True',
  'def get_sink(exp_dev, pfd, f_paths, f_inodes, env_tmp_s):',
  '  if f_paths is None or f_inodes is None:',
  '    return None',
  '  cur_entry = sinks.get(exp_dev)',
  '  if cur_entry is not None:',
  '    if drain_cand_taint(cur_entry) or cur_entry["sink_fd"] < 0:',
  '      sinks.pop(exp_dev, None)',
  '      seal_and_retire_tainted_sink(cur_entry)',
  '    else:',
  '      try:',
  '        cur_cst = os.fstat(cur_entry["cand_fd"])',
  '        cand_ok = is_cand_allowed(cur_entry["cand_fd"], cur_cst, f_paths, f_inodes)',
  '      except OSError:',
  '        cand_ok = False',
  '      if cand_ok:',
  '        return cur_entry',
  '      sinks.pop(exp_dev, None)',
  '      seal_and_retire_tainted_sink(cur_entry)',
  '  cands = []',
  '  env_tmp = env_tmp_s if env_tmp_s else os.environ.get("MERIDIAN_TMP_DIR", "")',
  '  if env_tmp:',
  '    cands.append(env_tmp)',
  '  for std_c in ("/dev/shm", "/tmp"):',
  '    if std_c not in cands:',
  '      cands.append(std_c)',
  '  try:',
  '    anc = os.path.dirname(os.readlink(f"/proc/self/fd/{pfd}"))',
  '    for _ in range(4096):',
  '      if not anc or anc == "/": break',
  '      if anc not in cands:',
  '        cands.append(anc)',
  '      nxt = os.path.dirname(anc)',
  '      if nxt == anc: break',
  '      anc = nxt',
  '  except OSError:',
  '    pass',
  '  my_uid = os.getuid()',
  '  for cand in cands:',
  '    for _att in range(3):',
  '      cand_fd = -1',
  '      ifd_cand = -1',
  '      ifd_open = -1',
  '      fd1 = -1',
  '      fd1_owned = False',
  '      pfd_s = -1',
  '      s_owned = False',
  '      sink_fd = -1',
  '      outer_leaf = b".meridian-vgsink-" + str(os.getpid()).encode("ascii") + b"-" + os.urandom(16).hex().encode("ascii")',
  '      s_name = b".s-" + os.urandom(16).hex().encode("ascii")',
  '      try:',
  '        cand_fd = os.open(cand, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '        cst = os.fstat(cand_fd)',
  '        if cst.st_dev != exp_dev or not is_cand_allowed(cand_fd, cst, f_paths, f_inodes):',
  '          os.close(cand_fd)',
  '          cand_fd = -1',
  '          break',
  '        ifd_cand = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)',
  '        ifd_open = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)',
  '        if ifd_cand < 0 or ifd_open < 0:',
  '          raise OSError(errno.EINVAL, "no inotify")',
  '        if libc.inotify_add_watch(ifd_cand, f"/proc/self/fd/{cand_fd}".encode("ascii"), 0x3c0) < 0:',
  '          raise OSError(errno.EINVAL, "no cand watch")',
  '        if read_cand_events(ifd_cand) is None:',
  '          raise OSError(errno.EINVAL, "cand pre-drain failed")',
  '        os.mkdir(outer_leaf, 0o700, dir_fd=cand_fd)',
  '        fd1 = os.open(outer_leaf, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=cand_fd)',
  '        fst1 = os.fstat(fd1)',
  '        ost1 = os.lstat(outer_leaf, dir_fd=cand_fd)',
  '        init_evs = read_cand_events(ifd_cand)',
  '        if init_evs is None:',
  '          raise OSError(errno.EACCES, "cand init overflow")',
  '        outer_evs = [m for (m, nm) in init_evs if nm == outer_leaf and (m & 0x3c0)]',
  '        if (',
  '          len(outer_evs) != 1',
  '          or (outer_evs[0] & 0x3c0) != 0x100',
  '          or (ost1.st_mode & 0o170000) != 0o040000',
  '          or ost1.st_dev != exp_dev',
  '          or ost1.st_ino != fst1.st_ino',
  '          or fst1.st_dev != exp_dev',
  '          or fst1.st_uid != my_uid',
  '          or fst1.st_nlink != 2',
  '          or (fst1.st_mode & 0o777) != 0o700',
  '        ):',
  '          raise OSError(errno.EACCES, "unowned outer")',
  '        fd1_owned = True',
  '        if libc.inotify_add_watch(ifd_open, f"/proc/self/fd/{fd1}".encode("ascii"), 0x3e0) < 0:',
  '          raise OSError(errno.EINVAL, "no open watch")',
  '        if read_cand_events(ifd_open) is None:',
  '          raise OSError(errno.EINVAL, "open pre-drain failed")',
  '        os.mkdir(s_name, 0o000, dir_fd=fd1)',
  '        pfd_s = os.open(s_name, O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd1)',
  '        pst_s = os.stat(f"/proc/self/fd/{pfd_s}")',
  '        lst_s = os.lstat(s_name, dir_fd=fd1)',
  '        os.fchmod(fd1, 0o000)',
  '        if (os.fstat(fd1).st_mode & 0o777) != 0o000:',
  '          raise OSError(errno.EINVAL, "seal failed")',
  '        open_evs = read_cand_events(ifd_open)',
  '        os.close(ifd_open)',
  '        ifd_open = -1',
  '        if open_evs is None:',
  '          raise OSError(errno.EACCES, "inner watch overflow")',
  '        s_evs = [m for (m, nm) in open_evs if nm == s_name and (m & 0x3c0)]',
  '        other_mut = any(nm != s_name and (m & 0x3c0) for (m, nm) in open_evs)',
  '        leaked = any(m & 0x20 for (m, _nm) in open_evs)',
  '        if (',
  '          leaked',
  '          or other_mut',
  '          or len(s_evs) != 1',
  '          or (s_evs[0] & 0x3c0) != 0x100',
  '          or (lst_s.st_mode & 0o170000) != 0o040000',
  '          or lst_s.st_dev != exp_dev',
  '          or lst_s.st_ino != pst_s.st_ino',
  '          or (pst_s.st_mode & 0o170000) != 0o040000',
  '          or pst_s.st_dev != exp_dev',
  '          or pst_s.st_uid != my_uid',
  '          or pst_s.st_nlink != 2',
  '          or (pst_s.st_mode & 0o777) != 0o000',
  '        ):',
  '          raise OSError(errno.EACCES, "unowned inner")',
  '        s_owned = True',
  '        os.chmod(f"/proc/self/fd/{pfd_s}", 0o700)',
  '        sink_fd = os.open(f"/proc/self/fd/{pfd_s}", os.O_RDONLY | os.O_DIRECTORY)',
  '        sst = os.fstat(sink_fd)',
  '        if (sst.st_mode & 0o170000) != 0o040000 or sst.st_dev != exp_dev or sst.st_ino != pst_s.st_ino:',
  '          s_owned = False',
  '          raise OSError(errno.EACCES, "inner fd mismatch")',
  '        os.close(pfd_s)',
  '        pfd_s = -1',
  '        entry = {',
  '          "dev": exp_dev,',
  '          "cand_fd": cand_fd,',
  '          "ifd_cand": ifd_cand,',
  '          "outer_leaf": outer_leaf,',
  '          "outer_ino": fst1.st_ino,',
  '          "inner_ino": pst_s.st_ino,',
  '          "fd1": fd1,',
  '          "owned": True,',
  '          "s_owned": True,',
  '          "s_name": s_name,',
  '          "sink_fd": sink_fd,',
  '          "tainted": False,',
  '        }',
  '        if drain_cand_taint(entry):',
  '          seal_and_retire_tainted_sink(entry)',
  '          continue',
  '        sinks[exp_dev] = entry',
  '        all_sinks.append(entry)',
  '        return entry',
  '      except OSError:',
  '        if ifd_open >= 0:',
  '          try: os.close(ifd_open)',
  '          except OSError: pass',
  '        if sink_fd >= 0:',
  '          if s_owned:',
  '            try: os.fchmod(sink_fd, 0o000)',
  '            except OSError: pass',
  '          try: os.close(sink_fd)',
  '          except OSError: pass',
  '        if pfd_s >= 0:',
  '          if s_owned:',
  '            try: os.chmod(f"/proc/self/fd/{pfd_s}", 0o000)',
  '            except OSError: pass',
  '          try: os.close(pfd_s)',
  '          except OSError: pass',
  '        if fd1 >= 0:',
  '          if fd1_owned:',
  '            try: os.fchmod(fd1, 0o000)',
  '            except OSError: pass',
  '          try: os.close(fd1)',
  '          except OSError: pass',
  '        if ifd_cand >= 0:',
  '          try: os.close(ifd_cand)',
  '          except OSError: pass',
  '        if cand_fd >= 0:',
  '          try: os.close(cand_fd)',
  '          except OSError: pass',
  '        continue',
  '  return None',
  'def handle_retire(pfd, leaf, exp_dev, exp_ino, f_paths, f_inodes, env_tmp_s):',
  '  try:',
  '    st0 = os.lstat(leaf, dir_fd=pfd)',
  '  except OSError:',
  '    return b"SKIP\\n"',
  '  if (st0.st_mode & 0o170000) != 0o040000 or st0.st_dev != exp_dev or st0.st_ino != exp_ino:',
  '    return b"SKIP\\n"',
  '  entry = get_sink(exp_dev, pfd, f_paths, f_inodes, env_tmp_s)',
  '  if entry is None:',
  '    return b"SKIP\\n"',
  '  sink_fd = entry["sink_fd"]',
  '  t_name = b".t-" + os.urandom(16).hex().encode("ascii")',
  '  if libc.renameat2(pfd, leaf, sink_fd, t_name, 1) != 0:',
  '    return b"SKIP\\n"',
  '  def restore_back():',
  '    if libc.renameat2(sink_fd, t_name, pfd, leaf, 1) == 0:',
  '      return True',
  '    for _ in range(4):',
  '      alt = leaf[:180] + b".preserved-" + os.urandom(6).hex().encode("ascii")',
  '      if libc.renameat2(sink_fd, t_name, pfd, alt, 1) == 0:',
  '        return True',
  '    return False',
  '  dfd = -1',
  '  try:',
  '    st2 = os.lstat(t_name, dir_fd=sink_fd)',
  '    if (st2.st_mode & 0o170000) != 0o040000 or st2.st_dev != exp_dev or st2.st_ino != exp_ino:',
  '      ok_r = restore_back()',
  '      return b"RESTORED\\n" if ok_r else b"INCOMPLETE\\n"',
  '    dfd = os.open(t_name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=sink_fd)',
  '    fst = os.fstat(dfd)',
  '    empty = (fst.st_dev == exp_dev and fst.st_ino == exp_ino and len(os.listdir(dfd)) == 0)',
  '    if empty:',
  '      os.rmdir(t_name, dir_fd=sink_fd)',
  '      os.close(dfd)',
  '      dfd = -1',
  '      sink_clean = (len(os.listdir(sink_fd)) == 0)',
  '      tainted_now = drain_cand_taint(entry)',
  '      if tainted_now:',
  '        sinks.pop(exp_dev, None)',
  '        seal_and_retire_tainted_sink(entry)',
  '        return b"INCOMPLETE\\n"',
  '      return b"DONE\\n" if sink_clean else b"INCOMPLETE\\n"',
  '    else:',
  '      os.close(dfd)',
  '      dfd = -1',
  '      ok_r = restore_back()',
  '      return b"NONEMPTY\\n" if ok_r else b"INCOMPLETE\\n"',
  '  except OSError:',
  '    if dfd >= 0:',
  '      try: os.close(dfd)',
  '      except OSError: pass',
  '    restore_back()',
  '    return b"ERR\\n"',
  'os.write(1, b"READY\\n")',
  'in_buf = b""',
  'try:',
  '  while True:',
  '    try:',
  '      ch = os.read(0, 8192)',
  '    except OSError:',
  '      break',
  '    if not ch:',
  '      break',
  '    in_buf += ch',
  '    while b"\\n" in in_buf:',
  '      raw_line, in_buf = in_buf.split(b"\\n", 1)',
  '      line_s = raw_line.strip().decode("ascii", "replace")',
  '      if not line_s:',
  '        continue',
  '      if line_s == "QUIT":',
  '        in_buf = b""',
  '        raise SystemExit(0)',
  '      parts = line_s.split(" ")',
  '      if len(parts) != 12 or parts[0] != "RET":',
  '        os.write(1, b"ERR\\n")',
  '        continue',
  '      pfd = -1',
  '      try:',
  '        pfd_num = int(parts[1])',
  '        ppath_hex = parts[2]',
  '        p_dev = int(parts[3])',
  '        p_ino = int(parts[4])',
  '        leaf_b = bytes.fromhex(parts[5])',
  '        e_dev = int(parts[6])',
  '        e_ino = int(parts[7])',
  '        f_paths, f_inodes = build_forbid_sets(parts[8], parts[9], parts[10])',
  '        env_tmp_s = "" if parts[11] == "-" else bytes.fromhex(parts[11]).decode("utf-8", "surrogateescape")',
  '        try:',
  '          pfd = os.open(f"/proc/{parent_pid}/fd/{pfd_num}", os.O_RDONLY | os.O_DIRECTORY)',
  '        except OSError:',
  '          pfd = -1',
  '        if pfd >= 0:',
  '          pst = os.fstat(pfd)',
  '          if (pst.st_mode & 0o170000) != 0o040000 or pst.st_dev != p_dev or pst.st_ino != p_ino:',
  '            os.close(pfd)',
  '            pfd = -1',
  '        if pfd < 0 and ppath_hex != "-":',
  '          ppath_b = bytes.fromhex(ppath_hex)',
  '          pfd = os.open(ppath_b, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  '          pst = os.fstat(pfd)',
  '          if (pst.st_mode & 0o170000) != 0o040000 or pst.st_dev != p_dev or pst.st_ino != p_ino:',
  '            os.close(pfd)',
  '            pfd = -1',
  '        if pfd < 0:',
  '          os.write(1, b"SKIP\\n")',
  '          continue',
  '        verdict = handle_retire(pfd, leaf_b, e_dev, e_ino, f_paths, f_inodes, env_tmp_s)',
  '        os.write(1, verdict)',
  '      except Exception:',
  '        try: os.write(1, b"SKIP\\n")',
  '        except OSError: pass',
  '      finally:',
  '        if pfd >= 0:',
  '          try: os.close(pfd)',
  '          except OSError: pass',
  'except SystemExit:',
  '  pass',
  'finally:',
  '  for entry in all_sinks:',
  '    seal_and_retire_tainted_sink(entry)',
  '  meta = ",".join(f"{e[\'dev\']}:{e[\'outer_ino\']}:{e[\'inner_ino\']}" for e in all_sinks)',
  '  try: os.write(1, f"BYE {meta}\\n".encode("ascii") if meta else b"BYE\\n")',
  '  except OSError: pass',
].join('\n');

export interface RetiredSinkRecord {
  dev: number;
  outerIno: number;
  innerIno: number;
}

interface PersistentRetireDaemonHandle {
  inFd: number;
  outFd: number;
  pid: number;
  shutdownSync: () => RetiredSinkRecord[];
}

let activePersistentRetireDaemon: PersistentRetireDaemonHandle | null = null;
let retireDaemonExitHookRegistered = false;

export function shutdownPersistentRetireDaemonSync(): RetiredSinkRecord[] {
  const cur = activePersistentRetireDaemon;
  activePersistentRetireDaemon = null;
  return cur ? cur.shutdownSync() : [];
}

function ensurePersistentRetireDaemonSync(): PersistentRetireDaemonHandle | null {
  if (activePersistentRetireDaemon) {
    try {
      process.kill(activePersistentRetireDaemon.pid, 0);
      return activePersistentRetireDaemon;
    } catch {
      activePersistentRetireDaemon = null;
    }
  }
  let child: cp.ChildProcess | null = null;
  try {
    child = rawCpSpawn(
      '/usr/bin/python3',
      ['-c', PY_PERSISTENT_RETIRE_DAEMON, String(process.pid)],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    );
    child.on('error', () => {
      // Ignore asynchronous helper startup failure; preserving an empty 0o700 airlock directory is safe
    });
    child.stdin?.on('error', () => {
      // Ignore asynchronous stream teardown errors
    });
    child.stdout?.on('error', () => {
      // Ignore asynchronous stream teardown errors
    });
    child.unref();
    (child.stdin as unknown as { unref?: () => void; _handle?: { unref?: () => void } } | null)?.unref?.();
    (child.stdin as unknown as { _handle?: { unref?: () => void } } | null)?._handle?.unref?.();
    (child.stdout as unknown as { unref?: () => void; _handle?: { unref?: () => void } } | null)?.unref?.();
    (child.stdout as unknown as { _handle?: { unref?: () => void } } | null)?._handle?.unref?.();
  } catch {
    return null;
  }
  const activeChild = child;
  const inFd =
    typeof (activeChild.stdin as { _handle?: { fd?: number } } | null)?._handle?.fd === 'number'
      ? (activeChild.stdin as unknown as { _handle: { fd: number } })._handle.fd
      : -1;
  const outFd =
    typeof (activeChild.stdout as { _handle?: { fd?: number } } | null)?._handle?.fd === 'number'
      ? (activeChild.stdout as unknown as { _handle: { fd: number } })._handle.fd
      : -1;
  let shut = false;
  const retiredRecords: RetiredSinkRecord[] = [];
  const shutdownSync = (): RetiredSinkRecord[] => {
    if (shut) return retiredRecords;
    shut = true;
    let gotBye = false;
    if (inFd >= 0 && outFd >= 0 && typeof activeChild.pid === 'number' && activeChild.pid > 0) {
      try {
        if (writePipeRawSync(inFd, 'QUIT\n')) {
          const byeLine = readPipeLineRawSync(outFd, 400);
          if (byeLine === 'BYE' || (typeof byeLine === 'string' && byeLine.startsWith('BYE '))) {
            gotBye = true;
            const rawMeta = byeLine.slice(4).trim();
            if (rawMeta.length > 0) {
              for (const tok of rawMeta.split(',')) {
                const [dS, oS, iS] = tok.split(':');
                const dev = Number(dS);
                const outerIno = Number(oS);
                const innerIno = Number(iS);
                if (
                  Number.isFinite(dev) &&
                  Number.isFinite(outerIno) &&
                  Number.isFinite(innerIno)
                ) {
                  retiredRecords.push({ dev, outerIno, innerIno });
                }
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }
    try {
      activeChild.stdin?.destroy();
    } catch {
      // ignore
    }
    try {
      activeChild.stdout?.destroy();
    } catch {
      // ignore
    }
    if (!gotBye && typeof activeChild.pid === 'number' && activeChild.pid > 0) {
      for (let w = 0; w < 20; w++) {
        if (activeChild.exitCode !== null) break;
        try {
          process.kill(activeChild.pid, 0);
        } catch {
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      }
      if (activeChild.exitCode === null) {
        try {
          activeChild.kill();
        } catch {
          // ignore
        }
      }
    }
    try {
      activeChild.unref();
    } catch {
      // ignore
    }
    return retiredRecords;
  };

  if (typeof activeChild.pid !== 'number' || activeChild.pid <= 0 || inFd < 0 || outFd < 0) {
    shutdownSync();
    return null;
  }
  const banner = readPipeLineRawSync(outFd);
  if (banner !== 'READY') {
    shutdownSync();
    return null;
  }
  const handle: PersistentRetireDaemonHandle = {
    inFd,
    outFd,
    pid: activeChild.pid,
    shutdownSync,
  };
  activePersistentRetireDaemon = handle;
  if (!retireDaemonExitHookRegistered) {
    retireDaemonExitHookRegistered = true;
    process.once('exit', () => {
      shutdownPersistentRetireDaemonSync();
    });
  }
  return handle;
}

function buildForbiddenDurableRootsHexPair(
  durableRootsOrOptions?: readonly string[] | { durableRoots?: readonly string[] }
): { reqHexCsv: string; defHexCsv: string; inodesCsv: string; envTmpHex: string } {
  const explicit = Array.isArray(durableRootsOrOptions)
    ? durableRootsOrOptions
    : (durableRootsOrOptions as { durableRoots?: readonly string[] } | undefined)?.durableRoots ??
      [];
  const requiredRaw = [...explicit, ...activeDurableRootScopes.flat()]
    .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
    .map(anchorToCurrentCwdWithoutCollapse);
  const home = anchorToCurrentCwdWithoutCollapse(os.homedir());
  const homePrefix = home === '/' ? '' : home;
  const defaultTopRootsRaw: string[] = [
    ...verifiedRawDurableRootRegistry,
    `${homePrefix}/.config/meridian-workbench`,
    `${homePrefix}/.config/Meridian Workbench`,
  ];
  if (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim().length > 0) {
    const xdgAnchored = anchorToCurrentCwdWithoutCollapse(process.env.XDG_CONFIG_HOME);
    const xdgPrefix = xdgAnchored === '/' ? '' : xdgAnchored;
    defaultTopRootsRaw.push(
      `${xdgPrefix}/meridian-workbench`,
      `${xdgPrefix}/Meridian Workbench`
    );
  }
  if (process.env.MERIDIAN_USER_DATA_DIR && process.env.MERIDIAN_USER_DATA_DIR.trim().length > 0) {
    defaultTopRootsRaw.push(anchorToCurrentCwdWithoutCollapse(process.env.MERIDIAN_USER_DATA_DIR));
  }
  const encodeCsv = (items: readonly string[], prefix = ''): string => {
    const uniqueHex = new Set<string>();
    for (const raw of items) {
      if (typeof raw !== 'string' || raw.trim().length === 0) continue;
      uniqueHex.add(`${prefix}${Buffer.from(raw, 'utf8').toString('hex')}`);
    }
    return uniqueHex.size > 0 ? Array.from(uniqueHex).join(',') : '-';
  };
  const defTokens: string[] = [];
  for (const r of defaultTopRootsRaw) {
    if (typeof r === 'string' && r.trim().length > 0) {
      defTokens.push(`R:${Buffer.from(r, 'utf8').toString('hex')}`);
    }
  }
  for (const ex of verifiedExactProtectedDirRegistry) {
    if (typeof ex === 'string' && ex.trim().length > 0) {
      defTokens.push(`E:${Buffer.from(ex, 'utf8').toString('hex')}`);
    }
  }
  const uniqueDefTokens = Array.from(new Set(defTokens));
  const inodesCsv =
    verifiedProtectedInodeRegistry.size > 0
      ? Array.from(verifiedProtectedInodeRegistry.keys()).join(',')
      : '-';
  const rawEnvTmp = process.env.MERIDIAN_TMP_DIR;
  const envTmpAnchored =
    typeof rawEnvTmp === 'string' && rawEnvTmp.trim().length > 0
      ? anchorToCurrentCwdWithoutCollapse(rawEnvTmp)
      : '';
  const envTmpHex =
    envTmpAnchored.length > 0 ? Buffer.from(envTmpAnchored, 'utf8').toString('hex') : '-';
  return {
    reqHexCsv: encodeCsv(requiredRaw),
    defHexCsv: uniqueDefTokens.length > 0 ? uniqueDefTokens.join(',') : '-',
    inodesCsv,
    envTmpHex,
  };
}

export function retireOwnedEmptyDirectorySync(
  parentDirFd: number,
  dirLeaf: string,
  expectedDev: number,
  expectedIno: number,
  durableRootsOrOptions?: readonly string[] | { durableRoots?: readonly string[] }
): DirectoryRetirementOutcome {
  const boundOrig = `/proc/self/fd/${parentDirFd}/${dirLeaf}`;
  try {
    const curSt = fs.lstatSync(boundOrig);
    if (
      curSt.isSymbolicLink() ||
      !curSt.isDirectory() ||
      curSt.dev !== expectedDev ||
      curSt.ino !== expectedIno
    ) {
      return 'skipped';
    }
    if (fs.readdirSync(boundOrig).length !== 0) {
      return 'nonempty';
    }
  } catch {
    return 'skipped';
  }
  if (process.env.MERIDIAN_TEST_FORCE_PRCTL_FAIL === '1') {
    shutdownPersistentRetireDaemonSync();
  }
  let parentSt: fs.Stats;
  try {
    parentSt = rawFsFstatSync(parentDirFd);
    if (!parentSt.isDirectory()) {
      return 'skipped';
    }
  } catch {
    return 'skipped';
  }
  let parentPathHex = '-';
  try {
    const rawLink = rawFsReadlinkSync(
      Buffer.from(`/proc/self/fd/${parentDirFd}`, 'utf8'),
      'buffer'
    );
    if (
      rawLink.length > 0 &&
      rawLink[0] === 0x2f &&
      !rawLink.toString('utf8').endsWith(' (deleted)')
    ) {
      parentPathHex = rawLink.toString('hex');
    }
  } catch {
    parentPathHex = '-';
  }
  const daemon = ensurePersistentRetireDaemonSync();
  if (!daemon) {
    return 'skipped';
  }
  const leafHex = Buffer.from(dirLeaf, 'utf8').toString('hex');
  if (leafHex.length === 0) {
    return 'skipped';
  }
  const { reqHexCsv, defHexCsv, inodesCsv, envTmpHex } =
    buildForbiddenDurableRootsHexPair(durableRootsOrOptions);
  const req = `RET ${parentDirFd} ${parentPathHex} ${parentSt.dev} ${parentSt.ino} ${leafHex} ${expectedDev} ${expectedIno} ${reqHexCsv} ${defHexCsv} ${inodesCsv} ${envTmpHex}\n`;
  if (!writePipeRawSync(daemon.inFd, req)) {
    shutdownPersistentRetireDaemonSync();
    return 'skipped';
  }
  const line = readPipeLineRawSync(daemon.outFd);
  if (!line) {
    shutdownPersistentRetireDaemonSync();
    return 'skipped';
  }
  if (line === 'DONE') return 'retired';
  if (line === 'RESTORED') return 'restored';
  if (line === 'NONEMPTY') return 'nonempty';
  if (line === 'INCOMPLETE') return 'incomplete_cleanup';
  if (line === 'ERR') return 'error';
  return 'skipped';
}

interface VerifiedRescueDirInfo {
  leaf: string;
  dev: number;
  ino: number;
}

function evacuateNonEmptyInnerBeforeSealSync(
  parentDirFd: number,
  innerDirFd: number,
  leafName: string,
  existingRescue: VerifiedRescueDirInfo | null = null
): { emptyAfterEvac: boolean; rescue: VerifiedRescueDirInfo | null } {
  let entries: string[];
  try {
    entries = fs.readdirSync(`/proc/self/fd/${innerDirFd}`);
  } catch {
    return { emptyAfterEvac: false, rescue: existingRescue };
  }
  if (entries.length === 0) {
    return { emptyAfterEvac: true, rescue: existingRescue };
  }

  let activeRescue: VerifiedRescueDirInfo | null = existingRescue;
  let rescueFd = -1;
  try {
    if (activeRescue) {
      const boundExisting = `/proc/self/fd/${parentDirFd}/${activeRescue.leaf}`;
      const exSt = fs.lstatSync(boundExisting);
      if (
        exSt.isSymbolicLink() ||
        !exSt.isDirectory() ||
        exSt.dev !== activeRescue.dev ||
        exSt.ino !== activeRescue.ino
      ) {
        activeRescue = null;
      } else {
        rescueFd = fs.openSync(
          boundExisting,
          fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
        );
        const exFdSt = fs.fstatSync(rescueFd);
        if (
          !exFdSt.isDirectory() ||
          exFdSt.dev !== activeRescue.dev ||
          exFdSt.ino !== activeRescue.ino
        ) {
          fs.closeSync(rescueFd);
          rescueFd = -1;
          activeRescue = null;
        }
      }
    }

    if (!activeRescue) {
      for (let rescueAttempt = 0; rescueAttempt < 8; rescueAttempt++) {
        const candLeaf = `.${boundedAirlockPrefix(leafName)}.vg-preserved-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
        const candBound = `/proc/self/fd/${parentDirFd}/${candLeaf}`;
        let createdByUs = false;
        try {
          fs.mkdirSync(candBound, { mode: 0o700 });
          createdByUs = true;
        } catch (mkErr) {
          if ((mkErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
            continue;
          }
          return { emptyAfterEvac: false, rescue: null };
        }
        if (!createdByUs) {
          continue;
        }
        let candFd = -1;
        try {
          const candSt = fs.lstatSync(candBound);
          if (
            candSt.isSymbolicLink() ||
            !candSt.isDirectory() ||
            candSt.nlink !== 2 ||
            (candSt.mode & 0o777) !== 0o700
          ) {
            continue;
          }
          candFd = fs.openSync(
            candBound,
            fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
          );
          const candFdSt = fs.fstatSync(candFd);
          if (
            !candFdSt.isDirectory() ||
            candFdSt.nlink !== 2 ||
            candFdSt.dev !== candSt.dev ||
            candFdSt.ino !== candSt.ino
          ) {
            fs.closeSync(candFd);
            candFd = -1;
            continue;
          }
          activeRescue = { leaf: candLeaf, dev: candFdSt.dev, ino: candFdSt.ino };
          rescueFd = candFd;
          candFd = -1;
          break;
        } finally {
          if (candFd >= 0) {
            try {
              fs.closeSync(candFd);
            } catch {
              // ignore
            }
          }
        }
      }
    }

    if (!activeRescue || rescueFd < 0) {
      return { emptyAfterEvac: false, rescue: null };
    }

      // Drain multiple waves of concurrent entries (`duringEvac` / `atSealThenDuringEvac` / `multi` / 243..255-byte repeated names)
      // while outer directory remains sealed!
      for (let pass = 0; pass < 32; pass++) {
        const waveEntries =
          pass === 0 ? entries : fs.readdirSync(`/proc/self/fd/${innerDirFd}`);
        if (waveEntries.length === 0) {
          break;
        }
        for (const name of waveEntries) {
          moveNoClobberBetweenDirsSync(innerDirFd, name, rescueFd, name);
          for (
            let altTry = 0;
            altTry < 4 &&
            inspectRollbackStatSync(`/proc/self/fd/${innerDirFd}/${name}`, innerDirFd, name) !==
              null;
            altTry++
          ) {
            const altName = buildBoundedCollisionFreeLeaf(name, 'evac');
            moveNoClobberBetweenDirsSync(innerDirFd, name, rescueFd, altName);
          }
        }
      }
  } catch {
    // ignore partial evacuation failure; remaining check below stays conservative
  } finally {
    if (rescueFd >= 0) {
      try {
        fs.closeSync(rescueFd);
      } catch {
        // ignore
      }
      rescueFd = -1;
    }
  }

  if (activeRescue) {
    const boundRescue = `/proc/self/fd/${parentDirFd}/${activeRescue.leaf}`;
    try {
      const checkSt = fs.lstatSync(boundRescue);
      if (
        !checkSt.isSymbolicLink() &&
        checkSt.isDirectory() &&
        checkSt.dev === activeRescue.dev &&
        checkSt.ino === activeRescue.ino &&
        fs.readdirSync(boundRescue).length === 0
      ) {
        fs.rmdirSync(boundRescue);
        activeRescue = null;
      }
    } catch {
      // ignore
    }
  }

  try {
    return {
      emptyAfterEvac: fs.readdirSync(`/proc/self/fd/${innerDirFd}`).length === 0,
      rescue: activeRescue,
    };
  } catch {
    return { emptyAfterEvac: false, rescue: activeRescue };
  }
}

function finalizeRescuePlacementSync(
  parentDirFd: number,
  rescue: VerifiedRescueDirInfo | null,
  outerAirFd: number,
  innerName: string,
  canPlaceIntoOuter: boolean
): void {
  if (!rescue) return;
  const boundRescue = `/proc/self/fd/${parentDirFd}/${rescue.leaf}`;
  try {
    const curSt = fs.lstatSync(boundRescue);
    if (
      curSt.isSymbolicLink() ||
      !curSt.isDirectory() ||
      curSt.dev !== rescue.dev ||
      curSt.ino !== rescue.ino
    ) {
      return;
    }
    if (fs.readdirSync(boundRescue).length === 0) {
      fs.rmdirSync(boundRescue);
      return;
    }
  } catch {
    return;
  }
  if (canPlaceIntoOuter && outerAirFd >= 0) {
    moveNoClobberBetweenDirsSync(parentDirFd, rescue.leaf, outerAirFd, innerName);
  }
}

function teardownSealedAirlockPairSync(options: {
  parentDirFd: number;
  leafName: string;
  outerAirFd: number;
  boundOuterPath: string;
  outerCreated: boolean;
  outerLocked: boolean;
  outerSameInode: boolean;
  innerCreated: boolean;
  innerName: string;
  innerDirFd: number;
  innerInitialSealedZero: boolean;
}): void {
  const {
    parentDirFd,
    leafName,
    boundOuterPath,
    outerCreated,
    outerSameInode,
    innerName,
  } = options;
  let {
    outerAirFd,
    outerLocked,
    innerCreated,
    innerDirFd,
  } = options;
  let innerSealedZero = options.innerInitialSealedZero;
  let activeRescue: VerifiedRescueDirInfo | null = null;

  // Reconcile actual kernel descriptor modes at teardown entry (`sealLost`) so post-effect exceptions
  // never leave `outerLocked` or `innerSealedZero` out of sync with live VFS state!
  if (outerAirFd >= 0) {
    try {
      outerLocked = (fs.fstatSync(outerAirFd).mode & 0o777) === 0o000;
    } catch {
      // keep passed `outerLocked`
    }
  }
  if (innerDirFd >= 0) {
    try {
      innerSealedZero = (fs.fstatSync(innerDirFd).mode & 0o777) === 0o000;
    } catch {
      // keep passed `innerSealedZero`
    }
  }

  try {
    for (let drainRound = 0; drainRound < 16; drainRound++) {
      if (innerDirFd >= 0) {
        try {
          if (drainRound > 0 && outerLocked) {
            if (!setDirFdModeWithRetrySync(innerDirFd, 0o700)) {
              innerSealedZero = (fs.fstatSync(innerDirFd).mode & 0o777) === 0o000;
              break;
            }
            innerSealedZero = false;
          }
          const evac = evacuateNonEmptyInnerBeforeSealSync(
            parentDirFd,
            innerDirFd,
            leafName,
            activeRescue
          );
          activeRescue = evac.rescue;
          if (evac.emptyAfterEvac) {
            innerSealedZero = setDirFdModeWithRetrySync(innerDirFd, 0o000);
          } else {
            innerSealedZero = false;
            if (outerLocked && drainRound < 15) {
              continue;
            }
          }
        } catch {
          innerSealedZero = false;
        }
      }

      const canUnlockOuter = !innerCreated || innerSealedZero;
      if (!outerLocked && innerCreated && innerSealedZero && outerAirFd >= 0) {
        try {
          fs.rmdirSync(`/proc/self/fd/${outerAirFd}/${innerName}`);
          innerCreated = false;
          break;
        } catch (earlyRmErr) {
          if ((earlyRmErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
            innerCreated = false;
            break;
          }
        }
      }

      if (!canUnlockOuter) {
        break;
      }

      if (outerLocked && outerAirFd >= 0) {
        if (outerSameInode) {
          if (setDirFdModeWithRetrySync(outerAirFd, 0o700)) {
            outerLocked = false;
          } else {
            break;
          }
        } else if (innerCreated && innerSealedZero) {
          if (setDirFdModeWithRetrySync(outerAirFd, 0o700)) {
            outerLocked = false;
            try {
              fs.rmdirSync(`/proc/self/fd/${outerAirFd}/${innerName}`);
              innerCreated = false;
            } catch (rmMovedErr) {
              if ((rmMovedErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
                innerCreated = false;
              }
            }
            if (innerCreated) {
              outerLocked = setDirFdModeWithRetrySync(outerAirFd, 0o000);
            }
          }
          break;
        }
      }

      if (innerCreated && innerSealedZero && outerAirFd >= 0 && outerSameInode) {
        let retiredInner = false;
        try {
          fs.rmdirSync(`/proc/self/fd/${outerAirFd}/${innerName}`);
          retiredInner = true;
          innerCreated = false;
        } catch (rmErr) {
          const code = (rmErr as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') {
            retiredInner = true;
            innerCreated = false;
          }
        }
        if (retiredInner) {
          break;
        }
        // Late entry arrived immediately before sealing (`atSeal`):
        // re-seal `outerAirFd` to `0o000` FIRST (with verified retry handling) so `min(mode(outer), mode(inner)) === 0o000`
        // holds continuously while reopening and draining the inner directory in the next round!
        if (innerDirFd >= 0 && drainRound < 15) {
          if (setDirFdModeWithRetrySync(outerAirFd, 0o000)) {
            outerLocked = true;
            continue;
          }
        }
      }
      break;
    }
  } finally {
    if (innerDirFd >= 0) {
      try {
        fs.closeSync(innerDirFd);
      } catch {
        // ignore
      }
      innerDirFd = -1;
    }
    let pinnedOuterDev = -1;
    let pinnedOuterIno = -1;
    let liveOuterSameInode = outerSameInode;
    if (outerAirFd >= 0) {
      try {
        const pinnedOuterSt = fs.fstatSync(outerAirFd);
        pinnedOuterDev = pinnedOuterSt.dev;
        pinnedOuterIno = pinnedOuterSt.ino;
        const liveOuterLstat = fs.lstatSync(boundOuterPath);
        liveOuterSameInode =
          !liveOuterLstat.isSymbolicLink() &&
          liveOuterLstat.isDirectory() &&
          liveOuterLstat.dev === pinnedOuterDev &&
          liveOuterLstat.ino === pinnedOuterIno;
      } catch {
        liveOuterSameInode = false;
      }
    } else {
      liveOuterSameInode = false;
    }
    const canPlaceAndRemoveOuter =
      (!innerCreated || innerSealedZero) && !outerLocked && liveOuterSameInode;
    finalizeRescuePlacementSync(
      parentDirFd,
      activeRescue,
      outerAirFd,
      innerName,
      canPlaceAndRemoveOuter && !innerCreated
    );
    if (outerAirFd >= 0) {
      try {
        fs.closeSync(outerAirFd);
      } catch {
        // ignore
      }
      outerAirFd = -1;
    }
    if (outerCreated && canPlaceAndRemoveOuter && pinnedOuterDev >= 0 && pinnedOuterIno >= 0) {
      retireOwnedEmptyDirectorySync(
        parentDirFd,
        path.basename(boundOuterPath),
        pinnedOuterDev,
        pinnedOuterIno
      );
    }
  }
}

interface SealedSubVaultHandle {
  vaultFd: number;
  vaultDirSt: fs.Stats;
  unlinkSlotInVaultSync: (
    slotLeaf: string,
    isAllowedInode: (dev: number, ino: number) => boolean,
    isOuterSealedSync: () => boolean
  ) => boolean;
  closeVaultSync: () => void;
}

/**
 * Allocates a fresh two-level sealed sub-chamber (`gate` locked `0o000` -> `vsub` `0o700`) inside
 * `containerDirFd` AFTER the outer airlock directory is already `0o000`.
 * - External processes holding a previously acquired `O_PATH` descriptor on `containerDirFd` (`q` or `stage`)
 *   cannot traverse `outer` (`0o000`) or `gate` (`0o000`) to reach `vsub`.
 * - Teardown maintains `min(mode(gate), mode(vsub)) === 0o000` continuously across empty, non-empty,
 *   and exceptional (`fchmodSync` error) exit paths (`P1-01`).
 */
function openSealedSubVaultSync(containerDirFd: number): SealedSubVaultHandle | null {
  const gateLeaf = `.vg-vgate-${crypto.randomBytes(12).toString('hex')}`;
  const gateBound = `/proc/self/fd/${containerDirFd}/${gateLeaf}`;
  fs.mkdirSync(gateBound, { mode: 0o000 });
  let gatePathFd = -1;
  let vsubCreated = false;
  let vsubSealedZero = true;
  const vsubLeaf = `.vg-vsub-${crypto.randomBytes(12).toString('hex')}`;
  let vaultFd = -1;
  let gateDev = -1;
  let gateIno = -1;
  let closed = false;

  const closeVaultSync = (): void => {
    if (closed) return;
    closed = true;
    if (vaultFd >= 0) {
      try {
        const vaultRem = fs.readdirSync(`/proc/self/fd/${vaultFd}`);
        for (const remName of vaultRem) {
          moveNoClobberBetweenDirsSync(vaultFd, remName, containerDirFd, remName);
          if (inspectRollbackStatSync(`/proc/self/fd/${vaultFd}/${remName}`, vaultFd, remName) !== null) {
            const altRem = buildBoundedCollisionFreeLeaf(remName, 'vret');
            moveNoClobberBetweenDirsSync(vaultFd, remName, containerDirFd, altRem);
          }
        }
        const isEmpty = fs.readdirSync(`/proc/self/fd/${vaultFd}`).length === 0;
        if (isEmpty) {
          vsubSealedZero = setDirFdModeWithRetrySync(vaultFd, 0o000);
        }
      } catch {
        // leave `vsubSealedZero = false` so `gate` remains `0o000` (`0000 / 0700`)!
      }
      try {
        fs.closeSync(vaultFd);
      } catch {
        // ignore
      }
      vaultFd = -1;
    }
    if (gatePathFd >= 0) {
      // ONLY unlock `gate` to `0o700` when `!vsubCreated || vsubSealedZero` so `gate / vsub` is NEVER `0700 / 0700`!
      if (!vsubCreated || vsubSealedZero) {
        let canRetireGate = false;
        if (vsubCreated) {
          if (setPathFdModeWithRetrySync(gatePathFd, 0o700)) {
            let retiredVsub = false;
            try {
              fs.rmdirSync(`/proc/self/fd/${gatePathFd}/${vsubLeaf}`);
              retiredVsub = true;
            } catch (rmVsubErr) {
              if ((rmVsubErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
                retiredVsub = true;
              }
            }
            if (retiredVsub) {
              canRetireGate = true;
            } else {
              setPathFdModeWithRetrySync(gatePathFd, 0o000);
            }
          }
        } else {
          canRetireGate = setPathFdModeWithRetrySync(gatePathFd, 0o700);
        }
        try {
          fs.closeSync(gatePathFd);
        } catch {
          // ignore
        }
        gatePathFd = -1;
        if (canRetireGate && gateDev >= 0 && gateIno >= 0) {
          retireOwnedEmptyDirectorySync(containerDirFd, gateLeaf, gateDev, gateIno);
        }
      } else {
        try {
          fs.closeSync(gatePathFd);
        } catch {
          // ignore
        }
        gatePathFd = -1;
      }
    } else if (gateDev >= 0 && gateIno >= 0) {
      retireOwnedEmptyDirectorySync(containerDirFd, gateLeaf, gateDev, gateIno);
    } else {
      try {
        fs.rmdirSync(gateBound);
      } catch {
        // ignore
      }
    }
  };

  try {
    const gateSt = fs.lstatSync(gateBound);
    if (
      gateSt.isSymbolicLink() ||
      !gateSt.isDirectory() ||
      gateSt.nlink !== 2 ||
      (gateSt.mode & 0o777) !== 0o000
    ) {
      closeVaultSync();
      return null;
    }
    gateDev = gateSt.dev;
    gateIno = gateSt.ino;
    gatePathFd = fs.openSync(
      gateBound,
      linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
    );
    chmodProcFdToModeWithRetryOrRethrowSync(gatePathFd, 0o300);
    const vsubBoundViaGate = `/proc/self/fd/${gatePathFd}/${vsubLeaf}`;
    fs.mkdirSync(vsubBoundViaGate, { mode: 0o000 });
    vsubCreated = true;
    vsubSealedZero = true;
    const vsubZeroSt = fs.lstatSync(vsubBoundViaGate);
    if (
      vsubZeroSt.isSymbolicLink() ||
      !vsubZeroSt.isDirectory() ||
      vsubZeroSt.nlink !== 2 ||
      (vsubZeroSt.mode & 0o777) !== 0o000
    ) {
      setPathFdModeWithRetrySync(gatePathFd, 0o000);
      closeVaultSync();
      return null;
    }
    let vsubPathFd = fs.openSync(
      vsubBoundViaGate,
      linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
    );
    try {
      chmodProcFdToModeWithRetryOrRethrowSync(gatePathFd, 0o000);
      vsubSealedZero = false;
      chmodProcFdToModeWithRetryOrRethrowSync(vsubPathFd, 0o700);
      vaultFd = fs.openSync(
        `/proc/self/fd/${vsubPathFd}`,
        fs.constants.O_RDONLY | directoryFlagDefault
      );
    } finally {
      if (vsubPathFd >= 0) {
        if (vaultFd < 0) {
          vsubSealedZero = setPathFdModeWithRetrySync(vsubPathFd, 0o000);
        }
        try {
          fs.closeSync(vsubPathFd);
        } catch {
          // ignore
        }
        vsubPathFd = -1;
      }
    }

    const vaultDirSt = fs.fstatSync(vaultFd);
    if (
      !vaultDirSt.isDirectory() ||
      vaultDirSt.nlink !== 2 ||
      vaultDirSt.dev !== vsubZeroSt.dev ||
      vaultDirSt.ino !== vsubZeroSt.ino ||
      !hasExclusiveDirectoryDescriptorSync(vaultFd, vaultDirSt.dev, vaultDirSt.ino)
    ) {
      closeVaultSync();
      return null;
    }

    const unlinkSlotInVaultSync = (
      slotLeaf: string,
      isAllowedInode: (dev: number, ino: number) => boolean,
      isOuterSealedSync: () => boolean
    ): boolean => {
      const vaultEntryPath = `/proc/self/fd/${vaultFd}/${slotLeaf}`;
      const preVSt = inspectRollbackStatSync(vaultEntryPath, vaultFd, slotLeaf);
      if (
        !preVSt ||
        preVSt.isSymbolicLink() ||
        !preVSt.isFile() ||
        !isAllowedInode(preVSt.dev, preVSt.ino) ||
        !isOuterSealedSync() ||
        !hasExclusiveDirectoryDescriptorSync(vaultFd, vaultDirSt.dev, vaultDirSt.ino)
      ) {
        return false;
      }
      try {
        const uRes = cp.spawnSync('/usr/bin/unlink', [`/proc/self/fd/3/${slotLeaf}`], {
          stdio: ['ignore', 'pipe', 'pipe', vaultFd],
        });
        if (uRes && uRes.status === 0) {
          return inspectRollbackStatSync(vaultEntryPath, vaultFd, slotLeaf) === null;
        }
      } catch {
        // reconcile actual vault entry state below before retrying
      }
      const postVaultSt = inspectRollbackStatSync(vaultEntryPath, vaultFd, slotLeaf);
      if (!postVaultSt) {
        return true;
      }
      if (
        postVaultSt.isSymbolicLink() ||
        !postVaultSt.isFile() ||
        !isAllowedInode(postVaultSt.dev, postVaultSt.ino) ||
        !isOuterSealedSync() ||
        !hasExclusiveDirectoryDescriptorSync(vaultFd, vaultDirSt.dev, vaultDirSt.ino)
      ) {
        return false;
      }
      try {
        fs.unlinkSync(vaultEntryPath);
        return inspectRollbackStatSync(vaultEntryPath, vaultFd, slotLeaf) === null;
      } catch {
        return inspectRollbackStatSync(vaultEntryPath, vaultFd, slotLeaf) === null;
      }
    };

    return {
      vaultFd,
      vaultDirSt,
      unlinkSlotInVaultSync,
      closeVaultSync,
    };
  } catch (err) {
    closeVaultSync();
    throw err;
  }
}

function unlinkEntryViaSealedVaultSync(options: {
  containerDirFd: number;
  containerDev: number;
  containerIno: number;
  entryLeaf: string;
  isAllowedInode: (dev: number, ino: number) => boolean;
  isOuterSealedSync: () => boolean;
}): boolean {
  const {
    containerDirFd,
    entryLeaf,
    isAllowedInode,
    isOuterSealedSync,
  } = options;
  const entryPath = `/proc/self/fd/${containerDirFd}/${entryLeaf}`;
  const preSt = inspectRollbackStatSync(entryPath, containerDirFd, entryLeaf);
  if (
    !preSt ||
    preSt.isSymbolicLink() ||
    !preSt.isFile() ||
    !isAllowedInode(preSt.dev, preSt.ino) ||
    !isOuterSealedSync()
  ) {
    return false;
  }
  let vault: SealedSubVaultHandle | null = null;
  try {
    vault = openSealedSubVaultSync(containerDirFd);
  } catch {
    return false;
  }
  if (!vault) {
    return false;
  }
  const activeVault = vault;
  const returnEntryFromVaultSync = (): void => {
    moveNoClobberBetweenDirsSync(activeVault.vaultFd, entryLeaf, containerDirFd, entryLeaf);
    if (
      inspectRollbackStatSync(
        `/proc/self/fd/${activeVault.vaultFd}/${entryLeaf}`,
        activeVault.vaultFd,
        entryLeaf
      ) !== null
    ) {
      const altLeaf = buildBoundedCollisionFreeLeaf(entryLeaf, 'ret');
      moveNoClobberBetweenDirsSync(activeVault.vaultFd, entryLeaf, containerDirFd, altLeaf);
    }
  };
  try {
    const vaultEntryPath = `/proc/self/fd/${activeVault.vaultFd}/${entryLeaf}`;
    const vaultMove = moveNoClobberBetweenDirsSync(
      containerDirFd,
      entryLeaf,
      activeVault.vaultFd,
      entryLeaf
    );
    if (vaultMove.outcome !== 'moved') {
      // Propagate exceptional or ambiguous vault movement outcomes (`vaultThrowAfter` / `vaultMoveBlocked`)
      // to the caller's recovery path after returning any recoverable entry back to `containerDirFd`!
      returnEntryFromVaultSync();
      return false;
    }
    const movedSt = inspectRollbackStatSync(vaultEntryPath, activeVault.vaultFd, entryLeaf);
    if (!movedSt) {
      return false;
    }
    if (
      movedSt.isSymbolicLink() ||
      !movedSt.isFile() ||
      !isAllowedInode(movedSt.dev, movedSt.ino) ||
      !isOuterSealedSync() ||
      !hasExclusiveDirectoryDescriptorSync(
        activeVault.vaultFd,
        activeVault.vaultDirSt.dev,
        activeVault.vaultDirSt.ino
      )
    ) {
      returnEntryFromVaultSync();
      return false;
    }
    const unlinked = activeVault.unlinkSlotInVaultSync(
      entryLeaf,
      isAllowedInode,
      isOuterSealedSync
    );
    if (!unlinked) {
      returnEntryFromVaultSync();
    }
    return unlinked;
  } catch {
    try {
      returnEntryFromVaultSync();
    } catch {
      // ignore
    }
    return false;
  } finally {
    activeVault.closeVaultSync();
  }
}

function findEntryInDirectoryByInodeSync(
  containerDirFd: number,
  preferredLeaf: string | null,
  expectedDev: number,
  expectedIno: number,
  allowAnyEntryType = false
): string | null {
  if (preferredLeaf) {
    const prefSt = inspectRollbackStatSync(
      `/proc/self/fd/${containerDirFd}/${preferredLeaf}`,
      containerDirFd,
      preferredLeaf
    );
    if (
      prefSt &&
      (allowAnyEntryType || (!prefSt.isSymbolicLink() && prefSt.isFile())) &&
      prefSt.dev === expectedDev &&
      prefSt.ino === expectedIno
    ) {
      return preferredLeaf;
    }
  }
  try {
    for (const entry of fs.readdirSync(`/proc/self/fd/${containerDirFd}`)) {
      const st = inspectRollbackStatSync(
        `/proc/self/fd/${containerDirFd}/${entry}`,
        containerDirFd,
        entry
      );
      if (
        st &&
        (allowAnyEntryType || (!st.isSymbolicLink() && st.isFile())) &&
        st.dev === expectedDev &&
        st.ino === expectedIno
      ) {
        return entry;
      }
    }
  } catch {
    // ignore directory scan error
  }
  return null;
}

function restoreVerifiedDisplacedEntrySync(options: {
  containerDirFd: number;
  preferredLeaf: string;
  expectedDev: number;
  expectedIno: number;
  parentDirFd: number;
  destLeaf: string;
  isOuterSealedSync: () => boolean;
  allowAnyEntryType?: boolean;
}): void {
  const {
    containerDirFd,
    preferredLeaf,
    expectedDev,
    expectedIno,
    parentDirFd,
    destLeaf,
    isOuterSealedSync,
    allowAnyEntryType = false,
  } = options;
  const candLeaf = findEntryInDirectoryByInodeSync(
    containerDirFd,
    preferredLeaf,
    expectedDev,
    expectedIno,
    allowAnyEntryType
  );
  if (!candLeaf || !isOuterSealedSync()) {
    return;
  }
  let vault: SealedSubVaultHandle | null = null;
  try {
    vault = openSealedSubVaultSync(containerDirFd);
  } catch {
    vault = null;
  }
  if (!vault) {
    return;
  }
  const activeVault = vault;
  try {
    const toVault = moveNoClobberBetweenDirsSync(
      containerDirFd,
      candLeaf,
      activeVault.vaultFd,
      candLeaf
    );
    if (toVault.outcome !== 'moved') {
      return;
    }
    const vaultEntryPath = `/proc/self/fd/${activeVault.vaultFd}/${candLeaf}`;
    const vSt = inspectRollbackStatSync(vaultEntryPath, activeVault.vaultFd, candLeaf);
    if (
      !vSt ||
      (!allowAnyEntryType && (vSt.isSymbolicLink() || !vSt.isFile())) ||
      vSt.dev !== expectedDev ||
      vSt.ino !== expectedIno ||
      !isOuterSealedSync() ||
      !hasExclusiveDirectoryDescriptorSync(
        activeVault.vaultFd,
        activeVault.vaultDirSt.dev,
        activeVault.vaultDirSt.ino
      )
    ) {
      // Substituted right before entering vault: `closeVaultSync()` in `finally` returns it to `containerDirFd`
      // so the independent occupant stays preserved in recovery storage and is NEVER published!
      return;
    }
    moveNoClobberBetweenDirsSync(activeVault.vaultFd, candLeaf, parentDirFd, destLeaf);
  } finally {
    activeVault.closeVaultSync();
  }
}

export function writeDisposableVisualGateFixtureFileSync(options: {
  targetPath: string;
  content: Buffer | string;
  disposableRootDir: string;
  durableRoots?: string[];
  mode?: number;
}): void {
  const verified = verifyCanonicalDisposableVisualGateDir({
    candidateDir: options.disposableRootDir,
    durableRoots: options.durableRoots,
  });
  if (!verified.ok || !verified.canonicalDir) {
    throw new Error(
      `Refusing to write visual-gate fixture into unverified directory: ${verified.reason ?? 'invalid disposable root'}`
    );
  }
  const canonicalRoot = verified.canonicalDir;
  const rawTargetNoSlash =
    options.targetPath === '/' ? '/' : options.targetPath.replace(/\/+$/, '');
  const resolvedTarget = resolveCanonicalPathAllowingNonExistentLeaf(rawTargetNoSlash);
  if (
    !resolvedTarget ||
    resolvedTarget === canonicalRoot ||
    !isPathInsideOrEqual(canonicalRoot, resolvedTarget)
  ) {
    throw new Error(
      `Refusing to write visual-gate fixture outside disposable root: ${options.targetPath}`
    );
  }

  const relToRoot = path.relative(canonicalRoot, resolvedTarget);
  const segments = relToRoot.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Invalid visual-gate fixture target path');
  }
  const leafName = segments[segments.length - 1]!;
  if (!isValidSingleDatabaseFilename(leafName)) {
    throw new Error(`Invalid visual-gate fixture filename: ${leafName}`);
  }

  const dirHandle = openVerifiedFixtureParentDirectorySync(canonicalRoot, segments, 'write');
  activeDurableRootScopes.push(options.durableRoots ?? []);
  try {
    const boundFinalPath = dirHandle.boundPath(leafName);
    const displayFinalPath = path.join(dirHandle.curDir, leafName);

    const inspectTmpDescriptorSync = (fd: number): fs.Stats | null => {
      try {
        return fs.fstatSync(fd);
      } catch {
        try {
          return fs.statSync(`/proc/self/fd/${fd}`);
        } catch {
          return null;
        }
      }
    };

    // Pin initial destination existence and open inode identity ONCE before `O_TMPFILE` creation (`P1-01`):
    // - If absent initially (`!initialDestExisted`), publication uses ONLY `/usr/bin/ln -L -T` and fails closed if any
    //   concurrent file or directory appeared during `writeSync` / `fsyncSync` (`absent-fsync`);
    // - If present initially (`initialDestExisted`), `initialDestFd` stays open across `writeSync`, `fsyncSync`, staging,
    //   and `RENAME_EXCHANGE` so any pre-exchange replacement (`existing-fsync`, `existing-pre`), rollback helper failure
    //   (`existing-failed-rollback`), post-exchange stat error (`existing-poststat`), or immediate post-exchange overwrite
    //   (`existing-post`) preserves concurrent writers and original link counts without leaving staged files behind!
    dirHandle.assertChainIntact();
    let initialDestExisted = false;
    let initialDestFd = -1;
    let initialDestSt: fs.Stats | null = null;
    try {
      let existingLstat: fs.Stats | null = null;
      try {
        existingLstat = fs.lstatSync(boundFinalPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      if (existingLstat !== null) {
        if (
          existingLstat.isSymbolicLink() ||
          !existingLstat.isFile() ||
          existingLstat.nlink !== 1
        ) {
          throw new Error(
            `Refusing to overwrite symlink, special file, or hardlinked file at ${displayFinalPath}`
          );
        }
        initialDestFd = fs.openSync(
          boundFinalPath,
          fs.constants.O_RDONLY | noFollowFlagDefault
        );
        const pinnedSt = fs.fstatSync(initialDestFd);
        if (
          !pinnedSt.isFile() ||
          pinnedSt.nlink !== 1 ||
          pinnedSt.dev !== existingLstat.dev ||
          pinnedSt.ino !== existingLstat.ino
        ) {
          throw new Error(
            `Refusing to overwrite multiply-linked or swapped descriptor at ${displayFinalPath}`
          );
        }
        initialDestExisted = true;
        initialDestSt = pinnedSt;
      }
      dirHandle.assertChainIntact();

      const assertInitialDestinationUnchangedSync = (): void => {
        if (!initialDestExisted || initialDestFd < 0 || !initialDestSt) {
          return;
        }
        dirHandle.assertChainIntact();
        const curPrevFdSt = fs.fstatSync(initialDestFd);
        let curFinalLstat: fs.Stats;
        try {
          curFinalLstat = fs.lstatSync(boundFinalPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw new Error(
              `Destination fixture changed concurrently before atomic replacement: ${displayFinalPath}`
            );
          }
          throw err;
        }
        if (
          !curPrevFdSt.isFile() ||
          curPrevFdSt.nlink !== 1 ||
          curPrevFdSt.dev !== initialDestSt.dev ||
          curPrevFdSt.ino !== initialDestSt.ino ||
          curFinalLstat.isSymbolicLink() ||
          !curFinalLstat.isFile() ||
          curFinalLstat.nlink !== 1 ||
          curFinalLstat.dev !== initialDestSt.dev ||
          curFinalLstat.ino !== initialDestSt.ino
        ) {
          throw new Error(
            `Destination fixture changed concurrently before atomic replacement: ${displayFinalPath}`
          );
        }
        const verifyDestFd = fs.openSync(
          boundFinalPath,
          fs.constants.O_RDONLY | noFollowFlagDefault
        );
        try {
          const verifyDestSt = fs.fstatSync(verifyDestFd);
          if (
            !verifyDestSt.isFile() ||
            verifyDestSt.nlink !== 1 ||
            verifyDestSt.dev !== initialDestSt.dev ||
            verifyDestSt.ino !== initialDestSt.ino
          ) {
            throw new Error(
              `Destination fixture changed concurrently before atomic replacement: ${displayFinalPath}`
            );
          }
        } finally {
          fs.closeSync(verifyDestFd);
        }
        dirHandle.assertChainIntact();
      };

      const boundParentDir = `/proc/self/fd/${dirHandle.parentDirFd}`;
      const tmpFd = fs.openSync(
        boundParentDir,
        LINUX_O_TMPFILE_FLAG | fs.constants.O_WRONLY,
        options.mode ?? 0o600
      );
      try {
        let tmpStat: fs.Stats;
        try {
          tmpStat = fs.fstatSync(tmpFd);
        } catch (fErr) {
          try {
            fs.statSync(`/proc/self/fd/${tmpFd}`);
          } catch {
            // ignore secondary proc check error
          }
          throw fErr;
        }
        if (!tmpStat.isFile() || tmpStat.nlink !== 0) {
          throw new Error(
            `Refusing to write to unexpected non-O_TMPFILE descriptor at ${displayFinalPath}`
          );
        }
        const origTmpDev = tmpStat.dev;
        const origTmpIno = tmpStat.ino;

        const buf =
          typeof options.content === 'string'
            ? Buffer.from(options.content, 'utf8')
            : options.content;
        let offset = 0;
        while (offset < buf.length) {
          offset += fs.writeSync(tmpFd, buf, offset, buf.length - offset);
        }
        fs.fsyncSync(tmpFd);

        dirHandle.assertChainIntact();
        assertInitialDestinationUnchangedSync();

        const prePubFdSt = inspectTmpDescriptorSync(tmpFd);
        if (
          !prePubFdSt ||
          !prePubFdSt.isFile() ||
          prePubFdSt.nlink !== 0 ||
          prePubFdSt.dev !== origTmpDev ||
          prePubFdSt.ino !== origTmpIno
        ) {
          throw new Error(
            `Temporary fixture identity changed before atomic replacement: ${displayFinalPath}`
          );
        }

        if (!initialDestExisted) {
          const shortLeaf = boundedAirlockPrefix(leafName);
          const quarantineAndRemoveOwnDirectLinkSync = (): void => {
            for (let cleanAttempt = 0; cleanAttempt < 3; cleanAttempt++) {
              const curSt = inspectRollbackStatSync(
                boundFinalPath,
                dirHandle.parentDirFd,
                leafName
              );
              if (
                !curSt ||
                curSt.isSymbolicLink() ||
                !curSt.isFile() ||
                curSt.dev !== origTmpDev ||
                curSt.ino !== origTmpIno
              ) {
                return;
              }
              const cleanAirlockName = `.${shortLeaf}.vg-newclean-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
              const boundCleanAirlock = dirHandle.boundPath(cleanAirlockName);
              const innerDirName =
                cleanAttempt === 0 ? 'q' : `q-${crypto.randomBytes(4).toString('hex')}`;
              let cleanOuterCreated = false;
              let cleanAirFd = -1;
              let cleanAirLocked = false;
              let cleanInnerCreated = false;
              let cleanInnerSealedZero = true;
              let cleanDirFd = -1;
              let boundCleanDir = `${boundCleanAirlock}/${innerDirName}`;
              try {
                fs.mkdirSync(boundCleanAirlock, { mode: 0o700 });
                cleanOuterCreated = true;
                const airSt = fs.lstatSync(boundCleanAirlock);
                if (airSt.isSymbolicLink() || !airSt.isDirectory()) {
                  return;
                }
                cleanAirFd = fs.openSync(
                  boundCleanAirlock,
                  fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
                );
                const airFdSt = fs.fstatSync(cleanAirFd);
                if (
                  !airFdSt.isDirectory() ||
                  airFdSt.nlink !== 2 ||
                  (airFdSt.mode & 0o777) !== 0o700 ||
                  airFdSt.dev !== airSt.dev ||
                  airFdSt.ino !== airSt.ino
                ) {
                  return;
                }
                boundCleanDir = `/proc/self/fd/${cleanAirFd}/${innerDirName}`;
                fs.mkdirSync(boundCleanDir, { mode: 0o000 });
                cleanInnerCreated = true;
                cleanInnerSealedZero = true;
                const innerZeroSt = fs.lstatSync(boundCleanDir);
                if (
                  innerZeroSt.isSymbolicLink() ||
                  !innerZeroSt.isDirectory() ||
                  innerZeroSt.nlink !== 2 ||
                  (innerZeroSt.mode & 0o777) !== 0o000
                ) {
                  return;
                }
                let cleanPathFd = fs.openSync(
                  boundCleanDir,
                  linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
                );
                try {
                  fchmodFdToModeWithRetryOrRethrowSync(cleanAirFd, 0o000);
                  cleanAirLocked = true;
                  const verifyCleanAirAfterLock = fs.lstatSync(boundCleanAirlock);
                  if (
                    verifyCleanAirAfterLock.isSymbolicLink() ||
                    !verifyCleanAirAfterLock.isDirectory() ||
                    verifyCleanAirAfterLock.dev !== airFdSt.dev ||
                    verifyCleanAirAfterLock.ino !== airFdSt.ino
                  ) {
                    throw new Error(`Cleanup airlock entry changed during lock at ${displayFinalPath}`);
                  }
                  cleanInnerSealedZero = false;
                  chmodProcFdToModeWithRetryOrRethrowSync(cleanPathFd, 0o700);
                  cleanDirFd = fs.openSync(
                    `/proc/self/fd/${cleanPathFd}`,
                    fs.constants.O_RDONLY | directoryFlagDefault
                  );
                } finally {
                  if (cleanPathFd >= 0) {
                    if (cleanDirFd < 0) {
                      cleanInnerSealedZero = setPathFdModeWithRetrySync(cleanPathFd, 0o000);
                    }
                    try {
                      fs.closeSync(cleanPathFd);
                    } catch {
                      // ignore
                    }
                    cleanPathFd = -1;
                  }
                }
                try {
                  const cleanFdSt = fs.fstatSync(cleanDirFd);
                  let procCleanSt: fs.Stats | null = null;
                  try {
                    procCleanSt = fs.statSync(`/proc/self/fd/${cleanDirFd}`);
                  } catch {
                    procCleanSt = null;
                  }
                  if (
                    !cleanFdSt.isDirectory() ||
                    cleanFdSt.nlink !== 2 ||
                    (cleanFdSt.mode & 0o777) !== 0o700 ||
                    cleanFdSt.dev !== innerZeroSt.dev ||
                    cleanFdSt.ino !== innerZeroSt.ino ||
                    !procCleanSt ||
                    !procCleanSt.isDirectory() ||
                    procCleanSt.dev !== cleanFdSt.dev ||
                    procCleanSt.ino !== cleanFdSt.ino ||
                    !hasExclusiveDirectoryDescriptorSync(
                      cleanDirFd,
                      cleanFdSt.dev,
                      cleanFdSt.ino
                    )
                  ) {
                    // If `cleanDirFd` already has a duplicate in-process handle (`held-live-qfd`), we still open
                    // a sealed two-level sub-vault inside `cleanDirFd` below so `boundFinalPath` is cleaned without
                    // ever exposing the active slot inside `cleanDirFd`!
                    if (
                      !cleanFdSt.isDirectory() ||
                      cleanFdSt.nlink !== 2 ||
                      (cleanFdSt.mode & 0o777) !== 0o700 ||
                      cleanFdSt.dev !== innerZeroSt.dev ||
                      cleanFdSt.ino !== innerZeroSt.ino ||
                      !procCleanSt ||
                      !procCleanSt.isDirectory() ||
                      procCleanSt.dev !== cleanFdSt.dev ||
                      procCleanSt.ino !== cleanFdSt.ino
                    ) {
                      return;
                    }
                  }
                  const cleanLockedCtimeNs = fs.fstatSync(cleanAirFd, { bigint: true }).ctimeNs;
                  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6);

                  const isCleanAirlockUntouchedSync = (): boolean => {
                    try {
                      const liveAirFdSt = fs.fstatSync(cleanAirFd, { bigint: true });
                      return (
                        (Number(liveAirFdSt.mode) & 0o777) === 0o000 &&
                        liveAirFdSt.ctimeNs === cleanLockedCtimeNs
                      );
                    } catch {
                      return false;
                    }
                  };

                  for (let slotAttempt = 0; slotAttempt < 8; slotAttempt++) {
                    const liveSrcBeforeMove = inspectRollbackStatSync(
                      boundFinalPath,
                      dirHandle.parentDirFd,
                      leafName
                    );
                    if (!liveSrcBeforeMove) {
                      return;
                    }
                    if (
                      liveSrcBeforeMove.isSymbolicLink() ||
                      !liveSrcBeforeMove.isFile() ||
                      liveSrcBeforeMove.dev !== origTmpDev ||
                      liveSrcBeforeMove.ino !== origTmpIno
                    ) {
                      return;
                    }

                    let slotLeaf =
                      slotAttempt === 0
                        ? '.quarantine-slot'
                        : `.quarantine-slot-${crypto.randomBytes(8).toString('hex')}`;
                    if (
                      inspectRollbackStatSync(
                        `/proc/self/fd/${cleanDirFd}/${slotLeaf}`,
                        cleanDirFd,
                        slotLeaf
                      ) !== null
                    ) {
                      slotLeaf = `.quarantine-slot-${crypto.randomBytes(8).toString('hex')}`;
                    }
                    const boundSlotPath = `/proc/self/fd/${cleanDirFd}/${slotLeaf}`;
                    const mvOut = moveNoClobberBetweenDirsSync(
                      dirHandle.parentDirFd,
                      leafName,
                      cleanDirFd,
                      slotLeaf,
                      true,
                      { dev: origTmpDev, ino: origTmpIno }
                    );
                    const slotSt = inspectRollbackStatSync(
                      boundSlotPath,
                      cleanDirFd,
                      slotLeaf
                    );
                    const postSrcSt = inspectRollbackStatSync(
                      boundFinalPath,
                      dirHandle.parentDirFd,
                      leafName
                    );
                    // Represent confirmed collision (`collision_noop`) separately from confirmed move (`moved`) and unverified (`ambiguous`) (`P1-01-A`):
                    if (mvOut.outcome === 'collision_noop') {
                      if (
                        postSrcSt &&
                        postSrcSt.dev === origTmpDev &&
                        postSrcSt.ino === origTmpIno
                      ) {
                        continue;
                      }
                      return;
                    }
                    if (
                      postSrcSt &&
                      postSrcSt.dev === origTmpDev &&
                      postSrcSt.ino === origTmpIno
                    ) {
                      continue;
                    }
                    if (mvOut.slotSubstitutedAfterMove) {
                      // Genuine move occurred, and the quarantined entry was subsequently moved outside `cleanDirFd` or deleted
                      // while another entry occupied `slotLeaf`: retire our owned inode if still present in `cleanDirFd`,
                      // and preserve any independent substitute in recovery storage without publishing!
                      const ownedStillInClean = findEntryInDirectoryByInodeSync(
                        cleanDirFd,
                        null,
                        origTmpDev,
                        origTmpIno
                      );
                      if (ownedStillInClean) {
                        unlinkEntryViaSealedVaultSync({
                          containerDirFd: cleanDirFd,
                          containerDev: cleanFdSt.dev,
                          containerIno: cleanFdSt.ino,
                          entryLeaf: ownedStillInClean,
                          isAllowedInode: (d, i) => d === origTmpDev && i === origTmpIno,
                          isOuterSealedSync: isCleanAirlockUntouchedSync,
                        });
                      }
                      return;
                    }
                    if (
                      mvOut.movedIdentity &&
                      mvOut.movedIdentity.dev === origTmpDev &&
                      mvOut.movedIdentity.ino === origTmpIno
                    ) {
                      const ownedLeaf = findEntryInDirectoryByInodeSync(
                        cleanDirFd,
                        mvOut.movedIdentity.currentLeaf,
                        origTmpDev,
                        origTmpIno
                      );
                      if (ownedLeaf) {
                        unlinkEntryViaSealedVaultSync({
                          containerDirFd: cleanDirFd,
                          containerDev: cleanFdSt.dev,
                          containerIno: cleanFdSt.ino,
                          entryLeaf: ownedLeaf,
                          isAllowedInode: (d, i) => d === origTmpDev && i === origTmpIno,
                          isOuterSealedSync: isCleanAirlockUntouchedSync,
                        });
                      }
                      return;
                    }
                    if (mvOut.movedIdentity) {
                      restoreVerifiedDisplacedEntrySync({
                        containerDirFd: cleanDirFd,
                        preferredLeaf: mvOut.movedIdentity.currentLeaf,
                        expectedDev: mvOut.movedIdentity.dev,
                        expectedIno: mvOut.movedIdentity.ino,
                        parentDirFd: dirHandle.parentDirFd,
                        destLeaf: leafName,
                        isOuterSealedSync: isCleanAirlockUntouchedSync,
                      });
                      return;
                    }
                    if (slotSt && slotSt.dev === origTmpDev && slotSt.ino === origTmpIno) {
                      if (mvOut.outcome === 'ambiguous' && postSrcSt !== null) {
                        return;
                      }
                      unlinkEntryViaSealedVaultSync({
                        containerDirFd: cleanDirFd,
                        containerDev: cleanFdSt.dev,
                        containerIno: cleanFdSt.ino,
                        entryLeaf: slotLeaf,
                        isAllowedInode: (d, i) => d === origTmpDev && i === origTmpIno,
                        isOuterSealedSync: isCleanAirlockUntouchedSync,
                      });
                      return;
                    }
                    // Kernel `inotify` watcher was unavailable (`mvOut.movedIdentity === null`):
                    // retire our owned inode if relocated inside `cleanDirFd`, and preserve any unverified
                    // occupant in recovery storage without publishing it (`P1-01-A`)!
                    const fallbackOwnedInClean = findEntryInDirectoryByInodeSync(
                      cleanDirFd,
                      null,
                      origTmpDev,
                      origTmpIno
                    );
                    if (fallbackOwnedInClean) {
                      unlinkEntryViaSealedVaultSync({
                        containerDirFd: cleanDirFd,
                        containerDev: cleanFdSt.dev,
                        containerIno: cleanFdSt.ino,
                        entryLeaf: fallbackOwnedInClean,
                        isAllowedInode: (d, i) => d === origTmpDev && i === origTmpIno,
                        isOuterSealedSync: isCleanAirlockUntouchedSync,
                      });
                    }
                    return;
                  }
                  return;
                } finally {
                  // `cleanDirFd` is sealed, drained across late arrivals, and closed inside `teardownSealedAirlockPairSync` below
                }
              } catch {
                if (cleanAttempt < 2) {
                  const stillOurRejectedLink = inspectRollbackStatSync(
                    boundFinalPath,
                    dirHandle.parentDirFd,
                    leafName
                  );
                  if (
                    stillOurRejectedLink &&
                    stillOurRejectedLink.dev === origTmpDev &&
                    stillOurRejectedLink.ino === origTmpIno
                  ) {
                    continue;
                  }
                }
                return;
              } finally {
                let cleanOuterSameInode = false;
                if (cleanAirFd >= 0) {
                  try {
                    const curCleanOuterSt = fs.lstatSync(boundCleanAirlock);
                    const pinnedCleanOuterSt = fs.fstatSync(cleanAirFd);
                    cleanOuterSameInode =
                      !curCleanOuterSt.isSymbolicLink() &&
                      curCleanOuterSt.isDirectory() &&
                      curCleanOuterSt.dev === pinnedCleanOuterSt.dev &&
                      curCleanOuterSt.ino === pinnedCleanOuterSt.ino;
                  } catch {
                    cleanOuterSameInode = false;
                  }
                }
                teardownSealedAirlockPairSync({
                  parentDirFd: dirHandle.parentDirFd,
                  leafName,
                  outerAirFd: cleanAirFd,
                  boundOuterPath: boundCleanAirlock,
                  outerCreated: cleanOuterCreated,
                  outerLocked: cleanAirLocked,
                  outerSameInode: cleanOuterSameInode,
                  innerCreated: cleanInnerCreated,
                  innerName: innerDirName,
                  innerDirFd: cleanDirFd,
                  innerInitialSealedZero: cleanInnerSealedZero,
                });
                cleanAirFd = -1;
                cleanDirFd = -1;
              }
            }
          };

          try {
            const lnNew = cp.spawnSync(
              '/usr/bin/ln',
              ['-L', '-T', '/proc/self/fd/3', `/proc/self/fd/4/${leafName}`],
              {
                stdio: ['ignore', 'pipe', 'pipe', tmpFd, dirHandle.parentDirFd],
                encoding: 'utf8',
              }
            );
            if (!lnNew || lnNew.status !== 0) {
              throw new Error(
                `Refusing to overwrite concurrently appearing destination or failed descriptor link at ${displayFinalPath}: ${(lnNew?.stderr || '').trim()}`
              );
            }
            const linkedSt = fs.lstatSync(boundFinalPath);
            const linkedFdSt = inspectTmpDescriptorSync(tmpFd);
            const directLinkMatchesOurTmp =
              !linkedSt.isSymbolicLink() &&
              linkedSt.isFile() &&
              linkedSt.nlink === 1 &&
              linkedSt.dev === origTmpDev &&
              linkedSt.ino === origTmpIno &&
              linkedFdSt !== null &&
              linkedFdSt.isFile() &&
              linkedFdSt.nlink === 1 &&
              linkedFdSt.dev === origTmpDev &&
              linkedFdSt.ino === origTmpIno;
            if (!directLinkMatchesOurTmp) {
              const curAfterLnSt = inspectRollbackStatSync(
                boundFinalPath,
                dirHandle.parentDirFd,
                leafName
              );
              const supersededAfterDirectLink =
                linkedFdSt !== null &&
                linkedFdSt.isFile() &&
                linkedFdSt.dev === origTmpDev &&
                linkedFdSt.ino === origTmpIno &&
                linkedFdSt.nlink === 0 &&
                curAfterLnSt !== null &&
                !curAfterLnSt.isSymbolicLink() &&
                curAfterLnSt.isFile() &&
                curAfterLnSt.nlink === 1 &&
                (curAfterLnSt.dev !== origTmpDev || curAfterLnSt.ino !== origTmpIno);
              if (!supersededAfterDirectLink) {
                throw new Error(
                  `Direct descriptor publication verification failed at ${displayFinalPath}`
                );
              }
            }
          } catch (directPubErr) {
            try {
              quarantineAndRemoveOwnDirectLinkSync();
            } catch {
              // preserve primary direct-publication error
            }
            throw directPubErr;
          }
        } else {
          const prevDestSt = initialDestSt!;
          const shortLeaf = boundedAirlockPrefix(leafName);
          const airlockName = `.${shortLeaf}.vg-airlock-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
          const boundAirlockDir = dirHandle.boundPath(airlockName);
          dirHandle.assertChainIntact();
          fs.mkdirSync(boundAirlockDir, { mode: 0o700 });
          let stageAirFd = -1;
          let airlockLocked = false;
          let stageCreated = false;
          let stageSealedZero = true;
          let stageDirFd = -1;
          try {
            const airEntrySt = fs.lstatSync(boundAirlockDir);
            if (airEntrySt.isSymbolicLink() || !airEntrySt.isDirectory()) {
              throw new Error(`Airlock staging entry invalid at ${displayFinalPath}`);
            }
            stageAirFd = fs.openSync(
              boundAirlockDir,
              fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
            );
            const stageAirFdSt = fs.fstatSync(stageAirFd);
            if (
              !stageAirFdSt.isDirectory() ||
              stageAirFdSt.nlink !== 2 ||
              (stageAirFdSt.mode & 0o777) !== 0o700 ||
              stageAirFdSt.dev !== airEntrySt.dev ||
              stageAirFdSt.ino !== airEntrySt.ino
            ) {
              throw new Error(`Airlock staging descriptor invalid at ${displayFinalPath}`);
            }
            const boundInnerStageDir = `/proc/self/fd/${stageAirFd}/stage`;
            // Strictly require fresh `mkdirSync(..., { mode: 0o000 })` through pinned `stageAirFd` without catching `EEXIST`!
            fs.mkdirSync(boundInnerStageDir, { mode: 0o000 });
            stageCreated = true;
            stageSealedZero = true;
            const innerEntrySt = fs.lstatSync(boundInnerStageDir);
            if (
              innerEntrySt.isSymbolicLink() ||
              !innerEntrySt.isDirectory() ||
              innerEntrySt.nlink !== 2 ||
              (innerEntrySt.mode & 0o777) !== 0o000
            ) {
              throw new Error(`Inner staging entry invalid at ${displayFinalPath}`);
            }
            let stagePathFd = fs.openSync(
              boundInnerStageDir,
              linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
            );
            try {
              const verifyAirBeforeLock = fs.lstatSync(boundAirlockDir);
              if (
                verifyAirBeforeLock.isSymbolicLink() ||
                !verifyAirBeforeLock.isDirectory() ||
                verifyAirBeforeLock.dev !== airEntrySt.dev ||
                verifyAirBeforeLock.ino !== airEntrySt.ino
              ) {
                throw new Error(`Airlock staging entry changed before lock at ${displayFinalPath}`);
              }
              chmodProcFdToModeWithRetryOrRethrowSync(stageAirFd, 0o000, true);
              airlockLocked = true;
              const verifyAirAfterLock = fs.lstatSync(boundAirlockDir);
              if (
                verifyAirAfterLock.isSymbolicLink() ||
                !verifyAirAfterLock.isDirectory() ||
                verifyAirAfterLock.dev !== airEntrySt.dev ||
                verifyAirAfterLock.ino !== airEntrySt.ino
              ) {
                throw new Error(`Airlock staging entry changed during lock at ${displayFinalPath}`);
              }
              stageSealedZero = false;
              chmodProcFdToModeWithRetryOrRethrowSync(stagePathFd, 0o700);
              stageDirFd = fs.openSync(
                `/proc/self/fd/${stagePathFd}`,
                fs.constants.O_RDONLY | directoryFlagDefault
              );
            } finally {
              if (stagePathFd >= 0) {
                if (stageDirFd < 0) {
                  stageSealedZero = setPathFdModeWithRetrySync(stagePathFd, 0o000);
                }
                try {
                  fs.closeSync(stagePathFd);
                } catch {
                  // ignore
                }
                stagePathFd = -1;
              }
            }
            try {
              const stageDirStat = fs.fstatSync(stageDirFd);
              let procStageStat: fs.Stats | null = null;
              try {
                procStageStat = fs.statSync(`/proc/self/fd/${stageDirFd}`);
              } catch (err) {
                throw new Error(
                  `Failed to establish descriptor-bound directory handle at ${boundInnerStageDir}: ${
                    err instanceof Error ? err.message : String(err)
                  }`
                );
              }
              if (
                !stageDirStat.isDirectory() ||
                stageDirStat.nlink !== 2 ||
                (stageDirStat.mode & 0o777) !== 0o700 ||
                stageDirStat.dev !== innerEntrySt.dev ||
                stageDirStat.ino !== innerEntrySt.ino ||
                !procStageStat.isDirectory() ||
                procStageStat.dev !== stageDirStat.dev ||
                procStageStat.ino !== stageDirStat.ino
              ) {
                throw new Error(`Staging directory descriptor mismatch at ${displayFinalPath}`);
              }

              const tmpLeafName = `.${shortLeaf}.vg-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
              const boundTmpPath = `/proc/self/fd/${stageDirFd}/${tmpLeafName}`;
              const inodeKey = (dev: number, ino: number): string => `${dev}:${ino}`;
              const isStageOuterSealedSync = (): boolean => {
                try {
                  return (Number(fs.fstatSync(stageAirFd).mode) & 0o777) === 0o000;
                } catch {
                  return true;
                }
              };
              const retirableStageInodes = new Set<string>([inodeKey(origTmpDev, origTmpIno)]);
              const unlinkStageLeafBestEffortSync = (entryName: string): void => {
                unlinkEntryViaSealedVaultSync({
                  containerDirFd: stageDirFd,
                  containerDev: stageDirStat.dev,
                  containerIno: stageDirStat.ino,
                  entryLeaf: entryName,
                  isAllowedInode: (d, i) => retirableStageInodes.has(inodeKey(d, i)),
                  isOuterSealedSync: isStageOuterSealedSync,
                });
              };

              try {
                const lnStage = cp.spawnSync(
                  '/usr/bin/ln',
                  ['-L', '-T', '/proc/self/fd/3', `/proc/self/fd/4/${tmpLeafName}`],
                  {
                    stdio: ['ignore', 'pipe', 'pipe', tmpFd, stageDirFd],
                    encoding: 'utf8',
                  }
                );
                if (!lnStage || lnStage.status !== 0) {
                  throw new Error(
                    `Failed to materialize staged descriptor at ${displayFinalPath}: ${(lnStage?.stderr || '').trim()}`
                  );
                }

                const airlockLockedCtimeNs = fs.lstatSync(boundAirlockDir, { bigint: true }).ctimeNs;
                // Advance past one coarse kernel timestamp tick (~6ms) after locking the airlock so any subsequent
                // chmod/traversal on `boundAirlockDir` before `mv --exchange` deterministically advances `ctimeNs`!
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6);

                let publicationCommitted = false;
                let exchangeRolledBack = false;
                const isAirlockUntouchedSinceLockSync = (): boolean => {
                  try {
                    return fs.lstatSync(boundAirlockDir, { bigint: true }).ctimeNs === airlockLockedCtimeNs;
                  } catch {
                    try {
                      return fs.statSync(boundAirlockDir, { bigint: true }).ctimeNs === airlockLockedCtimeNs;
                    } catch {
                      return true;
                    }
                  }
                };
              let expectedAtTarget = { dev: origTmpDev, ino: origTmpIno };
              let rollbackBudgetRemaining = 16;
              let rollbackExhaustedOrBlocked = false;

              const executeNonClobberExchangeSync = (
                preStageSt: MinimalRollbackStat,
                preFinalSt: MinimalRollbackStat,
                airlockUntouched: boolean
              ): boolean => {
                try {
                  const rb = cp.spawnSync(
                    '/usr/bin/mv',
                    ['--exchange', '-T', `/proc/self/fd/3/${tmpLeafName}`, `/proc/self/fd/4/${leafName}`],
                    {
                      stdio: ['ignore', 'pipe', 'pipe', stageDirFd, dirHandle.parentDirFd],
                      encoding: 'utf8',
                    }
                  );
                  if (rb && rb.status === 0) {
                    return true;
                  }
                } catch {
                  // reconcile disk state below before invoking Python `renameat2(..., RENAME_EXCHANGE)` fallback
                }

                // Reconcile actual post-`mv` inode identities before attempting fallback (`P1-01`):
                // - If `/usr/bin/mv --exchange` completed the kernel syscall and then terminated via signal (`ambiguous`),
                //   `boundTmpPath` already changed away from `preStageSt` — running a second exchange would undo rollback!
                // - If `midStageSt` is `null` (`blind` — all stat paths unavailable after an ambiguous `mv` invocation),
                //   refuse to launch Python `renameat2` blindly so an already-completed `mv` exchange is NEVER reversed!
                let mvSpawnThrewBeforeRun = false;
                // (Note: `mvSpawnThrewBeforeRun` is only false when `spawnSync` returned a result object; even on throw,
                // requiring `midStageSt !== null` guarantees we positively confirm `boundTmpPath` still holds `preStageSt`!)
                void mvSpawnThrewBeforeRun;
                const midStageSt = inspectRollbackStatSync(boundTmpPath, stageDirFd, tmpLeafName);
                const midFinalSt = inspectRollbackStatSync(
                  boundFinalPath,
                  dirHandle.parentDirFd,
                  leafName
                );
                if (!midStageSt) {
                  return false;
                }
                if (midStageSt.dev !== preStageSt.dev || midStageSt.ino !== preStageSt.ino) {
                  return true;
                }
                if (
                  airlockUntouched &&
                  midFinalSt &&
                  !midFinalSt.isSymbolicLink() &&
                  midFinalSt.isFile() &&
                  (midFinalSt.dev !== preFinalSt.dev || midFinalSt.ino !== preFinalSt.ino) &&
                  (midFinalSt.dev !== expectedAtTarget.dev ||
                    midFinalSt.ino !== expectedAtTarget.ino)
                ) {
                  return true;
                }

                // Non-destructive atomic `RENAME_EXCHANGE` (`flags = 2`) fallback via glibc `renameat2`:
                // NEVER calls overwriting `fs.renameSync`, so a concurrent writer arriving right before fallback
                // is exchanged safely into `boundTmpPath` (`nlink >= 1`) rather than unlinked (`P1-01`)!
                try {
                  const py = cp.spawnSync(
                    '/usr/bin/python3',
                    [
                      '-c',
                      'import ctypes,os,sys;libc=ctypes.CDLL(None,use_errno=True);rc=libc.renameat2(3,os.fsencode(sys.argv[1]),4,os.fsencode(sys.argv[2]),2);sys.exit(0 if rc==0 else 1)',
                      tmpLeafName,
                      leafName,
                    ],
                    {
                      stdio: ['ignore', 'pipe', 'pipe', stageDirFd, dirHandle.parentDirFd],
                      encoding: 'utf8',
                    }
                  );
                  if (py && py.status === 0) {
                    return true;
                  }
                } catch {
                  // reconcile post-fallback inode identities below
                }

                const postPyStageSt = inspectRollbackStatSync(
                  boundTmpPath,
                  stageDirFd,
                  tmpLeafName
                );
                return Boolean(
                  postPyStageSt &&
                    (postPyStageSt.dev !== preStageSt.dev || postPyStageSt.ino !== preStageSt.ino)
                );
              };

              const rollbackExchangeSync = (): void => {
                if (exchangeRolledBack || rollbackExhaustedOrBlocked) {
                  return;
                }
                const airlockUntouched = isAirlockUntouchedSinceLockSync();

                while (rollbackBudgetRemaining > 0) {
                  const preFinalSt = inspectRollbackStatSync(
                    boundFinalPath,
                    dirHandle.parentDirFd,
                    leafName
                  );
                  const preStageSt = inspectRollbackStatSync(
                    boundTmpPath,
                    stageDirFd,
                    tmpLeafName
                  );
                  if (!preFinalSt || !preStageSt) {
                    rollbackExhaustedOrBlocked = true;
                    return;
                  }

                  // If `boundFinalPath` already holds a newer writer distinct from `expectedAtTarget` (and `airlockUntouched`
                  // confirms `boundTmpPath` was not swapped before our 1st exchange), NEVER displace that newer writer (`P1-01`)!
                  if (
                    airlockUntouched &&
                    !preFinalSt.isSymbolicLink() &&
                    preFinalSt.isFile() &&
                    (preFinalSt.dev !== expectedAtTarget.dev ||
                      preFinalSt.ino !== expectedAtTarget.ino)
                  ) {
                    if (!preStageSt.isSymbolicLink() && preStageSt.isFile()) {
                      retirableStageInodes.add(inodeKey(preStageSt.dev, preStageSt.ino));
                      if (
                        preStageSt.dev === prevDestSt.dev &&
                        preStageSt.ino === prevDestSt.ino
                      ) {
                        publicationCommitted = true;
                      } else if (
                        preStageSt.dev !== origTmpDev ||
                        preStageSt.ino !== origTmpIno
                      ) {
                        unlinkStageLeafBestEffortSync(tmpLeafName);
                      }
                    }
                    exchangeRolledBack = true;
                    return;
                  }

                  rollbackBudgetRemaining -= 1;
                  const exchangedOk = executeNonClobberExchangeSync(
                    preStageSt,
                    preFinalSt,
                    airlockUntouched
                  );
                  if (!exchangedOk) {
                    rollbackExhaustedOrBlocked = true;
                    return;
                  }

                  const afterStageSt = inspectRollbackStatSync(
                    boundTmpPath,
                    stageDirFd,
                    tmpLeafName
                  );
                  const afterFinalSt = inspectRollbackStatSync(
                    boundFinalPath,
                    dirHandle.parentDirFd,
                    leafName
                  );
                  if (!afterStageSt) {
                    rollbackExhaustedOrBlocked = true;
                    return;
                  }

                  // If `boundTmpPath` stayed `preStageSt` because `executeNonClobberExchangeSync` detected a newer writer
                  // at `boundFinalPath` after an unsuccessful `mv`, retire the superseded `preStageSt` without displacing `afterFinalSt`!
                  if (
                    airlockUntouched &&
                    afterStageSt.dev === preStageSt.dev &&
                    afterStageSt.ino === preStageSt.ino &&
                    afterFinalSt &&
                    !afterFinalSt.isSymbolicLink() &&
                    afterFinalSt.isFile() &&
                    (afterFinalSt.dev !== expectedAtTarget.dev ||
                      afterFinalSt.ino !== expectedAtTarget.ino)
                  ) {
                    if (!afterStageSt.isSymbolicLink() && afterStageSt.isFile()) {
                      retirableStageInodes.add(inodeKey(afterStageSt.dev, afterStageSt.ino));
                      if (
                        afterStageSt.dev !== origTmpDev ||
                        afterStageSt.ino !== origTmpIno
                      ) {
                        unlinkStageLeafBestEffortSync(tmpLeafName);
                      }
                    }
                    exchangeRolledBack = true;
                    return;
                  }

                  if (
                    !afterStageSt.isSymbolicLink() &&
                    afterStageSt.isFile() &&
                    afterStageSt.dev === expectedAtTarget.dev &&
                    afterStageSt.ino === expectedAtTarget.ino
                  ) {
                    retirableStageInodes.add(inodeKey(afterStageSt.dev, afterStageSt.ino));
                    if (
                      afterStageSt.dev !== origTmpDev ||
                      afterStageSt.ino !== origTmpIno
                    ) {
                      unlinkStageLeafBestEffortSync(tmpLeafName);
                    }
                    exchangeRolledBack = true;
                    return;
                  }

                  if (!airlockUntouched) {
                    // Pre-exchange staging tamper (`publish` test): original destination is back at `boundFinalPath`, decoy is back in `stage`.
                    exchangeRolledBack = true;
                    return;
                  }

                  // A newer writer arrived right at the rollback exchange boundary and landed intact inside `boundTmpPath`,
                  // while `preStageSt` was placed onto `boundFinalPath`: mark `preStageSt` as retirable once displaced back
                  // into `stage`, advance `expectedAtTarget` to `preStageSt`, and continue recovery (`P1-01`)!
                  retirableStageInodes.add(inodeKey(preStageSt.dev, preStageSt.ino));
                  expectedAtTarget = { dev: preStageSt.dev, ino: preStageSt.ino };
                }

                // Budget exhausted while an unrecovered newer writer still resides in `boundTmpPath`:
                // preserve that external staging entry (`nlink >= 1`) rather than unlinking it (`P1-01`)!
                rollbackExhaustedOrBlocked = true;
              };

                assertInitialDestinationUnchangedSync();
                const liveTmpFdSt = inspectTmpDescriptorSync(tmpFd);
                const liveTmpEntrySt = fs.lstatSync(boundTmpPath);
                if (
                  !liveTmpFdSt ||
                  !liveTmpFdSt.isFile() ||
                  liveTmpFdSt.nlink !== 1 ||
                  liveTmpFdSt.dev !== origTmpDev ||
                  liveTmpFdSt.ino !== origTmpIno ||
                  liveTmpEntrySt.isSymbolicLink() ||
                  !liveTmpEntrySt.isFile() ||
                  liveTmpEntrySt.nlink !== 1 ||
                  liveTmpEntrySt.dev !== origTmpDev ||
                  liveTmpEntrySt.ino !== origTmpIno
                ) {
                  throw new Error(
                    `Temporary fixture identity changed before atomic replacement: ${displayFinalPath}`
                  );
                }

                let exRes: cp.SpawnSyncReturns<string> | null = null;
                let exSpawnErr: unknown = null;
                try {
                  exRes = cp.spawnSync(
                    '/usr/bin/mv',
                    ['--exchange', '-T', `/proc/self/fd/3/${tmpLeafName}`, `/proc/self/fd/4/${leafName}`],
                    {
                      stdio: ['ignore', 'pipe', 'pipe', stageDirFd, dirHandle.parentDirFd],
                      encoding: 'utf8',
                    }
                  );
                } catch (err) {
                  exSpawnErr = err;
                }
                if (exSpawnErr !== null || !exRes || exRes.status !== 0) {
                  // If `/usr/bin/mv --exchange` already completed the kernel exchange before signal termination (`initial-signal`)
                  // or before a helper exception (`existing-mv-throw`), unwind via `rollbackExchangeSync()` before rethrowing!
                  const postExStageSt = inspectRollbackStatSync(
                    boundTmpPath,
                    stageDirFd,
                    tmpLeafName
                  );
                  if (
                    !postExStageSt ||
                    postExStageSt.dev !== origTmpDev ||
                    postExStageSt.ino !== origTmpIno
                  ) {
                    rollbackExchangeSync();
                  }
                  if (exSpawnErr !== null) {
                    throw exSpawnErr;
                  }
                  throw new Error(
                    `Atomic fixture exchange failed at ${displayFinalPath}: ${(exRes?.stderr || '').trim()}`
                  );
                }

                try {
                  const postFinalSt = fs.lstatSync(boundFinalPath);
                  const displacedDestSt = fs.lstatSync(boundTmpPath);
                  const postTmpFdSt = inspectTmpDescriptorSync(tmpFd);

                  const publishedMatchesOurTmp =
                    !postFinalSt.isSymbolicLink() &&
                    postFinalSt.isFile() &&
                    postFinalSt.nlink === 1 &&
                    postFinalSt.dev === origTmpDev &&
                    postFinalSt.ino === origTmpIno &&
                    postTmpFdSt !== null &&
                    postTmpFdSt.isFile() &&
                    postTmpFdSt.nlink === 1 &&
                    postTmpFdSt.dev === origTmpDev &&
                    postTmpFdSt.ino === origTmpIno;
                  const displacedMatchesVerifiedPrev =
                    !displacedDestSt.isSymbolicLink() &&
                    displacedDestSt.isFile() &&
                    displacedDestSt.nlink === 1 &&
                    displacedDestSt.dev === prevDestSt.dev &&
                    displacedDestSt.ino === prevDestSt.ino;

                  const finalReplacedByDifferentInode =
                    !postFinalSt.isSymbolicLink() &&
                    postFinalSt.isFile() &&
                    postFinalSt.nlink === 1 &&
                    (postFinalSt.dev !== origTmpDev || postFinalSt.ino !== origTmpIno);

                  if (publishedMatchesOurTmp && displacedMatchesVerifiedPrev) {
                    publicationCommitted = true;
                    retirableStageInodes.add(inodeKey(prevDestSt.dev, prevDestSt.ino));
                  } else {
                    let supersededAfterExchange = false;
                    // Strictly require `finalReplacedByDifferentInode` (`nlink === 1`) so a post-exchange hardlink onto
                    // `(origTmpDev, origTmpIno)` (`nlink === 2`) is NEVER accepted even if fd inspection fails (`P1-01`)!
                    if (displacedMatchesVerifiedPrev && finalReplacedByDifferentInode) {
                      let stageStillHasOrigTmp = false;
                      for (const se of fs.readdirSync(`/proc/self/fd/${stageDirFd}`)) {
                        const sst = inspectRollbackStatSync(
                          `/proc/self/fd/${stageDirFd}/${se}`,
                          stageDirFd,
                          se
                        );
                        if (sst && sst.dev === origTmpDev && sst.ino === origTmpIno) {
                          stageStillHasOrigTmp = true;
                          break;
                        }
                      }
                      if (!stageStillHasOrigTmp) {
                        const airlockNowBig = fs.lstatSync(boundAirlockDir, { bigint: true });
                        const tmpBig = fs.fstatSync(tmpFd, { bigint: true });
                        const prevBig = fs.fstatSync(initialDestFd, { bigint: true });
                        if (
                          airlockNowBig.ctimeNs === airlockLockedCtimeNs &&
                          ((postTmpFdSt !== null && postTmpFdSt.nlink >= 1) ||
                            tmpBig.ctimeNs >= prevBig.ctimeNs)
                        ) {
                          supersededAfterExchange = true;
                        }
                      }
                    }

                    if (supersededAfterExchange) {
                      publicationCommitted = true;
                      retirableStageInodes.add(inodeKey(prevDestSt.dev, prevDestSt.ino));
                    } else {
                      rollbackExchangeSync();
                      if (!displacedMatchesVerifiedPrev) {
                        throw new Error(
                          `Destination fixture changed concurrently before atomic replacement: ${displayFinalPath}`
                        );
                      }
                      throw new Error(
                        `Temporary fixture identity changed before atomic replacement: ${displayFinalPath}`
                      );
                    }
                  }
                } catch (postVerifyErr) {
                  if (!publicationCommitted) {
                    try {
                      rollbackExchangeSync();
                    } catch {
                      // preserve primary verification error after best-effort rollback
                    }
                  }
                  throw postVerifyErr;
                }
              } finally {
                try {
                  for (const entry of fs.readdirSync(`/proc/self/fd/${stageDirFd}`)) {
                    const ep = `/proc/self/fd/${stageDirFd}/${entry}`;
                    const est = inspectRollbackStatSync(ep, stageDirFd, entry);
                    if (
                      est &&
                      !est.isSymbolicLink() &&
                      est.isFile() &&
                      retirableStageInodes.has(inodeKey(est.dev, est.ino))
                    ) {
                      unlinkStageLeafBestEffortSync(entry);
                    }
                  }
                } catch {
                  // ignore best-effort own-inode stage cleanup
                }
              }
            } finally {
              // `stageDirFd` is sealed, drained across late arrivals, and closed inside `teardownSealedAirlockPairSync` below
            }
          } finally {
            let outerStillSameInode = false;
            if (stageAirFd >= 0) {
              try {
                const curOuterSt = fs.lstatSync(boundAirlockDir);
                const pinnedOuterSt = fs.fstatSync(stageAirFd);
                outerStillSameInode =
                  !curOuterSt.isSymbolicLink() &&
                  curOuterSt.isDirectory() &&
                  curOuterSt.dev === pinnedOuterSt.dev &&
                  curOuterSt.ino === pinnedOuterSt.ino;
              } catch {
                outerStillSameInode = false;
              }
            }
            teardownSealedAirlockPairSync({
              parentDirFd: dirHandle.parentDirFd,
              leafName,
              outerAirFd: stageAirFd,
              boundOuterPath: boundAirlockDir,
              outerCreated: true,
              outerLocked: airlockLocked,
              outerSameInode: outerStillSameInode,
              innerCreated: stageCreated,
              innerName: 'stage',
              innerDirFd: stageDirFd,
              innerInitialSealedZero: stageSealedZero,
            });
            stageAirFd = -1;
            stageDirFd = -1;
          }
        }
      } finally {
        fs.closeSync(tmpFd);
      }
    } finally {
      if (initialDestFd >= 0) {
        try {
          fs.closeSync(initialDestFd);
        } catch {
          // ignore
        }
      }
    }
  } finally {
    activeDurableRootScopes.pop();
    dirHandle.close();
  }
}

export function removeDisposableVisualGateFixtureFileSync(options: {
  targetPath: string;
  disposableRootDir: string;
  durableRoots?: string[];
}): void {
  const verified = verifyCanonicalDisposableVisualGateDir({
    candidateDir: options.disposableRootDir,
    durableRoots: options.durableRoots,
  });
  if (!verified.ok || !verified.canonicalDir) {
    throw new Error(
      `Refusing to remove visual-gate fixture from unverified directory: ${verified.reason ?? 'invalid disposable root'}`
    );
  }
  const canonicalRoot = verified.canonicalDir;
  const rawTargetNoSlash =
    options.targetPath === '/' ? '/' : options.targetPath.replace(/\/+$/, '');
  const resolvedTarget = resolveCanonicalPathAllowingNonExistentLeaf(rawTargetNoSlash);
  if (
    !resolvedTarget ||
    resolvedTarget === canonicalRoot ||
    !isPathInsideOrEqual(canonicalRoot, resolvedTarget)
  ) {
    throw new Error(
      `Refusing to remove visual-gate fixture outside disposable root: ${options.targetPath}`
    );
  }
  const relToRoot = path.relative(canonicalRoot, resolvedTarget);
  const segments = relToRoot.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    return;
  }
  const leafName = segments[segments.length - 1]!;
  if (!isValidSingleDatabaseFilename(leafName)) {
    throw new Error(`Invalid visual-gate fixture filename during cleanup: ${leafName}`);
  }

  const dirHandle = openVerifiedFixtureParentDirectorySync(canonicalRoot, segments, 'cleanup');
  activeDurableRootScopes.push(options.durableRoots ?? []);
  try {
    const boundFinalPath = dirHandle.boundPath(leafName);
    const displayFinalPath = path.join(dirHandle.curDir, leafName);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(boundFinalPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new Error(
        `Refusing to unlink symlink, special file, or hardlinked file at ${displayFinalPath}`
      );
    }
    let fd = -1;
    try {
      fd = fs.openSync(boundFinalPath, fs.constants.O_RDONLY | noFollowFlagDefault);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
    try {
      const fdStat = fs.fstatSync(fd);
      if (
        !fdStat.isFile() ||
        fdStat.nlink !== 1 ||
        fdStat.dev !== st.dev ||
        fdStat.ino !== st.ino
      ) {
        throw new Error(
          `Descriptor identity mismatch during fixture cleanup at ${displayFinalPath}`
        );
      }
      dirHandle.assertChainIntact();
      const postFdSt = fs.fstatSync(fd);
      let postSt: fs.Stats;
      try {
        postSt = fs.lstatSync(boundFinalPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return;
        }
        throw err;
      }
      if (
        !postFdSt.isFile() ||
        postFdSt.nlink !== 1 ||
        postFdSt.dev !== st.dev ||
        postFdSt.ino !== st.ino ||
        postSt.isSymbolicLink() ||
        !postSt.isFile() ||
        postSt.nlink !== 1 ||
        postSt.dev !== st.dev ||
        postSt.ino !== st.ino
      ) {
        throw new Error(`Fixture target changed identity before unlink at ${displayFinalPath}`);
      }

      // Move `boundFinalPath` into a `0o000`-airlocked private quarantine directory BEFORE unlinking:
      // if an actor replaced `boundFinalPath` at the final mutation boundary, the replacement file is NOT
      // destroyed and is atomically restored back to `boundFinalPath` (`P1-01`)!
      const qAirlockName = `.${boundedAirlockPrefix(leafName)}.vg-qair-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      const boundQAirlock = dirHandle.boundPath(qAirlockName);
      fs.mkdirSync(boundQAirlock, { mode: 0o700 });
      let qAirFd = -1;
      let qAirLocked = false;
      let qCreated = false;
      let qSealedZero = true;
      let qDirFd = -1;
      try {
        const qOuterSt = fs.lstatSync(boundQAirlock);
        if (qOuterSt.isSymbolicLink() || !qOuterSt.isDirectory()) {
          throw new Error(`Invalid quarantine outer directory at ${displayFinalPath}`);
        }
        qAirFd = fs.openSync(
          boundQAirlock,
          fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
        );
        const qOuterFdSt = fs.fstatSync(qAirFd);
        if (
          !qOuterFdSt.isDirectory() ||
          qOuterFdSt.nlink !== 2 ||
          (qOuterFdSt.mode & 0o777) !== 0o700 ||
          qOuterFdSt.dev !== qOuterSt.dev ||
          qOuterFdSt.ino !== qOuterSt.ino
        ) {
          throw new Error(`Invalid quarantine outer directory descriptor at ${displayFinalPath}`);
        }
        const boundQuarantineDir = `/proc/self/fd/${qAirFd}/q`;
        // Strictly require fresh `mkdirSync(..., { mode: 0o000 })` through pinned `qAirFd` without catching `EEXIST`!
        fs.mkdirSync(boundQuarantineDir, { mode: 0o000 });
        qCreated = true;
        qSealedZero = true;
        const qInnerZeroSt = fs.lstatSync(boundQuarantineDir);
        if (
          qInnerZeroSt.isSymbolicLink() ||
          !qInnerZeroSt.isDirectory() ||
          qInnerZeroSt.nlink !== 2 ||
          (qInnerZeroSt.mode & 0o777) !== 0o000
        ) {
          throw new Error(`Invalid quarantine inner directory at ${displayFinalPath}`);
        }
        let qPathFd = fs.openSync(
          boundQuarantineDir,
          linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
        );
        try {
          fchmodFdToModeWithRetryOrRethrowSync(qAirFd, 0o000);
          qAirLocked = true;
          const verifyQAirAfterLock = fs.lstatSync(boundQAirlock);
          if (
            verifyQAirAfterLock.isSymbolicLink() ||
            !verifyQAirAfterLock.isDirectory() ||
            verifyQAirAfterLock.dev !== qOuterFdSt.dev ||
            verifyQAirAfterLock.ino !== qOuterFdSt.ino
          ) {
            throw new Error(`Quarantine outer directory changed during lock at ${displayFinalPath}`);
          }
          qSealedZero = false;
          chmodProcFdToModeWithRetryOrRethrowSync(qPathFd, 0o700);
          qDirFd = fs.openSync(
            `/proc/self/fd/${qPathFd}`,
            fs.constants.O_RDONLY | directoryFlagDefault
          );
        } finally {
          if (qPathFd >= 0) {
            if (qDirFd < 0) {
              qSealedZero = setPathFdModeWithRetrySync(qPathFd, 0o000);
            }
            try {
              fs.closeSync(qPathFd);
            } catch {
              // ignore
            }
            qPathFd = -1;
          }
        }

        const restoreOwnedTargetFromQuarantineSync = (): void => {
          let targetStillLinked = true;
          try {
            targetStillLinked = fs.fstatSync(fd).nlink > 0;
          } catch {
            targetStillLinked = true;
          }
          if (!targetStillLinked || qDirFd < 0) {
            return;
          }
          const isQSealedNowSync = (): boolean => {
            try {
              return (fs.fstatSync(qAirFd).mode & 0o777) === 0o000;
            } catch {
              return false;
            }
          };
          const initialOwnedLeaf = findEntryInDirectoryByInodeSync(qDirFd, null, st.dev, st.ino);
          if (!initialOwnedLeaf) {
            return;
          }
          // First attempt restoration via a sealed sub-vault so external `O_PATH` holders cannot substitute `initialOwnedLeaf`:
          restoreVerifiedDisplacedEntrySync({
            containerDirFd: qDirFd,
            preferredLeaf: initialOwnedLeaf,
            expectedDev: st.dev,
            expectedIno: st.ino,
            parentDirFd: dirHandle.parentDirFd,
            destLeaf: leafName,
            isOuterSealedSync: isQSealedNowSync,
          });
          // Fallback when sub-vault movement is blocked (`vaultMoveBlocked`): require independent kernel provenance
          // before evacuating any substituted occupant (including non-regular directories/symlinks), and immediately
          // restore any unrelated newer publication that arrived right before evacuation!
          for (let restorePass = 0; restorePass < 3; restorePass++) {
            const curDestBefore = inspectRollbackStatSync(
              boundFinalPath,
              dirHandle.parentDirFd,
              leafName
            );
            if (curDestBefore) {
              return;
            }
            const ownedEntry = findEntryInDirectoryByInodeSync(qDirFd, null, st.dev, st.ino);
            if (!ownedEntry) {
              return;
            }
            const restMv = moveNoClobberBetweenDirsSync(
              qDirFd,
              ownedEntry,
              dirHandle.parentDirFd,
              leafName,
              true,
              { dev: st.dev, ino: st.ino },
              true
            );
            if (restMv.outcome !== 'moved') {
              return;
            }
            const curDestAfter = inspectRollbackStatSync(
              boundFinalPath,
              dirHandle.parentDirFd,
              leafName
            );
            if (
              curDestAfter &&
              !curDestAfter.isSymbolicLink() &&
              curDestAfter.isFile() &&
              curDestAfter.dev === st.dev &&
              curDestAfter.ino === st.ino
            ) {
              return;
            }
            const movedForeignIdentity =
              restMv.movedIdentity !== null &&
              (restMv.movedIdentity.dev !== st.dev || restMv.movedIdentity.ino !== st.ino)
                ? restMv.movedIdentity
                : null;
            const movedForeignStillAtDest =
              movedForeignIdentity !== null &&
              curDestAfter !== null &&
              curDestAfter.dev === movedForeignIdentity.dev &&
              curDestAfter.ino === movedForeignIdentity.ino;
            if (!movedForeignStillAtDest || !movedForeignIdentity) {
              return;
            }
            const subBackLeaf = buildBoundedCollisionFreeLeaf(ownedEntry, 'sub');
            const evMv = moveNoClobberBetweenDirsSync(
              dirHandle.parentDirFd,
              leafName,
              qDirFd,
              subBackLeaf,
              true,
              { dev: movedForeignIdentity.dev, ino: movedForeignIdentity.ino },
              true
            );
            if (
              evMv.outcome === 'moved' &&
              evMv.movedIdentity !== null &&
              (evMv.movedIdentity.dev !== movedForeignIdentity.dev ||
                evMv.movedIdentity.ino !== movedForeignIdentity.ino)
            ) {
              const displacedNewer = evMv.movedIdentity;
              restoreVerifiedDisplacedEntrySync({
                containerDirFd: qDirFd,
                preferredLeaf: displacedNewer.currentLeaf,
                expectedDev: displacedNewer.dev,
                expectedIno: displacedNewer.ino,
                parentDirFd: dirHandle.parentDirFd,
                destLeaf: leafName,
                isOuterSealedSync: isQSealedNowSync,
                allowAnyEntryType: true,
              });
              for (let newerPass = 0; newerPass < 3; newerPass++) {
                const curNewerAtDest = inspectRollbackStatSync(
                  boundFinalPath,
                  dirHandle.parentDirFd,
                  leafName
                );
                if (curNewerAtDest) {
                  break;
                }
                const newerInQ = findEntryInDirectoryByInodeSync(
                  qDirFd,
                  newerPass === 0 ? displacedNewer.currentLeaf : null,
                  displacedNewer.dev,
                  displacedNewer.ino,
                  true
                );
                if (!newerInQ) {
                  break;
                }
                const putBackNewer = moveNoClobberBetweenDirsSync(
                  qDirFd,
                  newerInQ,
                  dirHandle.parentDirFd,
                  leafName,
                  true,
                  { dev: displacedNewer.dev, ino: displacedNewer.ino },
                  true
                );
                if (putBackNewer.outcome !== 'moved') {
                  break;
                }
                const afterPutBack = inspectRollbackStatSync(
                  boundFinalPath,
                  dirHandle.parentDirFd,
                  leafName
                );
                if (
                  afterPutBack &&
                  afterPutBack.dev === displacedNewer.dev &&
                  afterPutBack.ino === displacedNewer.ino
                ) {
                  break;
                }
                if (
                  putBackNewer.movedIdentity &&
                  (putBackNewer.movedIdentity.dev !== displacedNewer.dev ||
                    putBackNewer.movedIdentity.ino !== displacedNewer.ino) &&
                  afterPutBack &&
                  afterPutBack.dev === putBackNewer.movedIdentity.dev &&
                  afterPutBack.ino === putBackNewer.movedIdentity.ino
                ) {
                  const subBackNewerLeaf = buildBoundedCollisionFreeLeaf(newerInQ, 'sub');
                  moveNoClobberBetweenDirsSync(
                    dirHandle.parentDirFd,
                    leafName,
                    qDirFd,
                    subBackNewerLeaf,
                    true,
                    {
                      dev: putBackNewer.movedIdentity.dev,
                      ino: putBackNewer.movedIdentity.ino,
                    },
                    true
                  );
                  continue;
                }
                break;
              }
              return;
            }
          }
        };

        try {
          const qFdSt = fs.fstatSync(qDirFd);
          if (
            !qFdSt.isDirectory() ||
            qFdSt.nlink !== 2 ||
            (qFdSt.mode & 0o777) !== 0o700 ||
            qFdSt.dev !== qInnerZeroSt.dev ||
            qFdSt.ino !== qInnerZeroSt.ino
          ) {
            throw new Error(`Invalid quarantine directory descriptor at ${displayFinalPath}`);
          }
          const qLockedCtimeNs = fs.fstatSync(qAirFd, { bigint: true }).ctimeNs;
          const isQAirlockSealedSync = (): boolean => {
            try {
              const liveQAirSt = fs.fstatSync(qAirFd, { bigint: true });
              return (
                (Number(liveQAirSt.mode) & 0o777) === 0o000 &&
                liveQAirSt.ctimeNs === qLockedCtimeNs
              );
            } catch {
              return false;
            }
          };

          let movedTargetToQuarantine = false;
          for (let slotAttempt = 0; slotAttempt < 8; slotAttempt++) {
            let qSlotName =
              slotAttempt === 0
                ? '.vg-qslot'
                : `.vg-qslot-${crypto.randomBytes(8).toString('hex')}`;
            if (
              inspectRollbackStatSync(
                `/proc/self/fd/${qDirFd}/${qSlotName}`,
                qDirFd,
                qSlotName
              ) !== null
            ) {
              qSlotName = `.vg-qslot-${crypto.randomBytes(8).toString('hex')}`;
            }
            const boundQSlot = `/proc/self/fd/${qDirFd}/${qSlotName}`;
            const mvOut = moveNoClobberBetweenDirsSync(
              dirHandle.parentDirFd,
              leafName,
              qDirFd,
              qSlotName,
              true,
              { dev: st.dev, ino: st.ino }
            );
            const qSt = inspectRollbackStatSync(boundQSlot, qDirFd, qSlotName);
            const postTargetSt = inspectRollbackStatSync(
              boundFinalPath,
              dirHandle.parentDirFd,
              leafName
            );
            // Represent confirmed collision (`collision_noop`) separately from confirmed move (`moved`) and unverified (`ambiguous`) (`P1-01-A`):
            if (mvOut.outcome === 'collision_noop') {
              if (postTargetSt && postTargetSt.dev === st.dev && postTargetSt.ino === st.ino) {
                continue;
              }
              if (!postTargetSt) {
                return;
              }
              throw new Error(
                `Fixture target changed identity before unlink at ${displayFinalPath}`
              );
            }
            if (postTargetSt && postTargetSt.dev === st.dev && postTargetSt.ino === st.ino) {
              continue;
            }
            if (mvOut.slotSubstitutedAfterMove) {
              // Genuine move occurred, and the quarantined entry was subsequently moved outside `qDirFd` or deleted
              // while another entry occupied `qSlotName`: NEVER publish the independent substitute!
              const ownedStillInQ = findEntryInDirectoryByInodeSync(
                qDirFd,
                null,
                st.dev,
                st.ino
              );
              if (ownedStillInQ) {
                movedTargetToQuarantine = true;
                const unlinkedOk = unlinkEntryViaSealedVaultSync({
                  containerDirFd: qDirFd,
                  containerDev: qFdSt.dev,
                  containerIno: qFdSt.ino,
                  entryLeaf: ownedStillInQ,
                  isAllowedInode: (d, i) => d === st.dev && i === st.ino,
                  isOuterSealedSync: isQAirlockSealedSync,
                });
                if (!unlinkedOk && fs.fstatSync(fd).nlink > 0) {
                  restoreOwnedTargetFromQuarantineSync();
                  throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
                }
                break;
              }
              if (!postTargetSt && fs.fstatSync(fd).nlink === 0) {
                return;
              }
              throw new Error(
                `Fixture target changed identity before unlink at ${displayFinalPath}`
              );
            }
            if (
              mvOut.movedIdentity &&
              mvOut.movedIdentity.dev === st.dev &&
              mvOut.movedIdentity.ino === st.ino
            ) {
              movedTargetToQuarantine = true;
              const ownedQLeaf = findEntryInDirectoryByInodeSync(
                qDirFd,
                mvOut.movedIdentity.currentLeaf,
                st.dev,
                st.ino
              );
              if (ownedQLeaf) {
                const unlinkedOk = unlinkEntryViaSealedVaultSync({
                  containerDirFd: qDirFd,
                  containerDev: qFdSt.dev,
                  containerIno: qFdSt.ino,
                  entryLeaf: ownedQLeaf,
                  isAllowedInode: (d, i) => d === st.dev && i === st.ino,
                  isOuterSealedSync: isQAirlockSealedSync,
                });
                if (!unlinkedOk) {
                  let targetStillLinked = true;
                  try {
                    targetStillLinked = fs.fstatSync(fd).nlink > 0;
                  } catch {
                    targetStillLinked = true;
                  }
                  if (targetStillLinked) {
                    restoreOwnedTargetFromQuarantineSync();
                    throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
                  }
                }
              } else if (fs.fstatSync(fd).nlink > 0) {
                throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
              }
              break;
            }
            if (mvOut.movedIdentity) {
              restoreVerifiedDisplacedEntrySync({
                containerDirFd: qDirFd,
                preferredLeaf: mvOut.movedIdentity.currentLeaf,
                expectedDev: mvOut.movedIdentity.dev,
                expectedIno: mvOut.movedIdentity.ino,
                parentDirFd: dirHandle.parentDirFd,
                destLeaf: leafName,
                isOuterSealedSync: isQAirlockSealedSync,
              });
              throw new Error(
                `Fixture target changed identity before unlink at ${displayFinalPath}`
              );
            }
            if (
              qSt &&
              !qSt.isSymbolicLink() &&
              qSt.isFile() &&
              qSt.dev === st.dev &&
              qSt.ino === st.ino
            ) {
              movedTargetToQuarantine = true;
              if (mvOut.outcome === 'ambiguous' && postTargetSt !== null) {
                throw new Error(
                  `Fixture target changed identity before unlink at ${displayFinalPath}`
                );
              }
              const unlinkedOk = unlinkEntryViaSealedVaultSync({
                containerDirFd: qDirFd,
                containerDev: qFdSt.dev,
                containerIno: qFdSt.ino,
                entryLeaf: qSlotName,
                isAllowedInode: (d, i) => d === st.dev && i === st.ino,
                isOuterSealedSync: isQAirlockSealedSync,
              });
              if (!unlinkedOk) {
                let targetStillLinked = true;
                try {
                  targetStillLinked = fs.fstatSync(fd).nlink > 0;
                } catch {
                  targetStillLinked = true;
                }
                if (targetStillLinked) {
                  restoreOwnedTargetFromQuarantineSync();
                  throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
                }
              }
              break;
            }
            // Kernel `inotify` watcher was unavailable (`mvOut.movedIdentity === null`):
            // check if our owned target was relocated inside `qDirFd`, and preserve any unverified
            // occupant in recovery storage without publishing it (`P1-01-A`)!
            const fallbackOwnedInQ = findEntryInDirectoryByInodeSync(
              qDirFd,
              null,
              st.dev,
              st.ino
            );
            if (fallbackOwnedInQ) {
              movedTargetToQuarantine = true;
              const unlinkedOk = unlinkEntryViaSealedVaultSync({
                containerDirFd: qDirFd,
                containerDev: qFdSt.dev,
                containerIno: qFdSt.ino,
                entryLeaf: fallbackOwnedInQ,
                isAllowedInode: (d, i) => d === st.dev && i === st.ino,
                isOuterSealedSync: isQAirlockSealedSync,
              });
              if (!unlinkedOk && fs.fstatSync(fd).nlink > 0) {
                restoreOwnedTargetFromQuarantineSync();
                throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
              }
              break;
            }
            if (!qSt && !postTargetSt && fs.fstatSync(fd).nlink === 0) {
              return;
            }
            if (fs.fstatSync(fd).nlink > 0) {
              throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
            }
            throw new Error(
              `Fixture target changed identity before unlink at ${displayFinalPath}`
            );
          }
          if (!movedTargetToQuarantine) {
            throw new Error(`Failed to quarantine fixture target at ${displayFinalPath}`);
          }
        } catch (qOpErr) {
          restoreOwnedTargetFromQuarantineSync();
          throw qOpErr;
        }
      } finally {
        let qOuterSameInode = false;
        if (qAirFd >= 0) {
          try {
            const curQOuterSt = fs.lstatSync(boundQAirlock);
            const pinnedQOuterSt = fs.fstatSync(qAirFd);
            qOuterSameInode =
              !curQOuterSt.isSymbolicLink() &&
              curQOuterSt.isDirectory() &&
              curQOuterSt.dev === pinnedQOuterSt.dev &&
              curQOuterSt.ino === pinnedQOuterSt.ino;
          } catch {
            qOuterSameInode = false;
          }
        }
        teardownSealedAirlockPairSync({
          parentDirFd: dirHandle.parentDirFd,
          leafName,
          outerAirFd: qAirFd,
          boundOuterPath: boundQAirlock,
          outerCreated: true,
          outerLocked: qAirLocked,
          outerSameInode: qOuterSameInode,
          innerCreated: qCreated,
          innerName: 'q',
          innerDirFd: qDirFd,
          innerInitialSealedZero: qSealedZero,
        });
        qAirFd = -1;
        qDirFd = -1;
      }
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    activeDurableRootScopes.pop();
    dirHandle.close();
  }
}

export function resolveWorkbenchLedgerDataDir(options: {
  envDataDir?: string;
  visualGateOutDir?: string;
  userDataDir: string;
  tmpBaseDir?: string;
}): {
  dataDir: string;
  autoAllocatedVisualGateDir: string | null;
  activeVisualGateOutDir: string | null;
} {
  if (
    process.platform === 'win32' &&
    resolveActiveVisualGateOutDir(options.visualGateOutDir) === null
  ) {
    const winDataDir =
      options.envDataDir && options.envDataDir.trim().length > 0
        ? path.resolve(options.envDataDir)
        : path.join(path.resolve(options.userDataDir), 'ledger');
    return {
      dataDir: winDataDir,
      autoAllocatedVisualGateDir: null,
      activeVisualGateOutDir: null,
    };
  }
  const rawUserDataNoSlash = anchorToCurrentCwdWithoutCollapse(options.userDataDir) || '/';
  const rawDurableLedgerDir =
    rawUserDataNoSlash === '/' ? '/ledger' : `${rawUserDataNoSlash}/ledger`;
  const canonicalUserDataRoot =
    resolveCanonicalPathAllowingNonExistentLeaf(rawUserDataNoSlash) ??
    path.resolve(options.userDataDir);
  const durableLedgerDir =
    resolveCanonicalPathAllowingNonExistentLeaf(rawDurableLedgerDir) ??
    path.join(canonicalUserDataRoot, 'ledger');
  const durablePdfsDir =
    resolveCanonicalPathAllowingNonExistentLeaf(
      `${durableLedgerDir === '/' ? '' : durableLedgerDir}/pdfs`
    ) ?? path.join(durableLedgerDir, 'pdfs');
  const durableRoots = [rawUserDataNoSlash, canonicalUserDataRoot];
  registerVerifiedTopLevelDurableRoots(durableRoots);
  const exactDerivedToRegister: string[] = [];
  if (!isExistingNonDirectoryPath(canonicalUserDataRoot)) {
    exactDerivedToRegister.push(rawDurableLedgerDir, durableLedgerDir);
    if (!isExistingNonDirectoryPath(durableLedgerDir)) {
      exactDerivedToRegister.push(durablePdfsDir);
    }
  }
  registerVerifiedExactProtectedDirs(exactDerivedToRegister);
  const activeVisualGateOutDir = resolveActiveVisualGateOutDir(options.visualGateOutDir);

  if (activeVisualGateOutDir !== null) {
    if (options.envDataDir && options.envDataDir.trim().length > 0) {
      const verified = verifyCanonicalDisposableVisualGateDir({
        candidateDir: options.envDataDir,
        durableRoots,
      });
      if (verified.ok && verified.canonicalDir) {
        return {
          dataDir: verified.canonicalDir,
          autoAllocatedVisualGateDir: null,
          activeVisualGateOutDir,
        };
      }
    }

    const rawBaseTmp =
      options.tmpBaseDir ??
      process.env.MERIDIAN_TMP_DIR ??
      (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const canonicalBaseTmp =
      resolveCanonicalPathAllowingNonExistentLeaf(rawBaseTmp) ??
      (fs.existsSync(rawBaseTmp)
        ? typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(rawBaseTmp)
          : fs.realpathSync(rawBaseTmp)
        : path.resolve(rawBaseTmp));
    const disposableDir = fs.mkdtempSync(path.join(canonicalBaseTmp, VISUAL_GATE_DIR_PREFIX));
    fs.writeFileSync(
      path.join(disposableDir, VISUAL_GATE_DISPOSABLE_SENTINEL),
      'disposable-visual-gate\n',
      { mode: 0o600 }
    );
    const allocatedVerify = verifyCanonicalDisposableVisualGateDir({
      candidateDir: disposableDir,
      durableRoots,
    });
    if (!allocatedVerify.ok || !allocatedVerify.canonicalDir) {
      fs.rmSync(disposableDir, { recursive: true, force: true });
      throw new Error(
        `Failed to allocate isolated visual-gate ledger directory: ${allocatedVerify.reason ?? 'unknown'}`
      );
    }
    return {
      dataDir: allocatedVerify.canonicalDir,
      autoAllocatedVisualGateDir: allocatedVerify.canonicalDir,
      activeVisualGateOutDir,
    };
  }

  const resolvedNonGateDataDir =
    options.envDataDir && options.envDataDir.trim().length > 0
      ? (resolveCanonicalPathAllowingNonExistentLeaf(
          anchorToCurrentCwdWithoutCollapse(options.envDataDir)
        ) ?? path.resolve(options.envDataDir))
      : durableLedgerDir;
  const nonGateExactDirs = [resolvedNonGateDataDir];
  if (!isExistingNonDirectoryPath(resolvedNonGateDataDir)) {
    nonGateExactDirs.push(
      resolveCanonicalPathAllowingNonExistentLeaf(
        `${resolvedNonGateDataDir === '/' ? '' : resolvedNonGateDataDir}/pdfs`
      ) ?? path.join(resolvedNonGateDataDir, 'pdfs')
    );
  }
  registerVerifiedExactProtectedDirs(nonGateExactDirs);
  return {
    dataDir: resolvedNonGateDataDir,
    autoAllocatedVisualGateDir: null,
    activeVisualGateOutDir: null,
  };
}
