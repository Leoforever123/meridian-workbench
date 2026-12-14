import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

    let destinationExistedAtVerify = false;
    const verifyExistingTargetDescriptorSafe = () => {
      dirHandle.assertChainIntact();
      let existingLstat: fs.Stats;
      try {
        existingLstat = fs.lstatSync(boundFinalPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          destinationExistedAtVerify = false;
          dirHandle.assertChainIntact();
          return;
        }
        throw err;
      }
      destinationExistedAtVerify = true;
      if (
        existingLstat.isSymbolicLink() ||
        !existingLstat.isFile() ||
        existingLstat.nlink !== 1
      ) {
        throw new Error(
          `Refusing to overwrite symlink, special file, or hardlinked file at ${displayFinalPath}`
        );
      }
      // Validate the opened descriptor WITHOUT O_TRUNC so multiply-linked files are never truncated (`P1-01`)!
      const probeFd = fs.openSync(
        boundFinalPath,
        fs.constants.O_RDONLY | noFollowFlagDefault
      );
      try {
        const probeStat = fs.fstatSync(probeFd);
        if (
          !probeStat.isFile() ||
          probeStat.nlink !== 1 ||
          probeStat.dev !== existingLstat.dev ||
          probeStat.ino !== existingLstat.ino
        ) {
          throw new Error(
            `Refusing to overwrite multiply-linked or swapped descriptor at ${displayFinalPath}`
          );
        }
      } finally {
        fs.closeSync(probeFd);
      }
      dirHandle.assertChainIntact();
    };

    verifyExistingTargetDescriptorSafe();

    // Isolate temporary fixture creation inside a private per-operation `0o700` -> `0o500` write-sealed
    // descriptor-pinned staging directory (`/proc/self/fd/<stageDirFd>`) and keep `tmpFd` open through
    // publication and cleanup so no external directory-entry swap or intervening check/close window can
    // publish or delete an independently replaced file (`P1-01`).
    const stageDirName = `.${leafName}.vg-stage-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const boundStageDir = dirHandle.boundPath(stageDirName);
    dirHandle.assertChainIntact();
    fs.mkdirSync(boundStageDir, { mode: 0o700 });

    let stageDirFd = -1;
    let stageDirFdOpen = false;
    let stageDirSealed = false;
    let stageDirStat: fs.Stats | null = null;
    try {
      const stageEntrySt = fs.lstatSync(boundStageDir);
      if (stageEntrySt.isSymbolicLink() || !stageEntrySt.isDirectory()) {
        throw new Error(
          `Staging directory entry invalid immediately after creation: ${displayFinalPath}`
        );
      }
      stageDirFd = fs.openSync(
        boundStageDir,
        fs.constants.O_RDONLY | directoryFlagDefault | noFollowFlagDefault
      );
      stageDirFdOpen = true;
      stageDirStat = fs.fstatSync(stageDirFd);
      let procStageStat: fs.Stats | null = null;
      try {
        procStageStat = fs.statSync(`/proc/self/fd/${stageDirFd}`);
      } catch (err) {
        throw new Error(
          `Failed to establish descriptor-bound directory handle at ${boundStageDir}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      if (
        !stageDirStat.isDirectory() ||
        stageDirStat.nlink !== 2 ||
        (stageDirStat.mode & 0o777) !== 0o700 ||
        stageDirStat.dev !== stageEntrySt.dev ||
        stageDirStat.ino !== stageEntrySt.ino ||
        !procStageStat.isDirectory() ||
        procStageStat.dev !== stageDirStat.dev ||
        procStageStat.ino !== stageDirStat.ino
      ) {
        throw new Error(`Staging directory descriptor mismatch at ${displayFinalPath}`);
      }

      const tmpLeafName = `.${leafName}.vg-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      const boundTmpPath = `/proc/self/fd/${stageDirFd}/${tmpLeafName}`;
      const exclFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        noFollowFlagDefault;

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

      const tmpFd = fs.openSync(boundTmpPath, exclFlags, options.mode ?? 0o600);
      let tmpFdOpen = true;
      let renamed = false;
      let publishedViaSealedLink = false;
      let haveOrigTmpIdentity = false;
      let origTmpDev = 0;
      let origTmpIno = 0;

      // Immediately write-seal `stageDirFd` (`0o500`) before `writeSync` or destination re-verification so
      // non-root actors cannot unlink or replace `boundTmpPath` inside `stageDirFd` (`EACCES`).
      fs.fchmodSync(stageDirFd, 0o500);
      stageDirSealed = true;

      try {
        // Establish temporary-file cleanup ownership STRICTLY from the open descriptor `tmpFd`
        // (via `fstatSync(tmpFd)` or Linux `/proc/self/fd/<tmpFd>`, NEVER from mutable directory-entry `lstatSync`!)
        // so an early directory-entry swap before the first stat can never authorize deleting a replacement file (`P1-01`).
        let tmpStat: fs.Stats | null = null;
        try {
          tmpStat = fs.fstatSync(tmpFd);
        } catch (fErr) {
          try {
            const procTmpStat = fs.statSync(`/proc/self/fd/${tmpFd}`);
            if (procTmpStat.isFile()) {
              haveOrigTmpIdentity = true;
              origTmpDev = procTmpStat.dev;
              origTmpIno = procTmpStat.ino;
            }
          } catch {
            // No verified descriptor identity available; cleanup will fail closed without unlinking unknown entries
          }
          throw fErr;
        }
        if (!tmpStat.isFile()) {
          throw new Error(
            `Refusing to write to non-regular temp descriptor at ${displayFinalPath}`
          );
        }
        haveOrigTmpIdentity = true;
        origTmpDev = tmpStat.dev;
        origTmpIno = tmpStat.ino;
        if (tmpStat.nlink !== 1) {
          throw new Error(
            `Refusing to write to unlinked or multiply-linked temp descriptor at ${displayFinalPath}`
          );
        }
        const entrySt = fs.lstatSync(boundTmpPath);
        if (
          entrySt.isSymbolicLink() ||
          !entrySt.isFile() ||
          entrySt.nlink !== 1 ||
          entrySt.dev !== origTmpDev ||
          entrySt.ino !== origTmpIno
        ) {
          throw new Error(
            `Temporary fixture directory entry changed immediately after creation at ${displayFinalPath}`
          );
        }
        const buf =
          typeof options.content === 'string'
            ? Buffer.from(options.content, 'utf8')
            : options.content;
        let offset = 0;
        while (offset < buf.length) {
          offset += fs.writeSync(tmpFd, buf, offset, buf.length - offset);
        }
        fs.fsyncSync(tmpFd);

        // Run destination & ancestor-chain verification WHILE `stageDirFd` remains sealed (`0o500`) and `tmpFd` stays open!
        verifyExistingTargetDescriptorSafe();
        dirHandle.assertChainIntact();

        const prePubStageSt = fs.fstatSync(stageDirFd);
        const prePubFdSt = inspectTmpDescriptorSync(tmpFd);
        const prePubEntrySt = fs.lstatSync(boundTmpPath);
        if (
          !haveOrigTmpIdentity ||
          !prePubStageSt.isDirectory() ||
          prePubStageSt.dev !== stageDirStat.dev ||
          prePubStageSt.ino !== stageDirStat.ino ||
          prePubStageSt.nlink !== 2 ||
          (prePubStageSt.mode & 0o222) !== 0 ||
          !prePubFdSt ||
          !prePubFdSt.isFile() ||
          prePubFdSt.nlink !== 1 ||
          prePubFdSt.dev !== origTmpDev ||
          prePubFdSt.ino !== origTmpIno ||
          prePubEntrySt.isSymbolicLink() ||
          !prePubEntrySt.isFile() ||
          prePubEntrySt.nlink !== 1 ||
          prePubEntrySt.dev !== origTmpDev ||
          prePubEntrySt.ino !== origTmpIno
        ) {
          throw new Error(
            `Temporary fixture identity changed before atomic replacement: ${displayFinalPath}`
          );
        }

        if (!destinationExistedAtVerify) {
          try {
            // Publish directly from the still-sealed (`0o500`) staging directory via atomic hardlink!
            fs.linkSync(boundTmpPath, boundFinalPath);
            publishedViaSealedLink = true;
            renamed = true;
          } catch (linkErr) {
            if ((linkErr as NodeJS.ErrnoException)?.code !== 'EEXIST') {
              throw linkErr;
            }
            verifyExistingTargetDescriptorSafe();
            dirHandle.assertChainIntact();
          }
        }

        if (!renamed) {
          fs.fchmodSync(stageDirFd, 0o700);
          stageDirSealed = false;
          const liveFdBeforeRename = inspectTmpDescriptorSync(tmpFd);
          const liveEntryBeforeRename = fs.lstatSync(boundTmpPath);
          if (
            !liveFdBeforeRename ||
            !liveFdBeforeRename.isFile() ||
            liveFdBeforeRename.nlink !== 1 ||
            liveFdBeforeRename.dev !== origTmpDev ||
            liveFdBeforeRename.ino !== origTmpIno ||
            liveEntryBeforeRename.isSymbolicLink() ||
            !liveEntryBeforeRename.isFile() ||
            liveEntryBeforeRename.nlink !== 1 ||
            liveEntryBeforeRename.dev !== origTmpDev ||
            liveEntryBeforeRename.ino !== origTmpIno
          ) {
            throw new Error(
              `Temporary fixture identity changed before atomic replacement: ${displayFinalPath}`
            );
          }
          fs.renameSync(boundTmpPath, boundFinalPath);
          renamed = true;
        }
      } finally {
        try {
          if (publishedViaSealedLink && haveOrigTmpIdentity) {
            const postLinkFdSt = inspectTmpDescriptorSync(tmpFd);
            const postLinkEntrySt = fs.lstatSync(boundTmpPath);
            if (
              postLinkFdSt &&
              postLinkFdSt.isFile() &&
              postLinkFdSt.dev === origTmpDev &&
              postLinkFdSt.ino === origTmpIno &&
              !postLinkEntrySt.isSymbolicLink() &&
              postLinkEntrySt.isFile() &&
              postLinkEntrySt.dev === origTmpDev &&
              postLinkEntrySt.ino === origTmpIno
            ) {
              if (stageDirSealed) {
                fs.fchmodSync(stageDirFd, 0o700);
                stageDirSealed = false;
              }
              const finalStageLinkSt = fs.lstatSync(boundTmpPath);
              if (
                !finalStageLinkSt.isSymbolicLink() &&
                finalStageLinkSt.isFile() &&
                finalStageLinkSt.dev === origTmpDev &&
                finalStageLinkSt.ino === origTmpIno
              ) {
                fs.unlinkSync(boundTmpPath);
              }
            }
          } else if (!renamed && haveOrigTmpIdentity) {
            const liveFdStat = fs.fstatSync(dirHandle.parentDirFd);
            const liveStageStat = fs.fstatSync(stageDirFd);
            const openTmpStat = inspectTmpDescriptorSync(tmpFd);
            if (
              liveFdStat.isDirectory() &&
              liveFdStat.dev === dirHandle.parentStat.dev &&
              liveFdStat.ino === dirHandle.parentStat.ino &&
              stageDirStat &&
              liveStageStat.isDirectory() &&
              liveStageStat.dev === stageDirStat.dev &&
              liveStageStat.ino === stageDirStat.ino &&
              (stageDirSealed ? (liveStageStat.mode & 0o222) === 0 : true) &&
              openTmpStat &&
              openTmpStat.isFile() &&
              openTmpStat.nlink === 1 &&
              openTmpStat.dev === origTmpDev &&
              openTmpStat.ino === origTmpIno
            ) {
              const leftover = fs.lstatSync(boundTmpPath);
              if (
                !leftover.isSymbolicLink() &&
                leftover.isFile() &&
                leftover.nlink === 1 &&
                leftover.dev === origTmpDev &&
                leftover.ino === origTmpIno
              ) {
                if (stageDirSealed) {
                  fs.fchmodSync(stageDirFd, 0o700);
                  stageDirSealed = false;
                }
                // Keep `tmpFd` OPEN across `unlinkSync` (no separate open/close gap!) and re-check `nlink === 1`.
                const preUnlinkFdSt = inspectTmpDescriptorSync(tmpFd);
                const preUnlinkEntrySt = fs.lstatSync(boundTmpPath);
                if (
                  preUnlinkFdSt &&
                  preUnlinkFdSt.isFile() &&
                  preUnlinkFdSt.nlink === 1 &&
                  preUnlinkFdSt.dev === origTmpDev &&
                  preUnlinkFdSt.ino === origTmpIno &&
                  !preUnlinkEntrySt.isSymbolicLink() &&
                  preUnlinkEntrySt.isFile() &&
                  preUnlinkEntrySt.nlink === 1 &&
                  preUnlinkEntrySt.dev === origTmpDev &&
                  preUnlinkEntrySt.ino === origTmpIno
                ) {
                  fs.unlinkSync(boundTmpPath);
                }
              }
            }
          }
        } catch {
          // ignore best-effort temp cleanup
        } finally {
          if (tmpFdOpen) {
            tmpFdOpen = false;
            try {
              fs.closeSync(tmpFd);
            } catch {
              // ignore close error
            }
          }
        }
      }
    } finally {
      let stageEmpty = false;
      if (stageDirFdOpen) {
        if (stageDirSealed) {
          stageDirSealed = false;
          try {
            fs.fchmodSync(stageDirFd, 0o700);
          } catch {
            // ignore restore chmod error
          }
        }
        try {
          stageEmpty = fs.readdirSync(`/proc/self/fd/${stageDirFd}`).length === 0;
        } catch {
          stageEmpty = false;
        }
        stageDirFdOpen = false;
        try {
          fs.closeSync(stageDirFd);
        } catch {
          // ignore close error
        }
      }
      if (stageEmpty && stageDirStat) {
        try {
          const curStageEntry = fs.lstatSync(boundStageDir);
          if (
            !curStageEntry.isSymbolicLink() &&
            curStageEntry.isDirectory() &&
            curStageEntry.dev === stageDirStat.dev &&
            curStageEntry.ino === stageDirStat.ino
          ) {
            fs.rmdirSync(boundStageDir);
          }
        } catch {
          // ignore best-effort empty stage dir removal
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
        // Keep `fd` OPEN across parent-chain verification and `unlinkSync` so any directory-entry replacement
        // immediately drops `fstatSync(fd).nlink` from `1` to `0` before unlink (`P1-01`)!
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
        fs.unlinkSync(boundFinalPath);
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
