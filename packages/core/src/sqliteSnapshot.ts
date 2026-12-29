import { existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  copyRegularFileNoFollowSync,
  copySqliteSidecarsSafelySync,
  DEFAULT_SQLITE_COPY_THRESHOLD_BYTES,
  type IsolatedSqliteInspection,
  type PrepareIsolatedSqliteOptions,
  prepareIsolatedSqliteInspection,
  validateSqliteSidecarsSync,
} from "./sqliteVerify.ts";
import { isDatabaseCorruptionError } from "./storageErrors.ts";

/**
 * Returns true when opening or reading a WAL/journal database with `{ readOnly: true }` fails
 * because SQLite needs recovery permissions (for example, `SQLITE_READONLY_RECOVERY` on an
 * unrecovered WAL without `-shm`).
 */
export function isReadOnlyRecoveryError(err: unknown, dbPath?: string): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof rec.errcode === "number") {
    // SQLITE_READONLY_RECOVERY (264), SQLITE_READONLY_ROLLBACK (776), SQLITE_READONLY_CANTINIT (1288)
    if (rec.errcode === 264 || rec.errcode === 776 || rec.errcode === 1288) {
      return true;
    }
    if ((rec.errcode & 0xff) === 8) {
      if (!dbPath || existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-journal`)) {
        return true;
      }
    }
  }
  const text = `${typeof rec.message === "string" ? rec.message : ""} ${typeof rec.errstr === "string" ? rec.errstr : ""}`;
  if (/sqlite_readonly_recovery|readonly_recovery|sqlite_readonly_rollback/i.test(text)) {
    return true;
  }
  if (/attempt to write a readonly database/i.test(text)) {
    return !dbPath || existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-journal`);
  }
  return false;
}

export interface SnapshotLiveSqliteOptions {
  maxWalBytes?: number;
  maxShmBytes?: number;
  /**
   * When true, falls back to raw regular-file copy of the DB and optional `-wal` (NEVER `-shm`)
   * if opening or snapshotting fails with a genuine SQLite corruption error so diagnostic tools
   * such as `b4work doctor` can still inspect and report the damaged database.
   */
  fallbackToRawCopyOnCorrupt?: boolean;
  /**
   * When true, runs `PRAGMA integrity_check;` on the live read-only handle before `VACUUM INTO`
   * so secondary-index or freelist corruption (which `VACUUM INTO` would otherwise rebuild) is
   * reported accurately without mutating source files.
   */
  checkSourceIntegrity?: boolean;
}

export interface SnapshotLiveSqliteResult {
  usedRawFallback: boolean;
  sourceIntegrityErrors?: string[];
}

/**
 * Produces a consistent isolated SQLite snapshot of a potentially live WAL database into `dstPath`
 * using SQLite's `VACUUM INTO` (with `PRAGMA busy_timeout = 5000`), NEVER copying `-shm` and NEVER
 * mutating the source database or `-wal` file on disk.
 *
 * Falls back to raw copy of the main database + optional `-wal` (NEVER `-shm`) only when:
 * - `fallbackToRawCopyOnCorrupt` is true and opening/snapshotting hits a genuine corruption error, or
 * - `{ readOnly: true }` cannot recover a leftover WAL in place (`SQLITE_READONLY_RECOVERY`).
 */
