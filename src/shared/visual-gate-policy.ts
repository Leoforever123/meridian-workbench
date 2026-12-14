import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LINUX_O_TMPFILE_FLAG =
  ((fs.constants as Record<string, number>).O_TMPFILE ?? 0o20000000) |
  ((fs.constants as Record<string, number>).O_DIRECTORY ?? 0o200000);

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
  const untrimmedCandidateNoTrailingSlash =
    rawCandidate === '/' ? '/' : rawCandidate.replace(/\/+$/, '');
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

  for (const rawDurable of options.durableRoots ?? []) {
    // Use `.trim()` strictly to detect blank strings; preserve exact path characters (including trailing spaces)
    // and avoid pre-symlink lexical `path.resolve` so `sym_dir/..` follows POSIX kernel order (`P1-01`)!
    if (typeof rawDurable !== 'string' || rawDurable.trim().length === 0) continue;
    const rawDurableNoTrailingSlash =
      rawDurable === '/' ? '/' : rawDurable.replace(/\/+$/, '');
    const rawSelfAliasErr = inspectDurableEntryForAlias(rawDurableNoTrailingSlash);
    if (rawSelfAliasErr) {
      return { ok: false, canonicalDir: null, reason: rawSelfAliasErr };
    }

    const canonicalDurable = resolveCanonicalPathAllowingNonExistentLeaf(rawDurableNoTrailingSlash);
    if (!canonicalDurable) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'unable to resolve canonical durable storage path',
      };
    }
    if (pathsOverlapOrContain(canonicalDir, canonicalDurable)) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate directory overlaps durable storage path',
      };
    }

    const durableDirsToInspect = [canonicalDurable];
    const nestedLedgerRaw = path.join(canonicalDurable, 'ledger');
    const nestedLedgerSelfErr = inspectDurableEntryForAlias(nestedLedgerRaw);
    if (nestedLedgerSelfErr) {
      return { ok: false, canonicalDir: null, reason: nestedLedgerSelfErr };
    }
    const canonicalNestedLedger = resolveCanonicalPathAllowingNonExistentLeaf(nestedLedgerRaw);
    if (!canonicalNestedLedger) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'unable to resolve canonical durable ledger subdirectory',
      };
    }
    if (pathsOverlapOrContain(canonicalDir, canonicalNestedLedger)) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate directory overlaps durable ledger subdirectory',
      };
    }
    if (canonicalNestedLedger !== canonicalDurable) {
      durableDirsToInspect.push(canonicalNestedLedger);
    }
    const nestedDurablePdfs = resolveCanonicalPathAllowingNonExistentLeaf(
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
      durableDirsToInspect.push(nestedDurablePdfs);
    }

    for (const durDir of durableDirsToInspect) {
      const dirSelfAliasErr = inspectDurableEntryForAlias(durDir);
      if (dirSelfAliasErr) {
        return { ok: false, canonicalDir: null, reason: dirSelfAliasErr };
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
          return { ok: false, canonicalDir: null, reason: 'failed to inspect durable storage directory' };
        }
      }

      for (const dName of namesToInspect) {
        const aliasErr = inspectDurableEntryForAlias(path.join(durDir, dName));
        if (aliasErr) {
          return { ok: false, canonicalDir: null, reason: aliasErr };
        }
      }
    }
  }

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

