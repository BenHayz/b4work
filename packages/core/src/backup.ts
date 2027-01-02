import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  agentRefName,
  B4WORK_VERSION,
  type BackupAwareness,
  type BackupEncryptionMigrationResult,
  type BackupExistingCopiesAction,
  type BackupInfo,
  type BackupOffsiteConfig,
  type BackupOffsiteCopyProgress,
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
  readItemStartTime,
  readSpaceAgentInstructions,
  type ScheduledRoutine,
  type SmartView,
  type StandingOrder,
  type UnencryptedOffsiteSummary,
  type UserPageTemplate,
} from "@b4work/contracts";
import { describeHowOften, formatHabitAmount } from "@b4work/contracts/habits";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import {
  type BackupEncryptionKeyRecord,
  createBackupKeyRecord,
  decryptBackupFileToPathSync,
  deleteBackupKeyFile,
  encryptedAttachmentFilename,
  hasBackupKeyFile,
  inspectBackupFileMeta,
  inspectEncryptedHeaderSync,
  isBackupCryptoError,
  minEncryptedAttachmentSize,
  minEncryptedBackupSize,
  readBackupKeyFile,
  toWorkerEncryptionMaterial,
  writeBackupKeyFile,
} from "./backupCrypto.ts";
import { EMAIL_SETTINGS_KEY } from "./email.ts";
import { B4WorkError, isB4WorkError } from "./errors.ts";
import { listFilesWithSizes } from "./files.ts";
import {
  assertInsideRoot,
  ensureCloudMountRootExists,
  isExistingDirectory,
  isReadableWritableDirectory,
  resolveSafeBackupBrowseDir,
  validateWritableUserFolderDir,
} from "./mirrorPaths.ts";
import {
  BACKUP_FILE_RE,
  backupTime,
  hasSqliteMagicHeader,
  IGNORED_OS_METADATA,
  isEncryptedBackupFilename,
  isSafeComputerSubdirName,
  isValidBackupFilename,
  locationKeyForBackup,
  OFFSITE_IO_TIMEOUT_MS,
  OFFSITE_NOT_ANSWERING_MESSAGE,
  OFFSITE_STATUS_TIMEOUT_MS,
  sortBackupEntries,
  stripEncryptedBackupSuffix,
} from "./offsiteCommon.ts";
import {
  type BackupsDoneEvent,
  type FirstBackupLandedEvent,
  getActiveOffsiteSyncProgress,
  isOffsiteFolderHanging,
  normalizeOffsiteFolderKey,
  runOffsiteApplyEncryptionInWorker,
  runOffsiteBrowseInWorker,
  runOffsiteInspectUnencryptedInWorker,
  runOffsiteStatusInWorker,
  runOffsiteValidateSetupInWorker,
  startOffsiteSyncInWorker,
} from "./offsiteWorkerClient.ts";
import { MORNING_REMINDER_LAST_SENT_KEY, TIMED_ITEM_REMINDERS_SENT_KEY } from "./reminders.ts";
import { prepareLiveSqliteInspection } from "./sqliteSnapshot.ts";
import {
  prepareIsolatedSqliteInspection,
  REQUIRED_SCHEMA_TABLES,
  verifyFts5Tables,
} from "./sqliteVerify.ts";
import {
  formatDisplayPath,
  isDatabaseCorruptionError,
  isPathOwnedByOtherAccount,
} from "./storageErrors.ts";
import { T3_MEMORY_KEY, T3_SETTINGS_KEY } from "./t3Settings.ts";
import { UPDATE_CACHE_KEY, UPDATE_SETTINGS_KEY } from "./updateSettings.ts";

export { isSafeComputerSubdirName, isValidBackupFilename };

const PARTIAL_BACKUP_FILE_RE =
  /^b4work-(?:pre-restore-(?:corrupt-)?|before-upgrade-)?\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.sqlite\.partial$/;
const PRE_RESTORE_PREFIX = "b4work-pre-restore-";
const DAMAGED_PRE_RESTORE_PREFIX = "b4work-pre-restore-corrupt-";
const BEFORE_UPGRADE_PREFIX = "b4work-before-upgrade-";
const DEFAULT_MAX_PER_DAY_BACKUPS = 3;
const DEFAULT_PRE_RESTORE_BACKUP_DAYS = 14;
const STALE_PARTIAL_AGE_MS = 60 * 60 * 1000;
export const LOCAL_BACKUP_FAILURE_ALERT_MS = 24 * 60 * 60 * 1000;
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

const DEFAULT_COMPUTER_NAME = "This computer";
const MAX_COMPUTER_NAME_LEN = 64;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const UNSAFE_COMPUTER_NAME_CHARS_RE = /[/\\:*?"<>|\p{Cc}\p{Cf}]/u;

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
    !backup.encrypted &&
    !isEncryptedBackupFilename(backup.filename) &&
    !backup.invalidReason
  );
}

