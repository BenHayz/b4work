import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  agentRefName,
  type BackupAwareness,
  type BackupInfo,
  type BackupInvalidReason,
  type BackupOffsiteConfig,
  type BackupOffsiteStatus,
  type BackupOffsiteSyncResult,
  type BackupSource,
  type BackupVerifyResult,
  type DeleteOlderBackupsInput,
  type DeleteOlderBackupsResult,
  type DetectedBackupDestination,
  type FocusSession,
  type ItemComment,
  type Label,
  type Proposal,
  readItemLinks,
  readSpaceAgentInstructions,
  type ScheduledRoutine,
  type SmartView,
  type StandingOrder,
  type UserPageTemplate,
} from "@b4work/contracts";
import { describeHowOften } from "@b4work/contracts/habits";
import type { B4WorkCore } from "./b4work.ts";
import { EMAIL_SETTINGS_KEY } from "./email.ts";
import { B4WorkError, isB4WorkError } from "./errors.ts";
import { copyNewFiles, getStoredFilesTotals, listFiles, listFilesAsync } from "./files.ts";
import {
  assertInsideRoot,
  DIR_READ_WRITE_MODE,
  describeFolderFsError,
  ensureCloudMountRootExists,
  isExistingDirectory,
  isReadableWritableDirectory,
  resolveSafeBackupBrowseDir,
  resolveSafeBackupCopyDir,
  translateFolderFsError,
  validateWritableUserFolderDir,
} from "./mirrorPaths.ts";
import { MORNING_REMINDER_LAST_SENT_KEY } from "./reminders.ts";
import {
  formatDisplayPath,
  isDatabaseCorruptionError,
  isPathOwnedByOtherAccount,
} from "./storageErrors.ts";
import { T3_MEMORY_KEY, T3_SETTINGS_KEY } from "./t3Settings.ts";
import { UPDATE_CACHE_KEY, UPDATE_SETTINGS_KEY } from "./updateSettings.ts";

const BACKUP_FILE_RE =
  /^b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.sqlite$/;
const PARTIAL_BACKUP_FILE_RE =
  /^b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.sqlite\.partial$/;
const PRE_RESTORE_PREFIX = "b4work-pre-restore-";
const DAMAGED_PRE_RESTORE_PREFIX = "b4work-pre-restore-corrupt-";
const BEFORE_UPGRADE_PREFIX = "b4work-before-upgrade-";
const DEFAULT_MAX_PER_DAY_BACKUPS = 3;
const DEFAULT_PRE_RESTORE_BACKUP_DAYS = 14;
const STALE_PARTIAL_AGE_MS = 60 * 60 * 1000;
export const LOCAL_BACKUP_FAILURE_ALERT_MS = 24 * 60 * 60 * 1000;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");
/** Where this computer's browser sign-in switch lives in `app_state`. Exports leave it out. */
export const REQUIRE_BROWSER_TOKEN_KEY = "require_browser_token";
/**
 * Stored settings about this computer, not about the work: folders on its disk, the mailbox whose
 * password is in a file beside the database, the app that agents run in, and whether new browsers
 * here ask for the key. Exports leave them out, and restoring a backup keeps the ones in use.
 */
export const COMPUTER_SETTING_KEYS = [
  "backup_offsite_config",
  "vault_mirror_dir",
  EMAIL_SETTINGS_KEY,
  T3_SETTINGS_KEY,
  T3_MEMORY_KEY,
  REQUIRE_BROWSER_TOKEN_KEY,
  UPDATE_SETTINGS_KEY,
  UPDATE_CACHE_KEY,
] as const;
const REQUIRED_SCHEMA_TABLES = [
  "spaces",
  "statuses",
  "items",
  "pages",
  "module_configs",
  "event_log",
  "proposals",
] as const;

const DEFAULT_COMPUTER_NAME = "This computer";
const MAX_COMPUTER_NAME_LEN = 64;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/u;
const UNSAFE_COMPUTER_NAME_CHARS_RE = /[/\\:*?"<>|\p{Cc}\p{Cf}]/u;

/** True when an existing subfolder inside a backup copies directory is safe to scan (1 level deep). */
export function isSafeComputerSubdirName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > 128) return false;
  if (name.startsWith(".")) return false;
  if (name.includes("/") || name.includes("\\") || CONTROL_CHARS_RE.test(name)) return false;
  if (name.toLowerCase() === "files") return false;
  return true;
}

/** Suggested folder name for this computer based on its OS hostname (strips trailing `.local`). */
export function defaultComputerName(rawHostname?: string): string {
  const raw = (rawHostname ?? hostname()).trim().replace(/\.local$/i, "");
  let cleaned = raw
    .replace(/[/\\:*?"<>|\p{Cc}\p{Cf}]+/gu, "-")
    .replace(/\s+/g, " ")
    .replace(/\.{2,}/g, ".")
    .replace(/^[\s.-]+|[\s.-]+$/g, "");
  if (cleaned.length > MAX_COMPUTER_NAME_LEN) {
    cleaned = cleaned.slice(0, MAX_COMPUTER_NAME_LEN).replace(/[\s.-]+$/g, "");
  }
  if (
    !cleaned ||
    cleaned.toLowerCase() === "localhost" ||
    cleaned.toLowerCase() === "files" ||
    WINDOWS_RESERVED_NAME_RE.test(cleaned)
  ) {
    return DEFAULT_COMPUTER_NAME;
  }
  return cleaned;
}

/** Validates and normalizes a user-chosen computer folder name for single-directory safety. */
export function validateComputerName(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) {
    throw new B4WorkError("VALIDATION", "Enter a name for this computer.");
  }
  if (cleaned.length > MAX_COMPUTER_NAME_LEN) {
    throw new B4WorkError(
      "VALIDATION",
      `Computer name can be at most ${MAX_COMPUTER_NAME_LEN} characters.`,
    );
  }
  if (UNSAFE_COMPUTER_NAME_CHARS_RE.test(cleaned)) {
    throw new B4WorkError(
      "VALIDATION",
      "Computer name can't contain slashes or special file characters.",
    );
  }
  if (cleaned.startsWith(".") || cleaned.endsWith(".") || cleaned.includes("..")) {
    throw new B4WorkError(
      "VALIDATION",
      "Computer name can't start or end with a dot, or contain '..'.",
    );
  }
  if (cleaned.toLowerCase() === "files" || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    throw new B4WorkError("VALIDATION", "Choose a different computer name; that name is reserved.");
  }
  return cleaned;
}

function locationKeyForBackup(
  source: BackupSource,
  filename: string,
  computerName?: string | null,
): string {
  if (source === "local") return `local:${filename}`;
  return computerName ? `${source}:${computerName}/${filename}` : `${source}:${filename}`;
}

export function isValidBackupFilename(filename: string): boolean {
  return BACKUP_FILE_RE.test(filename);
}

export function isPreRestoreBackupFilename(filename: string): boolean {
  return filename.startsWith(PRE_RESTORE_PREFIX);
}

export function isBeforeUpgradeBackupFilename(filename: string): boolean {
  return filename.startsWith(BEFORE_UPGRADE_PREFIX);
}

export function isDamagedBackupFilename(filename: string): boolean {
  return filename.startsWith(DAMAGED_PRE_RESTORE_PREFIX);
}

export function isValidRegularBackup(backup: BackupInfo): boolean {
  return (
    !isPreRestoreBackupFilename(backup.filename) &&
    !isBeforeUpgradeBackupFilename(backup.filename) &&
    !backup.invalidReason
  );
}

function isEligibleOffsiteBackup(backup: BackupInfo): boolean {
  return !isDamagedBackupFilename(backup.filename) && !backup.invalidReason;
}

export function getBackupsDir(dbPath: string): string | null {
  if (dbPath === ":memory:") return null;
  return join(dirname(resolve(dbPath)), "backups");
}

function backupDayKey(filename: string): string | null {
  const m = /(\d{4}-\d{2}-\d{2})-\d{6}(?:-\d+)?\.sqlite$/.exec(filename);
  return m?.[1] ?? null;
}

function formatBackupStamp(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}-${hh}${min}${ss}`;
}

/** When a backup was made, from its name: copying or syncing a file changes its own date. */
function backupTime(filename: string): Date | null {
  const m = /(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.sqlite$/.exec(filename);
  if (!m) return null;
  const time = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`); // Without a zone, so local time
  return Number.isNaN(time.getTime()) ? null : time;
}

/** Path in `dir` for a backup made now. Two can be made in the same second. */
export function newBackupPath(dir: string, prefix = "b4work-", now = new Date()): string {
  const base = join(dir, `${prefix}${formatBackupStamp(now)}`);
  let path = `${base}.sqlite`;
  for (let suffix = 1; existsSync(path) || existsSync(`${path}.partial`); suffix += 1) {
    path = `${base}-${suffix}.sqlite`;
  }
  return path;
}

function unlinkBackupWithSidecars(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore cleanup race
  }
  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    try {
      rmSync(`${filePath}${suffix}`, { force: true });
    } catch {
      // Ignore cleanup race
    }
  }
}

function cleanupStalePartialBackups(dir: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!PARTIAL_BACKUP_FILE_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      if (nowMs - lst.mtimeMs >= STALE_PARTIAL_AGE_MS) {
        unlinkBackupWithSidecars(full);
      }
    } catch {
      // Ignore cleanup race
    }
  }
}

export function listPartialBackupFiles(dbPath: string, explicitDir?: string): string[] {
  const dir = explicitDir ?? getBackupsDir(dbPath);
  if (!dir || !existsSync(dir)) return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const partials: string[] = [];
  for (const name of names) {
    if (!PARTIAL_BACKUP_FILE_RE.test(name)) continue;
    try {
      const lst = lstatSync(join(dir, name));
      if (!lst.isSymbolicLink() && lst.isFile()) partials.push(name);
    } catch {
      // Skip vanished entries
    }
  }
  return partials.sort().reverse();
}

export interface BackupStatusRecord {
  lastError: string | null;
  /** Plain-language short reason, e.g. "the disk is full". */
  lastReason: string | null;
  lastErrorAt: string | null;
  firstErrorAt: string | null;
  corrupt: boolean;
}

interface StoredBackupStatusEntry {
  record: BackupStatusRecord;
  /** False when writing backup-status.json failed (for example, disk full). */
  persisted: boolean;
}

const inMemoryBackupStatus = new Map<string, StoredBackupStatusEntry>();

function backupStatusPath(dbPath: string): string | null {
  if (dbPath === ":memory:") return null;
  return join(dirname(resolve(dbPath)), "backup-status.json");
}

function parseBackupStatusRecord(raw: unknown): BackupStatusRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const lastError = typeof obj.lastError === "string" ? obj.lastError : null;
  const lastReason = typeof obj.lastReason === "string" ? obj.lastReason : null;
  const lastErrorAt = typeof obj.lastErrorAt === "string" ? obj.lastErrorAt : null;
  const firstErrorAt = typeof obj.firstErrorAt === "string" ? obj.firstErrorAt : null;
  const corrupt = obj.corrupt === true;
  if (!lastError && !corrupt) return null;
  return { lastError, lastReason, lastErrorAt, firstErrorAt, corrupt };
}

export function readBackupStatus(dbPath: string): BackupStatusRecord | null {
  const statusFile = backupStatusPath(dbPath);
  if (!statusFile) return null;
  const key = resolve(dbPath);

  let diskRecord: BackupStatusRecord | null = null;
  let diskExists = false;
  if (existsSync(statusFile)) {
    diskExists = true;
    try {
      diskRecord = parseBackupStatusRecord(JSON.parse(readFileSync(statusFile, "utf8")));
    } catch {
      diskRecord = null;
    }
  }

  const mem = inMemoryBackupStatus.get(key);
  if (!mem) return diskRecord;

  if (!diskExists) {
    if (mem.persisted) {
      // Another process cleared backup-status.json (for example, `b4work backup` succeeded).
      inMemoryBackupStatus.delete(key);
      return null;
    }
    return mem.record;
  }

  if (!diskRecord) return mem.record;
  const memMs = mem.record.lastErrorAt ? Date.parse(mem.record.lastErrorAt) : Number.NaN;
  const diskMs = diskRecord.lastErrorAt ? Date.parse(diskRecord.lastErrorAt) : Number.NaN;
  if (!Number.isNaN(memMs) && (Number.isNaN(diskMs) || memMs > diskMs)) {
    return mem.record;
  }
  return diskRecord;
}

