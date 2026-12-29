import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import type { BackupRestoreResult, NotBroughtAlongFeature } from "@b4work/contracts";
import { B4WorkCore } from "./b4work.ts";
import {
  COMPUTER_SETTING_KEYS,
  clearBackupFailure,
  isDatabaseFileHeaderInvalid,
  newBackupPath,
  prunePreRestoreBackups,
  verifyPartialBackupFile,
  verifySqliteBackup,
} from "./backup.ts";
import {
  type BackupEncryptionKeyRecord,
  computeKeyId,
  decryptAttachmentIntoDirAsync,
  decryptBackupFileToPathSync,
  deriveBackupMasterKeyAsync,
  ENCRYPTED_ATTACHMENT_FILE_RE,
  type EncryptedFileHeader,
  encryptedAttachmentFilename,
  inspectEncryptedHeaderAsync,
  inspectEncryptedHeaderSync,
  keyIdsMatch,
  readBackupKeyFile,
} from "./backupCrypto.ts";
import { EMAIL_SETTINGS_KEY } from "./email.ts";
import { B4WorkError } from "./errors.ts";
import { type CopiedFiles, copyNewFiles, extractStoredFileNames } from "./files.ts";
import { isEncryptedBackupFilename } from "./offsiteCommon.ts";
import { copyRegularFileNoFollowSync, copySqliteSidecarsSafelySync } from "./sqliteVerify.ts";
import { classifyStorageError, isDatabaseCorruptionError } from "./storageErrors.ts";
import { dropWaitingReplies } from "./t3.ts";
import { T3_SETTINGS_KEY } from "./t3Settings.ts";

