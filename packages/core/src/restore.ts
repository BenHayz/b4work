import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { BackupRestoreResult, NotBroughtAlongFeature } from "@b4work/contracts";
import { B4WorkCore } from "./b4work.ts";
import {
  COMPUTER_SETTING_KEYS,
  clearBackupFailure,
  newBackupPath,
  prunePreRestoreBackups,
  verifyPartialBackupFile,
  verifySqliteBackup,
} from "./backup.ts";
import { EMAIL_SETTINGS_KEY } from "./email.ts";
import { B4WorkError } from "./errors.ts";
import { type CopiedFiles, copyNewFiles } from "./files.ts";
import { classifyStorageError } from "./storageErrors.ts";
import { dropWaitingReplies } from "./t3.ts";
import { T3_SETTINGS_KEY } from "./t3Settings.ts";

const SIDECARS = ["-wal", "-shm"] as const;

/** The most pages Node can copy in one step. Newer versions no longer accept -1 for "all". */
const EVERY_PAGE = 2 ** 31 - 1;

interface StoredSetting {
  key: string;
  value_json: string;
  updated_at: string;
}

/** The data about to be replaced, as far as it can still be read. */
interface CurrentData {
  /** Null when there was no database yet. */
  safetyCopy: string | null;
  /** False when the file is missing or isn't a database any more, so it can only be replaced. */
  isDatabase: boolean;
  /** Null when they couldn't be read. */
  computerSettings: StoredSetting[] | null;
}

/**
 * Replaces a database with a backup of it.
 *
 * All the work happens on a copy: the backup is checked, upgraded to this version of B4Work, and
 * given this computer's own settings. Only then is the database saved among the backups and written
 * over, in one transaction. So a restore that fails changes nothing, and other programs that have
 * the database open see either all of the old data or all of the new.
 *
 * A folder with copies of the backups also has the files that belong to texts. Those that this
 * computer doesn't have come along.
 */