export function recordBackupFailure(
  dbPath: string,
  info: { reason: string; message: string; corrupt: boolean; at: string },
): void {
  const statusFile = backupStatusPath(dbPath);
  if (!statusFile) return;
  const key = resolve(dbPath);
  const existing = readBackupStatus(dbPath);
  const next: BackupStatusRecord = {
    lastError: info.message,
    lastReason: info.reason,
    lastErrorAt: info.at,
    firstErrorAt: existing?.firstErrorAt ?? info.at,
    corrupt: info.corrupt || Boolean(existing?.corrupt),
  };

  let persisted = false;
  try {
    mkdirSync(dirname(statusFile), { recursive: true });
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    const tmp = `${statusFile}.tmp`;
    try {
      writeFileSync(tmp, payload, { mode: 0o600 });
      renameSync(tmp, statusFile);
      persisted = true;
    } catch {
      rmSync(tmp, { force: true });
      writeFileSync(statusFile, payload, { mode: 0o600 });
      persisted = true;
    }
  } catch {
    // Disk may be full or read-only; keep the failure in memory so Today still warns the user.
  }

  inMemoryBackupStatus.set(key, { record: next, persisted });
}

export function clearBackupFailure(dbPath: string): void {
  const statusFile = backupStatusPath(dbPath);
  if (!statusFile) return;
  inMemoryBackupStatus.delete(resolve(dbPath));
  try {
    rmSync(statusFile, { force: true });
  } catch {
    // Ignore cleanup race
  }
}

export { isDatabaseCorruptionError };

/**
 * Checks whether an existing file-backed database looks damaged based on its header or recorded
 * corruption status without opening or modifying the file.
 */
export function isDatabaseFileHeaderInvalid(dbPath: string): boolean {
  if (!dbPath || dbPath === ":memory:") return false;
  try {
    const lst = lstatSync(dbPath);
    if (!lst.isFile() || lst.size === 0) return false;
    return !hasSqliteMagicHeader(dbPath);
  } catch {
    return false;
  }
}

export function classifyBackupError(
  err: unknown,
  options?: { targetDir?: string; homeDir?: string },
): {
  reason: string;
  message: string;
  corrupt: boolean;
  code: "DATABASE_CORRUPT" | "STORAGE_ERROR" | "VALIDATION";
} {
  if (isB4WorkError(err)) {
    if (err.code === "DATABASE_CORRUPT" || isDatabaseCorruptionError(err)) {
      return {
        reason: "the database is damaged",
        message: err.message,
        corrupt: true,
        code: "DATABASE_CORRUPT",
      };
    }
    if (err.code === "VALIDATION") {
      return {
        reason: err.message,
        message: err.message,
        corrupt: false,
        code: "VALIDATION",
      };
    }
  }

  if (isDatabaseCorruptionError(err)) {
    return {
      reason: "the database is damaged",
      message: "Could not save a backup because the database is damaged.",
      corrupt: true,
      code: "DATABASE_CORRUPT",
    };
  }

  const rec =
    err && typeof err === "object"
      ? (err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown })
      : {};
  const fsCode = typeof rec.code === "string" ? rec.code : "";
  const sqlitePrimary = typeof rec.errcode === "number" ? rec.errcode & 0xff : null;
  const text = [
    typeof rec.message === "string"
      ? rec.message
      : err instanceof Error
        ? err.message
        : String(err),
    typeof rec.errstr === "string" ? rec.errstr : "",
  ].join(" ");

  if (
    fsCode === "ENOSPC" ||
    fsCode === "EDQUOT" ||
    sqlitePrimary === 13 || // SQLITE_FULL
    /database or disk is full|no space left|enospc|edquot|disk quota/i.test(text)
  ) {
    return {
      reason: "the disk is full",
      message: "Could not save the backup: the disk is full.",
      corrupt: false,
      code: "STORAGE_ERROR",
    };
  }

  if (
    fsCode === "EACCES" ||
    fsCode === "EPERM" ||
    fsCode === "EROFS" ||
    sqlitePrimary === 8 || // SQLITE_READONLY
    sqlitePrimary === 3 || // SQLITE_PERM
    /permission denied|read-only|readonly|attempt to write a readonly|eacces|eperm|erofs/i.test(
      text,
    )
  ) {
    const dirLabel = options?.targetDir
      ? formatDisplayPath(options.targetDir, options.homeDir)
      : null;
    const isReadOnlyFs = fsCode === "EROFS" || /read-only file system|\berofs\b/i.test(text);
    const ownedByOther =
      !isReadOnlyFs && options?.targetDir ? isPathOwnedByOtherAccount(options.targetDir) : false;
    const message = dirLabel
      ? isReadOnlyFs
        ? `Could not save the backup: B4Work can't write to the backups folder (${dirLabel}). The disk is read-only.`
        : ownedByOther
          ? `Could not save the backup: B4Work can't write to the backups folder (${dirLabel}). It belongs to another account on this computer.`
          : `Could not save the backup: B4Work can't write to the backups folder (${dirLabel}). Check its permissions, or whether it belongs to another account on this computer.`
      : "Could not save the backup: B4Work can't write to the backups folder. Check its permissions.";
    return {
      reason: "B4Work can't write to the backups folder",
      message,
      corrupt: false,
      code: "STORAGE_ERROR",
    };
  }

  if (
    fsCode === "ENOENT" ||
    fsCode === "ENOTDIR" ||
    sqlitePrimary === 14 || // SQLITE_CANTOPEN
    /unable to open database file/i.test(text)
  ) {
    return {
      reason: "B4Work can't write to the backups folder",
      message: "Could not save the backup: B4Work can't write to the backups folder.",
      corrupt: false,
      code: "STORAGE_ERROR",
    };
  }

  if (
    sqlitePrimary === 5 || // SQLITE_BUSY
    sqlitePrimary === 6 || // SQLITE_LOCKED
    /database is locked|database is busy/i.test(text)
  ) {
    return {
      reason: "the database is busy right now",
      message:
        "Could not save the backup because the database is busy right now. Try again in a moment.",
      corrupt: false,
      code: "STORAGE_ERROR",
    };
  }

  if (
    fsCode === "EIO" ||
    sqlitePrimary === 10 || // SQLITE_IOERR
    /disk i\/o error/i.test(text)
  ) {
    return {
      reason: "there was a disk error while writing the backup",
      message: "Could not save the backup: there was a disk error while writing the file.",
      corrupt: false,
      code: "STORAGE_ERROR",
    };
  }

  if (/backup file (?:is|was) (?:empty|incomplete)|missing a valid sqlite/i.test(text)) {
    return {
      reason: "the backup file was incomplete",
      message: "Could not save the backup: the backup file was incomplete.",
      corrupt: false,
      code: "STORAGE_ERROR",
    };
  }

  return {
    reason: "something went wrong while saving the backup",
    message: "Could not save the backup.",
    corrupt: false,
    code: "STORAGE_ERROR",
  };
}

/**
 * Verifies a freshly written `.partial` backup file before renaming it into place:
 * regular non-empty file, valid SQLite 3 header, and passing `PRAGMA quick_check`.
 */
export function verifyPartialBackupFile(partialPath: string): void {
  if (!existsSync(partialPath)) {
    throw new Error("Backup file was empty");
  }
  const lst = lstatSync(partialPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error("Backup file was incomplete");
  }
  if (lst.size === 0) {
    throw new Error("Backup file was empty");
  }
  if (lst.size < 100 || !hasSqliteMagicHeader(partialPath)) {
    throw new Error("Backup file is missing a valid SQLite 3 header");
  }

  const checkDb = new DatabaseSync(partialPath, { readOnly: true });
  try {
    const rows = checkDb.prepare("PRAGMA quick_check;").all() as Array<{ quick_check: string }>;
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
      throw new Error(`PRAGMA quick_check failed: ${rows.map((r) => r.quick_check).join("; ")}`);
    }
  } finally {
    checkDb.close();
  }
}

/**
 * Prunes `b4work-pre-restore-*` safety snapshots older than `maxBackupDays` (default 14)
 * valid regular backup-days, with no file count cap. Includes `-wal`/`-shm` sidecars from
 * damaged copies.
 */
export function prunePreRestoreBackups(
  dbPath: string,
  dir: string,
  options: { maxBackupDays?: number } = {},
): string[] {
  const maxBackupDays = options.maxBackupDays ?? DEFAULT_PRE_RESTORE_BACKUP_DAYS;
  if (maxBackupDays <= 0) return [];

  const all = listBackups(dbPath, dir, { includeSubfolders: false });
  const validRegularDays: string[] = [];
  const seenDays = new Set<string>();
  for (const entry of all) {
    if (!isValidRegularBackup(entry)) continue;
    const dayKey = backupDayKey(entry.filename);
    if (!dayKey || seenDays.has(dayKey)) continue;
    seenDays.add(dayKey);
    validRegularDays.push(dayKey);
  }
  validRegularDays.sort().reverse();

  // Keep every pre-restore copy until at least `maxBackupDays` valid backup-days have occurred.
  if (validRegularDays.length < maxBackupDays) return [];

  const cutoffDay = validRegularDays[maxBackupDays - 1];
  if (!cutoffDay) return [];

  const removed: string[] = [];
  for (const entry of all) {
    if (!isPreRestoreBackupFilename(entry.filename)) continue;
    const dayKey = backupDayKey(entry.filename);
    if (dayKey && dayKey < cutoffDay) {
      unlinkBackupWithSidecars(join(dir, entry.filename));
      removed.push(entry.filename);
    }
  }
  return removed;
}

/** Deletes a single local backup file (and any SQLite sidecars) from this computer's backups folder. */
export function deleteSqliteBackup(
  core: B4WorkCore,
  filename: string,
): { deleted: true; filename: string } {
  if (!isValidBackupFilename(filename)) {
    throw new B4WorkError("VALIDATION", "Invalid backup filename");
  }
  const dir = getBackupsDir(core.dbPath);
  if (!dir) {
    throw new B4WorkError("VALIDATION", "Backups are not available for an in-memory database");
  }
  const fullPath = join(dir, filename);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(fullPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new B4WorkError("NOT_FOUND", `Backup not found: ${filename}`);
    }
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new B4WorkError("NOT_FOUND", `Backup not found: ${filename}`);
  }

  try {
    unlinkSync(fullPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new B4WorkError("NOT_FOUND", `Backup not found: ${filename}`);
    }
    throw err;
  }

  for (const suffix of ["-wal", "-shm"] as const) {
    try {
      rmSync(`${fullPath}${suffix}`, { force: true });
    } catch {
      // Best-effort cleanup of SQLite sidecars
    }
  }

  try {
    const lastRestore = core.getLastRestore();
    if (lastRestore?.safetyCopyFilename === filename) {
      core.conn.db
        .prepare("UPDATE app_state SET value_json = ?, updated_at = ? WHERE key = 'last_restore'")
        .run(JSON.stringify({ ...lastRestore, safetyCopyFilename: null }), core.nowIso());
    }
  } catch {
    // Allow deleting invalid/local backup files even when the live database is damaged.
  }

  return { deleted: true, filename };
}

/** Returns existing local backup files and any configured off-site backup copies folder. */
export function readBackupAwareness(db: DatabaseSync, dbPath: string): BackupAwareness {
  const localBackups = listBackups(dbPath);
  let offsiteBackupDir: string | null = null;
  try {
    const row = db
      .prepare("SELECT value_json FROM app_state WHERE key = 'backup_offsite_config'")
      .get() as { value_json: string } | undefined;
    offsiteBackupDir = parseBackupOffsiteConfig(row?.value_json ?? null).dir;
  } catch {
    offsiteBackupDir = null;
  }
  return { localBackups, offsiteBackupDir };
}

/**
 * Deletes earlier local backup files on this computer (never touching off-site copies).
 * Validates every filename strictly against `BACKUP_FILE_RE` before touching disk.
 * When `createFreshBackup` is true, creates and verifies the fresh backup first so a disk error
 * never leaves the user without backups.
 */
