import { accessSync, constants as fsConstants, statfsSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve, sep } from "node:path";
import { isB4WorkError } from "./errors.ts";

export type StorageErrorKind =
  | "disk_full"
  | "database_corrupt"
  | "permission_denied"
  | "read_only_fs"
  | "cant_open"
  | "busy"
  | "io_error";

export type StorageOperation = "write" | "start" | "open" | "backup";

export interface StorageFsProbe {
  /** Available free bytes on the volume holding `path`, or null when unavailable. */
  freeBytes?: (path: string) => number | null;
  /** Owner numeric UID of `path`, or null when unavailable (e.g. missing or Windows). */
  ownerUid?: (path: string) => number | null;
  /** Current process numeric UID, or null on platforms without POSIX UIDs. */
  currentUid?: () => number | null;
  /** Whether `path` can be read and written by the current user, with errno code if not. */
  checkWritable?: (path: string) => { ok: true } | { ok: false; code?: string };
  /** Whether `path` exists on disk. */
  exists?: (path: string) => boolean;
  /** Whether `path` is a directory. */
  isDirectory?: (path: string) => boolean;
}

export interface StorageErrorContext {
  /** Database file path, if known (e.g. `core.dbPath` or CLI `dbPath`). */
  dbPath?: string;
  /** Specific target file or folder path (e.g. `filesDir`, `backupsDir`). */
  targetPath?: string;
  /** Tailors phrasing for startup, direct CLI open, backups, or normal saves. */
  operation?: StorageOperation;
  /** Home directory override for `~` formatting (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Omit host filesystem paths from messages (used for scoped agent callers). */
  redactPaths?: boolean;
  /** Optional injectable filesystem probe for deterministic tests. */
  fsProbe?: StorageFsProbe;
}

export interface ClassifiedStorageError {
  kind: StorageErrorKind;
  code: "DISK_FULL" | "DATABASE_CORRUPT" | "STORAGE_ERROR";
  httpStatus: 500 | 507;
  message: string;
  reason: string;
  corrupt: boolean;
  path?: string;
  ownedByOtherAccount?: boolean;
}

export const DISK_FULL_WRITE_MESSAGE =
  "The disk of this computer is full, so nothing can be saved. Make some room, then try again.";

export const DISK_FULL_START_MESSAGE =
  "The disk of this computer is full, so B4Work could not start. Nothing is lost — make some room, then start B4Work again.";

export const DISK_FULL_OPEN_MESSAGE =
  "The disk of this computer is full, so B4Work could not open its database. Nothing is lost — make some room, then try again.";

/** Less than two 4 KiB SQLite pages free indicates an exhausted filesystem. */
const DISK_FULL_FREE_BYTES_THRESHOLD = 8192;

const TEMP_FILE_SUFFIX_RE = /\.(?:part|partial|tmp)$/i;
const TEMP_FILE_PREFIX_RE = /^\.(?:token-tmp|b4work-tmp|b4work-restore)-/;

function defaultFreeBytes(path: string): number | null {
  if (typeof statfsSync !== "function") return null;
  try {
    const stats = statfsSync(path);
    const avail = Number(stats.bavail);
    const blockSize = Number(stats.bsize);
    if (!Number.isFinite(avail) || !Number.isFinite(blockSize) || blockSize <= 0) return null;
    return avail * blockSize;
  } catch {
    return null;
  }
}

function defaultOwnerUid(path: string): number | null {
  if (typeof process.getuid !== "function") return null;
  try {
    const st = statSync(path);
    return typeof st.uid === "number" ? st.uid : null;
  } catch {
    return null;
  }
}

function defaultCurrentUid(): number | null {
  if (typeof process.geteuid === "function") return process.geteuid();
  if (typeof process.getuid === "function") return process.getuid();
  return null;
}

function defaultCheckWritable(path: string): { ok: true } | { ok: false; code?: string } {
  try {
    accessSync(path, fsConstants.R_OK | fsConstants.W_OK);
    return { ok: true };
  } catch (err) {
    const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
    return { ok: false, code: typeof code === "string" ? code : undefined };
  }
}

function defaultExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveProbe(probe?: StorageFsProbe): Required<StorageFsProbe> {
  return {
    freeBytes: probe?.freeBytes ?? defaultFreeBytes,
    ownerUid: probe?.ownerUid ?? defaultOwnerUid,
    currentUid: probe?.currentUid ?? defaultCurrentUid,
    checkWritable: probe?.checkWritable ?? defaultCheckWritable,
    exists: probe?.exists ?? defaultExists,
    isDirectory: probe?.isDirectory ?? defaultIsDirectory,
  };
}

function isSharedSystemDir(absPath: string): boolean {
  const normalized = resolve(absPath);
  const sysTmp = resolve(tmpdir());
  return (
    normalized === sep ||
    normalized === "/tmp" ||
    normalized === "/private/tmp" ||
    normalized === "/var" ||
    normalized === "/private/var" ||
    normalized === sysTmp ||
    dirname(normalized) === normalized
  );
}

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

function isAbsoluteAnyPlatform(rawPath: string): boolean {
  return rawPath.startsWith("/") || WINDOWS_ABS_RE.test(rawPath) || rawPath.startsWith("\\\\");
}

function toPosixLike(rawPath: string): string {
  const normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized || (rawPath.startsWith("/") || rawPath.startsWith("\\") ? "/" : rawPath);
}

/** Replaces the user's home directory prefix with `~` for concise, readable error messages. */
export function formatDisplayPath(rawPath: string, homeDir?: string): string {
  const rawHome = homeDir ?? homedir();
  const directPath = isAbsoluteAnyPlatform(rawPath) ? rawPath : resolve(rawPath);
  const directHome = isAbsoluteAnyPlatform(rawHome) ? rawHome : resolve(rawHome);
  const pairs: Array<[string, string]> = [
    [directPath, directHome],
    [resolve(rawPath), resolve(rawHome)],
  ];
  for (const [candidatePath, candidateHome] of pairs) {
    const normPath = toPosixLike(candidatePath);
    const normHome = toPosixLike(candidateHome);
    if (!normHome || normHome === "/") continue;
    const fold = WINDOWS_ABS_RE.test(normHome)
      ? (value: string) => value.toLowerCase()
      : (value: string) => value;
    if (fold(normPath) === fold(normHome)) return "~";
    if (fold(normPath).startsWith(`${fold(normHome)}/`)) {
      return `~/${normPath.slice(normHome.length + 1)}`;
    }
  }
  return directPath;
}

function normalizeErrorPath(rawPath: string): string {
  const base = basename(rawPath);
  if (TEMP_FILE_SUFFIX_RE.test(base) || TEMP_FILE_PREFIX_RE.test(base)) {
    return dirname(rawPath);
  }
  return rawPath;
}