function isEligibleOffsiteBackup(backup: BackupInfo): boolean {
  return (
    !isDamagedBackupFilename(backup.filename) &&
    !backup.encrypted &&
    !isEncryptedBackupFilename(backup.filename) &&
    !backup.invalidReason
  );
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
    checkDb.exec("PRAGMA busy_timeout = 5000;");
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

  const freshBackup = input.createFreshBackup
    ? createSqliteBackup(core, { dedupWindowMs: 0 })
    : null;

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
        const { encrypted, invalidReason } = inspectBackupFileMeta(fullPath, lst.size, name, true);
        entries.push({
          filename: name,
          sizeBytes: lst.size,
          createdAt: (backupTime(name) ?? lst.mtime).toISOString(),
          ...(encrypted ? { encrypted: true } : {}),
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
        const { encrypted, invalidReason } = inspectBackupFileMeta(
          fullPath,
          lst.size,
          filename,
          true,
        );
        const entrySource = source ?? "offsite";
        entries.push({
          filename,
          sizeBytes: lst.size,
          createdAt: (backupTime(filename) ?? lst.mtime).toISOString(),
          ...(encrypted ? { encrypted: true } : {}),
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

/** Window within which an unchanged DB returns the just-created backup instead of duplicating it. */
export const BACKUP_DEDUP_WINDOW_MS = 5_000;

interface RecentRegularBackup {
  dir: string;
  fingerprint: string;
  createdAtMs: number;
  ino: bigint;
  mtimeNs: bigint;
  backup: BackupInfo;
}

const lastRegularBackupByCore = new WeakMap<B4WorkCore, RecentRegularBackup>();

function isLiveDatabaseQuickCheckOk(core: B4WorkCore): boolean {
  try {
    const row = core.conn.db.prepare("PRAGMA quick_check(1);").get() as
      | { quick_check?: string }
      | undefined;
    return row?.quick_check === "ok";
  } catch {
    return false;
  }
}

export function createSqliteBackup(
  core: B4WorkCore,
  options: { targetDir?: string; maxBackups?: number; dedupWindowMs?: number } = {},
): BackupInfo {
  const dir = options.targetDir ?? getBackupsDir(core.dbPath);
  if (!dir) {
    throw new B4WorkError("VALIDATION", "Cannot create file backup for an in-memory database");
  }

  const now = new Date(core.nowIso());
  const nowMs = now.getTime();
  const dedupWindowMs = options.dedupWindowMs ?? 0;
  const fingerprint = core.conn.getChangeFingerprint();
  if (dedupWindowMs > 0) {
    const recent = lastRegularBackupByCore.get(core);
    if (
      recent &&
      recent.dir === dir &&
      recent.fingerprint === fingerprint &&
      nowMs >= recent.createdAtMs &&
      nowMs - recent.createdAtMs <= dedupWindowMs
    ) {
      const existingPath = join(dir, recent.backup.filename);
      try {
        const st = statSync(existingPath, { bigint: true });
        if (
          st.isFile() &&
          st.ino === recent.ino &&
          st.mtimeNs === recent.mtimeNs &&
          st.size === BigInt(recent.backup.sizeBytes) &&
          st.size > 0n &&
          isLiveDatabaseQuickCheckOk(core)
        ) {
          return recent.backup;
        }
      } catch {
        // Backup was removed or replaced; create a fresh one below.
      }
    }
  }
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
  const bigStat = statSync(fullPath, { bigint: true });
  const created: BackupInfo = {
    filename,
    sizeBytes: stat.size,
    createdAt: (backupTime(filename) ?? stat.mtime).toISOString(),
  };
  lastRegularBackupByCore.set(core, {
    dir,
    fingerprint,
    createdAtMs: nowMs,
    ino: bigStat.ino,
    mtimeNs: bigStat.mtimeNs,
    backup: created,
  });
  return created;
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

export interface VerifyBackupOptions {
  password?: string;
  /** Path to this computer's database so its local `0600` `backup.key` can be tried automatically. */
  dbPath?: string;
  keyRecord?: BackupEncryptionKeyRecord | null;
  /** Copy `-wal`/`-shm` sidecars safely (true only for live WAL DBs; false for standalone backups). */
  includeSidecars?: boolean;
  /** Size above which verification uses a CoW clone before falling back to read-only (default 200 MiB). */
  copyThresholdBytes?: number;
  /** Set false in tests to deterministically exercise the read-only fallback path on CoW filesystems. */
  allowCowClone?: boolean;
  maxWalBytes?: number;
  maxShmBytes?: number;
}

/**
 * Strictly non-mutating SQLite snapshot verifier (supporting both plain SQLite backups and
 * password-encrypted off-site `.sqlite.enc` backups).
 * Copies (or decrypts) the snapshot into an isolated temp directory before running integrity, FK,
 * schema, and FTS5 checks, and always cleans up the temp directory in `finally`.
 */
export function verifySqliteBackup(
  filePath: string,
  options: VerifyBackupOptions = {},
): BackupVerifyResult {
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
  const inspectedEnc = inspectEncryptedHeaderSync(absPath);
  const isEncrypted = inspectedEnc.isEncrypted || isEncryptedBackupFilename(basename(absPath));

  if (isEncrypted) {
    if (!inspectedEnc.isEncrypted) {
      return {
        ok: false,
        filePath: absPath,
        sizeBytes,
        encrypted: true,
        integrityOk: false,
        foreignKeysOk: false,
        fts5Ok: false,
        schemaValid: false,
        counts: emptyCounts,
        errors: ["This encrypted backup file is damaged or has been changed."],
      };
    }
    if (!inspectedEnc.valid) {
      return {
        ok: false,
        filePath: absPath,
        sizeBytes,
        encrypted: true,
        integrityOk: false,
        foreignKeysOk: false,
        fts5Ok: false,
        schemaValid: false,
        counts: emptyCounts,
        errors: [inspectedEnc.error],
      };
    }

    const decryptTempDir = mkdtempSync(join(tmpdir(), "b4work-verify-enc-"));
    try {
      const keyRecord =
        options.keyRecord !== undefined
          ? options.keyRecord
          : options.dbPath
            ? readBackupKeyFile(options.dbPath)
            : null;
      const decryptedPath = join(decryptTempDir, "decrypted.sqlite");
      decryptBackupFileToPathSync(absPath, decryptedPath, {
        password: options.password,
        keyRecord,
      });
      const inner = verifySqliteBackup(decryptedPath, {
        includeSidecars: false,
        copyThresholdBytes: options.copyThresholdBytes,
        allowCowClone: options.allowCowClone,
      });
      return {
        ...inner,
        filePath: absPath,
        sizeBytes,
        encrypted: true,
      };
    } catch (err) {
      if (isBackupCryptoError(err)) {
        return {
          ok: false,
          filePath: absPath,
          sizeBytes,
          encrypted: true,
          ...(err.reason === "PASSWORD_REQUIRED" || err.reason === "WRONG_PASSWORD"
            ? { passwordRequired: true }
            : {}),
          ...(err.reason === "WRONG_PASSWORD" ? { wrongPassword: true } : {}),
          integrityOk: false,
          foreignKeysOk: false,
          fts5Ok: false,
          schemaValid: false,
          counts: emptyCounts,
          errors: [err.message],
        };
      }
      return {
        ok: false,
        filePath: absPath,
        sizeBytes,
        encrypted: true,
        integrityOk: false,
        foreignKeysOk: false,
        fts5Ok: false,
        schemaValid: false,
        counts: emptyCounts,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    } finally {
      try {
        rmSync(decryptTempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup race
      }
    }
  }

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
  let fts5DeepCheckSkipped = false;
  let schemaValid = false;
  let counts = { ...emptyCounts };

  let inspection: ReturnType<typeof prepareIsolatedSqliteInspection> | null = null;
  let db: DatabaseSync | null = null;

  try {
    // Standalone backup files never copy `-wal`/`-shm` sidecars; live DB callers opt in explicitly
    // and snapshot cleanly via SQLite `VACUUM INTO` (never copying `-shm`).
    inspection = options.includeSidecars
      ? prepareLiveSqliteInspection(absPath, {
          tempPrefix: "b4work-verify-",
          copyThresholdBytes: options.copyThresholdBytes,
          allowCowClone: options.allowCowClone,
          maxWalBytes: options.maxWalBytes,
          maxShmBytes: options.maxShmBytes,
          fallbackToRawCopyOnCorrupt: true,
        })
      : prepareIsolatedSqliteInspection(absPath, {
          tempPrefix: "b4work-verify-",
          includeSidecars: false,
          copyThresholdBytes: options.copyThresholdBytes,
          allowCowClone: options.allowCowClone,
          maxWalBytes: options.maxWalBytes,
          maxShmBytes: options.maxShmBytes,
        });

    db = inspection.readOnly
      ? new DatabaseSync(inspection.targetPath, { readOnly: true })
      : new DatabaseSync(inspection.targetPath);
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

    const fts = verifyFts5Tables(db, tables, { readOnly: inspection.readOnly });
    fts5Ok = fts.ok;
    fts5DeepCheckSkipped = fts.deepCheckSkipped;
    if (fts.errors.length > 0) {
      errors.push(...fts.errors);
    }

    counts = {
      spaces: safeTableCount(db, tables, "spaces", "deleted_at IS NULL"),
      lists: safeTableCount(
        db,
        tables,
        tables.has("lists") ? "lists" : "projects",
        "deleted_at IS NULL",
      ),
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
    inspection?.cleanup();
  }

  return {
    ok: integrityOk && foreignKeysOk && fts5Ok && schemaValid && errors.length === 0,
    filePath: absPath,
    sizeBytes,
    integrityOk,
    foreignKeysOk,
    fts5Ok,
    ...(fts5DeepCheckSkipped ? { fts5DeepCheckSkipped: true } : {}),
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
  lists?: ReturnType<B4WorkCore["listAllListsForExport"]>;
  labels: Label[];
  cycles: ReturnType<B4WorkCore["listAllCyclesForExport"]>;
  items: ReturnType<B4WorkCore["listItems"]>;
  itemComments: ItemComment[];
  pages: ReturnType<B4WorkCore["listPages"]>;
  pageRevisions?: ReturnType<B4WorkCore["listAllPageRevisionsForExport"]>;
  habits: Array<{
    habit: ReturnType<B4WorkCore["listHabits"]>[number]["habit"];
    entries: Array<{ dateKey: string; completed: boolean; value?: number | null; note: string }>;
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
  for (const key of [
    ...COMPUTER_SETTING_KEYS,
    "last_restore",
    MORNING_REMINDER_LAST_SENT_KEY,
    TIMED_ITEM_REMINDERS_SENT_KEY,
  ]) {
    delete appState[key];
  }
  const smartViews = core.listSmartViews();
  const pageTemplates = core.listAllUserPageTemplatesForExport();
  const spaces: ExportedSpace[] = core
    .listSpacesWithMeta()
    .map(({ modules: _modules, ...rest }) => rest);
  const lists = core.listAllListsForExport();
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
    lists,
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
      lines.push(
        `### ${entry.space.name} (${entry.space.template}${entry.space.archivedAt ? ", archived" : ""})`,
      );
      if (entry.space.description) lines.push(entry.space.description);
      if (entry.lists && entry.lists.length > 0) {
        const listSummary = entry.lists
          .map((l) => `${l.name}${l.archivedAt ? " (archived)" : ""}`)
          .join(", ");
        lines.push(`- Lists: ${listSummary}`);
      }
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
      const startTime = readItemStartTime(item.meta);
      if (item.scheduledFor) meta.push(`scheduled:${item.scheduledFor}`);
      if (startTime) meta.push(`at:${startTime}`);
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
      const parts = [describeHowOften(h.habit.targetPerWeek).toLowerCase()];
      if (h.habit.dailyTarget !== null) {
        parts.push(`${formatHabitAmount(h.habit.dailyTarget, h.habit.unit)}/day`);
      }
      parts.push(`done on ${doneCount} ${doneCount === 1 ? "day" : "days"}`);
      lines.push(`- **${h.habit.title}** (${parts.join(", ")})`);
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

export function parseBackupOffsiteConfig(raw: unknown): BackupOffsiteConfig {
  const fallbackComputerName = defaultComputerName();
  const empty: BackupOffsiteConfig = {
    dir: null,
    autoCopy: true,
    computerName: fallbackComputerName,
    encrypt: false,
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
  const encrypt = typeof obj.encrypt === "boolean" ? obj.encrypt : false;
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
    encrypt,
    lastSyncedAt,
    lastError,
    firstErrorAt,
    ...(hasCopies !== undefined ? { hasCopies } : {}),
  };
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
    const namesToCheck = [name, `${name}.enc`];
    if (computerName && isSafeComputerSubdirName(computerName)) {
      for (const candidate of namesToCheck) {
        try {
          const subSt = lstatSync(join(dirPath, computerName, candidate));
          if (!subSt.isSymbolicLink() && subSt.isFile()) return true;
        } catch {
          // Not in per-computer subfolder yet
        }
      }
    }
    for (const candidate of namesToCheck) {
      try {
        const st = lstatSync(join(dirPath, candidate));
        if (!st.isSymbolicLink() && st.isFile()) return true;
      } catch {
        // Not present at legacy root either
      }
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
 * Executes inside an isolated killable child process so hanging network or cloud drives never
 * exhaust the daemon's libuv threads.
 */
export async function browseBackupsInFolderAsync(
  rawDir: string,
  options: { homeDir?: string; timeoutMs?: number } = {},
): Promise<{ dir: string; backups: BackupInfo[] }> {
  return runOffsiteBrowseInWorker({
    rawDir,
    homeDir: options.homeDir,
    timeoutMs: options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS,
  });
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

/** Async worker-isolated variant of `validateBackupOffsiteSetupDir` for HTTP routes. */
export async function validateBackupOffsiteSetupDirAsync(
  rawDir: string,
  dbPath?: string,
  options: { homeDir?: string; timeoutMs?: number } = {},
): Promise<string> {
  const res = await runOffsiteValidateSetupInWorker({
    rawDir,
    dbPath,
    homeDir: options.homeDir,
    timeoutMs: options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS,
  });
  return res.dir;
}

type OffsiteFolderAccess = { ok: true } | { ok: false; reason: string };

function checkOffsiteBackupFolderAccess(
  config: BackupOffsiteConfig,
  options: { homeDir?: string; localBackupNames?: readonly string[] } = {},
): OffsiteFolderAccess {
  if (!config.dir) {
    return { ok: false, reason: "No off-site backup folder is configured." };
  }

  if (isOffsiteFolderHanging(config.dir, options.homeDir)) {
    return { ok: false, reason: OFFSITE_NOT_ANSWERING_MESSAGE };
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

export interface StartOffsiteBackupSyncOptions {
  targetDir?: string;
  computerName?: string;
  homeDir?: string;
  createIfMissing?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** When true, records final sync success/partial failures on `core` once the worker completes. */
  recordSync?: boolean;
  /** Explicit encryption override (used during first-time encrypted folder setup before saving config). */
  encrypt?: boolean;
  keyRecord?: BackupEncryptionKeyRecord | null;
}

export interface OffsiteBackupSyncSession {
  readonly id: string;
  readonly isJoined: boolean;
  getProgress(): BackupOffsiteCopyProgress;
  getBackupsDone(): BackupsDoneEvent | null;
  getFirstBackupLanded(): FirstBackupLandedEvent | null;
  onFirstBackupLanded(cb: (ev: FirstBackupLandedEvent) => void): () => void;
  onProgress(cb: (progress: BackupOffsiteCopyProgress) => void): () => void;
  readonly backupsDonePromise: Promise<BackupsDoneEvent>;
  readonly completionPromise: Promise<BackupOffsiteSyncResult>;
}

const syncResultPromises = new Map<string, Promise<BackupOffsiteSyncResult>>();

/**
 * Starts (or joins an already-running single-flight) off-site backup sync in an isolated killable
 * child process. Exposes stage events so callers can save the off-site folder as soon as the first
 * backup lands while attached pictures/files copy with live progress and a progress-resetting
 * 15-second inactivity timeout.
 */
export function startOffsiteBackupSync(
  core: B4WorkCore,
  options: StartOffsiteBackupSyncOptions = {},
): OffsiteBackupSyncSession {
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
  const localBackups = listBackups(core.dbPath, backupsDir, { includeSubfolders: false }).filter(
    isEligibleOffsiteBackup,
  );
  const localFiles = listFilesWithSizes(filesDir);

  const isConfiguredDir =
    !isExplicitTarget ||
    (config.dir !== null &&
      normalizeOffsiteFolderKey(rawTarget, options.homeDir) ===
        normalizeOffsiteFolderKey(config.dir, options.homeDir));
  const alreadyEstablished =
    isConfiguredDir && !options.createIfMissing && config.lastSyncedAt !== null;
  const expectedNonEmpty = alreadyEstablished && (config.hasCopies ?? true);
  const encryptEnabled = options.encrypt !== undefined ? options.encrypt : Boolean(config.encrypt);
  const keyRecord = encryptEnabled
    ? options.keyRecord !== undefined
      ? options.keyRecord
      : readBackupKeyFile(core.dbPath)
    : null;
  const encryptionMaterial =
    encryptEnabled && keyRecord ? toWorkerEncryptionMaterial(keyRecord, B4WORK_VERSION) : undefined;

  const handle = startOffsiteSyncInWorker({
    rawTarget,
    dbPath: core.dbPath,
    backupsDir,
    filesDir,
    computerName,
    previousComputerName: config.computerName,
    homeDir: options.homeDir,
    alreadyEstablished,
    expectedNonEmpty,
    localBackups: localBackups.map((b) => ({ filename: b.filename, sizeBytes: b.sizeBytes })),
    localFiles,
    encrypt: encryptEnabled,
    encryption: encryptionMaterial,
    timeoutMs,
    signal: options.signal,
  });

  let completionPromise = syncResultPromises.get(handle.id);
  if (!completionPromise) {
    const shouldRecord = options.recordSync ?? true;
    completionPromise = handle.completionPromise
      .then((workerRes) => {
        let syncedAt: string;
        try {
          syncedAt = core.nowIso();
        } catch {
          syncedAt = new Date().toISOString();
        }
        if (shouldRecord) {
          try {
            const current = core.getBackupOffsiteConfig();
            if (!isExplicitTarget || current.dir === workerRes.targetDir) {
              core.recordBackupOffsiteSync({
                syncedAt,
                error: workerRes.failed[0]
                  ? `${workerRes.failed.length} not copied. ${workerRes.failed[0].error}`
                  : null,
                hasCopies: workerRes.hasCopies,
              });
            }
          } catch {
            // Core may already have closed during daemon shutdown or test teardown.
          }
        }
        const result: BackupOffsiteSyncResult = {
          targetDir: workerRes.targetDir,
          copied: workerRes.copied,
          skipped: workerRes.skipped,
          copiedFiles: workerRes.copiedFiles,
          failed: workerRes.failed,
          syncedAt,
          createdFolder: workerRes.createdFolder,
        };
        return result;
      })
      .finally(() => {
        syncResultPromises.delete(handle.id);
      });
    // Prevent unhandled rejection warnings when callers inspect `backupsDonePromise` first.
    completionPromise.catch(() => {});
    syncResultPromises.set(handle.id, completionPromise);
  }

  return {
    id: handle.id,
    isJoined: handle.isJoined,
    getProgress: handle.getProgress,
    getBackupsDone: handle.getBackupsDone,
    getFirstBackupLanded: handle.getFirstBackupLanded,
    onFirstBackupLanded: handle.onFirstBackupLanded,
    onProgress: handle.onProgress,
    backupsDonePromise: handle.backupsDonePromise,
    completionPromise,
  };
}

/**
 * Additively copies verified `b4work-*.sqlite` snapshots from the local backups
 * directory to a per-computer subfolder `<offsiteDir>/<computerName>/`, and copies
 * text attachments into shared `<offsiteDir>/files/` inside a dedicated killable worker process.
 * Never overwrites an existing complete backup with different contents, always copies via
 * `.partial` + rename, never copies tokens/live `state.sqlite`/logs/git repos, and never deletes
 * remote files.
 */
export async function syncBackupsToOffsiteDir(
  core: B4WorkCore,
  options: StartOffsiteBackupSyncOptions & {
    onFirstBackupLanded?: (ev: FirstBackupLandedEvent) => void;
    onProgress?: (progress: BackupOffsiteCopyProgress) => void;
  } = {},
): Promise<BackupOffsiteSyncResult> {
  const session = startOffsiteBackupSync(core, options);
  if (options.onFirstBackupLanded) session.onFirstBackupLanded(options.onFirstBackupLanded);
  if (options.onProgress) session.onProgress(options.onProgress);
  return session.completionPromise;
}

/**
 * Counts existing unencrypted backups and attachment files in an off-site folder using the
 * isolated killable worker process.
 */
export async function inspectUnencryptedOffsiteCopiesAsync(
  core: B4WorkCore,
  options: { dir?: string; homeDir?: string; timeoutMs?: number } = {},
): Promise<UnencryptedOffsiteSummary> {
  const targetDir = options.dir ?? core.getBackupOffsiteConfig().dir;
  if (!targetDir?.trim()) {
    return { unencryptedBackups: 0, unencryptedFiles: 0 };
  }
  const safeDir = await validateBackupOffsiteSetupDirAsync(targetDir, core.dbPath, {
    homeDir: options.homeDir,
    timeoutMs: options.timeoutMs,
  });
  return runOffsiteInspectUnencryptedInWorker({
    dir: safeDir,
    dbPath: core.dbPath,
    homeDir: options.homeDir,
    timeoutMs: options.timeoutMs,
  });
}

const activeEnableEncryptionByFolder = new Map<string, Promise<unknown>>();

/**
 * Enables password-encrypted off-site backup copies:
 * - Derives a 32-byte key via `scrypt` (never storing the user's password anywhere) and saves the
 *   key material in `<dbDir>/backup.key` (`0600`).
 * - Syncs encrypted copies of local backups and obfuscated attachments FIRST (encrypted `.sqlite.enc`
 *   and `<hmac>.b4work-enc` files never collide with plaintext copies), persists `encrypt: true`
 *   once encrypted copies land, and ONLY THEN migrates or deletes pre-existing unencrypted copies.
 * - Never rolls back `backup.key` once any off-site file has been encrypted with it, and serializes
 *   concurrent calls per folder.
 */
export async function enableOffsiteBackupEncryption(
  core: B4WorkCore,
  input: {
    password: string;
    existingCopies?: BackupExistingCopiesAction;
    dir?: string;
    computerName?: string;
    autoCopy?: boolean;
    homeDir?: string;
    mutationOptions?: MutationOptions;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<{
  config: BackupOffsiteConfig;
  migration: BackupEncryptionMigrationResult | null;
  syncResult: BackupOffsiteSyncResult | null;
}> {
  if (input.mutationOptions?.actor && input.mutationOptions.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may configure backup encryption");
  }
  if (core.dbPath === ":memory:") {
    throw new B4WorkError(
      "VALIDATION",
      "Backup encryption is not available for an in-memory database",
    );
  }

  const initialConfig = core.getBackupOffsiteConfig();
  let validatedTargetDir: string | null = initialConfig.dir;
  const isNewOrChangedDir = input.dir !== undefined;
  if (input.dir !== undefined) {
    validatedTargetDir = await validateBackupOffsiteSetupDirAsync(input.dir, core.dbPath, {
      homeDir: input.homeDir,
      timeoutMs: input.timeoutMs,
    });
  }
  if (!validatedTargetDir) {
    throw new B4WorkError("VALIDATION", "Choose a folder for backup copies first.");
  }

  const targetDir = validatedTargetDir;
  const folderKey = normalizeOffsiteFolderKey(targetDir, input.homeDir);

  const executeEnable = async (): Promise<{
    config: BackupOffsiteConfig;
    migration: BackupEncryptionMigrationResult | null;
    syncResult: BackupOffsiteSyncResult | null;
  }> => {
    const currentConfig = core.getBackupOffsiteConfig();
    const previousKey = readBackupKeyFile(core.dbPath);
    const effectiveComputerName =
      input.computerName !== undefined
        ? validateComputerName(input.computerName)
        : (currentConfig.computerName ?? defaultComputerName());

    const keyRecord = await createBackupKeyRecord(input.password, { nowIso: core.nowIso() });
    const material = toWorkerEncryptionMaterial(keyRecord, B4WORK_VERSION);
    writeBackupKeyFile(core.dbPath, keyRecord);

    let wroteAnyEncryptedCopy = false;
    let committedKey = false;

    const rollbackKey = () => {
      // Never roll back backup.key once any off-site file has been encrypted with it.
      if (committedKey || wroteAnyEncryptedCopy) return;
      if (previousKey) {
        writeBackupKeyFile(core.dbPath, previousKey);
      } else {
        deleteBackupKeyFile(core.dbPath);
      }
    };

    let migration: BackupEncryptionMigrationResult | null = null;
    try {
      // 1. Sync encrypted copies FIRST so plaintext backups are never deleted before encrypted
      //    copies land and legacy folders do not appear empty to `expectedNonEmpty`.
      const syncResult = await syncBackupsToOffsiteDir(core, {
        targetDir,
        computerName: effectiveComputerName,
        homeDir: input.homeDir,
        createIfMissing: isNewOrChangedDir,
        encrypt: true,
        keyRecord,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        recordSync: false,
        onFirstBackupLanded: (ev) => {
          if (ev.filename !== null) wroteAnyEncryptedCopy = true;
        },
        onProgress: (progress) => {
          if (progress.copiedBackups > 0 || progress.copiedFiles > 0) {
            wroteAnyEncryptedCopy = true;
          }
        },
      });
      if (syncResult.copied.length > 0 || syncResult.copiedFiles > 0) {
        wroteAnyEncryptedCopy = true;
      }

      const isReplacingWorkingDir =
        isNewOrChangedDir &&
        currentConfig.dir !== null &&
        currentConfig.dir !== syncResult.targetDir;
      if (isReplacingWorkingDir && syncResult.failed.length > 0) {
        const firstProblem = syncResult.failed[0]?.error;
        throw new B4WorkError(
          "VALIDATION",
          firstProblem
            ? firstProblem.startsWith("Couldn't ")
              ? firstProblem
              : `Couldn't copy backups into that folder: ${firstProblem}`
            : "Couldn't copy backups into that folder. Your current backup folder was kept.",
        );
      }

      if (
        input.existingCopies === "delete" &&
        syncResult.failed.length > 0 &&
        !wroteAnyEncryptedCopy
      ) {
        const firstProblem = syncResult.failed[0]?.error;
        throw new B4WorkError(
          "VALIDATION",
          firstProblem
            ? `Couldn't copy encrypted backups before removing old copies: ${firstProblem}`
            : "Couldn't copy encrypted backups before removing old copies.",
        );
      }

      // 2. Persist `encrypt: true` once encrypted copies have landed and commit the key permanently.
      const saved = core.setBackupOffsiteConfig(
        {
          dir: syncResult.targetDir,
          ...(input.computerName !== undefined ? { computerName: effectiveComputerName } : {}),
          ...(input.autoCopy !== undefined ? { autoCopy: input.autoCopy } : {}),
          encrypt: true,
        },
        {
          ...input.mutationOptions,
          homeDir: input.homeDir,
          skipFsValidation: true,
        },
      );
      committedKey = true;

      // 3. ONLY THEN encrypt or delete pre-existing unencrypted copies (never deleting old copies
      //    when syncing local backups reported failures, and scoping `delete` to this computer +
      //    legacy root so other computers' subfolders are preserved).
      if (
        input.existingCopies === "encrypt" ||
        (input.existingCopies === "delete" && syncResult.failed.length === 0)
      ) {
        migration = await runOffsiteApplyEncryptionInWorker({
          dir: syncResult.targetDir,
          mode: input.existingCopies,
          encryption: material,
          computerName: effectiveComputerName,
          dbPath: core.dbPath,
          homeDir: input.homeDir,
          timeoutMs: input.timeoutMs,
        });
      }

      const hasCopies =
        syncResult.copied.length > 0 ||
        syncResult.skipped.length > 0 ||
        syncResult.copiedFiles > 0 ||
        (migration ? migration.encryptedBackups > 0 || migration.encryptedFiles > 0 : false);
      const firstFailure = syncResult.failed[0] ?? migration?.failed[0];
      const failureCount = syncResult.failed.length + (migration?.failed.length ?? 0);
      const recorded = core.recordBackupOffsiteSync({
        syncedAt: syncResult.syncedAt,
        error: firstFailure ? `${failureCount} not copied. ${firstFailure.error}` : null,
        hasCopies,
      });

      return { config: recorded ?? saved, migration, syncResult };
    } catch (err) {
      rollbackKey();
      throw err;
    }
  };

  const previous = activeEnableEncryptionByFolder.get(folderKey) ?? Promise.resolve();
  const chained = previous.catch(() => {}).then(executeEnable);
  activeEnableEncryptionByFolder.set(folderKey, chained);
  try {
    return await chained;
  } finally {
    if (activeEnableEncryptionByFolder.get(folderKey) === chained) {
      activeEnableEncryptionByFolder.delete(folderKey);
    }
  }
}

/**
 * Disables password encryption for future off-site copies and removes the local `0600` key file.
 * Existing encrypted copies remain in the off-site folder and can still be restored with their password.
 */
export function disableOffsiteBackupEncryption(
  core: B4WorkCore,
  options: { mutationOptions?: MutationOptions; homeDir?: string } = {},
): BackupOffsiteConfig {
  if (options.mutationOptions?.actor && options.mutationOptions.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may configure backup encryption");
  }
  const updated = core.setBackupOffsiteConfig(
    { encrypt: false },
    { ...options.mutationOptions, homeDir: options.homeDir, skipFsValidation: true },
  );
  deleteBackupKeyFile(core.dbPath);
  return updated;
}

function filterOnlyOffsiteSync(
  offsiteEntries: readonly BackupInfo[],
  localDir: string | null,
  offsiteDir: string,
  localByName: ReadonlyMap<string, BackupInfo>,
  thisComputer: string,
  encryptEnabled: boolean,
): BackupInfo[] {
  const result: BackupInfo[] = [];
  for (const entry of offsiteEntries) {
    if (entry.computerName === thisComputer) {
      if (entry.encrypted) {
        const plainName = stripEncryptedBackupSuffix(entry.filename);
        const localMatch = localByName.get(plainName);
        if (
          encryptEnabled &&
          localMatch &&
          entry.sizeBytes >= minEncryptedBackupSize(localMatch.sizeBytes)
        ) {
          continue;
        }
        result.push(entry);
        continue;
      }
      const localMatch = localByName.get(entry.filename);
      if (!encryptEnabled && localMatch && localMatch.sizeBytes === entry.sizeBytes) continue;
      result.push(entry);
      continue;
    }
    if (entry.computerName) {
      // Backups from another computer's subfolder never duplicate this computer's local backups.
      result.push(entry);
      continue;
    }
    // Legacy top-level offsite file: hide only if it is identical to a local backup of the same name.
    if (!entry.encrypted) {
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
  const files = core.filesDir ? listFilesWithSizes(core.filesDir) : [];
  const totalFilesBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const platform = options.platform ?? process.platform;
  const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
  const copyProgress = getActiveOffsiteSyncProgress(config.dir, options.homeDir);
  const encryptEnabled = Boolean(config.encrypt);
  const keyRecord = readBackupKeyFile(core.dbPath);
  const masterKey = keyRecord ? Buffer.from(keyRecord.key, "base64") : null;
  const encryptionKeyPresent = keyRecord !== null;

  let destinationAccessible = false;
  let statusError: string | null = null;
  let syncedFiles = 0;
  const syncedFilenames: string[] = [];
  let onlyOffsite: BackupInfo[] = [];

  if (config.dir) {
    const access = checkOffsiteBackupFolderAccess(config, {
      homeDir: options.homeDir,
      localBackupNames,
    });
    destinationAccessible = access.ok;
    if (!access.ok) {
      statusError = access.reason;
    }
    if (destinationAccessible && existsSync(config.dir)) {
      if (!encryptEnabled || masterKey) {
        for (const entry of localBackups) {
          const targetFilename = encryptEnabled ? `${entry.filename}.enc` : entry.filename;
          const dstPath = join(config.dir, thisComputer, targetFilename);
          try {
            const lst = lstatSync(dstPath);
            const sizeMatches = encryptEnabled
              ? lst.size >= minEncryptedBackupSize(entry.sizeBytes)
              : lst.size === entry.sizeBytes;
            if (!lst.isSymbolicLink() && lst.isFile() && sizeMatches) {
              syncedFilenames.push(entry.filename);
            }
          } catch {
            // Not copied yet
          }
        }
        // Check known attachment filenames via lstat rather than listing `files/` with readdir.
        const filesDirPath = join(config.dir, "files");
        for (const file of files) {
          try {
            const targetFile =
              encryptEnabled && masterKey
                ? encryptedAttachmentFilename(masterKey, file.filename)
                : file.filename;
            const lst = lstatSync(join(filesDirPath, targetFile));
            const sizeMatches = encryptEnabled
              ? lst.size >= minEncryptedAttachmentSize(file.filename, file.sizeBytes)
              : lst.size === file.sizeBytes;
            if (!lst.isSymbolicLink() && lst.isFile() && sizeMatches) {
              syncedFiles += 1;
            }
          } catch {
            // Not copied yet
          }
        }
      }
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
        encryptEnabled,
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
    encryptionKeyPresent,
    ...(statusError ? { statusError } : {}),
    ...(copyProgress ? { copyProgress } : {}),
  };
}

/**
 * Worker-isolated async variant of `getBackupOffsiteStatus` for HTTP routes so a hanging cloud
 * drive or network disk can never exhaust the daemon's 4 libuv threads, stall `/files/...` image
 * loading, or block daemon shutdown.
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
  const files = core.filesDir ? listFilesWithSizes(core.filesDir) : [];
  const totalFilesBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const platform = options.platform ?? process.platform;
  const dialogsDisabled = options.noDialogs ?? process.env.B4WORK_NO_DIALOGS === "1";
  const timeoutMs = options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;
  const encryptEnabled = Boolean(config.encrypt);
  const keyRecord = readBackupKeyFile(core.dbPath);
  const encryptionKeyPresent = keyRecord !== null;
  const encryptionMaterial =
    encryptEnabled && keyRecord ? toWorkerEncryptionMaterial(keyRecord, B4WORK_VERSION) : undefined;

  let destinationAccessible = false;
  let statusError: string | null = null;
  let filesCountUnknown = false;
  let syncedFiles = 0;
  let syncedFilenames: string[] = [];
  let onlyOffsite: BackupInfo[] = [];

  if (config.dir) {
    const workerRes = await runOffsiteStatusInWorker({
      dir: config.dir,
      computerName: thisComputer,
      homeDir: options.homeDir,
      dbPath: core.dbPath,
      expectedNonEmpty: config.lastSyncedAt !== null && (config.hasCopies ?? true),
      lastSyncedAt: config.lastSyncedAt,
      localDir,
      localBackups: localBackups.map((b) => ({ filename: b.filename, sizeBytes: b.sizeBytes })),
      localFiles: files,
      encrypt: encryptEnabled,
      encryption: encryptionMaterial,
      timeoutMs,
    });
    destinationAccessible = workerRes.destinationAccessible;
    statusError = workerRes.statusError;
    filesCountUnknown = Boolean(workerRes.filesCountUnknown);
    syncedFilenames = workerRes.syncedFilenames;
    syncedFiles = workerRes.syncedFiles;
    onlyOffsite = workerRes.onlyOffsite;
  }

  const copyProgress = getActiveOffsiteSyncProgress(config.dir, options.homeDir);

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
    encryptionKeyPresent: hasBackupKeyFile(core.dbPath) && encryptionKeyPresent,
    ...(statusError ? { statusError } : {}),
    ...(filesCountUnknown ? { filesCountUnknown: true } : {}),
    ...(copyProgress ? { copyProgress } : {}),
  };
}