export async function restoreSqliteBackup(options: {
  backupPath: string;
  targetDbPath: string;
  /** This process has the database open. It would not notice a new file in its place. */
  isOpen?: boolean;
  now?: Date;
  /** Subfolder name identifying which computer the backup came from, if known. */
  backupComputerName?: string | null;
}): Promise<BackupRestoreResult> {
  if (options.targetDbPath === ":memory:") {
    throw new B4WorkError("VALIDATION", "Cannot restore backup into an in-memory database");
  }
  const backupPath = resolve(options.backupPath);
  const targetPath = resolve(options.targetDbPath);
  if (
    existsSync(backupPath) &&
    existsSync(targetPath) &&
    realpathSync(backupPath) === realpathSync(targetPath)
  ) {
    throw new B4WorkError("VALIDATION", "Backup source and target database are the same file");
  }

  checkBackup(backupPath);

  const workDir = mkdtempSync(join(tmpdir(), "b4work-restore-"));
  const restoredPath = join(workDir, "restored.sqlite");
  let restored: B4WorkCore | null = null;
  try {
    copyDatabaseFiles(backupPath, restoredPath);
    restored = openAndUpgrade(restoredPath);

    const files = await copyBackupFiles(backupPath, join(dirname(targetPath), "files"));
    const current = setAsideCurrentData(targetPath, options.now);
    const backupComputerSettings = readComputerSettings(restored.conn.db);
    const notBroughtAlong = current.computerSettings
      ? findNotBroughtAlongFeatures(backupComputerSettings, current.computerSettings)
      : [];
    if (current.computerSettings) replaceComputerSettings(restored, current.computerSettings);
    dropWaitingReplies(restored);
    restored.recordRestore({
      at: restored.nowIso(),
      backupFilename: basename(backupPath),
      ...(options.backupComputerName ? { backupComputerName: options.backupComputerName } : {}),
      safetyCopyFilename: current.safetyCopy ? basename(current.safetyCopy) : null,
      failedFiles: files.failed.length || undefined,
      ...(notBroughtAlong.length > 0 ? { notBroughtAlong } : {}),
    });
    const { counts } = checkBackup(restoredPath);

    if (current.isDatabase) {
      await overwriteDatabase(restored.conn.db, targetPath);
    } else if (options.isOpen) {
      throw new B4WorkError(
        "CONFLICT",
        "The database file is too damaged to restore while B4Work is running. Stop B4Work, then run `b4work backup restore`.",
      );
    } else {
      replaceDatabaseFile(restored.conn.db, targetPath);
    }

    clearBackupFailure(targetPath);

    if (current.safetyCopy) {
      prunePreRestoreBackups(targetPath, join(dirname(targetPath), "backups"));
    }

    return {
      restoredFrom: backupPath,
      targetDbPath: targetPath,
      preRestoreBackupPath: current.safetyCopy,
      counts,
      copiedFiles: files.copied,
      failedFiles: files.failed.length,
      notBroughtAlong,
    };
  } finally {
    restored?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

function checkBackup(path: string) {
  const report = verifySqliteBackup(path);
  if (report.ok) return report;
  throw new B4WorkError("VALIDATION", `Backup verification failed: ${report.errors.join("; ")}`);
}

function openAndUpgrade(path: string): B4WorkCore {
  try {
    return new B4WorkCore(path, { allowMigrate: true, backupBeforeMigrate: false });
  } catch (err) {
    const problem = err instanceof Error ? err.message : String(err);
    throw new B4WorkError("VALIDATION", `This backup can't be used. ${problem}`);
  }
}

function copyDatabaseFiles(from: string, to: string): void {
  copyFileSync(from, to);
  for (const suffix of SIDECARS) {
    if (existsSync(`${from}${suffix}`)) copyFileSync(`${from}${suffix}`, `${to}${suffix}`);
  }
}

function resolveRealOrParent(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    const parent = dirname(targetPath);
    try {
      return join(realpathSync(parent), basename(targetPath));
    } catch {
      return resolve(targetPath);
    }
  }
}

async function copyBackupFiles(backupPath: string, targetFilesDir: string): Promise<CopiedFiles> {
  const resolvedTarget = resolveRealOrParent(targetFilesDir);
  const candidates = [
    join(dirname(backupPath), "files"),
    // Per-computer subfolders (<copies>/<computerName>/b4work-*.sqlite) share <copies>/files.
    join(dirname(dirname(backupPath)), "files"),
  ];
  for (const candidate of candidates) {
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    } catch {
      continue;
    }
    if (resolveRealOrParent(candidate) === resolvedTarget) continue;
    return copyNewFiles(candidate, targetFilesDir);
  }
  return { copied: 0, failed: [] };
}