function findNearestExistingAncestor(
  rawPath: string,
  probe: Required<StorageFsProbe>,
): string | null {
  let cursor = resolve(rawPath);
  for (let depth = 0; depth < 32; depth += 1) {
    if (probe.exists(cursor)) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function isOwnedByDifferentUser(rawPath: string, probe: Required<StorageFsProbe>): boolean {
  const currentUid = probe.currentUid();
  if (currentUid === null) return false;
  const abs = resolve(rawPath);
  if (probe.exists(abs)) {
    if (isSharedSystemDir(abs)) return false;
    const uid = probe.ownerUid(abs);
    return uid !== null && uid !== currentUid;
  }
  const parent = dirname(abs);
  if (parent !== abs && probe.exists(parent) && !isSharedSystemDir(parent)) {
    const uid = probe.ownerUid(parent);
    return uid !== null && uid !== currentUid;
  }
  return false;
}

/** True when `targetPath` (or its immediate non-system parent if missing) belongs to another OS user. */
export function isPathOwnedByOtherAccount(targetPath: string, fsProbe?: StorageFsProbe): boolean {
  return isOwnedByDifferentUser(targetPath, resolveProbe(fsProbe));
}

function probeFreeSpaceFull(paths: readonly string[], probe: Required<StorageFsProbe>): boolean {
  for (const p of paths) {
    if (!p || p === ":memory:") continue;
    const existing = findNearestExistingAncestor(p, probe);
    if (!existing) continue;
    const free = probe.freeBytes(existing);
    if (free !== null && free < DISK_FULL_FREE_BYTES_THRESHOLD) {
      return true;
    }
  }
  return false;
}

interface ExtractedErrorInfo {
  fsCode: string;
  sqlitePrimary: number | null;
  text: string;
  errPath: string | null;
}

function extractErrorInfo(err: unknown): ExtractedErrorInfo {
  const records: Array<Record<string, unknown>> = [];
  let cursor: unknown = err;
  for (let i = 0; i < 4 && cursor && typeof cursor === "object"; i += 1) {
    const rec = cursor as Record<string, unknown>;
    records.push(rec);
    cursor = rec.cause;
  }

  let fsCode = "";
  let sqlitePrimary: number | null = null;
  let errPath: string | null = null;
  const textParts: string[] = [];

  for (const rec of records) {
    if (!fsCode && typeof rec.code === "string" && rec.code !== "ERR_SQLITE_ERROR") {
      fsCode = rec.code;
    }
    if (sqlitePrimary === null && typeof rec.errcode === "number") {
      sqlitePrimary = rec.errcode & 0xff;
    }
    if (!errPath) {
      const candidate =
        typeof rec.path === "string" && rec.path.trim()
          ? rec.path
          : typeof rec.dest === "string" && rec.dest.trim()
            ? rec.dest
            : null;
      if (candidate) errPath = candidate;
    }
    if (typeof rec.message === "string" && rec.message) textParts.push(rec.message);
    if (typeof rec.errstr === "string" && rec.errstr) textParts.push(rec.errstr);
  }

  if (textParts.length === 0 && typeof err === "string") {
    textParts.push(err);
  }

  return {
    fsCode,
    sqlitePrimary,
    text: textParts.join(" "),
    errPath,
  };
}

export function isDatabaseCorruptionError(err: unknown): boolean {
  if (isB4WorkError(err)) {
    if (err.code === "DATABASE_CORRUPT") return true;
    if (err.details?.corrupt === true) return true;
  }
  if (!err || typeof err !== "object") return false;
  const { sqlitePrimary, fsCode, text } = extractErrorInfo(err);
  if (sqlitePrimary === 11 || sqlitePrimary === 26) return true; // SQLITE_CORRUPT, SQLITE_NOTADB
  if (fsCode === "SQLITE_CORRUPT" || fsCode === "SQLITE_NOTADB") return true;
  return /database disk image is malformed|file is not a database|sqlite_corrupt|sqlite_notadb|quick_check failed|integrity_check failed/i.test(
    text,
  );
}

export function isDiskFullError(err: unknown): boolean {
  if (isB4WorkError(err) && err.code === "DISK_FULL") return true;
  const { fsCode, sqlitePrimary, text } = extractErrorInfo(err);
  return (
    fsCode === "ENOSPC" ||
    fsCode === "EDQUOT" ||
    fsCode === "SQLITE_FULL" ||
    sqlitePrimary === 13 || // SQLITE_FULL
    /database or disk is full|no space left|sqlite_full|enospc|edquot|disk quota/i.test(text)
  );
}

function buildDiskFullResult(operation: StorageOperation): ClassifiedStorageError {
  const message =
    operation === "start"
      ? DISK_FULL_START_MESSAGE
      : operation === "open"
        ? DISK_FULL_OPEN_MESSAGE
        : operation === "backup"
          ? "Could not save the backup: the disk is full."
          : DISK_FULL_WRITE_MESSAGE;
  return {
    kind: "disk_full",
    code: "DISK_FULL",
    httpStatus: 507,
    message,
    reason: "the disk is full",
    corrupt: false,
  };
}

function buildCorruptResult(
  operation: StorageOperation,
  displayDbPath?: string,
  existingMessage?: string,
): ClassifiedStorageError {
  let message: string;
  if (operation === "start" || operation === "open") {
    const location = displayDbPath ? ` (${displayDbPath})` : "";
    message = `Your B4Work database is damaged${location}. Run \`b4work doctor\` to check it, or go back to a backup with \`b4work backup restore <file>\`.`;
  } else if (operation === "backup") {
    message = existingMessage ?? "Could not save a backup because the database is damaged.";
  } else {
    message = existingMessage ?? "Your B4Work database is damaged.";
  }
  return {
    kind: "database_corrupt",
    code: "DATABASE_CORRUPT",
    httpStatus: 500,
    message,
    reason: "the database is damaged",
    corrupt: true,
    ...(displayDbPath ? { path: displayDbPath } : {}),
  };
}

interface InspectedAccess {
  path?: string;
  isDir: boolean;
  readOnlyFs: boolean;
  ownedByOtherAccount: boolean;
  blocked: boolean;
}

function inspectAccessCandidates(
  candidates: readonly string[],
  probe: Required<StorageFsProbe>,
  preferDirFallback: boolean,
): InspectedAccess {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || raw === ":memory:") continue;
    const normalized = resolve(normalizeErrorPath(raw));
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }

  // First check whether any existing path is owned by another account or read-only / non-writable.
  for (const candidate of unique) {
    const exists = probe.exists(candidate);
    const checkTarget = exists ? candidate : dirname(candidate);
    if (!probe.exists(checkTarget)) continue;

    const ownedByOther = isOwnedByDifferentUser(candidate, probe);
    const access = probe.checkWritable(checkTarget);
    const readOnlyFs = !access.ok && access.code === "EROFS";
    if (readOnlyFs || ownedByOther || !access.ok) {
      const isDir = exists ? probe.isDirectory(candidate) : true;
      return {
        path: exists ? candidate : checkTarget,
        isDir,
        readOnlyFs,
        ownedByOtherAccount: ownedByOther,
        blocked: true,
      };
    }
  }

  const first = unique[0];
  if (!first) {
    return {
      isDir: true,
      readOnlyFs: false,
      ownedByOtherAccount: false,
      blocked: false,
    };
  }
  const exists = probe.exists(first);
  return {
    path: first,
    isDir: exists ? probe.isDirectory(first) : preferDirFallback,
    readOnlyFs: false,
    ownedByOtherAccount: isOwnedByDifferentUser(first, probe),
    blocked: false,
  };
}