function boundedAirlockPrefix(leafName: string): string {
  const truncated = Buffer.from(leafName, 'utf8')
    .subarray(0, 32)
    .toString('utf8')
    .replace(/\uFFFD/g, '')
    .replace(/[/\\\0]/g, '_');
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

function moveNoClobberBetweenDirsSync(
  srcFd: number,
  srcLeaf: string,
  dstFd: number,
  dstLeaf: string
): { helperExitedZero: boolean } {
  try {
    const mvRes = cp.spawnSync(
      '/usr/bin/mv',
      ['-n', '-T', `/proc/self/fd/3/${srcLeaf}`, `/proc/self/fd/4/${dstLeaf}`],
      {
        stdio: ['ignore', 'pipe', 'pipe', srcFd, dstFd],
        encoding: 'utf8',
      }
    );
    if (mvRes && mvRes.status === 0) {
      return { helperExitedZero: true };
    }
  } catch {
    // reconcile destination occupancy below before Python `renameat2(..., RENAME_NOREPLACE)`
  }
  if (inspectRollbackStatSync(`/proc/self/fd/${dstFd}/${dstLeaf}`, dstFd, dstLeaf) !== null) {
    return { helperExitedZero: false };
  }
  try {
    const pyRes = cp.spawnSync(
      '/usr/bin/python3',
      [
        '-c',
        'import ctypes,os,sys;libc=ctypes.CDLL(None,use_errno=True);rc=libc.renameat2(3,os.fsencode(sys.argv[1]),4,os.fsencode(sys.argv[2]),1);sys.exit(0 if rc==0 else 1)',
        srcLeaf,
        dstLeaf,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe', srcFd, dstFd],
        encoding: 'utf8',
      }
    );
    if (pyRes && pyRes.status === 0) {
      return { helperExitedZero: true };
    }
  } catch {
    // reconcile below
  }
  return { helperExitedZero: false };
}

function evacuateNonEmptyInnerBeforeSealSync(
  parentDirFd: number,
  innerDirFd: number
): { emptyAfterEvac: boolean; rescueLeaf: string | null } {
  let entries: string[];
  try {
    entries = fs.readdirSync(`/proc/self/fd/${innerDirFd}`);
  } catch {
    return { emptyAfterEvac: false, rescueLeaf: null };
  }
  if (entries.length === 0) {
    return { emptyAfterEvac: true, rescueLeaf: null };
  }
  const rescueLeaf = `.vg-pres-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const boundRescue = `/proc/self/fd/${parentDirFd}/${rescueLeaf}`;
  let rescueFd = -1;
  try {
    fs.mkdirSync(boundRescue, { mode: 0o700 });
    rescueFd = fs.openSync(
      boundRescue,
      fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
    );
    for (const name of entries) {
      moveNoClobberBetweenDirsSync(innerDirFd, name, rescueFd, name);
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
  try {
    const remaining = fs.readdirSync(`/proc/self/fd/${innerDirFd}`).length;
    if (remaining === 0) {
      return { emptyAfterEvac: true, rescueLeaf };
    }
  } catch {
    // fall through
  }
  try {
    if (fs.readdirSync(boundRescue).length === 0) {
      fs.rmdirSync(boundRescue);
      return { emptyAfterEvac: false, rescueLeaf: null };
    }
  } catch {
    // ignore
  }
  return { emptyAfterEvac: false, rescueLeaf };
}

function finalizeRescuePlacementSync(
  parentDirFd: number,
  rescueLeaf: string | null,
  outerAirFd: number,
  innerName: string,
  canPlaceIntoOuter: boolean
): void {
  if (!rescueLeaf) return;
  const boundRescue = `/proc/self/fd/${parentDirFd}/${rescueLeaf}`;
  try {
    if (fs.readdirSync(boundRescue).length === 0) {
      fs.rmdirSync(boundRescue);
      return;
    }
  } catch {
    return;
  }
  if (canPlaceIntoOuter && outerAirFd >= 0) {
    moveNoClobberBetweenDirsSync(parentDirFd, rescueLeaf, outerAirFd, innerName);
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
  let closed = false;

  const closeVaultSync = (): void => {
    if (closed) return;
    closed = true;
    if (vaultFd >= 0) {
      try {
        const isEmpty = fs.readdirSync(`/proc/self/fd/${vaultFd}`).length === 0;
        if (isEmpty) {
          fs.fchmodSync(vaultFd, 0o000);
          vsubSealedZero = true;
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
        if (vsubCreated) {
          try {
            fs.chmodSync(`/proc/self/fd/${gatePathFd}`, 0o700);
            fs.rmdirSync(`/proc/self/fd/${gatePathFd}/${vsubLeaf}`);
          } catch {
            // preserve non-empty vsub
          }
          try {
            fs.chmodSync(`/proc/self/fd/${gatePathFd}`, 0o000);
          } catch {
            // ignore
          }
        }
        try {
          fs.closeSync(gatePathFd);
        } catch {
          // ignore
        }
        gatePathFd = -1;
        try {
          fs.rmdirSync(gateBound);
        } catch {
          // preserve non-empty gate
        }
      } else {
        try {
          fs.closeSync(gatePathFd);
        } catch {
          // ignore
        }
        gatePathFd = -1;
      }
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
    gatePathFd = fs.openSync(
      gateBound,
      linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
    );
    fs.chmodSync(`/proc/self/fd/${gatePathFd}`, 0o300);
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
      fs.chmodSync(`/proc/self/fd/${gatePathFd}`, 0o000);
      closeVaultSync();
      return null;
    }
    let vsubPathFd = fs.openSync(
      vsubBoundViaGate,
      linuxOPathFlag | directoryFlagDefault | noFollowFlagDefault
    );
    try {
      fs.chmodSync(`/proc/self/fd/${gatePathFd}`, 0o000);
      vsubSealedZero = false;
      fs.chmodSync(`/proc/self/fd/${vsubPathFd}`, 0o700);
      vaultFd = fs.openSync(
        `/proc/self/fd/${vsubPathFd}`,
        fs.constants.O_RDONLY | directoryFlagDefault
      );
    } finally {
      if (vsubPathFd >= 0) {
        if (vaultFd < 0) {
          try {
            fs.chmodSync(`/proc/self/fd/${vsubPathFd}`, 0o000);
            vsubSealedZero = true;
          } catch {
            // keep `vsubSealedZero = false` so `gate` stays `0o000`
          }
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
    containerDev,
    containerIno,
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
    !isOuterSealedSync() ||
    !hasExclusiveDirectoryDescriptorSync(containerDirFd, containerDev, containerIno)
  ) {
    return false;
  }
  const vault = openSealedSubVaultSync(containerDirFd);
  if (!vault) {
    return false;
  }
  try {
    const vaultEntryPath = `/proc/self/fd/${vault.vaultFd}/${entryLeaf}`;
    moveNoClobberBetweenDirsSync(containerDirFd, entryLeaf, vault.vaultFd, entryLeaf);
    const movedSt = inspectRollbackStatSync(vaultEntryPath, vault.vaultFd, entryLeaf);
    if (!movedSt) {
      return false;
    }
    if (
      movedSt.isSymbolicLink() ||
      !movedSt.isFile() ||
      !isAllowedInode(movedSt.dev, movedSt.ino) ||
      !isOuterSealedSync() ||
      !hasExclusiveDirectoryDescriptorSync(
        vault.vaultFd,
        vault.vaultDirSt.dev,
        vault.vaultDirSt.ino
      )
    ) {
      moveNoClobberBetweenDirsSync(vault.vaultFd, entryLeaf, containerDirFd, entryLeaf);
      return false;
    }
    const unlinked = vault.unlinkSlotInVaultSync(entryLeaf, isAllowedInode, isOuterSealedSync);
    if (!unlinked) {
      moveNoClobberBetweenDirsSync(vault.vaultFd, entryLeaf, containerDirFd, entryLeaf);
    }
    return unlinked;
  } finally {
    vault.closeVaultSync();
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
              let cleanInnerEmptyAtExit = false;
              let cleanRescueLeaf: string | null = null;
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
                let cleanDirFd = -1;
                try {
                  fs.fchmodSync(cleanAirFd, 0o000);
                  cleanAirLocked = true;
                  cleanInnerSealedZero = false;
                  fs.chmodSync(`/proc/self/fd/${cleanPathFd}`, 0o700);
                  cleanDirFd = fs.openSync(
                    `/proc/self/fd/${cleanPathFd}`,
                    fs.constants.O_RDONLY | directoryFlagDefault
                  );
                } finally {
                  if (cleanPathFd >= 0) {
                    if (cleanDirFd < 0) {
                      try {
                        fs.chmodSync(`/proc/self/fd/${cleanPathFd}`, 0o000);
                        cleanInnerSealedZero = true;
                      } catch {
                        // keep `cleanInnerSealedZero = false` so outer remains `0o000`
                      }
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

                  // Allocate the two-level sealed sub-vault FIRST (`outer` `0o000` -> `q` -> `gate` `0o000` -> `vsub`)
                  // and move `parentDirFd/leafName` DIRECTLY into `vault.vaultFd`! Any process holding a previously
                  // acquired `O_PATH` handle on `q` cannot place independent entries into `vsub` (`P1-01`)!
                  const vault = openSealedSubVaultSync(cleanDirFd);
                  if (!vault) {
                    return;
                  }
                  try {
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
                          `/proc/self/fd/${vault.vaultFd}/${slotLeaf}`,
                          vault.vaultFd,
                          slotLeaf
                        ) !== null
                      ) {
                        slotLeaf = `.quarantine-slot-${crypto.randomBytes(8).toString('hex')}`;
                      }
                      const boundSlotPath = `/proc/self/fd/${vault.vaultFd}/${slotLeaf}`;
                      moveNoClobberBetweenDirsSync(
                        dirHandle.parentDirFd,
                        leafName,
                        vault.vaultFd,
                        slotLeaf
                      );
                      const slotSt = inspectRollbackStatSync(
                        boundSlotPath,
                        vault.vaultFd,
                        slotLeaf
                      );
                      const postSrcSt = inspectRollbackStatSync(
                        boundFinalPath,
                        dirHandle.parentDirFd,
                        leafName
                      );
                      // Reconcile BOTH `postSrcSt` and `slotSt` (`P1-01`): if `boundFinalPath` STILL holds `(origTmpDev, origTmpIno)`,
                      // a late distinct-inode or same-inode (hardlink) collision prevented `leafName` from moving — preserve `slotLeaf`
                      // and retry with a fresh collision-free slot!
                      if (
                        postSrcSt &&
                        postSrcSt.dev === origTmpDev &&
                        postSrcSt.ino === origTmpIno
                      ) {
                        continue;
                      }
                      if (!slotSt) {
                        return;
                      }
                      if (slotSt.dev === origTmpDev && slotSt.ino === origTmpIno) {
                        vault.unlinkSlotInVaultSync(
                          slotLeaf,
                          (d, i) => d === origTmpDev && i === origTmpIno,
                          isCleanAirlockUntouchedSync
                        );
                        return;
                      }
                      // `slotSt` inside our sealed `vault.vaultFd` was displaced from `boundFinalPath` (`W_1`):
                      // restore `W_1` back onto `parentDirFd/leafName` with `RENAME_NOREPLACE`!
                      moveNoClobberBetweenDirsSync(
                        vault.vaultFd,
                        slotLeaf,
                        dirHandle.parentDirFd,
                        leafName
                      );
                      const stillInVault = inspectRollbackStatSync(
                        boundSlotPath,
                        vault.vaultFd,
                        slotLeaf
                      );
                      if (!stillInVault) {
                        return;
                      }
                      const nowFinal = inspectRollbackStatSync(
                        boundFinalPath,
                        dirHandle.parentDirFd,
                        leafName
                      );
                      // Only retire `stillInVault` when `cleanDirFd` AND `vault.vaultFd` both have exclusive descriptor
                      // ownership and an even-newer `W_2` now occupies `boundFinalPath` (`new-double`)!
                      if (
                        hasExclusiveDirectoryDescriptorSync(
                          cleanDirFd,
                          cleanFdSt.dev,
                          cleanFdSt.ino
                        ) &&
                        hasExclusiveDirectoryDescriptorSync(
                          vault.vaultFd,
                          vault.vaultDirSt.dev,
                          vault.vaultDirSt.ino
                        ) &&
                        nowFinal &&
                        !nowFinal.isSymbolicLink() &&
                        nowFinal.isFile() &&
                        (nowFinal.dev !== origTmpDev || nowFinal.ino !== origTmpIno) &&
                        (nowFinal.dev !== stillInVault.dev || nowFinal.ino !== stillInVault.ino)
                      ) {
                        vault.unlinkSlotInVaultSync(
                          slotLeaf,
                          (d, i) => d === stillInVault.dev && i === stillInVault.ino,
                          isCleanAirlockUntouchedSync
                        );
                      }
                      return;
                    }
                  } finally {
                    vault.closeVaultSync();
                  }
                  return;
                } finally {
                  try {
                    const evac = evacuateNonEmptyInnerBeforeSealSync(
                      dirHandle.parentDirFd,
                      cleanDirFd
                    );
                    cleanInnerEmptyAtExit = evac.emptyAfterEvac;
                    cleanRescueLeaf = evac.rescueLeaf;
                    if (cleanInnerEmptyAtExit) {
                      fs.fchmodSync(cleanDirFd, 0o000);
                      cleanInnerSealedZero = true;
                    }
                  } catch {
                    cleanInnerEmptyAtExit = false;
                  }
                  fs.closeSync(cleanDirFd);
                }
              } catch (cleanErr) {
                if (
                  (cleanErr as NodeJS.ErrnoException)?.code === 'EEXIST' &&
                  cleanAttempt < 2
                ) {
                  continue;
                }
                return;
              } finally {
                const canUnlockCleanOuter = !cleanInnerCreated || cleanInnerSealedZero;
                if (cleanAirLocked && cleanAirFd >= 0 && canUnlockCleanOuter) {
                  cleanAirLocked = false;
                  try {
                    fs.fchmodSync(cleanAirFd, 0o700);
                  } catch {
                    // ignore chmod restore error
                  }
                }
                if (
                  cleanInnerCreated &&
                  cleanInnerEmptyAtExit &&
                  cleanInnerSealedZero &&
                  cleanAirFd >= 0
                ) {
                  try {
                    fs.rmdirSync(`/proc/self/fd/${cleanAirFd}/${innerDirName}`);
                  } catch {
                    // preserve non-empty directory
                  }
                }
                finalizeRescuePlacementSync(
                  dirHandle.parentDirFd,
                  cleanRescueLeaf,
                  cleanAirFd,
                  innerDirName,
                  canUnlockCleanOuter
                );
                if (cleanAirFd >= 0) {
                  try {
                    fs.closeSync(cleanAirFd);
                  } catch {
                    // ignore
                  }
                  cleanAirFd = -1;
                }
                if (cleanOuterCreated && canUnlockCleanOuter) {
                  try {
                    if (fs.readdirSync(boundCleanAirlock).length === 0) {
                      fs.rmdirSync(boundCleanAirlock);
                    }
                  } catch {
                    // preserve non-empty outer airlock directory
                  }
                }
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
          const boundInnerStageDir = `${boundAirlockDir}/stage`;
          dirHandle.assertChainIntact();
          fs.mkdirSync(boundAirlockDir, { mode: 0o700 });
          let stageAirFd = -1;
          let airlockLocked = false;
          let stageCreated = false;
          let stageSealedZero = true;
          let stageEmptyAtExit = false;
          let stageRescueLeaf: string | null = null;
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
            // Strictly require fresh `mkdirSync(..., { mode: 0o000 })` without catching `EEXIST`!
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
            let stageDirFd = -1;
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
              fs.chmodSync(boundAirlockDir, 0o000);
              airlockLocked = true;
              stageSealedZero = false;
              fs.chmodSync(`/proc/self/fd/${stagePathFd}`, 0o700);
              stageDirFd = fs.openSync(
                `/proc/self/fd/${stagePathFd}`,
                fs.constants.O_RDONLY | directoryFlagDefault
              );
            } finally {
              if (stagePathFd >= 0) {
                if (stageDirFd < 0) {
                  try {
                    fs.chmodSync(`/proc/self/fd/${stagePathFd}`, 0o000);
                    stageSealedZero = true;
                  } catch {
                    // keep `stageSealedZero = false` so outer stays `0o000`
                  }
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
              try {
                const evac = evacuateNonEmptyInnerBeforeSealSync(
                  dirHandle.parentDirFd,
                  stageDirFd
                );
                stageEmptyAtExit = evac.emptyAfterEvac;
                stageRescueLeaf = evac.rescueLeaf;
                if (stageEmptyAtExit) {
                  fs.fchmodSync(stageDirFd, 0o000);
                  stageSealedZero = true;
                }
              } catch {
                stageEmptyAtExit = false;
              }
              fs.closeSync(stageDirFd);
            }
          } finally {
            const canUnlockStageOuter = !stageCreated || stageSealedZero;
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
            if (!airlockLocked && stageCreated && stageSealedZero && stageAirFd >= 0) {
              try {
                fs.rmdirSync(`/proc/self/fd/${stageAirFd}/stage`);
                stageCreated = false;
              } catch {
                // ignore
              }
            }
            if (airlockLocked && canUnlockStageOuter) {
              airlockLocked = false;
              if (stageAirFd >= 0 && outerStillSameInode) {
                try {
                  fs.fchmodSync(stageAirFd, 0o700);
                } catch {
                  // ignore restore chmod error
                }
              } else if (stageCreated && stageEmptyAtExit && stageSealedZero && stageAirFd >= 0) {
                try {
                  fs.fchmodSync(stageAirFd, 0o700);
                  fs.rmdirSync(`/proc/self/fd/${stageAirFd}/stage`);
                  stageCreated = false;
                } catch {
                  // ignore
                }
                try {
                  fs.fchmodSync(stageAirFd, 0o000);
                } catch {
                  // ignore
                }
              }
            }
            if (
              stageCreated &&
              stageEmptyAtExit &&
              stageSealedZero &&
              stageAirFd >= 0 &&
              outerStillSameInode
            ) {
              try {
                fs.rmdirSync(`/proc/self/fd/${stageAirFd}/stage`);
              } catch {
                // preserve non-empty inner stage dir
              }
            }
            finalizeRescuePlacementSync(
              dirHandle.parentDirFd,
              stageRescueLeaf,
              stageAirFd,
              'stage',
              canUnlockStageOuter && outerStillSameInode
            );
            if (stageAirFd >= 0) {
              try {
                fs.closeSync(stageAirFd);
              } catch {
                // ignore
              }
              stageAirFd = -1;
            }
            if (outerStillSameInode && canUnlockStageOuter) {
              try {
                if (fs.readdirSync(boundAirlockDir).length === 0) {
                  fs.rmdirSync(boundAirlockDir);
                }
              } catch {
                // preserve non-empty airlock dir
              }
            }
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
  try {
    const boundFinalPath = dirHandle.boundPath(leafName);
    const displayFinalPath = path.join(dirHandle.curDir, leafName);
    try {
      const st = fs.lstatSync(boundFinalPath);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        throw new Error(
          `Refusing to unlink symlink, special file, or hardlinked file at ${displayFinalPath}`
        );
      }
      const fd = fs.openSync(boundFinalPath, fs.constants.O_RDONLY | noFollowFlagDefault);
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
        const postSt = fs.lstatSync(boundFinalPath);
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
        const boundQuarantineDir = `${boundQAirlock}/q`;
        fs.mkdirSync(boundQAirlock, { mode: 0o700 });
        let qAirFd = -1;
        let qAirLocked = false;
        let qCreated = false;
        let qSealedZero = true;
        let qEmptyAtExit = false;
        let qRescueLeaf: string | null = null;
        try {
          const qOuterSt = fs.lstatSync(boundQAirlock);
          if (qOuterSt.isSymbolicLink() || !qOuterSt.isDirectory()) {
            throw new Error(`Invalid quarantine outer directory at ${displayFinalPath}`);
          }
          qAirFd = fs.openSync(
            boundQAirlock,
            fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
          );
          // Strictly require fresh `mkdirSync(..., { mode: 0o000 })` without catching `EEXIST`!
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
          let qDirFd = -1;
          try {
            fs.fchmodSync(qAirFd, 0o000);
            qAirLocked = true;
            qSealedZero = false;
            fs.chmodSync(`/proc/self/fd/${qPathFd}`, 0o700);
            qDirFd = fs.openSync(
              `/proc/self/fd/${qPathFd}`,
              fs.constants.O_RDONLY | directoryFlagDefault
            );
          } finally {
            if (qPathFd >= 0) {
              if (qDirFd < 0) {
                try {
                  fs.chmodSync(`/proc/self/fd/${qPathFd}`, 0o000);
                  qSealedZero = true;
                } catch {
                  // keep `qSealedZero = false` so outer remains `0o000`
                }
              }
              try {
                fs.closeSync(qPathFd);
              } catch {
                // ignore
              }
              qPathFd = -1;
            }
          }
          try {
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

            const vault = openSealedSubVaultSync(qDirFd);
            if (!vault) {
              throw new Error(
                `Failed to establish exclusive quarantine vault at ${displayFinalPath}`
              );
            }
            try {
              let movedTargetToVault = false;
              for (let slotAttempt = 0; slotAttempt < 8; slotAttempt++) {
                let qSlotName =
                  slotAttempt === 0
                    ? '.vg-qslot'
                    : `.vg-qslot-${crypto.randomBytes(8).toString('hex')}`;
                if (
                  inspectRollbackStatSync(
                    `/proc/self/fd/${vault.vaultFd}/${qSlotName}`,
                    vault.vaultFd,
                    qSlotName
                  ) !== null
                ) {
                  qSlotName = `.vg-qslot-${crypto.randomBytes(8).toString('hex')}`;
                }
                const boundQSlot = `/proc/self/fd/${vault.vaultFd}/${qSlotName}`;
                moveNoClobberBetweenDirsSync(
                  dirHandle.parentDirFd,
                  leafName,
                  vault.vaultFd,
                  qSlotName
                );
                const qSt = inspectRollbackStatSync(boundQSlot, vault.vaultFd, qSlotName);
                const postTargetSt = inspectRollbackStatSync(
                  boundFinalPath,
                  dirHandle.parentDirFd,
                  leafName
                );
                // Reconcile BOTH `postTargetSt` and `qSt`: if `boundFinalPath` STILL holds `(st.dev, st.ino)`,
                // a late distinct-inode or same-inode (hardlink) collision prevented `leafName` from moving!
                if (postTargetSt && postTargetSt.dev === st.dev && postTargetSt.ino === st.ino) {
                  continue;
                }
                if (!qSt) {
                  if (!postTargetSt) {
                    return;
                  }
                  continue;
                }
                if (
                  !qSt.isSymbolicLink() &&
                  qSt.isFile() &&
                  qSt.dev === st.dev &&
                  qSt.ino === st.ino
                ) {
                  movedTargetToVault = true;
                  const unlinkedOk = vault.unlinkSlotInVaultSync(
                    qSlotName,
                    (d, i) => d === st.dev && i === st.ino,
                    isQAirlockSealedSync
                  );
                  if (!unlinkedOk) {
                    // Restore target back to `boundFinalPath` so `vault`, `q`, and `boundQAirlock` empty cleanly
                    // (preserving subsequent `verifyCanonicalDisposableVisualGateDir` checks) and propagate failure!
                    moveNoClobberBetweenDirsSync(
                      vault.vaultFd,
                      qSlotName,
                      dirHandle.parentDirFd,
                      leafName
                    );
                    throw new Error(`Quarantine unlink failed at ${displayFinalPath}`);
                  }
                  break;
                }
                // Concurrent writer replaced `boundFinalPath` right before our move: restore it intact!
                moveNoClobberBetweenDirsSync(
                  vault.vaultFd,
                  qSlotName,
                  dirHandle.parentDirFd,
                  leafName
                );
                throw new Error(
                  `Fixture target changed identity before unlink at ${displayFinalPath}`
                );
              }
              if (!movedTargetToVault) {
                throw new Error(`Failed to quarantine fixture target at ${displayFinalPath}`);
              }
            } finally {
              vault.closeVaultSync();
            }
          } finally {
            try {
              const evac = evacuateNonEmptyInnerBeforeSealSync(dirHandle.parentDirFd, qDirFd);
              qEmptyAtExit = evac.emptyAfterEvac;
              qRescueLeaf = evac.rescueLeaf;
              if (qEmptyAtExit) {
                fs.fchmodSync(qDirFd, 0o000);
                qSealedZero = true;
              }
            } catch {
              qEmptyAtExit = false;
            }
            fs.closeSync(qDirFd);
          }
        } finally {
          const canUnlockQOuter = !qCreated || qSealedZero;
          if (!qAirLocked && qCreated && qSealedZero && qAirFd >= 0) {
            try {
              fs.rmdirSync(`/proc/self/fd/${qAirFd}/q`);
              qCreated = false;
            } catch {
              // ignore
            }
          }
          if (qAirLocked && qAirFd >= 0 && canUnlockQOuter) {
            qAirLocked = false;
            try {
              fs.fchmodSync(qAirFd, 0o700);
            } catch {
              // ignore restore chmod error
            }
          }
          if (qCreated && qEmptyAtExit && qSealedZero && qAirFd >= 0) {
            try {
              fs.rmdirSync(`/proc/self/fd/${qAirFd}/q`);
            } catch {
              // ignore non-empty quarantine dir
            }
          }
          finalizeRescuePlacementSync(
            dirHandle.parentDirFd,
            qRescueLeaf,
            qAirFd,
            'q',
            canUnlockQOuter
          );
          if (qAirFd >= 0) {
            try {
              fs.closeSync(qAirFd);
            } catch {
              // ignore
            }
            qAirFd = -1;
          }
          if (canUnlockQOuter) {
            try {
              if (fs.readdirSync(boundQAirlock).length === 0) {
                fs.rmdirSync(boundQAirlock);
              }
            } catch {
              // ignore non-empty airlock dir
            }
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  } finally {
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
  const rawUserDataNoSlash =
    options.userDataDir === '/' ? '/' : options.userDataDir.replace(/\/+$/, '');
  const rawDurableLedgerDir =
    rawUserDataNoSlash === '/' ? '/ledger' : `${rawUserDataNoSlash}/ledger`;
  const canonicalUserDataRoot =
    resolveCanonicalPathAllowingNonExistentLeaf(rawUserDataNoSlash) ??
    path.resolve(options.userDataDir);
  const durableLedgerDir =
    resolveCanonicalPathAllowingNonExistentLeaf(rawDurableLedgerDir) ??
    path.join(canonicalUserDataRoot, 'ledger');
  const durableRoots = [
    rawUserDataNoSlash,
    rawDurableLedgerDir,
    canonicalUserDataRoot,
    durableLedgerDir,
  ];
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

  return {
    dataDir:
      options.envDataDir && options.envDataDir.trim().length > 0
        ? (resolveCanonicalPathAllowingNonExistentLeaf(options.envDataDir) ??
            path.resolve(options.envDataDir))
        : durableLedgerDir,
    autoAllocatedVisualGateDir: null,
    activeVisualGateOutDir: null,
  };
}