export function deleteOlderLocalBackups(
  core: B4WorkCore,
  input: DeleteOlderBackupsInput,
): DeleteOlderBackupsResult {
  const dir = getBackupsDir(core.dbPath);
  if (!dir) {
    throw new B4WorkError("VALIDATION", "Backups are not available for an in-memory database");
  }

  let requestedSet: Set<string> | null = null;
  if (input.filenames !== undefined) {
    requestedSet = new Set<string>();
    for (const name of input.filenames) {
      if (!isValidBackupFilename(name)) {
        throw new B4WorkError("VALIDATION", `Invalid backup filename: ${name}`);
      }
      requestedSet.add(name);
    }
  }

  let cutoffMs: number | null = null;
  if (input.beforeIso !== undefined) {
    cutoffMs = Date.parse(input.beforeIso);
    if (Number.isNaN(cutoffMs)) {
      throw new B4WorkError("VALIDATION", "Invalid cutoff timestamp");
    }
  }

  const existingBefore = listBackups(core.dbPath, dir);
  const targets = existingBefore.filter((backup) => {
    if (requestedSet !== null) return requestedSet.has(backup.filename);
    if (cutoffMs !== null) {
      const createdMs = Date.parse(backup.createdAt);
      return !Number.isNaN(createdMs) && createdMs <= cutoffMs;
    }
    return false;
  });

  const freshBackup = input.createFreshBackup ? createSqliteBackup(core) : null;

  const deletedFilenames: string[] = [];
  for (const target of targets) {
    if (freshBackup && target.filename === freshBackup.filename) continue;
    try {
      deleteSqliteBackup(core, target.filename);
      deletedFilenames.push(target.filename);
    } catch (err) {
      if (isB4WorkError(err) && err.code === "NOT_FOUND") continue;
      throw err;
    }
  }

  return {
    deletedFilenames,
    deletedCount: deletedFilenames.length,
    freshBackup,
    remainingBackups: listBackups(core.dbPath, dir),
  };
}

