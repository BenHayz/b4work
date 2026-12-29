import {
  closeSync,
  copyFileSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/*
 * Zero-external-dependency helpers shared between `@b4work/core`, `offsiteWorker`, and `b4work doctor`:
 * - Safe, non-symlink-following SQLite & sidecar copying with strict size bounds.
 * - Zero-extra-space copy-on-write cloning (`COPYFILE_FICLONE_FORCE`) for databases > 200 MiB,
 *   with clean read-only fallback when the filesystem doesn't support reflinks.
 * - Unified FTS5 verification that never runs `INSERT ... VALUES('integrity-check', 1)` on a
 *   `{ readOnly: true }` handle.
 */

export const DEFAULT_SQLITE_COPY_THRESHOLD_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_WAL_SIDECAR_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_SHM_SIDECAR_BYTES = 32 * 1024 * 1024;
export const SQLITE_SIDECARS = ["-wal", "-shm"] as const;

export const REQUIRED_SCHEMA_TABLES = [
  "spaces",
  "statuses",
  "items",
  "pages",
  "module_configs",
  "event_log",
  "proposals",
] as const;

const COPY_STREAM_CHUNK_BYTES = 1024 * 1024;
const COW_UNSUPPORTED_ERRNOS = new Set(["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL"]);

function isCowUnsupportedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && COW_UNSUPPORTED_ERRNOS.has(code);
}

/**
 * Copies a single regular non-symlink file using `O_NOFOLLOW | O_NONBLOCK` + `fstat` and a
 * strict optional byte bound so symlinks, FIFOs, devices, and oversized files are rejected
 * without TOCTOU races.
 */