function buildPermissionResult(options: {
  readOnlyFs: boolean;
  rawPath?: string;
  isDir: boolean;
  ownedByOtherAccount: boolean;
  homeDir?: string;
  redactPaths?: boolean;
}): ClassifiedStorageError {
  const displayPath =
    options.rawPath && !options.redactPaths
      ? formatDisplayPath(options.rawPath, options.homeDir)
      : undefined;
  const noun = options.isDir ? "its folder" : "its file";
  const target = displayPath ? `${noun}: ${displayPath}` : noun;

  if (options.readOnlyFs) {
    const message = displayPath
      ? `B4Work may not write to ${target}. The disk is read-only.`
      : "B4Work may not write to its folder because the disk is read-only.";
    return {
      kind: "read_only_fs",
      code: "STORAGE_ERROR",
      httpStatus: 500,
      message,
      reason: "the disk is read-only",
      corrupt: false,
      ...(displayPath ? { path: displayPath } : {}),
    };
  }

  const suffix = options.ownedByOtherAccount
    ? "It belongs to another account on this computer."
    : "Check its permissions, or whether it belongs to another account on this computer.";
  const message = `B4Work may not write to ${target}. ${suffix}`;
  return {
    kind: "permission_denied",
    code: "STORAGE_ERROR",
    httpStatus: 500,
    message,
    reason: options.ownedByOtherAccount
      ? "it belongs to another account on this computer"
      : "B4Work may not write to its folder",
    corrupt: false,
    ...(displayPath ? { path: displayPath } : {}),
    ...(options.ownedByOtherAccount ? { ownedByOtherAccount: true } : {}),
  };
}

