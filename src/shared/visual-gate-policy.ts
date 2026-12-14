import fs from 'node:fs';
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
 * Resolves a path through `fs.realpathSync` on its deepest existing ancestor so symlinks in parent components
 * cannot disguise overlap with a not-yet-created `userData/ledger` directory.
 */
export function resolveCanonicalPathAllowingNonExistentLeaf(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    trailingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const canonicalBase = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return trailingSegments.length > 0
    ? path.join(canonicalBase, ...trailingSegments)
    : canonicalBase;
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

  const resolvedCandidate = path.resolve(rawCandidate);
  let candLstat: fs.Stats;
  try {
    candLstat = fs.lstatSync(resolvedCandidate);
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
    canonicalDir = fs.realpathSync(resolvedCandidate);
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
  // BEFORE any SQLite capability check or database open can follow a dangling symlink!
  let dirEntries: string[];
  try {
    dirEntries = fs.readdirSync(canonicalDir);
  } catch {
    return { ok: false, canonicalDir: null, reason: 'unable to read candidate directory entries' };
  }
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
  const candidateDbInodes: Array<{ dev: number; ino: number }> = [];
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
      candidateDbInodes.push({ dev: flstat.dev, ino: flstat.ino });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        continue;
      }
      return { ok: false, canonicalDir: null, reason: `unable to inspect database file ${fname}` };
    }
  }

  for (const rawDurable of options.durableRoots ?? []) {
    // Use `.trim()` strictly to detect blank strings; preserve exact path characters (including trailing spaces) for resolution!
    if (typeof rawDurable !== 'string' || rawDurable.trim().length === 0) continue;
    const canonicalDurable = resolveCanonicalPathAllowingNonExistentLeaf(rawDurable);
    if (
      canonicalDir === canonicalDurable ||
      canonicalDir.startsWith(`${canonicalDurable}${path.sep}`) ||
      canonicalDurable.startsWith(`${canonicalDir}${path.sep}`)
    ) {
      return {
        ok: false,
        canonicalDir: null,
        reason: 'candidate directory overlaps durable storage path',
      };
    }
    if (fs.existsSync(canonicalDurable)) {
      try {
        const durStat = fs.statSync(canonicalDurable);
        if (durStat.dev === canonicalDirStat.dev && durStat.ino === canonicalDirStat.ino) {
          return {
            ok: false,
            canonicalDir: null,
            reason: 'candidate directory shares inode with durable storage',
          };
        }
      } catch {
        return { ok: false, canonicalDir: null, reason: 'failed to stat durable storage root' };
      }
      for (const fname of candidateDbFiles) {
        const durFile = path.join(canonicalDurable, fname);
        if (!fs.existsSync(durFile)) continue;
        try {
          const durFileStat = fs.statSync(durFile);
          if (
            candidateDbInodes.some(
              (id) => id.dev === durFileStat.dev && id.ino === durFileStat.ino
            )
          ) {
            return {
              ok: false,
              canonicalDir: null,
              reason: `candidate database file shares inode with durable ${fname}`,
            };
          }
        } catch {
          return { ok: false, canonicalDir: null, reason: `failed to stat durable ${fname}` };
        }
      }
    }
  }

  return { ok: true, canonicalDir };
}
