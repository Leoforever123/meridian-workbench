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
    canonicalDir = fs.realpathSync(untrimmedCandidateNoTrailingSlash);
    canonicalDirStat = fs.statSync(canonicalDir);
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
    if (sentLstat.isSymbolicLink() || !sentLstat.isFile()) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'disposable sentinel must be a regular non-symlink file',
      };
    }
  } catch {
    return { ok: false, canonicalDir: null, reason: 'missing disposable sentinel file' };
  }

  // Reject ANY symbolic link anywhere inside canonicalDir (including dangling symlinks for meridian.sqlite, -wal, -shm, -journal, etc.)
  // and collect `(dev, ino)` for EVERY file inside canonicalDir (regardless of custom dbFilename)!
  let dirEntries: string[];
  try {
    dirEntries = fs.readdirSync(canonicalDir);
  } catch {
    return { ok: false, canonicalDir: null, reason: 'unable to read candidate directory entries' };
  }
  const candidateInodes: Array<{ dev: number; ino: number }> = [
    { dev: canonicalDirStat.dev, ino: canonicalDirStat.ino },
  ];
  for (const entryName of dirEntries) {
    const entryPath = path.join(canonicalDir, entryName);
    try {
      const entryLstat = fs.lstatSync(entryPath);
      if (entryLstat.isSymbolicLink()) {
        return {
          ok: false,
          canonicalDir: null,
          reason: `symbolic link ${entryName} is forbidden inside disposable visual-gate directory`,
        };
      }
      if (entryLstat.isFile()) {
        if (entryLstat.nlink !== 1) {
          return {
            ok: false,
            canonicalDir: null,
            reason: `hardlinked file ${entryName} (nlink=${entryLstat.nlink}) is forbidden inside disposable visual-gate directory`,
          };
        }
        candidateInodes.push({ dev: entryLstat.dev, ino: entryLstat.ino });
      } else {
        candidateInodes.push({ dev: entryLstat.dev, ino: entryLstat.ino });
      }
    } catch {
      return {
        ok: false,
        canonicalDir: null,
        reason: `unable to lstat directory entry ${entryName}`,
      };
    }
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
      (fs.existsSync(rawBaseTmp) ? fs.realpathSync(rawBaseTmp) : path.resolve(rawBaseTmp));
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