function backupChronologyKey(filename: string): { stamp: string; suffix: number } {
  const m = /(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.sqlite$/.exec(filename);
  return {
    stamp: m?.[1] ?? "",
    suffix: m?.[2] ? Number(m[2]) : 0,
  };
}

function inspectBackupFileValidity(
  fullPath: string,
  sizeBytes: number,
): BackupInvalidReason | undefined {
  if (sizeBytes === 0) return "empty";
  if (sizeBytes < 100 || !hasSqliteMagicHeader(fullPath)) return "invalid";
  return undefined;
}

function sortBackupEntries(entries: Array<BackupInfo & { mtimeMs: number }>): BackupInfo[] {
  return entries
    .sort((a, b) => {
      const ka = backupChronologyKey(a.filename);
      const kb = backupChronologyKey(b.filename);
      if (ka.stamp !== kb.stamp) return ka.stamp > kb.stamp ? -1 : 1;
      if (ka.suffix !== kb.suffix) return kb.suffix - ka.suffix;
      if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
      const ca = a.computerName ?? "";
      const cb = b.computerName ?? "";
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a.filename > b.filename ? -1 : a.filename < b.filename ? 1 : 0;
    })
    .map(({ mtimeMs: _mtimeMs, ...info }) => info);
}

export function listBackups(
  dbPath: string,
  explicitDir?: string,
  options: { includeSubfolders?: boolean; source?: BackupSource } = {},
): BackupInfo[] {
  const localDir = getBackupsDir(dbPath);
  const dir = explicitDir ?? localDir;
  if (!dir || !existsSync(dir)) return [];

  const isExplicitNonLocal = Boolean(
    explicitDir && (!localDir || resolve(explicitDir) !== resolve(localDir)),
  );
  const includeSubfolders = options.includeSubfolders ?? isExplicitNonLocal;
  const source = options.source;

  let dirEntries: string[];
  try {
    dirEntries = readdirSync(dir);
  } catch {
    return [];
  }

  const entries: Array<BackupInfo & { mtimeMs: number }> = [];
  for (const name of dirEntries) {
    if (BACKUP_FILE_RE.test(name)) {
      try {
        const fullPath = join(dir, name);
        const lst = lstatSync(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const invalidReason = inspectBackupFileValidity(fullPath, lst.size);
        entries.push({
          filename: name,
          sizeBytes: lst.size,
          createdAt: (backupTime(name) ?? lst.mtime).toISOString(),
          ...(invalidReason ? { invalidReason } : {}),
          ...(source === "offsite" || source === "folder" ? { computerName: null } : {}),
          ...(source
            ? {
                source,
                locationKey: locationKeyForBackup(source, name, null),
              }
            : {}),
          mtimeMs: lst.mtimeMs,
        });
      } catch {
        // Skip vanished or unreadable entries (e.g. dangling symlink) cleanly
      }
      continue;
    }

    if (!includeSubfolders || !isSafeComputerSubdirName(name)) continue;
    const subDir = join(dir, name);
    let subDirLst: ReturnType<typeof lstatSync>;
    try {
      subDirLst = lstatSync(subDir);
    } catch {
      continue;
    }
    if (subDirLst.isSymbolicLink() || !subDirLst.isDirectory()) continue;

    let subFiles: string[];
    try {
      subFiles = readdirSync(subDir).filter((f) => BACKUP_FILE_RE.test(f));
    } catch {
      continue;
    }
    for (const filename of subFiles) {
      try {
        const fullPath = join(subDir, filename);
        const lst = lstatSync(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const invalidReason = inspectBackupFileValidity(fullPath, lst.size);
        const entrySource = source ?? "offsite";
        entries.push({
          filename,
          sizeBytes: lst.size,
          createdAt: (backupTime(filename) ?? lst.mtime).toISOString(),
          ...(invalidReason ? { invalidReason } : {}),
          computerName: name,
          ...(source ? { source } : {}),
          locationKey: locationKeyForBackup(entrySource, filename, name),
          mtimeMs: lst.mtimeMs,
        });
      } catch {
        // Skip vanished or unreadable entries cleanly
      }
    }
  }

  return sortBackupEntries(entries);
}

function getLatestValidBackupFromList(all: readonly BackupInfo[]): BackupInfo | null {
  const regular = all.find(isValidRegularBackup);
  if (regular) return regular;
  return (
    all.find((entry) => !isDamagedBackupFilename(entry.filename) && !entry.invalidReason) ?? null
  );
}

export function getLatestValidBackup(dbPath: string, explicitDir?: string): BackupInfo | null {
  return getLatestValidBackupFromList(listBackups(dbPath, explicitDir));
}

export interface LocalBackupHealth {
  failing: boolean;
  alertNow: boolean;
  corrupt: boolean;
  since: string | null;
  message: string | null;
  lastGoodBackup: { filename: string; createdAt: string } | null;
}

/**
 * Evaluates local backup health from the backups folder and the sidecar status file.
 * Shared by Today (`backupProblem` on human `/api/bootstrap`) and `b4work doctor`.
 */
export function evaluateLocalBackupHealth(
  dbPath: string,
  options: { now?: Date; dailyBackupEnabled?: boolean } = {},
): LocalBackupHealth | null {
  if (dbPath === ":memory:") return null;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const dailyBackupEnabled = options.dailyBackupEnabled ?? true;

  const all = listBackups(dbPath);
  const validRegular = all.filter(isValidRegularBackup);
  const lastGood = getLatestValidBackupFromList(all);
  const lastGoodBackup = lastGood
    ? { filename: lastGood.filename, createdAt: lastGood.createdAt }
    : null;
  const status = readBackupStatus(dbPath);

  if (status?.corrupt) {
    return {
      failing: true,
      alertNow: true,
      corrupt: true,
      since: status.firstErrorAt ?? status.lastErrorAt ?? null,
      message: status.lastReason ?? status.lastError ?? "the database is damaged",
      lastGoodBackup,
    };
  }

  if (!status?.lastError) {
    return {
      failing: false,
      alertNow: false,
      corrupt: false,
      since: null,
      message: null,
      lastGoodBackup,
    };
  }

  const lastValidMs = validRegular[0] ? Date.parse(validRegular[0].createdAt) : Number.NaN;
  const firstErrorMs = status.firstErrorAt ? Date.parse(status.firstErrorAt) : Number.NaN;
  const invalidFiles = all.filter(
    (entry) => !isDamagedBackupFilename(entry.filename) && Boolean(entry.invalidReason),
  );
  const oldestInvalidMs = invalidFiles.reduce((min, entry) => {
    const t = Date.parse(entry.createdAt);
    return !Number.isNaN(t) && t < min ? t : min;
  }, Number.POSITIVE_INFINITY);

  const noValidBackupOverDay = !Number.isNaN(lastValidMs)
    ? nowMs - lastValidMs >= LOCAL_BACKUP_FAILURE_ALERT_MS
    : (!Number.isNaN(firstErrorMs) && nowMs - firstErrorMs >= LOCAL_BACKUP_FAILURE_ALERT_MS) ||
      (Number.isFinite(oldestInvalidMs) &&
        nowMs - oldestInvalidMs >= LOCAL_BACKUP_FAILURE_ALERT_MS);

  const since = !Number.isNaN(lastValidMs)
    ? (validRegular[0]?.createdAt ?? null)
    : Number.isFinite(oldestInvalidMs) &&
        (Number.isNaN(firstErrorMs) || oldestInvalidMs < firstErrorMs)
      ? new Date(oldestInvalidMs).toISOString()
      : (status.firstErrorAt ?? status.lastErrorAt ?? null);

  return {
    failing: true,
    alertNow: dailyBackupEnabled && noValidBackupOverDay,
    corrupt: false,
    since,
    message: status.lastReason ?? status.lastError,
    lastGoodBackup,
  };
}

export interface FindBackupOptions {
  source?: BackupSource;
  computerName?: string | null;
  dir?: string;
  homeDir?: string;
}

function findBackupFileInDir(
  rootDir: string,
  filename: string,
  computerName?: string | null,
): string | null {
  if (!isValidBackupFilename(filename)) return null;
  try {
    const rootLst = lstatSync(rootDir);
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return null;
  } catch {
    return null;
  }

  let targetDir = rootDir;
  if (computerName) {
    if (!isSafeComputerSubdirName(computerName)) return null;
    targetDir = join(rootDir, computerName);
    try {
      const subLst = lstatSync(targetDir);
      if (subLst.isSymbolicLink() || !subLst.isDirectory()) return null;
    } catch {
      return null;
    }
  }

  const fullPath = join(targetDir, filename);
  try {
    assertInsideRoot(resolve(rootDir), fullPath);
    const fileLst = lstatSync(fullPath);
    if (fileLst.isSymbolicLink() || !fileLst.isFile()) return null;
    return fullPath;
  } catch {
    return null;
  }
}

function findBackupFileAnySubfolder(
  rootDir: string,
  filename: string,
  preferredComputer?: string | null,
): string | null {
  if (preferredComputer) {
    const preferred = findBackupFileInDir(rootDir, filename, preferredComputer);
    if (preferred) return preferred;
  }
  const legacyRoot = findBackupFileInDir(rootDir, filename, null);
  if (legacyRoot) return legacyRoot;

  let entries: string[];
  try {
    entries = readdirSync(rootDir).sort();
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!isSafeComputerSubdirName(name) || name === preferredComputer) continue;
    const hit = findBackupFileInDir(rootDir, filename, name);
    if (hit) return hit;
  }
  return null;
}

/**
 * Full path of a backup: in the local backups folder, in the configured copies folder (including
 * per-computer subfolders and legacy top-level copies), or in an explicitly browsed folder.
 */
export function findBackup(
  core: B4WorkCore,
  filename: string,
  options: FindBackupOptions = {},
): string | null {
  if (!isValidBackupFilename(filename)) return null;
  const { source, computerName, dir } = options;

  if (source === "local") {
    const localDir = getBackupsDir(core.dbPath);
    return localDir ? findBackupFileInDir(localDir, filename, null) : null;
  }

  if (source === "folder") {
    if (!dir) return null;
    const safeDir = resolveSafeBackupBrowseDir(dir, options.homeDir);
    if (computerName !== undefined) {
      return findBackupFileInDir(safeDir, filename, computerName || null);
    }
    return findBackupFileAnySubfolder(safeDir, filename);
  }

  let offsiteConfig: BackupOffsiteConfig | null = null;
  try {
    offsiteConfig = core.getBackupOffsiteConfig();
  } catch {
    // Live database may be damaged; still allow verifying or restoring local backups.
  }

  if (source === "offsite" || computerName !== undefined) {
    const offsiteDir = offsiteConfig?.dir;
    if (!offsiteDir) return null;
    if (computerName !== undefined) {
      return findBackupFileInDir(offsiteDir, filename, computerName || null);
    }
    return findBackupFileAnySubfolder(offsiteDir, filename, offsiteConfig?.computerName);
  }

  const localDir = getBackupsDir(core.dbPath);
  if (localDir) {
    const localHit = findBackupFileInDir(localDir, filename, null);
    if (localHit) return localHit;
  }
  if (offsiteConfig?.dir) {
    return findBackupFileAnySubfolder(offsiteConfig.dir, filename, offsiteConfig.computerName);
  }
  return null;
}

export function createSqliteBackup(
  core: B4WorkCore,
  options: { targetDir?: string; maxBackups?: number } = {},
): BackupInfo {
  const dir = options.targetDir ?? getBackupsDir(core.dbPath);
  if (!dir) {
    throw new B4WorkError("VALIDATION", "Cannot create file backup for an in-memory database");
  }

  const now = new Date(core.nowIso());
  let partialPath: string | null = null;
  let fullPath = "";
  let filename = "";

  try {
    mkdirSync(dir, { recursive: true });
    fullPath = newBackupPath(dir, "b4work-", now);
    filename = basename(fullPath);
    partialPath = `${fullPath}.partial`;

    // Write to a temporary `.partial` path first so a failed backup never publishes a broken file.
    const escapedPartial = partialPath.replaceAll("'", "''");
    core.conn.db.exec(`VACUUM INTO '${escapedPartial}';`);

    verifyPartialBackupFile(partialPath);
    renameSync(partialPath, fullPath);
    partialPath = null;
  } catch (err) {
    if (partialPath) {
      unlinkBackupWithSidecars(partialPath);
    }
    const classified = classifyBackupError(err, { targetDir: dir });
    const isDiskFull = classified.reason === "the disk is full";
    const errorCode = isDiskFull ? "DISK_FULL" : classified.code;
    const errorMessage = isDiskFull
      ? "Could not save the backup: the disk is full. Make some room, then try again."
      : classified.message;
    recordBackupFailure(core.dbPath, {
      reason: classified.reason,
      message: errorMessage,
      corrupt: classified.corrupt,
      at: core.nowIso(),
    });
    const lastGood = classified.corrupt ? getLatestValidBackup(core.dbPath, dir) : null;
    throw new B4WorkError(
      errorCode,
      errorMessage,
      classified.corrupt
        ? {
            corrupt: true,
            lastGoodBackup: lastGood
              ? { filename: lastGood.filename, createdAt: lastGood.createdAt }
              : null,
          }
        : undefined,
    );
  }

  clearBackupFailure(core.dbPath);
  cleanupStalePartialBackups(dir, now.getTime());

  const maxBackups = options.maxBackups ?? 14;
  if (maxBackups > 0) {
    // Prune pre-restore copies using their own 14 backup-days rule, independent of `maxBackups`.
    prunePreRestoreBackups(core.dbPath, dir);

    // Retain `maxBackups` distinct calendar days of valid regular backups. Within each kept day,
    // keep up to 3 valid snapshots: always preserve the day's earliest backup alongside the 2
    // newest snapshots. Invalid or empty files never count toward days or per-day slots.
    const all = listBackups(core.dbPath, dir, { includeSubfolders: false });
    const regularByDay = new Map<string, BackupInfo[]>();
    for (const entry of all) {
      if (!isValidRegularBackup(entry)) continue;
      const dayKey = backupDayKey(entry.filename);
      if (!dayKey) continue;
      const list = regularByDay.get(dayKey);
      if (list) list.push(entry);
      else regularByDay.set(dayKey, [entry]);
    }

    let keptDays = 0;
    for (const entries of regularByDay.values()) {
      if (keptDays >= maxBackups) {
        for (const entry of entries) {
          unlinkBackupWithSidecars(join(dir, entry.filename));
        }
        continue;
      }
      keptDays += 1;
      if (entries.length > DEFAULT_MAX_PER_DAY_BACKUPS) {
        const toDelete = entries.slice(DEFAULT_MAX_PER_DAY_BACKUPS - 1, -1);
        for (const entry of toDelete) {
          unlinkBackupWithSidecars(join(dir, entry.filename));
        }
      }
    }
  }

  const stat = statSync(fullPath);
  return {
    filename,
    sizeBytes: stat.size,
    createdAt: (backupTime(filename) ?? stat.mtime).toISOString(),
  };
}

export function ensureDailyBackupWithStatus(
  core: B4WorkCore,
  maxBackups = 14,
): { backup: BackupInfo; created: boolean } | null {
  const dir = getBackupsDir(core.dbPath);
  if (!dir) return null;

  const todayPrefix = `b4work-${core.todayDateKey()}-`;
  const existing = listBackups(core.dbPath, dir);
  const alreadyBackedUpToday = existing.find(
    (b) => b.filename.startsWith(todayPrefix) && !b.invalidReason,
  );
  if (alreadyBackedUpToday) return { backup: alreadyBackedUpToday, created: false };

  return { backup: createSqliteBackup(core, { targetDir: dir, maxBackups }), created: true };
}

export function ensureDailyBackup(core: B4WorkCore, maxBackups = 14): BackupInfo | null {
  return ensureDailyBackupWithStatus(core, maxBackups)?.backup ?? null;
}

/**
 * Saves and verifies a pre-upgrade snapshot of `db` before schema migrations run on an existing
 * database. Writes atomically to a `.partial` file, verifies it before renaming into place, and
 * removes any partial or unverified file on failure so migrations never run without a verified
 * safety copy on disk.
 */
export function createPreUpgradeBackup(
  db: DatabaseSync,
  dbPath: string,
  now = new Date(),
): string | null {
  const dir = getBackupsDir(dbPath);
  if (!dir) return null;

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backupPath = newBackupPath(dir, BEFORE_UPGRADE_PREFIX, now);
  const partialPath = `${backupPath}.partial`;
  try {
    db.exec(`VACUUM INTO '${partialPath.replaceAll("'", "''")}';`);
    verifyPartialBackupFile(partialPath);
    const report = verifySqliteBackup(partialPath);
    if (!report.ok) {
      throw new Error(
        `Could not verify pre-upgrade backup (${basename(backupPath)}): ${report.errors.join("; ")}`,
      );
    }
    renameSync(partialPath, backupPath);
    return backupPath;
  } catch (err) {
    unlinkBackupWithSidecars(partialPath);
    unlinkBackupWithSidecars(backupPath);
    throw err;
  }
}

function hasSqliteMagicHeader(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const bytesRead = readSync(fd, buf, 0, 16, 0);
    return bytesRead === 16 && buf.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function safeTableCount(
  db: DatabaseSync,
  tables: Set<string>,
  tableName: string,
  whereClause?: string,
): number {
  if (!tables.has(tableName)) return 0;
  const where = whereClause ? `WHERE ${whereClause}` : "";
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName} ${where}`).get() as {
    cnt: number;
  };
  return row.cnt;
}

/**
 * Strictly non-mutating SQLite snapshot verifier.
 * Copies the snapshot into an isolated temp directory before running integrity, FK, schema, and FTS5 checks.
 */
export function verifySqliteBackup(filePath: string): BackupVerifyResult {
  const absPath = resolve(filePath);
  const emptyCounts: BackupVerifyResult["counts"] = {
    spaces: 0,
    items: 0,
    pages: 0,
    habits: 0,
    cycles: 0,
    standingOrders: 0,
    focusSessions: 0,
    events: 0,
  };

  if (!existsSync(absPath)) {
    return {
      ok: false,
      filePath: absPath,
      sizeBytes: 0,
      integrityOk: false,
      foreignKeysOk: false,
      fts5Ok: false,
      schemaValid: false,
      counts: emptyCounts,
      errors: [`Backup file not found: ${basename(absPath)}`],
    };
  }

  const lst = lstatSync(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return {
      ok: false,
      filePath: absPath,
      sizeBytes: 0,
      integrityOk: false,
      foreignKeysOk: false,
      fts5Ok: false,
      schemaValid: false,
      counts: emptyCounts,
      errors: ["Backup path must be a regular non-symlink SQLite file"],
    };
  }

  const sizeBytes = lst.size;
  if (sizeBytes < 100 || !hasSqliteMagicHeader(absPath)) {
    return {
      ok: false,
      filePath: absPath,
      sizeBytes,
      integrityOk: false,
      foreignKeysOk: false,
      fts5Ok: false,
      schemaValid: false,
      counts: emptyCounts,
      errors: ["File does not have a valid SQLite 3 header"],
    };
  }

  const errors: string[] = [];
  let integrityOk = false;
  let foreignKeysOk = false;
  let fts5Ok = true;
  let schemaValid = false;
  let counts = { ...emptyCounts };

  let tempDir: string | null = null;
  let db: DatabaseSync | null = null;

  try {
    let targetPath = absPath;
    let readOnly = false;
    if (sizeBytes <= 200 * 1024 * 1024) {
      tempDir = mkdtempSync(join(tmpdir(), "b4work-verify-"));
      targetPath = join(tempDir, basename(absPath));
      copyFileSync(absPath, targetPath);
      for (const suffix of ["-wal", "-shm"] as const) {
        if (existsSync(`${absPath}${suffix}`)) {
          copyFileSync(`${absPath}${suffix}`, `${targetPath}${suffix}`);
        }
      }
    } else {
      readOnly = true;
    }

    db = readOnly ? new DatabaseSync(targetPath, { readOnly: true }) : new DatabaseSync(targetPath);
    db.exec("PRAGMA busy_timeout = 5000;");

    const intRows = db.prepare("PRAGMA integrity_check;").all() as Array<{
      integrity_check: string;
    }>;
    if (intRows.length === 1 && intRows[0]?.integrity_check === "ok") {
      integrityOk = true;
    } else {
      errors.push(`integrity_check failed: ${intRows.map((r) => r.integrity_check).join("; ")}`);
    }

    const fkRows = db.prepare("PRAGMA foreign_key_check;").all();
    if (fkRows.length === 0) {
      foreignKeysOk = true;
    } else {
      errors.push(`foreign_key_check found ${fkRows.length} violation(s)`);
    }

    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    const missingTables = REQUIRED_SCHEMA_TABLES.filter((t) => !tables.has(t));
    let hasCoreMigration = false;
    if (tables.has("schema_migrations")) {
      const coreRow = db
        .prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 1")
        .get();
      hasCoreMigration = Boolean(coreRow);
    }
    if (missingTables.length === 0 && hasCoreMigration) {
      schemaValid = true;
    } else {
      errors.push(
        missingTables.length > 0
          ? `Missing required B4Work tables: ${missingTables.join(", ")}`
          : "Missing core:1 schema migration record",
      );
    }

    for (const ftsTable of ["items_fts", "pages_fts"] as const) {
      if (!tables.has(ftsTable)) {
        fts5Ok = false;
        errors.push(`Missing FTS5 table: ${ftsTable}`);
        continue;
      }
      try {
        db.exec(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('integrity-check', 1);`);
      } catch (err) {
        fts5Ok = false;
        errors.push(
          `FTS5 ${ftsTable} integrity failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Check `item_comments_fts` on v0.8+ backups without rejecting valid pre-v0.8 snapshots
    const hasCore7 =
      tables.has("schema_migrations") &&
      Boolean(
        db.prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 7").get(),
      );
    if (tables.has("item_comments_fts")) {
      try {
        db.exec(
          "INSERT INTO item_comments_fts(item_comments_fts, rank) VALUES('integrity-check', 1);",
        );
      } catch (err) {
        fts5Ok = false;
        errors.push(
          `FTS5 item_comments_fts integrity failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (hasCore7) {
      fts5Ok = false;
      errors.push("Missing FTS5 table: item_comments_fts");
    }

    counts = {
      spaces: safeTableCount(db, tables, "spaces", "deleted_at IS NULL"),
      items: safeTableCount(db, tables, "items", "deleted_at IS NULL"),
      pages: safeTableCount(db, tables, "pages", "deleted_at IS NULL"),
      habits: safeTableCount(db, tables, "habits", "deleted_at IS NULL"),
      cycles: safeTableCount(db, tables, "cycles", "deleted_at IS NULL"),
      standingOrders: safeTableCount(db, tables, "standing_orders"),
      focusSessions: safeTableCount(db, tables, "focus_sessions", "deleted_at IS NULL"),
      itemComments: safeTableCount(db, tables, "item_comments", "deleted_at IS NULL"),
      events: safeTableCount(db, tables, "event_log"),
    };
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  return {
    ok: integrityOk && foreignKeysOk && fts5Ok && schemaValid && errors.length === 0,
    filePath: absPath,
    sizeBytes,
    integrityOk,
    foreignKeysOk,
    fts5Ok,
    schemaValid,
    counts,
    errors,
  };
}

export type ExportedSpace = Omit<ReturnType<B4WorkCore["listSpacesWithMeta"]>[number], "modules">;

export interface WorkspaceJsonExport {
  schemaVersion: 2;
  exportedAt: string;
  todayDateKey: string;
  appState: Record<string, unknown>;
  smartViews: SmartView[];
  pageTemplates: UserPageTemplate[];
  modules: ReturnType<B4WorkCore["listEffectiveModules"]>;
  spaces: ExportedSpace[];
  labels: Label[];
  cycles: ReturnType<B4WorkCore["listAllCyclesForExport"]>;
  items: ReturnType<B4WorkCore["listItems"]>;
  itemComments: ItemComment[];
  pages: ReturnType<B4WorkCore["listPages"]>;
  pageRevisions?: ReturnType<B4WorkCore["listAllPageRevisionsForExport"]>;
  habits: Array<{
    habit: ReturnType<B4WorkCore["listHabits"]>[number]["habit"];
    entries: Array<{ dateKey: string; completed: boolean; note: string }>;
  }>;
  focusSessions: FocusSession[];
  standingOrders: StandingOrder[];
  proposals: Proposal[];
  routines: ScheduledRoutine[];
  events?: ReturnType<B4WorkCore["listEvents"]>;
}

export function buildWorkspaceJsonExport(
  core: B4WorkCore,
  options: { includeHistory?: boolean } = {},
): WorkspaceJsonExport {
  const includeHistory = options.includeHistory === true;
  const appState = core.listAllAppStateForExport();
  for (const key of [...COMPUTER_SETTING_KEYS, "last_restore", MORNING_REMINDER_LAST_SENT_KEY]) {
    delete appState[key];
  }
  const smartViews = core.listSmartViews();
  const pageTemplates = core.listAllUserPageTemplatesForExport();
  const spaces: ExportedSpace[] = core
    .listSpacesWithMeta()
    .map(({ modules: _modules, ...rest }) => rest);
  const labels = core.listAllLabelsForExport();
  const cycles = core.listAllCyclesForExport();
  const items = core
    .listAllItemsForExport({ includeArchived: true })
    .map(({ parentTitle: _parentTitle, ...rest }) => rest);
  const itemComments = core.listAllItemCommentsForExport();
  const pages = core.listAllPagesForExport();
  const habitsRaw = core.listAllHabitsForExport();
  const focusSessions = core.listAllFocusSessionsForExport();
  const standingOrders = core.listAllStandingOrdersForExport();
  const proposals = core.listAllProposalsForExport();
  const routines = core.listRoutines();

  return {
    schemaVersion: 2,
    exportedAt: core.nowIso(),
    todayDateKey: core.todayDateKey(),
    appState,
    smartViews,
    pageTemplates,
    modules: core.listEffectiveModules(),
    spaces,
    labels,
    cycles,
    items,
    itemComments,
    pages,
    ...(includeHistory ? { pageRevisions: core.listAllPageRevisionsForExport() } : {}),
    habits: habitsRaw,
    focusSessions,
    standingOrders,
    proposals,
    routines,
    ...(includeHistory ? { events: core.listAllEventsForExport() } : {}),
  };
}

export function buildWorkspaceMarkdownExport(core: B4WorkCore): string {
  const data = buildWorkspaceJsonExport(core);
  const spaceNameById = new Map(data.spaces.map((s) => [s.space.id, s.space.name]));
  const labelNameById = new Map(data.labels.map((l) => [l.id, l.name]));
  const itemTitleById = new Map(data.items.map((i) => [i.id, i.title]));
  const commentsByItemId = new Map<string, ItemComment[]>();
  for (const c of data.itemComments) {
    const arr = commentsByItemId.get(c.itemId) ?? [];
    arr.push(c);
    commentsByItemId.set(c.itemId, arr);
  }
  const statusNameById = new Map(
    data.spaces.flatMap((s) => s.statuses.map((st) => [st.id, st.name] as const)),
  );

  const lines: string[] = [
    "# B4Work Workspace Export",
    "",
    `Exported: ${data.exportedAt}`,
    "",
    "## Spaces",
    "",
  ];

  if (data.spaces.length === 0) {
    lines.push("_No Spaces._", "");
  } else {
    for (const entry of data.spaces) {
      lines.push(`### ${entry.space.name} (${entry.space.template})`);
      if (entry.space.description) lines.push(entry.space.description);
      if (entry.space.repoPath) lines.push(`- Repo: \`${entry.space.repoPath}\``);
      const instr = readSpaceAgentInstructions(entry.space.settings);
      if (instr) {
        lines.push("", ...instr.split("\n").map((l) => `> ${l}`));
      }
      lines.push("");
    }
  }

  lines.push("## Items", "");
  if (data.items.length === 0) {
    lines.push("_No Items._", "");
  } else {
    for (const item of data.items) {
      const box = item.completedAt ? "[x]" : "[ ]";
      const meta: string[] = [];
      if (item.spaceId) meta.push(spaceNameById.get(item.spaceId) ?? item.spaceId);
      if (item.statusId) meta.push(statusNameById.get(item.statusId) ?? item.statusId);
      if (item.priority !== "none") meta.push(`priority:${item.priority}`);
      if (item.waitingOn) meta.push(`waiting:${item.waitingOn}`);
      if (item.scheduledFor) meta.push(`scheduled:${item.scheduledFor}`);
      if (item.dueAt) meta.push(`due:${item.dueAt.slice(0, 10)}`);
      if (item.estimatedMinutes !== null) meta.push(`~${item.estimatedMinutes}m`);
      if (item.daySlot) meta.push(`slot:${item.daySlot}`);
      if (item.labelIds.length > 0) {
        const names = item.labelIds
          .map((lid) => labelNameById.get(lid))
          .filter((n): n is string => Boolean(n));
        if (names.length > 0) meta.push(`labels:${names.join(",")}`);
      }
      if (item.blockedByIds.length > 0) {
        const titles = item.blockedByIds
          .map((bid) => itemTitleById.get(bid))
          .filter((t): t is string => Boolean(t));
        if (titles.length > 0) meta.push(`blocked_by:${titles.join(", ")}`);
      }
      if (item.archivedAt) meta.push("archived");
      const itemLinks = readItemLinks(item.meta);
      if (itemLinks.length > 0) meta.push(`links:${itemLinks.length}`);
      const suffix = meta.length > 0 ? ` _(${meta.join(" · ")})_` : "";
      lines.push(`- ${box} **${item.title}**${suffix}`);
      if (item.waitingNote) lines.push(`  - Waiting note: ${item.waitingNote}`);
      if (item.agentRef) lines.push(`  - Agent: ${agentRefName(item.agentRef)}`);
      if (itemLinks.length > 0) {
        for (const lk of itemLinks) {
          lines.push(`  - [${lk.kind}] ${lk.title ? `${lk.title}: ` : ""}${lk.url}`);
        }
      }
      if (item.description.trim()) {
        lines.push(`  - ${item.description.trim().replaceAll("\n", "\n    ")}`);
      }
      const thread = commentsByItemId.get(item.id) ?? [];
      if (thread.length > 0) {
        lines.push(`  - Thread (${thread.length}):`);
        for (const c of thread) {
          const day = c.createdAt.slice(0, 10);
          const bodyIndented = c.body.trim().replaceAll("\n", "\n      ");
          lines.push(`    - [${day} · ${c.actorType}/${c.actorId} · ${c.kind}] ${bodyIndented}`);
        }
      }
    }
    lines.push("");
  }

  lines.push("## Habits", "");
  if (data.habits.length === 0) {
    lines.push("_No Habits._", "");
  } else {
    for (const h of data.habits) {
      const doneCount = h.entries.filter((e) => e.completed).length;
      lines.push(
        `- **${h.habit.title}** (${describeHowOften(h.habit.targetPerWeek).toLowerCase()}, done on ${doneCount} ${doneCount === 1 ? "day" : "days"})`,
      );
    }
    lines.push("");
  }

  const completedFocus = data.focusSessions.filter((s) => s.status === "completed");
  if (completedFocus.length > 0) {
    const totalMins = completedFocus.reduce((acc, s) => acc + s.actualMinutes, 0);
    lines.push("## Focus Sessions", "");
    lines.push(`- **${totalMins} min** logged across ${completedFocus.length} session(s)`);
    for (const s of completedFocus.slice(0, 30)) {
      lines.push(`- ${s.dateKey} · **${s.label}** (${s.actualMinutes}m)`);
    }
    lines.push("");
  }

  if (data.standingOrders.length > 0) {
    lines.push("## Allowed without asking", "");
    for (const order of data.standingOrders) {
      const scope = order.spaceId
        ? (spaceNameById.get(order.spaceId) ?? order.spaceId)
        : "All Spaces";
      lines.push(
        `- **${order.name}** (\`${order.commandId}\` · ${scope} · max ${order.maxPerHour}/hr · ${order.enabled ? "active" : "paused"})`,
      );
    }
    lines.push("");
  }

  lines.push("## Pages", "");
  if (data.pages.length === 0) {
    lines.push("_No Pages._", "");
  } else {
    for (const page of data.pages) {
      lines.push(`### ${page.title}${page.dateKey ? ` (${page.dateKey})` : ""}`);
      lines.push("");
      lines.push(page.contentMd.trim() || "_Empty page._");
      lines.push("");
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Off-site Backup Copy (Auto-Detected Cloud Folders + Validated Additive Sync)
// ---------------------------------------------------------------------------

/** Wait a full day before alerting outside Settings so brief unplugs stay quiet. */
export const OFFSITE_FAILURE_ALERT_MS = 24 * 3_600_000;

const IGNORED_OS_METADATA = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export function parseBackupOffsiteConfig(raw: unknown): BackupOffsiteConfig {
  const fallbackComputerName = defaultComputerName();
  const empty: BackupOffsiteConfig = {
    dir: null,
    autoCopy: true,
    computerName: fallbackComputerName,
    lastSyncedAt: null,
    lastError: null,
    firstErrorAt: null,
    hasCopies: false,
  };
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return empty;
    }
  }
  if (!parsed || typeof parsed !== "object") return empty;
  const obj = parsed as Record<string, unknown>;
  const dir = typeof obj.dir === "string" && obj.dir.trim().length > 0 ? obj.dir.trim() : null;
  const autoCopy = typeof obj.autoCopy === "boolean" ? obj.autoCopy : true;
  let computerName = fallbackComputerName;
  if (typeof obj.computerName === "string" && obj.computerName.trim().length > 0) {
    try {
      computerName = validateComputerName(obj.computerName);
    } catch {
      computerName = fallbackComputerName;
    }
  }
  const lastSyncedAt =
    typeof obj.lastSyncedAt === "string" && obj.lastSyncedAt.trim().length > 0
      ? obj.lastSyncedAt
      : null;
  const lastError =
    typeof obj.lastError === "string" && obj.lastError.trim().length > 0 ? obj.lastError : null;
  const firstErrorAt =
    typeof obj.firstErrorAt === "string" && obj.firstErrorAt.trim().length > 0
      ? obj.firstErrorAt
      : null;
  const hasCopies = typeof obj.hasCopies === "boolean" ? obj.hasCopies : undefined;
  return {
    dir,
    autoCopy,
    computerName,
    lastSyncedAt,
    lastError,
    firstErrorAt,
    ...(hasCopies !== undefined ? { hasCopies } : {}),
  };
}

const OFFSITE_IO_TIMEOUT_MS = 15_000;
const OFFSITE_STATUS_TIMEOUT_MS = 5_000;
const OFFSITE_TIMEOUT_MESSAGE =
  "The folder for backup copies didn't respond in time. Check that the disk or cloud drive is connected.";

function withOffsiteTimeout<T>(op: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return op;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new B4WorkError("VALIDATION", message));
    }, timeoutMs);
    timer.unref();
    op.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

async function isReadableDirectoryAsync(dirPath: string, timeoutMs: number): Promise<boolean> {
  try {
    return (
      await withOffsiteTimeout(stat(dirPath), timeoutMs, OFFSITE_TIMEOUT_MESSAGE)
    ).isDirectory();
  } catch {
    return false;
  }
}

async function isReadableWritableDirectoryAsync(
  dirPath: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    await withOffsiteTimeout(
      access(dirPath, DIR_READ_WRITE_MODE),
      timeoutMs,
      OFFSITE_TIMEOUT_MESSAGE,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether at least one known local backup (or the `files/` folder) already exists in the
 * off-site folder using `lstat` alone. On macOS, calling `readdir` on a `~/Library/CloudStorage`
 * FileProvider mount from a background `launchd` daemon can block indefinitely, whereas `lstat` on
 * known paths resolves without enumerating the cloud directory.
 */
function hasKnownCopyInOffsiteDir(
  dirPath: string,
  localBackupNames: readonly string[],
  computerName?: string | null,
): boolean {
  for (const name of localBackupNames) {
    if (computerName && isSafeComputerSubdirName(computerName)) {
      try {
        const subSt = lstatSync(join(dirPath, computerName, name));
        if (!subSt.isSymbolicLink() && subSt.isFile()) return true;
      } catch {
        // Not in per-computer subfolder yet
      }
    }
    try {
      const st = lstatSync(join(dirPath, name));
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch {
      // Not present at legacy root either
    }
  }
  try {
    const filesSt = lstatSync(join(dirPath, "files"));
    if (!filesSt.isSymbolicLink() && filesSt.isDirectory()) return true;
  } catch {
    // No files directory yet
  }
  return false;
}

async function hasKnownCopyInOffsiteDirAsync(
  dirPath: string,
  localBackupNames: readonly string[],
  timeoutMs: number,
  computerName?: string | null,
): Promise<boolean> {
  for (const name of localBackupNames) {
    if (computerName && isSafeComputerSubdirName(computerName)) {
      try {
        const subSt = await withOffsiteTimeout(
          lstat(join(dirPath, computerName, name)),
          timeoutMs,
          OFFSITE_TIMEOUT_MESSAGE,
        );
        if (!subSt.isSymbolicLink() && subSt.isFile()) return true;
      } catch (err) {
        if (err instanceof B4WorkError) throw err;
      }
    }
    try {
      const st = await withOffsiteTimeout(
        lstat(join(dirPath, name)),
        timeoutMs,
        OFFSITE_TIMEOUT_MESSAGE,
      );
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
    }
  }
  try {
    const filesSt = await withOffsiteTimeout(
      lstat(join(dirPath, "files")),
      timeoutMs,
      OFFSITE_TIMEOUT_MESSAGE,
    );
    if (!filesSt.isSymbolicLink() && filesSt.isDirectory()) return true;
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
  }
  return false;
}

function isOffsiteDirEffectivelyEmpty(
  dirPath: string,
  localBackupNames: readonly string[] = [],
  computerName?: string | null,
): boolean {
  if (
    localBackupNames.length > 0 &&
    hasKnownCopyInOffsiteDir(dirPath, localBackupNames, computerName)
  ) {
    return false;
  }
  try {
    return readdirSync(dirPath).every((name) => IGNORED_OS_METADATA.has(name));
  } catch {
    return false;
  }
}

async function isOffsiteDirEffectivelyEmptyAsync(
  dirPath: string,
  localBackupNames: readonly string[],
  timeoutMs: number,
  computerName?: string | null,
): Promise<boolean> {
  if (await hasKnownCopyInOffsiteDirAsync(dirPath, localBackupNames, timeoutMs, computerName)) {
    return false;
  }
  try {
    const entries = await withOffsiteTimeout(readdir(dirPath), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
    return entries.every((name) => IGNORED_OS_METADATA.has(name));
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
    return false;
  }
}

async function ensureCloudMountRootExistsAsync(
  targetDir: string,
  home: string,
  timeoutMs: number,
): Promise<void> {
  let realHome = resolve(home);
  try {
    realHome = await realpath(home);
  } catch {
    // Fall back to resolved path when home doesn't exist
  }
  const cloudStorageRoot = resolve(join(realHome, "Library", "CloudStorage"));
  const prefix = `${cloudStorageRoot}${sep}`;
  if (targetDir.startsWith(prefix)) {
    const rest = targetDir.slice(prefix.length);
    const mountName = rest.split(sep)[0];
    if (
      !mountName ||
      !(await isReadableDirectoryAsync(join(cloudStorageRoot, mountName), timeoutMs))
    ) {
      throw new B4WorkError(
        "VALIDATION",
        "Cloud storage drive is not mounted; open the cloud drive app and retry",
      );
    }
  }
  const icloudRoot = resolve(join(realHome, "Library", "Mobile Documents", "com~apple~CloudDocs"));
  if (targetDir === icloudRoot || targetDir.startsWith(`${icloudRoot}${sep}`)) {
    if (!(await isReadableDirectoryAsync(icloudRoot, timeoutMs))) {
      throw new B4WorkError(
        "VALIDATION",
        "iCloud Drive is not available on this Mac; enable iCloud Drive and retry",
      );
    }
  }
}

async function listBackupsAsync(
  dbPath: string,
  explicitDir: string,
  timeoutMs: number,
  options: { includeSubfolders?: boolean; source?: BackupSource } = {},
): Promise<BackupInfo[]> {
  if (!explicitDir) return [];
  const includeSubfolders = options.includeSubfolders ?? true;
  const source = options.source ?? "offsite";
  let dirEntries: string[];
  try {
    dirEntries = await withOffsiteTimeout(readdir(explicitDir), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const entries: Array<BackupInfo & { mtimeMs: number }> = [];
  for (const name of dirEntries) {
    if (BACKUP_FILE_RE.test(name)) {
      try {
        const lst = await withOffsiteTimeout(
          lstat(join(explicitDir, name)),
          timeoutMs,
          OFFSITE_TIMEOUT_MESSAGE,
        );
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const invalidReason: BackupInvalidReason | undefined =
          lst.size === 0 ? "empty" : lst.size < 100 ? "invalid" : undefined;
        entries.push({
          filename: name,
          sizeBytes: lst.size,
          createdAt: (backupTime(name) ?? lst.mtime).toISOString(),
          ...(invalidReason ? { invalidReason } : {}),
          computerName: null,
          source,
          locationKey: locationKeyForBackup(source, name, null),
          mtimeMs: lst.mtimeMs,
        });
      } catch (err) {
        if (err instanceof B4WorkError) throw err;
        // Skip vanished or unreadable entries cleanly
      }
      continue;
    }

    if (!includeSubfolders || !isSafeComputerSubdirName(name)) continue;
    const subDir = join(explicitDir, name);
    let subDirLst: Awaited<ReturnType<typeof lstat>>;
    try {
      subDirLst = await withOffsiteTimeout(lstat(subDir), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      continue;
    }
    if (subDirLst.isSymbolicLink() || !subDirLst.isDirectory()) continue;

    let subNames: string[];
    try {
      subNames = (
        await withOffsiteTimeout(readdir(subDir), timeoutMs, OFFSITE_TIMEOUT_MESSAGE)
      ).filter((f) => BACKUP_FILE_RE.test(f));
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      continue;
    }
    for (const filename of subNames) {
      try {
        const lst = await withOffsiteTimeout(
          lstat(join(subDir, filename)),
          timeoutMs,
          OFFSITE_TIMEOUT_MESSAGE,
        );
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const invalidReason: BackupInvalidReason | undefined =
          lst.size === 0 ? "empty" : lst.size < 100 ? "invalid" : undefined;
        entries.push({
          filename,
          sizeBytes: lst.size,
          createdAt: (backupTime(filename) ?? lst.mtime).toISOString(),
          ...(invalidReason ? { invalidReason } : {}),
          computerName: name,
          source,
          locationKey: locationKeyForBackup(source, filename, name),
          mtimeMs: lst.mtimeMs,
        });
      } catch (err) {
        if (err instanceof B4WorkError) throw err;
        // Skip vanished or unreadable entries cleanly
      }
    }
  }
  void dbPath;
  return sortBackupEntries(entries);
}

/**
 * Strictly read-only lookup of backups in any folder (top-level legacy copies and 1-level
 * per-computer subfolders). Never writes to the folder and never modifies off-site settings.
 */
export function browseBackupsInFolder(
  rawDir: string,
  options: { homeDir?: string } = {},
): { dir: string; backups: BackupInfo[] } {
  const trimmed = rawDir.trim();
  if (trimmed) {
    const home = resolve(options.homeDir ?? homedir());
    const expanded =
      trimmed === "~"
        ? home
        : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
          ? join(home, trimmed.slice(2))
          : trimmed;
    if (expanded.startsWith(sep)) {
      ensureCloudMountRootExists(resolve(expanded), home);
    }
  }
  const safeDir = resolveSafeBackupBrowseDir(rawDir, options.homeDir);
  const backups = listBackups("", safeDir, { includeSubfolders: true, source: "folder" });
  return { dir: safeDir, backups };
}

/**
 * Async, strictly read-only lookup of backups in any folder ("Find backups in a folder…").
 * Never creates or writes files, and works on read-only disks such as USB sticks.
 */
export async function browseBackupsInFolderAsync(
  rawDir: string,
  options: { homeDir?: string; timeoutMs?: number } = {},
): Promise<{ dir: string; backups: BackupInfo[] }> {
  const timeoutMs = options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;
  const trimmed = rawDir.trim();
  if (trimmed) {
    const home = resolve(options.homeDir ?? homedir());
    const expanded =
      trimmed === "~"
        ? home
        : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
          ? join(home, trimmed.slice(2))
          : trimmed;
    if (expanded.startsWith(sep)) {
      await ensureCloudMountRootExistsAsync(resolve(expanded), home, timeoutMs);
    }
  }
  const safeDir = resolveSafeBackupBrowseDir(rawDir, options.homeDir);
  const backups = await listBackupsAsync("", safeDir, timeoutMs, {
    includeSubfolders: true,
    source: "folder",
  });
  return { dir: safeDir, backups };
}

/**
 * Validates a folder path for initial off-site backup configuration without creating anything.
 * Rejects relative paths, files, symlinks, B4Work's own data folder, unmounted cloud roots,
 * and paths whose immediate parent folder does not exist or cannot be written to.
 */
export function validateBackupOffsiteSetupDir(
  rawDir: string,
  dbPath?: string,
  options: { homeDir?: string } = {},
): string {
  return validateWritableUserFolderDir(rawDir, {
    dbPath,
    homeDir: options.homeDir,
    allowRelative: false,
    purpose: "backup-copy",
  }).dir;
}

type OffsiteFolderAccess = { ok: true } | { ok: false; reason: string };

function checkOffsiteBackupFolderAccess(
  config: BackupOffsiteConfig,
  options: { homeDir?: string; localBackupNames?: readonly string[] } = {},
): OffsiteFolderAccess {
  if (!config.dir) {
    return { ok: false, reason: "No off-site backup folder is configured." };
  }

  const home = resolve(options.homeDir ?? homedir());
  try {
    ensureCloudMountRootExists(config.dir, home);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  try {
    const lst = lstatSync(config.dir);
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        reason: "That folder is a link to another folder. Choose the real folder instead.",
      };
    }
    if (!lst.isDirectory()) {
      return { ok: false, reason: "That is a file, not a folder." };
    }
    if (!isReadableWritableDirectory(config.dir)) {
      return { ok: false, reason: "B4Work can't write to that folder." };
    }
    const expectedNonEmpty = config.lastSyncedAt !== null && (config.hasCopies ?? true);
    if (
      expectedNonEmpty &&
      isOffsiteDirEffectivelyEmpty(config.dir, options.localBackupNames, config.computerName)
    ) {
      return {
        ok: false,
        reason:
          "The folder for backup copies is empty, even though backups were copied there before.",
      };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (config.lastSyncedAt !== null) {
        return { ok: false, reason: "The folder for backup copies is gone." };
      }
      if (!isExistingDirectory(dirname(config.dir))) {
        return { ok: false, reason: "The folder above this one doesn't exist." };
      }
      return { ok: true };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function checkOffsiteBackupFolderAccessAsync(
  config: BackupOffsiteConfig,
  options: { homeDir?: string; localBackupNames?: readonly string[]; timeoutMs?: number } = {},
): Promise<OffsiteFolderAccess> {
  if (!config.dir) {
    return { ok: false, reason: "No off-site backup folder is configured." };
  }
  const timeoutMs = options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;
  const home = resolve(options.homeDir ?? homedir());
  try {
    await ensureCloudMountRootExistsAsync(config.dir, home, timeoutMs);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  try {
    const lst = await withOffsiteTimeout(lstat(config.dir), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        reason: "That folder is a link to another folder. Choose the real folder instead.",
      };
    }
    if (!lst.isDirectory()) {
      return { ok: false, reason: "That is a file, not a folder." };
    }
    if (!(await isReadableWritableDirectoryAsync(config.dir, timeoutMs))) {
      return { ok: false, reason: "B4Work can't write to that folder." };
    }
    const expectedNonEmpty = config.lastSyncedAt !== null && (config.hasCopies ?? true);
    if (
      expectedNonEmpty &&
      (await isOffsiteDirEffectivelyEmptyAsync(
        config.dir,
        options.localBackupNames ?? [],
        timeoutMs,
        config.computerName,
      ))
    ) {
      return {
        ok: false,
        reason:
          "The folder for backup copies is empty, even though backups were copied there before.",
      };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (config.lastSyncedAt !== null) {
        return { ok: false, reason: "The folder for backup copies is gone." };
      }
      if (!(await isReadableDirectoryAsync(dirname(config.dir), timeoutMs))) {
        return { ok: false, reason: "The folder above this one doesn't exist." };
      }
      return { ok: true };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export interface OffsiteBackupHealth {
  status: "ok" | "warn" | "fail";
  failingOverDay: boolean;
  since: string | null;
  message: string | null;
  accessible: boolean;
}

/**
 * Evaluates whether configured off-site backup copies are healthy, recently failing (< 24h),
 * or failing for more than a day (>= 24h). Shared by Today (bootstrap) and `b4work doctor`.
 */
export function evaluateOffsiteBackupHealth(
  config: BackupOffsiteConfig,
  options: {
    now?: Date;
    homeDir?: string;
    checkFilesystem?: boolean;
    localBackupNames?: readonly string[];
  } = {},
): OffsiteBackupHealth | null {
  if (!config.dir) return null;

  const now = options.now ?? new Date();
  const folderAccess: OffsiteFolderAccess =
    options.checkFilesystem === false
      ? { ok: true }
      : checkOffsiteBackupFolderAccess(config, {
          homeDir: options.homeDir,
          localBackupNames: options.localBackupNames,
        });

  const problemMessage = !folderAccess.ok ? folderAccess.reason : config.lastError;
  if (!problemMessage) {
    return {
      status: "ok",
      failingOverDay: false,
      since: null,
      message: null,
      accessible: true,
    };
  }

  const since =
    config.lastError && config.firstErrorAt
      ? config.firstErrorAt
      : (config.lastSyncedAt ?? config.firstErrorAt ?? null);
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const failingOverDay =
    since === null || Number.isNaN(sinceMs) || now.getTime() - sinceMs >= OFFSITE_FAILURE_ALERT_MS;

  return {
    status: failingOverDay ? "fail" : "warn",
    failingOverDay,
    since,
    message: problemMessage,
    accessible: folderAccess.ok,
  };
}

export function detectCloudBackupDestinations(
  options: { homeDir?: string; platform?: NodeJS.Platform } = {},
): DetectedBackupDestination[] {
  const home = resolve(options.homeDir ?? homedir());
  const platform = options.platform ?? process.platform;
  const destinations: DetectedBackupDestination[] = [];
  const seenPaths = new Set<string>();

  const pushUnique = (dest: DetectedBackupDestination) => {
    const key = dest.path.toLowerCase();
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    destinations.push(dest);
  };

  if (platform === "darwin") {
    const cloudStorage = join(home, "Library", "CloudStorage");
    if (isExistingDirectory(cloudStorage)) {
      let entries: string[] = [];
      try {
        entries = readdirSync(cloudStorage).sort();
      } catch {
        entries = [];
      }
      let gdriveCount = 0;
      let onedriveCount = 0;
      let dropboxCount = 0;

      for (const name of entries) {
        const full = join(cloudStorage, name);
        if (!isExistingDirectory(full)) continue;
        const lower = name.toLowerCase();

        if (lower.startsWith("googledrive")) {
          const myDrive = join(full, "My Drive");
          if (!isExistingDirectory(myDrive)) continue;
          gdriveCount += 1;
          const existingProjectsDir = join(myDrive, "Projects", "b4work-backups");
          const suggested = isExistingDirectory(existingProjectsDir)
            ? existingProjectsDir
            : join(myDrive, "B4Work Backups");
          pushUnique({
            id: `google_drive_${gdriveCount}`,
            kind: "google_drive",
            label: gdriveCount === 1 ? "Google Drive" : `Google Drive (${gdriveCount})`,
            path: suggested,
            available: true,
          });
        } else if (lower.startsWith("onedrive")) {
          onedriveCount += 1;
          pushUnique({
            id: `onedrive_${onedriveCount}`,
            kind: "onedrive",
            label: onedriveCount === 1 ? "OneDrive" : `OneDrive (${onedriveCount})`,
            path: join(full, "B4Work Backups"),
            available: true,
          });
        } else if (lower.startsWith("dropbox")) {
          dropboxCount += 1;
          pushUnique({
            id: `dropbox_${dropboxCount}`,
            kind: "dropbox",
            label: dropboxCount === 1 ? "Dropbox" : `Dropbox (${dropboxCount})`,
            path: join(full, "B4Work Backups"),
            available: true,
          });
        }
      }
    }

    const icloudRoot = join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
    if (isExistingDirectory(icloudRoot)) {
      pushUnique({
        id: "icloud_1",
        kind: "icloud",
        label: "iCloud Drive",
        path: join(icloudRoot, "B4Work Backups"),
        available: true,
      });
    }
  }

  // Cross-platform standard cloud folder roots (macOS legacy Dropbox, Linux, Windows)
  const genericRoots: Array<{
    id: string;
    kind: DetectedBackupDestination["kind"];
    label: string;
    dir: string;
  }> = [
    {
      id: "gdrive_home",
      kind: "google_drive",
      label: "Google Drive",
      dir: join(home, "Google Drive"),
    },
    { id: "onedrive_home", kind: "onedrive", label: "OneDrive", dir: join(home, "OneDrive") },
    { id: "dropbox_home", kind: "dropbox", label: "Dropbox", dir: join(home, "Dropbox") },
  ];
  for (const candidate of genericRoots) {
    if (!isExistingDirectory(candidate.dir)) continue;
    if (destinations.some((d) => d.kind === candidate.kind)) continue;
    pushUnique({
      id: candidate.id,
      kind: candidate.kind,
      label: candidate.label,
      path: join(candidate.dir, "B4Work Backups"),
      available: true,
    });
  }

  return destinations;
}

function hashFileSync(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

async function hashFileAsync(filePath: string, timeoutMs: number): Promise<string> {
  const op = new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
  return withOffsiteTimeout(op, timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
}

/** True when `filePath` is an intact SQLite database (not truncated, empty, or corrupt). */
function isCompleteSqliteFile(filePath: string): boolean {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 100) return false;
    if (!hasSqliteMagicHeader(filePath)) return false;
    return verifySqliteBackup(filePath).integrityOk;
  } catch {
    return false;
  }
}

function offsiteCollisionCandidates(filename: string, maxAttempts = 100): string[] {
  const candidates = [filename];
  const m =
    /^(b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.sqlite$/.exec(
      filename,
    );
  if (!m?.[1]) return candidates;
  const stem = m[1];
  const start = m[2] ? Number(m[2]) + 1 : 1;
  for (let i = start; i < start + maxAttempts; i += 1) {
    candidates.push(`${stem}-${i}.sqlite`);
  }
  return candidates;
}

async function copyFileAtomicAsync(
  srcPath: string,
  dstPath: string,
  timeoutMs: number,
): Promise<void> {
  const partialPath = `${dstPath}.${randomUUID().slice(0, 8)}.partial`;
  try {
    await withOffsiteTimeout(copyFile(srcPath, partialPath), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
    try {
      const targetLst = await withOffsiteTimeout(
        lstat(dstPath),
        timeoutMs,
        OFFSITE_TIMEOUT_MESSAGE,
      );
      if (targetLst.isSymbolicLink() || !targetLst.isFile()) {
        throw new B4WorkError(
          "VALIDATION",
          "Refusing to overwrite symlink or non-file in off-site folder",
        );
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await withOffsiteTimeout(rename(partialPath, dstPath), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
  } finally {
    try {
      await rm(partialPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Additively copies verified `b4work-*.sqlite` snapshots from the local backups
 * directory to a per-computer subfolder `<offsiteDir>/<computerName>/`, and copies
 * text attachments into shared `<offsiteDir>/files/`.
 * Never overwrites an existing complete backup with different contents, always copies via
 * `.partial` + rename, never copies tokens/live `state.sqlite`/logs/git repos, and never deletes
 * remote files.
 */
export async function syncBackupsToOffsiteDir(
  core: B4WorkCore,
  options: {
    targetDir?: string;
    computerName?: string;
    homeDir?: string;
    createIfMissing?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<BackupOffsiteSyncResult> {
  const backupsDir = getBackupsDir(core.dbPath);
  const { filesDir } = core;
  if (!backupsDir || !filesDir) {
    throw new B4WorkError("VALIDATION", "Backups are not available for an in-memory database");
  }

  const config = core.getBackupOffsiteConfig();
  const isExplicitTarget = options.targetDir !== undefined;
  const rawTarget = options.targetDir ?? config.dir;
  if (!rawTarget?.trim()) {
    throw new B4WorkError("VALIDATION", "No off-site backup folder is configured");
  }

  const computerName =
    options.computerName !== undefined
      ? validateComputerName(options.computerName)
      : (config.computerName ?? defaultComputerName());

  const timeoutMs = options.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS;
  const safeTarget = resolveSafeBackupCopyDir(rawTarget, core.dbPath, {
    homeDir: options.homeDir,
  });
  const home = resolve(options.homeDir ?? homedir());

  const localBackups = listBackups(core.dbPath, backupsDir, { includeSubfolders: false }).filter(
    isEligibleOffsiteBackup,
  );
  const localBackupNames = localBackups.map((entry) => entry.filename);

  const isConfiguredDir = !isExplicitTarget || safeTarget === config.dir;
  const alreadyEstablished =
    isConfiguredDir && !options.createIfMissing && config.lastSyncedAt !== null;
  const expectedNonEmpty = alreadyEstablished && (config.hasCopies ?? true);

  let createdFolder = false;
  let targetExists = false;
  try {
    const targetLst = await withOffsiteTimeout(
      lstat(safeTarget),
      timeoutMs,
      OFFSITE_TIMEOUT_MESSAGE,
    );
    targetExists = true;
    if (targetLst.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        "That folder is a link to another folder. Choose the real folder instead.",
      );
    }
    if (!targetLst.isDirectory()) {
      throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
    }
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") {
      throw new B4WorkError(
        "VALIDATION",
        "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
      );
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't write to that folder. Check its permissions, or choose another folder.",
      );
    }
    if (code !== "ENOENT") {
      throw translateFolderFsError(err, safeTarget, "write");
    }
  }

  if (!targetExists) {
    if (alreadyEstablished) {
      throw new B4WorkError(
        "VALIDATION",
        "The folder for backup copies is gone. Reconnect the disk or cloud drive, or choose another folder.",
      );
    }
    const parentDir = dirname(safeTarget);
    let parentIsDir = false;
    try {
      const parentStat = await withOffsiteTimeout(
        stat(parentDir),
        timeoutMs,
        OFFSITE_TIMEOUT_MESSAGE,
      );
      parentIsDir = parentStat.isDirectory();
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") {
        throw new B4WorkError(
          "VALIDATION",
          "B4Work can't create a folder there. Check its permissions, or choose another folder.",
        );
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw translateFolderFsError(err, safeTarget, "create");
      }
    }
    if (!parentIsDir) {
      throw new B4WorkError(
        "VALIDATION",
        "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
      );
    }
    await ensureCloudMountRootExistsAsync(safeTarget, home, timeoutMs);
    if (!(await isReadableWritableDirectoryAsync(parentDir, timeoutMs))) {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't create a folder there. Check its permissions, or choose another folder.",
      );
    }
    // Create only the final folder segment — never silently rebuild missing parent disks or mounts.
    try {
      await withOffsiteTimeout(mkdir(safeTarget), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
      createdFolder = true;
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") {
        throw new B4WorkError(
          "VALIDATION",
          "B4Work can't create a folder there. Check its permissions, or choose another folder.",
        );
      }
      if (code === "EEXIST") {
        const existingLst = await withOffsiteTimeout(
          lstat(safeTarget),
          timeoutMs,
          OFFSITE_TIMEOUT_MESSAGE,
        );
        if (existingLst.isSymbolicLink()) {
          throw new B4WorkError(
            "VALIDATION",
            "That folder is a link to another folder. Choose the real folder instead.",
          );
        }
        if (!existingLst.isDirectory()) {
          throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
        }
        if (!(await isReadableWritableDirectoryAsync(safeTarget, timeoutMs))) {
          throw new B4WorkError(
            "VALIDATION",
            "B4Work can't write to that folder. Check its permissions, or choose another folder.",
          );
        }
      } else {
        throw translateFolderFsError(err, safeTarget, "create");
      }
    }
  } else {
    await ensureCloudMountRootExistsAsync(safeTarget, home, timeoutMs);
    if (!(await isReadableWritableDirectoryAsync(safeTarget, timeoutMs))) {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't write to that folder. Check its permissions, or choose another folder.",
      );
    }
    if (
      expectedNonEmpty &&
      (await isOffsiteDirEffectivelyEmptyAsync(
        safeTarget,
        localBackupNames,
        timeoutMs,
        config.computerName,
      ))
    ) {
      throw new B4WorkError(
        "VALIDATION",
        "The folder for backup copies is empty, even though backups were copied there before. Check that the disk or cloud drive is connected, or save the folder again in Settings.",
      );
    }
  }

  const computerDir = join(safeTarget, computerName);
  assertInsideRoot(safeTarget, computerDir);
  let computerDirExists = false;
  try {
    const computerLst = await withOffsiteTimeout(
      lstat(computerDir),
      timeoutMs,
      OFFSITE_TIMEOUT_MESSAGE,
    );
    computerDirExists = true;
    if (computerLst.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        `Refusing to copy backups through symbolic link folder “${computerName}”.`,
      );
    }
    if (!computerLst.isDirectory()) {
      throw new B4WorkError(
        "VALIDATION",
        `Can't create computer folder “${computerName}” because a file with that name already exists there.`,
      );
    }
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw translateFolderFsError(err, safeTarget, "write");
    }
  }
  if (!computerDirExists) {
    try {
      await withOffsiteTimeout(mkdir(computerDir), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw translateFolderFsError(err, safeTarget, "write");
      }
    }
  }

  const copied: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ filename: string; error: string }> = [];

  for (const entry of localBackups) {
    if (!isValidBackupFilename(entry.filename)) continue;
    const srcPath = join(backupsDir, entry.filename);

    try {
      let srcHash: string | null = null;
      const getSrcHash = async (): Promise<string> => {
        if (srcHash === null) srcHash = await hashFileAsync(srcPath, timeoutMs);
        return srcHash;
      };

      let resolvedAction:
        | { kind: "skip" }
        | { kind: "copy"; dstFilename: string; dstPath: string }
        | { kind: "fail"; error: string } = {
        kind: "fail",
        error: "Too many conflicting backup files with the same timestamp in off-site folder",
      };

      const candidates = offsiteCollisionCandidates(entry.filename);
      for (const candidateFilename of candidates) {
        const candidatePath = join(computerDir, candidateFilename);

        let existingDstStat: Awaited<ReturnType<typeof lstat>> | null = null;
        try {
          existingDstStat = await withOffsiteTimeout(
            lstat(candidatePath),
            timeoutMs,
            OFFSITE_TIMEOUT_MESSAGE,
          );
        } catch (err) {
          if (err instanceof B4WorkError) throw err;
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }

        if (!existingDstStat) {
          resolvedAction = { kind: "copy", dstFilename: candidateFilename, dstPath: candidatePath };
          break;
        }

        if (existingDstStat.isSymbolicLink() || !existingDstStat.isFile()) {
          resolvedAction = {
            kind: "fail",
            error: "Refusing to overwrite symlink or non-file in off-site folder",
          };
          break;
        }

        if (existingDstStat.size === entry.sizeBytes) {
          const [sHash, dHash] = await Promise.all([
            getSrcHash(),
            hashFileAsync(candidatePath, timeoutMs),
          ]);
          if (sHash === dHash) {
            resolvedAction = { kind: "skip" };
            break;
          }
        }

        // Existing file has different contents: never overwrite a complete SQLite backup;
        // atomically replace a broken/truncated/non-SQLite partial copy.
        if (isCompleteSqliteFile(candidatePath)) {
          continue;
        }

        resolvedAction = { kind: "copy", dstFilename: candidateFilename, dstPath: candidatePath };
        break;
      }

      if (resolvedAction.kind === "skip") {
        skipped.push(entry.filename);
        continue;
      }
      if (resolvedAction.kind === "fail") {
        failed.push({ filename: entry.filename, error: resolvedAction.error });
        continue;
      }

      const check = verifySqliteBackup(srcPath);
      if (!check.ok) {
        failed.push({
          filename: entry.filename,
          error: check.errors[0] ?? "Snapshot failed integrity verification",
        });
        continue;
      }

      await copyFileAtomicAsync(srcPath, resolvedAction.dstPath, timeoutMs);
      copied.push(resolvedAction.dstFilename);
    } catch (err) {
      const fsMessage = describeFolderFsError(err, safeTarget, "write");
      failed.push({
        filename: entry.filename,
        error: fsMessage ?? (err instanceof Error ? err.message : String(err)),
      });
    }
  }

  const files = await withOffsiteTimeout(
    copyNewFiles(filesDir, join(safeTarget, "files")),
    timeoutMs,
    OFFSITE_TIMEOUT_MESSAGE,
  );
  failed.push(...files.failed);

  const syncedAt = core.nowIso();
  const hasCopies =
    copied.length > 0 ||
    skipped.length > 0 ||
    files.copied > 0 ||
    !(await isOffsiteDirEffectivelyEmptyAsync(
      safeTarget,
      localBackupNames,
      timeoutMs,
      computerName,
    ));
  if (!options.targetDir || safeTarget === config.dir) {
    core.recordBackupOffsiteSync({
      syncedAt,
      error: failed[0] ? `${failed.length} not copied. ${failed[0].error}` : null,
      hasCopies,
    });
  }

  return {
    targetDir: safeTarget,
    copied,
    skipped,
    copiedFiles: files.copied,
    failed,
    syncedAt,
    createdFolder,
  };
}

function filterOnlyOffsiteSync(
  offsiteEntries: readonly BackupInfo[],
  localDir: string | null,
  offsiteDir: string,
  localByName: ReadonlyMap<string, BackupInfo>,
  thisComputer: string,
): BackupInfo[] {
  const result: BackupInfo[] = [];
  for (const entry of offsiteEntries) {
    if (entry.computerName === thisComputer) {
      const localMatch = localByName.get(entry.filename);
      if (localMatch && localMatch.sizeBytes === entry.sizeBytes) continue;
      result.push(entry);
      continue;
    }
    if (entry.computerName) {
      // Backups from another computer's subfolder never duplicate this computer's local backups.
      result.push(entry);
      continue;
    }
    // Legacy top-level offsite file: hide only if it is identical to a local backup of the same name.
    const localMatch = localByName.get(entry.filename);
    if (localMatch && localMatch.sizeBytes === entry.sizeBytes && localDir) {
      try {
        if (
          hashFileSync(join(localDir, entry.filename)) ===
          hashFileSync(join(offsiteDir, entry.filename))
        ) {
          continue;
        }
      } catch {
        // Keep visible if comparison fails
      }
    }
    result.push(entry);
  }
  return result;
}

async function filterOnlyOffsiteAsync(
  offsiteEntries: readonly BackupInfo[],
  localDir: string | null,
  offsiteDir: string,
  localByName: ReadonlyMap<string, BackupInfo>,
  thisComputer: string,
  timeoutMs: number,
): Promise<BackupInfo[]> {
  const result: BackupInfo[] = [];
  for (const entry of offsiteEntries) {
    if (entry.computerName === thisComputer) {
      const localMatch = localByName.get(entry.filename);
      if (localMatch && localMatch.sizeBytes === entry.sizeBytes) continue;
      result.push(entry);
      continue;
    }
    if (entry.computerName) {
      result.push(entry);
      continue;
    }
    const localMatch = localByName.get(entry.filename);
    if (localMatch && localMatch.sizeBytes === entry.sizeBytes && localDir) {
      try {
        const [localHash, remoteHash] = await Promise.all([
          hashFileAsync(join(localDir, entry.filename), timeoutMs),
          hashFileAsync(join(offsiteDir, entry.filename), timeoutMs),
        ]);
        if (localHash === remoteHash) continue;
      } catch {
        // Keep visible if comparison fails
      }
    }
    result.push(entry);
  }
  return result;
}

export function getBackupOffsiteStatus(
  core: B4WorkCore,
  options: { homeDir?: string; platform?: NodeJS.Platform; noDialogs?: boolean } = {},
): BackupOffsiteStatus {
  let config: BackupOffsiteConfig;
  try {
    config = core.getBackupOffsiteConfig();
  } catch (err) {
    if (!isDatabaseCorruptionError(err)) throw err;
    config = parseBackupOffsiteConfig(null);
  }
  const thisComputer = config.computerName ?? defaultComputerName();
  const destinations = detectCloudBackupDestinations(options);
  const localDir = getBackupsDir(core.dbPath);
  const localBackups = listBackups(core.dbPath).filter(isEligibleOffsiteBackup);
  const localBackupNames = localBackups.map((b) => b.filename);
  const localByName = new Map(localBackups.map((b) => [b.filename, b]));
  const files = core.filesDir ? listFiles(core.filesDir) : [];
  const { totalFilesBytes } = getStoredFilesTotals(core.filesDir);
  const platform = options.platform ?? process.platform;
  const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";

  let destinationAccessible = false;
  let syncedFiles = 0;
  const syncedFilenames: string[] = [];
  let onlyOffsite: BackupInfo[] = [];

  if (config.dir) {
    const access = checkOffsiteBackupFolderAccess(config, {
      homeDir: options.homeDir,
      localBackupNames,
    });
    destinationAccessible = access.ok;
    if (destinationAccessible && existsSync(config.dir)) {
      for (const entry of localBackups) {
        const dstPath = join(config.dir, thisComputer, entry.filename);
        try {
          const lst = lstatSync(dstPath);
          if (!lst.isSymbolicLink() && lst.isFile() && lst.size === entry.sizeBytes) {
            syncedFilenames.push(entry.filename);
          }
        } catch {
          // Not copied yet
        }
      }
      const filesThere = files.length > 0 ? new Set(listFiles(join(config.dir, "files"))) : null;
      syncedFiles = filesThere ? files.filter((name) => filesThere.has(name)).length : 0;
      const allOffsite = listBackups(core.dbPath, config.dir, {
        includeSubfolders: true,
        source: "offsite",
      });
      onlyOffsite = filterOnlyOffsiteSync(
        allOffsite,
        localDir,
        config.dir,
        localByName,
        thisComputer,
      );
    }
  }

  return {
    config,
    destinations,
    syncedFilenames,
    onlyOffsite,
    totalLocalCount: localBackups.length,
    syncedCount: syncedFilenames.length,
    totalFiles: files.length,
    totalFilesBytes,
    syncedFiles,
    destinationAccessible,
    canPickFolder: platform === "darwin" && !dialogsDisabled,
  };
}

/**
 * Non-blocking async variant of `getBackupOffsiteStatus` for HTTP routes so a slow or
 * TCC-blocked cloud folder can never freeze the daemon's event loop.
 */
export async function getBackupOffsiteStatusAsync(
  core: B4WorkCore,
  options: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    noDialogs?: boolean;
  } = {},
): Promise<BackupOffsiteStatus> {
  let config: BackupOffsiteConfig;
  try {
    config = core.getBackupOffsiteConfig();
  } catch (err) {
    if (!isDatabaseCorruptionError(err)) throw err;
    config = parseBackupOffsiteConfig(null);
  }
  const thisComputer = config.computerName ?? defaultComputerName();
  const destinations = detectCloudBackupDestinations(options);
  const localDir = getBackupsDir(core.dbPath);
  const localBackups = listBackups(core.dbPath).filter(isEligibleOffsiteBackup);
  const localBackupNames = localBackups.map((b) => b.filename);
  const localByName = new Map(localBackups.map((b) => [b.filename, b]));
  const files = core.filesDir ? listFiles(core.filesDir) : [];
  const { totalFilesBytes } = getStoredFilesTotals(core.filesDir);
  const platform = options.platform ?? process.platform;
  const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
  const timeoutMs = options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;

  let destinationAccessible = false;
  let syncedFiles = 0;
  const syncedFilenames: string[] = [];
  let onlyOffsite: BackupInfo[] = [];

  if (config.dir) {
    const access = await checkOffsiteBackupFolderAccessAsync(config, {
      homeDir: options.homeDir,
      localBackupNames,
      timeoutMs,
    });
    destinationAccessible = access.ok;
    if (destinationAccessible) {
      for (const entry of localBackups) {
        const dstPath = join(config.dir, thisComputer, entry.filename);
        try {
          const lst = await withOffsiteTimeout(lstat(dstPath), timeoutMs, OFFSITE_TIMEOUT_MESSAGE);
          if (!lst.isSymbolicLink() && lst.isFile() && lst.size === entry.sizeBytes) {
            syncedFilenames.push(entry.filename);
          }
        } catch {
          // Not copied yet or timed out
        }
      }
      if (files.length > 0) {
        try {
          const filesThere = new Set(
            await withOffsiteTimeout(
              listFilesAsync(join(config.dir, "files")),
              timeoutMs,
              OFFSITE_TIMEOUT_MESSAGE,
            ),
          );
          syncedFiles = files.filter((name) => filesThere.has(name)).length;
        } catch {
          syncedFiles = 0;
        }
      }
      try {
        const allOffsite = await listBackupsAsync(core.dbPath, config.dir, timeoutMs, {
          includeSubfolders: true,
          source: "offsite",
        });
        onlyOffsite = await filterOnlyOffsiteAsync(
          allOffsite,
          localDir,
          config.dir,
          localByName,
          thisComputer,
          timeoutMs,
        );
      } catch {
        // Keep status responsive even if cloud-drive directory enumeration stalls
        onlyOffsite = [];
      }
    }
  }

  return {
    config,
    destinations,
    syncedFilenames,
    onlyOffsite,
    totalLocalCount: localBackups.length,
    syncedCount: syncedFilenames.length,
    totalFiles: files.length,
    totalFilesBytes,
    syncedFiles,
    destinationAccessible,
    canPickFolder: platform === "darwin" && !dialogsDisabled,
  };
}