export function copyRegularFileNoFollowSync(
  srcPath: string,
  dstPath: string,
  options: { maxBytes?: number; label?: string } = {},
): void {
  const label = options.label ?? basename(srcPath);
  const lst = lstatSync(srcPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing to copy symlink or non-regular file: ${label}`);
  }
  if (options.maxBytes !== undefined && lst.size > options.maxBytes) {
    throw new Error(`File ${label} exceeds maximum allowed size (${options.maxBytes} bytes)`);
  }

  const readFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const writeFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  let srcFd: number | null = null;
  let dstFd: number | null = null;
  let createdDst = false;
  try {
    srcFd = openSync(srcPath, readFlags);
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error(`Refusing to copy non-regular file: ${label}`);
    }
    if (options.maxBytes !== undefined && st.size > options.maxBytes) {
      throw new Error(`File ${label} exceeds maximum allowed size (${options.maxBytes} bytes)`);
    }

    dstFd = openSync(dstPath, writeFlags, 0o600);
    createdDst = true;

    const buf = Buffer.allocUnsafe(
      Math.min(COPY_STREAM_CHUNK_BYTES, Math.max(4096, st.size || 4096)),
    );
    let totalWritten = 0;
    while (true) {
      const bytesRead = readSync(srcFd, buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      totalWritten += bytesRead;
      if (options.maxBytes !== undefined && totalWritten > options.maxBytes) {
        throw new Error(`File ${label} exceeds maximum allowed size (${options.maxBytes} bytes)`);
      }
      let offset = 0;
      while (offset < bytesRead) {
        offset += writeSync(dstFd, buf, offset, bytesRead - offset);
      }
    }
  } catch (err) {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
      dstFd = null;
    }
    if (createdDst) {
      try {
        rmSync(dstPath, { force: true });
      } catch {
        // ignore
      }
    }
    throw err;
  } finally {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
    }
    if (srcFd !== null) {
      try {
        closeSync(srcFd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Attempts a zero-extra-space copy-on-write clone (`COPYFILE_FICLONE_FORCE`) of a regular
 * non-symlink file. Returns `false` when the filesystem does not support reflinks (e.g.
 * `ENOTSUP`, `EOPNOTSUPP`, `EXDEV`, `ENOSYS`, `EINVAL`), and throws on security/size failures.
 */
export function tryCowCloneRegularFileSync(
  srcPath: string,
  dstPath: string,
  options: { maxBytes?: number; label?: string } = {},
): boolean {
  const label = options.label ?? basename(srcPath);
  const lst = lstatSync(srcPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing to clone symlink or non-regular file: ${label}`);
  }
  if (options.maxBytes !== undefined && lst.size > options.maxBytes) {
    throw new Error(`File ${label} exceeds maximum allowed size (${options.maxBytes} bytes)`);
  }

  // Verify the path opens cleanly with O_NOFOLLOW | O_NONBLOCK and matches a regular file before cloning.
  const readFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(srcPath, readFlags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to clone non-regular file: ${label}`);
    }
    if (options.maxBytes !== undefined && st.size > options.maxBytes) {
      throw new Error(`File ${label} exceeds maximum allowed size (${options.maxBytes} bytes)`);
    }
  } finally {
    closeSync(fd);
  }

  try {
    copyFileSync(srcPath, dstPath, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (err) {
    try {
      rmSync(dstPath, { force: true });
    } catch {
      // ignore
    }
    if (isCowUnsupportedError(err)) {
      return false;
    }
    throw err;
  }
}

export interface CopySqliteSidecarsOptions {
  cowOnly?: boolean;
  maxWalBytes?: number;
  maxShmBytes?: number;
  /** When true, silently skip symlink/non-regular/oversized sidecars instead of throwing. */
  skipUnsafe?: boolean;
  /**
   * Whether to copy `-shm` in addition to `-wal`. Defaults to `false` because copying an active
   * `-shm` shared-memory WAL index from a live database is unsafe; SQLite regenerates it cleanly
   * from `-wal` when opening the isolated copy.
   */
  includeShm?: boolean;
}

/**
 * Safely copies optional `-wal` (and optionally `-shm`) SQLite sidecars for a live database,
 * enforcing `!isSymbolicLink() && isFile()`, `O_NOFOLLOW`, and strict per-sidecar size bounds.
 */
export function copySqliteSidecarsSafelySync(
  srcDbPath: string,
  dstDbPath: string,
  options: CopySqliteSidecarsOptions = {},
): { ok: boolean; cowUnsupported?: boolean } {
  const maxWalBytes = options.maxWalBytes ?? DEFAULT_MAX_WAL_SIDECAR_BYTES;
  const maxShmBytes = options.maxShmBytes ?? DEFAULT_MAX_SHM_SIDECAR_BYTES;
  const suffixes = options.includeShm ? SQLITE_SIDECARS : (["-wal"] as const);

  for (const suffix of suffixes) {
    const srcSidecar = `${srcDbPath}${suffix}`;
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(srcSidecar);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (options.skipUnsafe) continue;
      throw err;
    }

    const maxBytes = suffix === "-wal" ? maxWalBytes : maxShmBytes;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      if (options.skipUnsafe) continue;
      throw new Error(
        `Refusing to copy symlink or non-regular SQLite sidecar: ${basename(srcSidecar)}`,
      );
    }
    if (lst.size > maxBytes) {
      if (options.skipUnsafe) continue;
      throw new Error(
        `SQLite sidecar ${basename(srcSidecar)} exceeds maximum allowed size (${maxBytes} bytes)`,
      );
    }

    const dstSidecar = `${dstDbPath}${suffix}`;
    try {
      if (options.cowOnly) {
        const cloned = tryCowCloneRegularFileSync(srcSidecar, dstSidecar, {
          maxBytes,
          label: basename(srcSidecar),
        });
        if (!cloned) {
          return { ok: false, cowUnsupported: true };
        }
      } else {
        copyRegularFileNoFollowSync(srcSidecar, dstSidecar, {
          maxBytes,
          label: basename(srcSidecar),
        });
      }
    } catch (err) {
      if (options.skipUnsafe) continue;
      throw err;
    }
  }

  return { ok: true };
}

export function validateSqliteSidecarsSync(
  srcDbPath: string,
  options: { maxWalBytes?: number; maxShmBytes?: number } = {},
): void {
  const maxWalBytes = options.maxWalBytes ?? DEFAULT_MAX_WAL_SIDECAR_BYTES;
  const maxShmBytes = options.maxShmBytes ?? DEFAULT_MAX_SHM_SIDECAR_BYTES;
  for (const suffix of SQLITE_SIDECARS) {
    const srcSidecar = `${srcDbPath}${suffix}`;
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(srcSidecar);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const maxBytes = suffix === "-wal" ? maxWalBytes : maxShmBytes;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(
        `Refusing to open database with symlink or non-regular SQLite sidecar: ${basename(srcSidecar)}`,
      );
    }
    if (lst.size > maxBytes) {
      throw new Error(
        `SQLite sidecar ${basename(srcSidecar)} exceeds maximum allowed size (${maxBytes} bytes)`,
      );
    }
  }
}

export interface PrepareIsolatedSqliteOptions {
  tempPrefix?: string;
  /** True only when inspecting a live WAL database (such as `b4work doctor`); false for standalone backups. */
  includeSidecars?: boolean;
  /** Files up to this size are copied into a temp dir; larger files try CoW clone before read-only fallback. */
  copyThresholdBytes?: number;
  /** Set to false in unit tests to deterministically exercise the read-only fallback path on CoW filesystems. */
  allowCowClone?: boolean;
  maxWalBytes?: number;
  maxShmBytes?: number;
}

export interface IsolatedSqliteInspection {
  targetPath: string;
  readOnly: boolean;
  usedCowClone: boolean;
  sizeBytes: number;
  cleanup: () => void;
}

/**
 * Prepares an isolated copy (or zero-block CoW clone for large files > 200 MiB) of a SQLite
 * database for strictly non-mutating verification. Falls back cleanly to `{ readOnly: true }`
 * only when the file exceeds `copyThresholdBytes` and CoW cloning is unsupported.
 */
export function prepareIsolatedSqliteInspection(
  filePath: string,
  options: PrepareIsolatedSqliteOptions = {},
): IsolatedSqliteInspection {
  const absPath = resolve(filePath);
  const lst = lstatSync(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("SQLite path must be a regular non-symlink file");
  }

  const sizeBytes = lst.size;
  const threshold = options.copyThresholdBytes ?? DEFAULT_SQLITE_COPY_THRESHOLD_BYTES;
  const includeSidecars = options.includeSidecars ?? false;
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
      copyRegularFileNoFollowSync(absPath, targetPath);
      if (includeSidecars) {
        validateSqliteSidecarsSync(absPath, {
          maxWalBytes: options.maxWalBytes,
          maxShmBytes: options.maxShmBytes,
        });
        copySqliteSidecarsSafelySync(absPath, targetPath, {
          includeShm: false,
          maxWalBytes: options.maxWalBytes,
          maxShmBytes: options.maxShmBytes,
        });
      }
      return { targetPath, readOnly: false, usedCowClone: false, sizeBytes, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  // Large file (> 200 MiB): first try a zero-extra-space copy-on-write clone into a temp dir.
  if (options.allowCowClone !== false) {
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
      const clonedMain = tryCowCloneRegularFileSync(absPath, targetPath);
      if (clonedMain) {
        if (!includeSidecars) {
          return { targetPath, readOnly: false, usedCowClone: true, sizeBytes, cleanup };
        }
        validateSqliteSidecarsSync(absPath, {
          maxWalBytes: options.maxWalBytes,
          maxShmBytes: options.maxShmBytes,
        });
        const sidecarRes = copySqliteSidecarsSafelySync(absPath, targetPath, {
          cowOnly: true,
          includeShm: false,
          maxWalBytes: options.maxWalBytes,
          maxShmBytes: options.maxShmBytes,
        });
        if (sidecarRes.ok) {
          return { targetPath, readOnly: false, usedCowClone: true, sizeBytes, cleanup };
        }
      }
      // CoW clone unsupported on this filesystem / mount — clean up temp dir and fall back to read-only.
      cleanup();
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  if (includeSidecars) {
    validateSqliteSidecarsSync(absPath, {
      maxWalBytes: options.maxWalBytes,
      maxShmBytes: options.maxShmBytes,
    });
  }

  return {
    targetPath: absPath,
    readOnly: true,
    usedCowClone: false,
    sizeBytes,
    cleanup: () => {},
  };
}

export type Fts5TableName = "items_fts" | "pages_fts" | "item_comments_fts";

export interface Fts5TableCheckResult {
  table: Fts5TableName;
  ok: boolean;
  missing?: boolean;
  deepCheckSkipped?: boolean;
  error?: string;
}

export interface Fts5VerificationResult {
  ok: boolean;
  deepCheckSkipped: boolean;
  results: Fts5TableCheckResult[];
  errors: string[];
}

const FTS5_CONTENT_TABLES: Record<Fts5TableName, string> = {
  items_fts: "items",
  pages_fts: "pages",
  item_comments_fts: "item_comments",
};

const FTS5_SHADOW_SUFFIXES = ["_data", "_idx", "_docsize", "_config"] as const;

/**
 * Unified SSOT FTS5 verification shared across `verifySqliteBackup`, `offsiteWorker`, and
 * `b4work doctor`.
 * - On writable handles (temp copy or CoW clone), runs full FTS5 `integrity-check` (`rank = 1`)
 *   against the backing content tables.
 * - On `{ readOnly: true }` handles, NEVER executes `INSERT ... VALUES('integrity-check', 1)`
 *   (which SQLite rejects with `SQLITE_READONLY`); instead validates `PRAGMA quick_check`,
 *   shadow-table presence, virtual-table readability, and indexed docsize row counts, reporting
 *   `deepCheckSkipped: true`.
 */
export function verifyFts5Tables(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
  options: { readOnly: boolean },
): Fts5VerificationResult {
  const results: Fts5TableCheckResult[] = [];
  const errors: string[] = [];

  const hasCore7 =
    tables.has("schema_migrations") &&
    Boolean(
      db.prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 7").get(),
    );

  const targets: Fts5TableName[] = ["items_fts", "pages_fts"];
  if (tables.has("item_comments_fts") || hasCore7) {
    targets.push("item_comments_fts");
  }

  if (options.readOnly) {
    let quickCheckError: string | null = null;
    try {
      const qcRows = db.prepare("PRAGMA quick_check;").all() as Array<{ quick_check: string }>;
      if (qcRows.length !== 1 || qcRows[0]?.quick_check !== "ok") {
        quickCheckError = `PRAGMA quick_check failed: ${qcRows.map((r) => r.quick_check).join("; ")}`;
      }
    } catch (err) {
      quickCheckError = `PRAGMA quick_check failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (quickCheckError) {
      errors.push(quickCheckError);
    }

    for (const ftsTable of targets) {
      if (!tables.has(ftsTable)) {
        const error = `Missing FTS5 table: ${ftsTable}`;
        results.push({ table: ftsTable, ok: false, missing: true, error });
        errors.push(error);
        continue;
      }

      const missingShadow = FTS5_SHADOW_SUFFIXES.find(
        (suffix) => !tables.has(`${ftsTable}${suffix}`),
      );
      if (missingShadow) {
        const error = `Missing FTS5 shadow table: ${ftsTable}${missingShadow}`;
        results.push({ table: ftsTable, ok: false, error });
        errors.push(error);
        continue;
      }

      try {
        // Read-only queries against both the FTS5 virtual table and its shadow tables.
        db.prepare(`SELECT COUNT(*) AS cnt FROM ${ftsTable};`).get();
        db.prepare(`SELECT COUNT(*) AS cnt FROM ${ftsTable}_data;`).get();
        const docRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${ftsTable}_docsize;`).get() as {
          cnt: number;
        };
        const contentTable = FTS5_CONTENT_TABLES[ftsTable];
        if (tables.has(contentTable)) {
          const contentRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${contentTable};`).get() as {
            cnt: number;
          };
          if (docRow.cnt !== contentRow.cnt) {
            const error = `FTS5 ${ftsTable} row count mismatch (${docRow.cnt} indexed vs ${contentRow.cnt} rows)`;
            results.push({ table: ftsTable, ok: false, deepCheckSkipped: true, error });
            errors.push(error);
            continue;
          }
        }
        if (quickCheckError) {
          results.push({
            table: ftsTable,
            ok: false,
            deepCheckSkipped: true,
            error: quickCheckError,
          });
        } else {
          results.push({ table: ftsTable, ok: true, deepCheckSkipped: true });
        }
      } catch (err) {
        const error = `FTS5 ${ftsTable} read-only check failed: ${err instanceof Error ? err.message : String(err)}`;
        results.push({ table: ftsTable, ok: false, deepCheckSkipped: true, error });
        errors.push(error);
      }
    }

    return {
      ok: errors.length === 0 && results.every((r) => r.ok),
      deepCheckSkipped: true,
      results,
      errors,
    };
  }

  for (const ftsTable of targets) {
    if (!tables.has(ftsTable)) {
      const error = `Missing FTS5 table: ${ftsTable}`;
      results.push({ table: ftsTable, ok: false, missing: true, error });
      errors.push(error);
      continue;
    }
    try {
      db.exec(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('integrity-check', 1);`);
      results.push({ table: ftsTable, ok: true });
    } catch (err) {
      const error = `FTS5 ${ftsTable} integrity failed: ${err instanceof Error ? err.message : String(err)}`;
      results.push({ table: ftsTable, ok: false, error });
      errors.push(error);
    }
  }

  return {
    ok: errors.length === 0 && results.every((r) => r.ok),
    deepCheckSkipped: false,
    results,
    errors,
  };
}