function readComputerSettings(db: DatabaseSync): StoredSetting[] {
  return db
    .prepare(
      `SELECT key, value_json, updated_at FROM app_state
       WHERE key IN (${COMPUTER_SETTING_KEYS.map(() => "?").join(", ")})`,
    )
    .all(...COMPUTER_SETTING_KEYS) as unknown as StoredSetting[];
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const NOT_BROUGHT_ALONG_ORDER: readonly NotBroughtAlongFeature[] = [
  "email",
  "t3",
  "mirror",
  "backup_copies",
];

function detectConfiguredComputerFeatures(
  rows: readonly StoredSetting[],
): Set<NotBroughtAlongFeature> {
  const features = new Set<NotBroughtAlongFeature>();
  for (const row of rows) {
    const value = parseJsonSafe(row.value_json);
    if (row.key === EMAIL_SETTINGS_KEY) {
      if (value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true) {
        features.add("email");
      }
    } else if (row.key === T3_SETTINGS_KEY) {
      if (value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true) {
        features.add("t3");
      }
    } else if (row.key === "vault_mirror_dir") {
      if (typeof value === "string" && value.trim().length > 0) {
        features.add("mirror");
      }
    } else if (row.key === "backup_offsite_config") {
      const dir = value && typeof value === "object" ? (value as { dir?: unknown }).dir : null;
      if (typeof dir === "string" && dir.trim().length > 0) {
        features.add("backup_copies");
      }
    }
  }
  return features;
}

function findNotBroughtAlongFeatures(
  inBackupRows: readonly StoredSetting[],
  inCurrentRows: readonly StoredSetting[],
): NotBroughtAlongFeature[] {
  const inBackup = detectConfiguredComputerFeatures(inBackupRows);
  const inCurrent = detectConfiguredComputerFeatures(inCurrentRows);
  return NOT_BROUGHT_ALONG_ORDER.filter(
    (feature) => inBackup.has(feature) && !inCurrent.has(feature),
  );
}

/** Saves the current data among the backups, so that a restore can be taken back. */
function setAsideCurrentData(dbPath: string, now?: Date): CurrentData {
  if (!existsSync(dbPath)) return { safetyCopy: null, isDatabase: false, computerSettings: null };

  const backupsDir = join(dirname(dbPath), "backups");
  mkdirSync(backupsDir, { recursive: true });
  const safetyCopy = newBackupPath(backupsDir, "b4work-pre-restore-", now);
  const safetyPartial = `${safetyCopy}.partial`;
  const db = new DatabaseSync(dbPath);
  let isDatabase = false;
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare("PRAGMA schema_version;").get(); // Fails when the file isn't a database
    isDatabase = true;
    db.exec(`VACUUM INTO '${safetyPartial.replaceAll("'", "''")}';`);
    verifyPartialBackupFile(safetyPartial);
    renameSync(safetyPartial, safetyCopy);
    const computerSettings = readComputerSettings(db);
    return { safetyCopy, isDatabase, computerSettings };
  } catch {
    // Damaged, so SQLite can't copy it. Keep its files exactly as they are instead.
    rmSync(safetyPartial, { force: true });
    rmSync(safetyCopy, { force: true });
    const damagedCopy = newBackupPath(backupsDir, "b4work-pre-restore-corrupt-", now);
    copyDatabaseFiles(dbPath, damagedCopy);
    return { safetyCopy: damagedCopy, isDatabase, computerSettings: null };
  } finally {
    db.close();
  }
}

/** The backup's folders may be from another computer, or from before they were chosen here. */
function replaceComputerSettings(core: B4WorkCore, current: StoredSetting[]): void {
  const { db } = core.conn;
  core.runInTransaction(() => {
    for (const key of COMPUTER_SETTING_KEYS) {
      db.prepare("DELETE FROM app_state WHERE key = ?").run(key);
    }
    for (const row of current) {
      db.prepare("INSERT INTO app_state (key, value_json, updated_at) VALUES (?, ?, ?)").run(
        row.key,
        row.value_json,
        row.updated_at,
      );
    }
  });
}

async function overwriteDatabase(source: DatabaseSync, targetPath: string): Promise<void> {
  try {
    waitForOtherWriters(targetPath);
    await backup(source, targetPath, { rate: EVERY_PAGE });
  } catch (err) {
    const storage = classifyStorageError(err, { dbPath: targetPath });
    if (
      storage &&
      (storage.kind === "disk_full" ||
        storage.kind === "permission_denied" ||
        storage.kind === "read_only_fs")
    ) {
      throw new B4WorkError(storage.code, storage.message, {
        kind: storage.kind,
        ...(storage.path ? { path: storage.path } : {}),
      });
    }
    // The usual cause: another program was writing at that moment.
    const detail = err instanceof Error ? ` (${err.message})` : "";
    throw new B4WorkError(
      "CONFLICT",
      `Could not write to the database, so nothing was changed. Try again.${detail}`,
    );
  }
}

/**
 * Fails when another program keeps the database to itself. `backup` can't be left to find out:
 * depending on the version of Node, it gives up at once or keeps trying for ever.
 */
function waitForOtherWriters(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 2000;");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("ROLLBACK;");
  } finally {
    db.close();
  }
}

function replaceDatabaseFile(source: DatabaseSync, targetPath: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  // Beside the target, because a file can only be renamed into place on the same disk.
  const newFile = join(dirname(targetPath), `.b4work-restore-${randomUUID()}.sqlite`);
  try {
    source.exec(`VACUUM INTO '${newFile.replaceAll("'", "''")}';`);
    // SQLite would add what is left in an old write-ahead log to the new data.
    for (const suffix of SIDECARS) rmSync(`${targetPath}${suffix}`, { force: true });
    renameSync(newFile, targetPath);
  } finally {
    rmSync(newFile, { force: true });
  }
}