const ALL_SQLITE_SIDECARS = ["-wal", "-shm", "-journal"] as const;
const BACKUP_BUSY_RETRY_DELAYS_MS = [50, 100, 150, 250, 400, 500] as const;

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
  /** True when the existing database failed SQLite backup/verification due to corruption. */
  isCorrupt: boolean;
  /** This computer's own settings (empty on a fresh machine or unreadable database). */
  computerSettings: StoredSetting[];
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
  /** Password for restoring an encrypted off-site backup copy when the local key does not match. */
  password?: string;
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

  const encInspect = inspectEncryptedHeaderSync(backupPath);
  const isEncrypted = encInspect.isEncrypted || isEncryptedBackupFilename(basename(backupPath));
  const localKey = readBackupKeyFile(targetPath);

  if (!isEncrypted) {
    checkBackup(backupPath);
  }

  const workDir = mkdtempSync(join(tmpdir(), "b4work-restore-"));
  const restoredPath = join(workDir, "restored.sqlite");
  let restored: B4WorkCore | null = null;
  try {
    const knownKeysByKeyId = new Map<string, Buffer>();
    if (localKey) {
      knownKeysByKeyId.set(localKey.keyId, Buffer.from(localKey.key, "base64"));
    }

    let backupKeyId: string | null = null;
    if (isEncrypted) {
      const decryptedPath = join(workDir, "decrypted.sqlite");
      const { header, masterKey } = decryptBackupFileToPathSync(backupPath, decryptedPath, {
        password: options.password,
        keyRecord: localKey,
      });
      backupKeyId = header.keyId;
      knownKeysByKeyId.set(header.keyId, masterKey);
      checkBackup(decryptedPath);
      copyRegularFileNoFollowSync(decryptedPath, restoredPath);
    } else {
      copyRegularFileNoFollowSync(backupPath, restoredPath);
    }
    restored = openAndUpgrade(restoredPath);

    const files = await copyBackupFiles(backupPath, join(dirname(targetPath), "files"), {
      isEncryptedBackup: isEncrypted,
      backupKeyId,
      password: options.password,
      localKey,
      knownKeysByKeyId,
      restoredDb: restored.conn.db,
    });
    const current = setAsideCurrentData(targetPath, options.now);
    const backupComputerSettings = readComputerSettings(restored.conn.db);
    const notBroughtAlong = findNotBroughtAlongFeatures(
      backupComputerSettings,
      current.computerSettings,
    );
    replaceComputerSettings(restored, current.computerSettings);
    dropWaitingReplies(restored);
    clearPendingEmailAgentStarts(restored);
    restored.recordRestore({
      at: restored.nowIso(),
      backupFilename: basename(backupPath),
      ...(options.backupComputerName ? { backupComputerName: options.backupComputerName } : {}),
      safetyCopyFilename: current.safetyCopy ? basename(current.safetyCopy) : null,
      failedFiles: files.failed.length || undefined,
      ...(notBroughtAlong.length > 0 ? { notBroughtAlong } : {}),
    });
    const { counts } = checkBackup(restoredPath, { includeSidecars: true });

    if (current.isDatabase && (!current.isCorrupt || options.isOpen)) {
      await overwriteDatabase(restored.conn.db, targetPath, { isOpen: options.isOpen });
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
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function checkBackup(path: string, options: { includeSidecars?: boolean } = {}) {
  const report = verifySqliteBackup(path, options);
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

/** Copies a damaged live database and any safe regular bounded `-wal`/`-shm` sidecars. */
function copyDatabaseFiles(from: string, to: string): void {
  copyRegularFileNoFollowSync(from, to);
  copySqliteSidecarsSafelySync(from, to, { skipUnsafe: true });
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

function collectActiveReferencedStoredFiles(db: DatabaseSync): Set<string> {
  const referenced = new Set<string>();
  const scan = (sql: string) => {
    const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      for (const value of Object.values(row)) {
        if (typeof value === "string" && value.includes("/files/")) {
          extractStoredFileNames(value, referenced);
        }
      }
    }
  };
  scan(
    `SELECT i.title, i.description, i.waiting_note, i.fields_json, i.meta_json
     FROM items i
     LEFT JOIN spaces sp ON sp.id = i.space_id
     WHERE i.deleted_at IS NULL AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
       AND (i.title LIKE '%/files/%' OR i.description LIKE '%/files/%'
            OR i.waiting_note LIKE '%/files/%' OR i.fields_json LIKE '%/files/%'
            OR i.meta_json LIKE '%/files/%')`,
  );
  scan(
    `SELECT c.body
     FROM item_comments c
     JOIN items i ON i.id = c.item_id
     LEFT JOIN spaces sp ON sp.id = i.space_id
     WHERE c.deleted_at IS NULL AND i.deleted_at IS NULL
       AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
       AND c.body LIKE '%/files/%'`,
  );
  scan(
    `SELECT p.title, p.content_md
     FROM pages p
     LEFT JOIN spaces sp ON sp.id = p.space_id
     WHERE p.deleted_at IS NULL AND (p.space_id IS NULL OR sp.deleted_at IS NULL)
       AND (p.title LIKE '%/files/%' OR p.content_md LIKE '%/files/%')`,
  );
  scan(
    `SELECT description, settings_json
     FROM spaces
     WHERE deleted_at IS NULL
       AND (description LIKE '%/files/%' OR settings_json LIKE '%/files/%')`,
  );
  scan(
    `SELECT h.title, h.description
     FROM habits h
     LEFT JOIN spaces sp ON sp.id = h.space_id
     WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
       AND (h.title LIKE '%/files/%' OR h.description LIKE '%/files/%')`,
  );
  scan(
    `SELECT e.note
     FROM habit_entries e
     JOIN habits h ON h.id = e.habit_id
     LEFT JOIN spaces sp ON sp.id = h.space_id
     WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
       AND e.note LIKE '%/files/%'`,
  );
  scan(
    `SELECT c.name, c.description
     FROM cycles c
     JOIN spaces sp ON sp.id = c.space_id
     WHERE c.deleted_at IS NULL AND sp.deleted_at IS NULL
       AND (c.name LIKE '%/files/%' OR c.description LIKE '%/files/%')`,
  );
  scan(
    `SELECT f.label, f.note
     FROM focus_sessions f
     LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
     LEFT JOIN spaces sp ON sp.id = COALESCE(i.space_id, f.space_id)
     WHERE f.deleted_at IS NULL
       AND (COALESCE(i.space_id, f.space_id) IS NULL OR sp.deleted_at IS NULL)
       AND (f.label LIKE '%/files/%' OR f.note LIKE '%/files/%')`,
  );
  return referenced;
}

function hasKnownMatchingKey(
  knownKeysByKeyId: ReadonlyMap<string, Buffer>,
  keyId: string,
): boolean {
  for (const knownId of knownKeysByKeyId.keys()) {
    if (keyIdsMatch(knownId, keyId)) return true;
  }
  return false;
}

async function copyBackupFiles(
  backupPath: string,
  targetFilesDir: string,
  options: {
    isEncryptedBackup: boolean;
    backupKeyId: string | null;
    password?: string;
    localKey: BackupEncryptionKeyRecord | null;
    knownKeysByKeyId: Map<string, Buffer>;
    restoredDb: DatabaseSync;
  },
): Promise<CopiedFiles> {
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

    // 1. Copy any unencrypted content-addressed files
    const plainResult = await copyNewFiles(candidate, targetFilesDir);
    let copied = plainResult.copied;
    const failed = [...plainResult.failed];

    // 2. Decrypt matching-key encrypted attachment files (`<32-hex>.b4work-enc`), skipping
    //    foreign-key attachments (e.g. from password rotation or another computer in a shared
    //    folder) without running scrypt or reporting spurious failures.
    let encryptedNames: string[] = [];
    try {
      encryptedNames = readdirSync(candidate).filter((name) =>
        ENCRYPTED_ATTACHMENT_FILE_RE.test(name),
      );
    } catch {
      encryptedNames = [];
    }

    let skippedOtherKeyCount = 0;
    const canDecryptAny =
      options.isEncryptedBackup || options.password !== undefined || options.localKey !== null;
    if (encryptedNames.length > 0 && canDecryptAny) {
      const derivedByParams = new Map<string, Buffer>();
      const resolveKey = async (header: EncryptedFileHeader): Promise<Buffer | null> => {
        const cached = options.knownKeysByKeyId.get(header.keyId);
        if (cached) return cached;
        if (options.localKey && keyIdsMatch(options.localKey.keyId, header.keyId)) {
          const buf = Buffer.from(options.localKey.key, "base64");
          options.knownKeysByKeyId.set(header.keyId, buf);
          return buf;
        }
        if (options.password !== undefined) {
          const paramKey = `${header.salt}:${header.n}:${header.r}:${header.p}`;
          let derived = derivedByParams.get(paramKey);
          if (!derived) {
            derived = await deriveBackupMasterKeyAsync(options.password, {
              salt: Buffer.from(header.salt, "base64"),
              n: header.n,
              r: header.r,
              p: header.p,
            });
            derivedByParams.set(paramKey, derived);
          }
          if (keyIdsMatch(computeKeyId(derived), header.keyId)) {
            options.knownKeysByKeyId.set(header.keyId, derived);
            return derived;
          }
        }
        return null;
      };

      for (const name of encryptedNames) {
        const fullPath = join(candidate, name);
        try {
          const lst = lstatSync(fullPath);
          if (lst.isSymbolicLink() || !lst.isFile()) continue;

          const inspected = await inspectEncryptedHeaderAsync(fullPath);
          if (inspected.isEncrypted && inspected.valid && inspected.header.kind === "file") {
            if (options.backupKeyId !== null) {
              if (!keyIdsMatch(inspected.header.keyId, options.backupKeyId)) {
                skippedOtherKeyCount += 1;
                continue;
              }
            } else if (options.password === undefined) {
              if (!hasKnownMatchingKey(options.knownKeysByKeyId, inspected.header.keyId)) {
                skippedOtherKeyCount += 1;
                continue;
              }
            } else {
              const matchedKey = await resolveKey(inspected.header);
              if (!matchedKey) {
                skippedOtherKeyCount += 1;
                continue;
              }
            }
          }

          const res = await decryptAttachmentIntoDirAsync(fullPath, targetFilesDir, resolveKey);
          if (res.status === "copied") copied += 1;
        } catch (err) {
          failed.push({
            filename: name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // If any foreign-key encrypted attachments were skipped, verify that every attachment actively
    // referenced by the restored database is actually present on disk afterward (avoiding silent
    // loss when a referenced attachment was never re-encrypted under the restored backup's key).
    if (skippedOtherKeyCount > 0) {
      const failedFilenames = new Set(failed.map((f) => f.filename));
      const backupMasterKey =
        options.backupKeyId !== null
          ? (options.knownKeysByKeyId.get(options.backupKeyId) ?? null)
          : null;
      for (const storedName of collectActiveReferencedStoredFiles(options.restoredDb)) {
        const targetPath = join(targetFilesDir, storedName);
        let present = false;
        try {
          const lst = lstatSync(targetPath);
          present = !lst.isSymbolicLink() && lst.isFile();
        } catch {
          present = false;
        }
        if (present) continue;
        const expectedOpaque = backupMasterKey
          ? encryptedAttachmentFilename(backupMasterKey, storedName)
          : null;
        if (
          failedFilenames.has(storedName) ||
          (expectedOpaque && failedFilenames.has(expectedOpaque))
        ) {
          continue;
        }
        failed.push({
          filename: storedName,
          error: "Attachment is missing or encrypted with a different password.",
        });
      }
    }

    return { copied, failed };
  }
  return { copied: 0, failed: [] };
}

function readComputerSettings(db: DatabaseSync): StoredSetting[] {
  const hasAppState = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_state'").get(),
  );
  if (!hasAppState) return [];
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
export function setAsideCurrentData(
  dbPath: string,
  now?: Date,
  options: { busyTimeoutMs?: number } = {},
): CurrentData {
  if (!existsSync(dbPath)) {
    return { safetyCopy: null, isDatabase: false, isCorrupt: false, computerSettings: [] };
  }

  const backupsDir = join(dirname(dbPath), "backups");
  mkdirSync(backupsDir, { recursive: true });
  // If the file on disk does not even start with the SQLite 3 header, treat it as damaged
  // without opening it in SQLite (which could otherwise choke on a rogue/symlinked sidecar).
  if (isDatabaseFileHeaderInvalid(dbPath)) {
    const damagedCopy = newBackupPath(backupsDir, "b4work-pre-restore-corrupt-", now);
    copyDatabaseFiles(dbPath, damagedCopy);
    return { safetyCopy: damagedCopy, isDatabase: false, isCorrupt: true, computerSettings: [] };
  }
  const safetyCopy = newBackupPath(backupsDir, "b4work-pre-restore-", now);
  const safetyPartial = `${safetyCopy}.partial`;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  let db: DatabaseSync | null = null;
  let isDatabase = false;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    db.prepare("PRAGMA schema_version;").get(); // Fails when the file isn't a database
    isDatabase = true;
    db.exec(`VACUUM INTO '${safetyPartial.replaceAll("'", "''")}';`);
    verifyPartialBackupFile(safetyPartial);
    renameSync(safetyPartial, safetyCopy);
    const computerSettings = readComputerSettings(db);
    return { safetyCopy, isDatabase, isCorrupt: false, computerSettings };
  } catch (err) {
    rmSync(safetyPartial, { force: true });
    rmSync(safetyCopy, { force: true });

    // Transient/storage errors (e.g. SQLITE_BUSY, ENOSPC, EACCES, EROFS, EIO) must NOT be
    // misclassified as corruption: abort cleanly before modifying the target or wiping settings.
    if (!isDatabaseCorruptionError(err)) {
      const storage = classifyStorageError(err, {
        dbPath,
        targetPath: backupsDir,
        operation: "backup",
      });
      if (storage) {
        if (storage.kind === "busy") {
          throw new B4WorkError(
            "CONFLICT",
            "Could not write to the database, so nothing was changed. Try again.",
            { kind: storage.kind },
          );
        }
        throw new B4WorkError(storage.code, storage.message, {
          kind: storage.kind,
          ...(storage.path ? { path: storage.path } : {}),
        });
      }
      throw err;
    }

    // Genuine corruption: preserve the damaged files as a forensic pre-restore copy and still try
    // to read this computer's local settings before falling back to empty so another computer's
    // COMPUTER_SETTING_KEYS are never silently inherited.
    let computerSettings: StoredSetting[] = [];
    if (db && isDatabase) {
      try {
        computerSettings = readComputerSettings(db);
      } catch {
        computerSettings = [];
      }
    }
    const damagedCopy = newBackupPath(backupsDir, "b4work-pre-restore-corrupt-", now);
    copyDatabaseFiles(dbPath, damagedCopy);
    return { safetyCopy: damagedCopy, isDatabase, isCorrupt: true, computerSettings };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on damaged handles
    }
  }
}

/**
 * Clears stale email-agent start flags from a restored backup so past emails do not automatically
 * launch agents again after restore. Safe on older schemas that predate `email_messages`.
 */
export function clearPendingEmailAgentStarts(core: B4WorkCore): void {
  const hasTable = Boolean(
    core.conn.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'email_messages'")
      .get(),
  );
  if (!hasTable) return;
  const columns = core.conn.db.prepare("PRAGMA table_info(email_messages)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((col) => col.name === "needs_agent")) return;
  core.conn.db.prepare("UPDATE email_messages SET needs_agent = 0 WHERE needs_agent = 1").run();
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

export async function overwriteDatabase(
  source: DatabaseSync,
  targetPath: string,
  options: {
    isOpen?: boolean;
    backupFn?: typeof backup;
    retryDelaysMs?: readonly number[];
  } = {},
): Promise<void> {
  const runBackup = options.backupFn ?? backup;
  const retryDelays = options.retryDelaysMs ?? BACKUP_BUSY_RETRY_DELAYS_MS;
  try {
    waitForOtherWriters(targetPath);
    for (let attempt = 0; ; attempt += 1) {
      try {
        await runBackup(source, targetPath, { rate: EVERY_PAGE });
        return;
      } catch (err) {
        const storage = classifyStorageError(err, { dbPath: targetPath });
        if (storage?.kind !== "busy" || attempt >= retryDelays.length) {
          throw err;
        }
        await sleep(retryDelays[attempt] ?? 250);
      }
    }
  } catch (err) {
    if (options.isOpen && isDatabaseCorruptionError(err)) {
      throw new B4WorkError(
        "CONFLICT",
        "The database file is too damaged to restore while B4Work is running. Stop B4Work, then run `b4work backup restore`.",
      );
    }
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

export function replaceDatabaseFile(
  source: DatabaseSync,
  targetPath: string,
  deps: { renameFile?: typeof renameSync } = {},
): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  // Beside the target, because a file can only be renamed into place on the same disk.
  const newFile = join(dirname(targetPath), `.b4work-restore-${randomUUID()}.sqlite`);
  const doRename = deps.renameFile ?? renameSync;
  try {
    source.exec(`VACUUM INTO '${newFile.replaceAll("'", "''")}';`);
    if (process.platform !== "win32") {
      try {
        chmodSync(newFile, 0o600);
      } catch {
        // Ignore platform chmod limitations
      }
    }
    const fd = openSync(newFile, "r+");
    try {
      fsyncSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "ENOTSUP") throw err;
    } finally {
      closeSync(fd);
    }
    doRename(newFile, targetPath);
    // Remove stale sidecars ONLY after renameSync succeeds so a failed rename never destroys
    // the original database's uncheckpointed WAL or rollback journal.
    for (const suffix of ALL_SQLITE_SIDECARS) {
      rmSync(`${targetPath}${suffix}`, { force: true });
    }
  } finally {
    rmSync(newFile, { force: true });
  }
}