export function snapshotLiveSqliteDatabaseSync(
  srcPath: string,
  dstPath: string,
  options: SnapshotLiveSqliteOptions = {},
): SnapshotLiveSqliteResult {
  const absSrc = resolve(srcPath);
  const lst = lstatSync(absSrc);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("SQLite path must be a regular non-symlink file");
  }

  validateSqliteSidecarsSync(absSrc, {
    maxWalBytes: options.maxWalBytes,
    maxShmBytes: options.maxShmBytes,
  });

  let db: DatabaseSync | null = null;
  let sourceIntegrityErrors: string[] | undefined;
  try {
    db = new DatabaseSync(absSrc, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    if (options.checkSourceIntegrity) {
      const intRows = db.prepare("PRAGMA integrity_check;").all() as Array<{
        integrity_check: string;
      }>;
      if (intRows.length !== 1 || intRows[0]?.integrity_check !== "ok") {
        sourceIntegrityErrors = intRows.map((r) => r.integrity_check);
      }
    }
    db.exec(`VACUUM INTO '${dstPath.replaceAll("'", "''")}';`);
    return {
      usedRawFallback: false,
      ...(sourceIntegrityErrors ? { sourceIntegrityErrors } : {}),
    };
  } catch (err) {
    rmSync(dstPath, { force: true });
    const shouldFallback =
      (options.fallbackToRawCopyOnCorrupt === true && isDatabaseCorruptionError(err)) ||
      isReadOnlyRecoveryError(err, absSrc);
    if (!shouldFallback) {
      throw err;
    }
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on damaged handles
    }
  }

  // Raw fallback: copy main DB + optional `-wal` ONLY (NEVER `-shm`).
  copyRegularFileNoFollowSync(absSrc, dstPath);
  copySqliteSidecarsSafelySync(absSrc, dstPath, {
    includeShm: false,
    maxWalBytes: options.maxWalBytes,
    maxShmBytes: options.maxShmBytes,
  });
  return { usedRawFallback: true };
}

export interface LiveSqliteInspection extends IsolatedSqliteInspection {
  usedOnlineSnapshot: boolean;
  usedRawFallback: boolean;
  sourceIntegrityErrors?: string[];
}

export interface PrepareLiveSqliteInspectionOptions
  extends Omit<PrepareIsolatedSqliteOptions, "includeSidecars"> {
  fallbackToRawCopyOnCorrupt?: boolean;
  checkSourceIntegrity?: boolean;
}

/**
 * Prepares an isolated copy of a potentially live WAL SQLite database for strictly non-mutating
 * verification (`b4work doctor`, live backup verification).
 * - Files up to `copyThresholdBytes` (200 MiB) use SQLite `VACUUM INTO` (NEVER copying `-shm`),
 *   falling back to raw DB + `-wal` copy only on genuine corruption or read-only WAL recovery.
 * - Files above `copyThresholdBytes` fall through to zero-block CoW clone (without `-shm`) or
 *   read-only inspection so large databases never exhaust temp disk space.
 */
export function prepareLiveSqliteInspection(
  filePath: string,
  options: PrepareLiveSqliteInspectionOptions = {},
): LiveSqliteInspection {
  const absPath = resolve(filePath);
  const lst = lstatSync(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("SQLite path must be a regular non-symlink file");
  }

  const sizeBytes = lst.size;
  const threshold = options.copyThresholdBytes ?? DEFAULT_SQLITE_COPY_THRESHOLD_BYTES;
  const tempPrefix = options.tempPrefix ?? "b4work-verify-";

  if (sizeBytes <= threshold) {
    const tempDir = mkdtempSync(join(tmpdir(), tempPrefix));
    const cleanup = () => {
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore cleanup race
      }
    };
    try {
      const targetPath = join(tempDir, basename(absPath));
      const snap = snapshotLiveSqliteDatabaseSync(absPath, targetPath, {
        maxWalBytes: options.maxWalBytes,
        maxShmBytes: options.maxShmBytes,
        fallbackToRawCopyOnCorrupt: options.fallbackToRawCopyOnCorrupt,
        checkSourceIntegrity: options.checkSourceIntegrity,
      });
      return {
        targetPath,
        readOnly: false,
        usedCowClone: false,
        usedOnlineSnapshot: !snap.usedRawFallback,
        usedRawFallback: snap.usedRawFallback,
        ...(snap.sourceIntegrityErrors
          ? { sourceIntegrityErrors: snap.sourceIntegrityErrors }
          : {}),
        sizeBytes,
        cleanup,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  const isolated = prepareIsolatedSqliteInspection(absPath, {
    tempPrefix,
    includeSidecars: true,
    copyThresholdBytes: options.copyThresholdBytes,
    allowCowClone: options.allowCowClone,
    maxWalBytes: options.maxWalBytes,
    maxShmBytes: options.maxShmBytes,
  });
  return {
    ...isolated,
    usedOnlineSnapshot: false,
    usedRawFallback: false,
  };
}