function buildCandidates(
  errPath: string | null,
  context: StorageErrorContext,
): { candidates: string[]; preferDirFallback: boolean } {
  const candidates: string[] = [];
  if (errPath) candidates.push(errPath);
  if (context.targetPath) candidates.push(context.targetPath);
  if (context.dbPath && context.dbPath !== ":memory:") {
    const absDb = resolve(context.dbPath);
    candidates.push(dirname(absDb), absDb, `${absDb}-wal`, `${absDb}-shm`);
  }
  const preferDirFallback =
    Boolean(context.targetPath) || (errPath ? TEMP_FILE_SUFFIX_RE.test(basename(errPath)) : true);
  return { candidates, preferDirFallback };
}

/**
 * Classifies SQLite and OS storage errors (full disk, damaged database, read-only or other-account
 * permissions, unable-to-open, busy, I/O error) into a structured plain-language result.
 * Returns `null` for non-storage errors (such as validation, not found, or unrelated runtime bugs).
 */
export function classifyStorageError(
  err: unknown,
  context: StorageErrorContext = {},
): ClassifiedStorageError | null {
  const operation = context.operation ?? "write";
  const dbPath =
    context.dbPath && context.dbPath !== ":memory:" ? resolve(context.dbPath) : undefined;
  const displayDbPath =
    dbPath && !context.redactPaths ? formatDisplayPath(dbPath, context.homeDir) : undefined;

  if (isB4WorkError(err)) {
    if (err.code === "DATABASE_CORRUPT" || err.details?.corrupt === true) {
      return buildCorruptResult(operation, displayDbPath, err.message);
    }
    if (err.code === "DISK_FULL") {
      return {
        ...buildDiskFullResult(operation),
        ...(operation === "write" || operation === "backup" ? { message: err.message } : {}),
      };
    }
    return null;
  }

  if (isDatabaseCorruptionError(err)) {
    return buildCorruptResult(operation, displayDbPath);
  }

  if (isDiskFullError(err)) {
    return buildDiskFullResult(operation);
  }

  const probe = resolveProbe(context.fsProbe);
  const { fsCode, sqlitePrimary, text, errPath } = extractErrorInfo(err);
  const { candidates, preferDirFallback } = buildCandidates(errPath, context);

  // Explicit read-only filesystem error
  if (fsCode === "EROFS" || /read-only file system|\berofs\b/i.test(text)) {
    const inspected = inspectAccessCandidates(candidates, probe, preferDirFallback);
    return buildPermissionResult({
      readOnlyFs: true,
      rawPath: inspected.path,
      isDir: inspected.isDir,
      ownedByOtherAccount: false,
      homeDir: context.homeDir,
      redactPaths: context.redactPaths,
    });
  }

  // SQLite read-only / permission errors and OS EACCES / EPERM
  if (
    sqlitePrimary === 8 || // SQLITE_READONLY
    sqlitePrimary === 3 || // SQLITE_PERM
    fsCode === "EACCES" ||
    fsCode === "EPERM" ||
    fsCode === "SQLITE_READONLY" ||
    fsCode === "SQLITE_PERM" ||
    /attempt to write a readonly database|sqlite_readonly|sqlite_perm|permission denied|\beacces\b|\beperm\b/i.test(
      text,
    )
  ) {
    const inspected = inspectAccessCandidates(candidates, probe, preferDirFallback);
    return buildPermissionResult({
      readOnlyFs: inspected.readOnlyFs,
      rawPath: inspected.path,
      isDir: inspected.isDir,
      ownedByOtherAccount: inspected.ownedByOtherAccount,
      homeDir: context.homeDir,
      redactPaths: context.redactPaths,
    });
  }

  // SQLITE_CANTOPEN (14): distinguish full disk vs read-only/permissions vs missing/unopenable path
  if (
    sqlitePrimary === 14 ||
    fsCode === "SQLITE_CANTOPEN" ||
    /unable to open database file|sqlite_cantopen/i.test(text)
  ) {
    if (probeFreeSpaceFull(candidates, probe)) {
      return buildDiskFullResult(operation);
    }
    const inspected = inspectAccessCandidates(candidates, probe, preferDirFallback);
    if (inspected.readOnlyFs || inspected.ownedByOtherAccount || inspected.blocked) {
      return buildPermissionResult({
        readOnlyFs: inspected.readOnlyFs,
        rawPath: inspected.path,
        isDir: inspected.isDir,
        ownedByOtherAccount: inspected.ownedByOtherAccount,
        homeDir: context.homeDir,
        redactPaths: context.redactPaths,
      });
    }
    const displayPath =
      inspected.path && !context.redactPaths
        ? formatDisplayPath(inspected.path, context.homeDir)
        : displayDbPath;
    const message =
      operation === "start" || operation === "open"
        ? displayPath
          ? `B4Work could not open its database (${displayPath}). Check that the folder exists and can be accessed.`
          : "B4Work could not open its database file. Check that the folder exists and can be accessed."
        : displayPath
          ? `B4Work could not open ${displayPath}. Check that the folder exists and can be accessed.`
          : "B4Work could not open its database file. Check that the folder exists and can be accessed.";
    return {
      kind: "cant_open",
      code: "STORAGE_ERROR",
      httpStatus: 500,
      message,
      reason: "B4Work could not open its database file",
      corrupt: false,
      ...(displayPath ? { path: displayPath } : {}),
    };
  }

  // SQLITE_IOERR (10) / EIO: check for full disk first, otherwise report disk I/O error
  if (
    sqlitePrimary === 10 ||
    fsCode === "EIO" ||
    fsCode === "SQLITE_IOERR" ||
    /disk i\/o error|sqlite_ioerr/i.test(text)
  ) {
    if (probeFreeSpaceFull(candidates, probe)) {
      return buildDiskFullResult(operation);
    }
    return {
      kind: "io_error",
      code: "STORAGE_ERROR",
      httpStatus: 500,
      message:
        operation === "start"
          ? "There was a disk error while starting B4Work. Check the disk and try again."
          : "There was a disk error while saving. Check the disk and try again.",
      reason: "there was a disk error",
      corrupt: false,
    };
  }

  // SQLITE_BUSY (5) / SQLITE_LOCKED (6)
  if (
    sqlitePrimary === 5 ||
    sqlitePrimary === 6 ||
    fsCode === "SQLITE_BUSY" ||
    fsCode === "SQLITE_LOCKED" ||
    /database is locked|database is busy|sqlite_busy|sqlite_locked/i.test(text)
  ) {
    return {
      kind: "busy",
      code: "STORAGE_ERROR",
      httpStatus: 500,
      message: "The database is busy right now. Try again in a moment.",
      reason: "the database is busy right now",
      corrupt: false,
    };
  }

  return null;
}

/**
 * Fallback startup check used by `b4work start` when the daemon exited without writing a reason to
 * its log (for example, because the disk was too full to append to `b4work.log`).
 */
export function diagnoseStartupStorageProblem(
  dbPath: string,
  options: { homeDir?: string; fsProbe?: StorageFsProbe } = {},
): string | null {
  if (!dbPath || dbPath === ":memory:") return null;
  const probe = resolveProbe(options.fsProbe);
  const absDb = resolve(dbPath);
  const candidates = [dirname(absDb), absDb, `${absDb}-wal`, `${absDb}-shm`];
  if (probeFreeSpaceFull(candidates, probe)) {
    return DISK_FULL_START_MESSAGE;
  }
  const inspected = inspectAccessCandidates(candidates, probe, true);
  if (inspected.readOnlyFs || inspected.ownedByOtherAccount || inspected.blocked) {
    return buildPermissionResult({
      readOnlyFs: inspected.readOnlyFs,
      rawPath: inspected.path,
      isDir: inspected.isDir,
      ownedByOtherAccount: inspected.ownedByOtherAccount,
      homeDir: options.homeDir,
    }).message;
  }
  return null;
}
