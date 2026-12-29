import { existsSync, lstatSync } from "node:fs";
import { access, lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  computeContentMacChunkedAsync,
  ENCRYPTED_ATTACHMENT_FILE_RE,
  encryptAttachmentFileChunkedAtomicAsync,
  encryptBackupFileChunkedAtomicAsync,
  encryptedAttachmentFilename,
  encryptedAttachmentHeaderByteLength,
  expectedEncryptedAttachmentSize,
  expectedEncryptedFileSize,
  inspectBackupFileMeta,
  inspectEncryptedHeaderAsync,
  keyIdsMatch,
  minEncryptedAttachmentSize,
  minEncryptedBackupSize,
  type OffsiteWorkerEncryptionMaterial,
} from "./backupCrypto.ts";
import { B4WorkError, isB4WorkError } from "./errors.ts";
import {
  assertInsideRoot,
  DIR_READ_WRITE_MODE,
  describeFolderFsError,
  resolveSafeBackupBrowseDir,
  resolveSafeBackupCopyDir,
  translateFolderFsError,
  validateWritableUserFolderDir,
} from "./mirrorPaths.ts";
import {
  BACKUP_FILE_RE,
  backupTime,
  copyFileChunkedAtomicAsync,
  DEFAULT_COPY_CHUNK_BYTES,
  ensureSafeFilesDirAsync,
  hashFileChunkedAsync,
  hasSqliteMagicHeader,
  IGNORED_OS_METADATA,
  idOfBytes,
  isSafeComputerSubdirName,
  isValidBackupFilename,
  locationKeyForBackup,
  MAX_STORED_FILE_BYTES,
  type OffsiteBackupEntry,
  type OffsiteBackupSource,
  offsiteCollisionCandidates,
  PLAIN_BACKUP_FILE_RE,
  readRegularFileBoundedAsync,
  STORED_FILE_NAME_RE,
  sortBackupEntries,
  stripEncryptedBackupSuffix,
  writeBufferChunkedAtomicAsync,
} from "./offsiteCommon.ts";
import {
  prepareIsolatedSqliteInspection,
  REQUIRED_SCHEMA_TABLES,
  verifyFts5Tables,
} from "./sqliteVerify.ts";

/*
 * Dedicated killable child process for all off-site backup folder I/O.
 *
 * Isolating cloud-drive and network-disk operations in a separate OS process guarantees that a
 * hanging mount can never exhaust the daemon's 4 libuv threadpool slots, stall `/files/...`
 * image serving, or block `b4work stop`. When an operation stalls past its inactivity timeout,
 * the parent kills this process directly.
 */

// Node 22 warns on node:sqlite import; suppress it so packaged runs emit no noisy warnings.
const { emitWarning } = process;
process.emitWarning = ((warning: string | Error, ...details: unknown[]) => {
  if (!String(warning).startsWith("SQLite is an experimental")) {
    (emitWarning as (...args: unknown[]) => void).call(process, warning, ...details);
  }
}) as typeof process.emitWarning;

let shuttingDownCleanly = false;
process.on("disconnect", () => {
  // Only force-exit if the parent died/disconnected unexpectedly; a clean self-disconnect lets
  // Node finish flushing any final IPC bytes on Windows named pipes before exiting naturally.
  if (!shuttingDownCleanly) {
    process.exit(0);
  }
});

export interface WorkerLocalFile {
  filename: string;
  sizeBytes: number;
}

export interface OffsiteWorkerTestDirectives {
  hangAccess?: boolean;
  hangFiles?: boolean;
  hangReaddir?: boolean;
  fileCopyDelayMs?: number;
  stallOnFileIndex?: number;
  backupCopyDelayMs?: number;
  applyEncryptionDelayMs?: number;
  chunkBytes?: number;
  verifyCopyThresholdBytes?: number;
  allowCowClone?: boolean;
  maxFileBytes?: number;
}

export type OffsiteWorkerRequest =
  | {
      op: "status";
      dir: string;
      computerName: string;
      homeDir?: string;
      expectedNonEmpty: boolean;
      lastSyncedAt: string | null;
      localDir: string | null;
      localBackups: WorkerLocalFile[];
      localFiles: WorkerLocalFile[];
      encrypt?: boolean;
      encryption?: OffsiteWorkerEncryptionMaterial;
      testDirectives?: OffsiteWorkerTestDirectives;
    }
  | {
      op: "sync";
      rawTarget: string;
      dbPath: string;
      backupsDir: string;
      filesDir: string;
      computerName: string;
      previousComputerName?: string | null;
      homeDir?: string;
      alreadyEstablished: boolean;
      expectedNonEmpty: boolean;
      localBackups: WorkerLocalFile[];
      localFiles: WorkerLocalFile[];
      encrypt?: boolean;
      encryption?: OffsiteWorkerEncryptionMaterial;
      testDirectives?: OffsiteWorkerTestDirectives;
    }
  | {
      op: "browse";
      rawDir: string;
      homeDir?: string;
      testDirectives?: OffsiteWorkerTestDirectives;
    }
  | {
      op: "validate_setup";
      rawDir: string;
      dbPath?: string;
      homeDir?: string;
      testDirectives?: OffsiteWorkerTestDirectives;
    }
  | {
      op: "inspect_unencrypted";
      dir: string;
      homeDir?: string;
      testDirectives?: OffsiteWorkerTestDirectives;
    }
  | {
      op: "apply_encryption";
      dir: string;
      mode: "encrypt" | "delete";
      encryption: OffsiteWorkerEncryptionMaterial;
      /** Current computer subfolder name so `mode: "delete"` preserves other computers' backups. */
      computerName?: string;
      homeDir?: string;
      testDirectives?: OffsiteWorkerTestDirectives;
    }
  | {
      op: "stage_backup";
      rawDir: string;
      isBrowseDir?: boolean;
      filename: string;
      computerName?: string | null;
      preferredComputerName?: string | null;
      stageDir: string;
      includeFiles?: boolean;
      targetFilesDir?: string;
      existingLocalFiles?: string[];
      homeDir?: string;
      testDirectives?: OffsiteWorkerTestDirectives;
    };

export interface OffsiteStageBackupWorkerResult {
  stagedPath: string;
  resolvedDir: string;
  computerName: string | null;
}

export interface OffsiteInspectUnencryptedWorkerResult {
  unencryptedBackups: number;
  unencryptedFiles: number;
}

export interface OffsiteApplyEncryptionWorkerResult {
  encryptedBackups: number;
  encryptedFiles: number;
  deletedBackups: number;
  deletedFiles: number;
  failed: Array<{ filename: string; error: string }>;
}

export interface OffsiteStatusWorkerResult {
  destinationAccessible: boolean;
  statusError: string | null;
  syncedFilenames: string[];
  syncedFiles: number;
  onlyOffsite: OffsiteBackupEntry[];
  filesCountUnknown?: boolean;
}

export interface OffsiteSyncWorkerResult {
  targetDir: string;
  copied: string[];
  skipped: string[];
  copiedFiles: number;
  failed: Array<{ filename: string; error: string }>;
  createdFolder: boolean;
  hasCopies: boolean;
}

export interface OffsiteBrowseWorkerResult {
  dir: string;
  backups: OffsiteBackupEntry[];
}

export type OffsiteWorkerMessage =
  | { type: "ready" }
  | {
      type: "progress";
      phase: "preparing" | "backups" | "files";
      copiedBackups: number;
      totalBackups: number;
      copiedFiles: number;
      totalFiles: number;
      accessible?: boolean;
      targetDir?: string;
      createdFolder?: boolean;
      syncedFilenames?: string[];
    }
  | {
      type: "first_backup_landed";
      targetDir: string;
      createdFolder: boolean;
      filename: string | null;
    }
  | {
      type: "backups_done";
      targetDir: string;
      createdFolder: boolean;
      copied: string[];
      skipped: string[];
      failed: Array<{ filename: string; error: string }>;
      totalFiles: number;
    }
  | {
      type: "status_known";
      destinationAccessible: boolean;
      statusError: string | null;
      syncedFilenames: string[];
      syncedFiles: number;
    }
  | {
      type: "result";
      data: unknown;
    }
  | {
      type: "error";
      code: string;
      message: string;
      isB4WorkError: boolean;
    };

function send(message: OffsiteWorkerMessage): void {
  if (typeof process.send === "function" && process.connected) {
    process.send(message);
  }
}

/** Sends a final IPC message and waits until Node confirms it was handed to the IPC channel. */
function sendAsync(message: OffsiteWorkerMessage): Promise<void> {
  return new Promise((resolveSend) => {
    if (typeof process.send !== "function" || !process.connected) {
      resolveSend();
      return;
    }
    process.send(message, undefined, undefined, () => {
      resolveSend();
    });
  });
}

function hangForever(): Promise<never> {
  return new Promise<never>(() => {
    // Keep the event loop alive while simulating a hung filesystem syscall.
    const keepAlive = setInterval(() => {}, 60_000);
    void keepAlive;
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function isReadableDirectoryAsync(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function isReadableWritableDirectoryAsync(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath, DIR_READ_WRITE_MODE);
    return true;
  } catch {
    return false;
  }
}

async function ensureCloudMountRootExistsAsync(targetDir: string, home: string): Promise<void> {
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
    if (!mountName || !(await isReadableDirectoryAsync(join(cloudStorageRoot, mountName)))) {
      throw new B4WorkError(
        "VALIDATION",
        "Cloud storage drive is not mounted; open the cloud drive app and retry",
      );
    }
  }
  const icloudRoot = resolve(join(realHome, "Library", "Mobile Documents", "com~apple~CloudDocs"));
  if (targetDir === icloudRoot || targetDir.startsWith(`${icloudRoot}${sep}`)) {
    if (!(await isReadableDirectoryAsync(icloudRoot))) {
      throw new B4WorkError(
        "VALIDATION",
        "iCloud Drive is not available on this Mac; enable iCloud Drive and retry",
      );
    }
  }
}

async function hasKnownCopyInOffsiteDirAsync(
  dirPath: string,
  localBackupNames: readonly string[],
  computerNames?: string | null | readonly (string | null | undefined)[],
): Promise<boolean> {
  const namesList = Array.isArray(computerNames) ? computerNames : [computerNames];
  const safeComputerNames = [
    ...new Set(
      namesList.filter(
        (name): name is string => typeof name === "string" && isSafeComputerSubdirName(name),
      ),
    ),
  ];
  for (const name of localBackupNames) {
    const namesToCheck = [name, `${name}.enc`];
    for (const computerName of safeComputerNames) {
      for (const candidate of namesToCheck) {
        try {
          const subSt = await lstat(join(dirPath, computerName, candidate));
          if (!subSt.isSymbolicLink() && subSt.isFile()) return true;
        } catch {
          // Not in per-computer subfolder yet
        }
      }
    }
    for (const candidate of namesToCheck) {
      try {
        const st = await lstat(join(dirPath, candidate));
        if (!st.isSymbolicLink() && st.isFile()) return true;
      } catch {
        // Not at legacy root either
      }
    }
  }
  try {
    const filesSt = await lstat(join(dirPath, "files"));
    if (!filesSt.isSymbolicLink() && filesSt.isDirectory()) return true;
  } catch {
    // No files directory yet
  }
  return false;
}

async function isOffsiteDirEffectivelyEmptyAsync(
  dirPath: string,
  localBackupNames: readonly string[],
  computerNames?: string | null | readonly (string | null | undefined)[],
): Promise<boolean> {
  if (await hasKnownCopyInOffsiteDirAsync(dirPath, localBackupNames, computerNames)) {
    return false;
  }
  try {
    const entries = await readdir(dirPath);
    return entries.every((name) => IGNORED_OS_METADATA.has(name));
  } catch {
    return false;
  }
}

async function listBackupsAsync(
  explicitDir: string,
  options: {
    includeSubfolders?: boolean;
    source?: OffsiteBackupSource;
    checkHeaders?: boolean;
  } = {},
): Promise<OffsiteBackupEntry[]> {
  if (!explicitDir) return [];
  const includeSubfolders = options.includeSubfolders ?? true;
  const source = options.source ?? "offsite";
  let dirEntries: string[];
  try {
    dirEntries = await readdir(explicitDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const entries: Array<OffsiteBackupEntry & { mtimeMs: number }> = [];
  for (const name of dirEntries) {
    if (BACKUP_FILE_RE.test(name)) {
      try {
        const fullPath = join(explicitDir, name);
        const lst = await lstat(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const { encrypted, invalidReason } = inspectBackupFileMeta(
          fullPath,
          lst.size,
          name,
          Boolean(options.checkHeaders),
        );
        entries.push({
          filename: name,
          sizeBytes: lst.size,
          createdAt: (backupTime(name) ?? lst.mtime).toISOString(),
          ...(encrypted ? { encrypted: true } : {}),
          ...(invalidReason ? { invalidReason } : {}),
          computerName: null,
          source,
          locationKey: locationKeyForBackup(source, name, null),
          mtimeMs: lst.mtimeMs,
        });
      } catch {
        // Skip vanished or unreadable entries cleanly
      }
      continue;
    }

    if (!includeSubfolders || !isSafeComputerSubdirName(name)) continue;
    const subDir = join(explicitDir, name);
    let subDirLst: Awaited<ReturnType<typeof lstat>>;
    try {
      subDirLst = await lstat(subDir);
    } catch {
      continue;
    }
    if (subDirLst.isSymbolicLink() || !subDirLst.isDirectory()) continue;

    let subNames: string[];
    try {
      subNames = (await readdir(subDir)).filter((f) => BACKUP_FILE_RE.test(f));
    } catch {
      continue;
    }
    for (const filename of subNames) {
      try {
        const fullPath = join(subDir, filename);
        const lst = await lstat(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const { encrypted, invalidReason } = inspectBackupFileMeta(
          fullPath,
          lst.size,
          filename,
          Boolean(options.checkHeaders),
        );
        entries.push({
          filename,
          sizeBytes: lst.size,
          createdAt: (backupTime(filename) ?? lst.mtime).toISOString(),
          ...(encrypted ? { encrypted: true } : {}),
          ...(invalidReason ? { invalidReason } : {}),
          computerName: name,
          source,
          locationKey: locationKeyForBackup(source, filename, name),
          mtimeMs: lst.mtimeMs,
        });
      } catch {
        // Skip vanished or unreadable entries cleanly
      }
    }
  }
  return sortBackupEntries(entries);
}

async function filterOnlyOffsiteAsync(
  offsiteEntries: readonly OffsiteBackupEntry[],
  localDir: string | null,
  offsiteDir: string,
  localByName: ReadonlyMap<string, WorkerLocalFile>,
  thisComputer: string,
  encryptEnabled: boolean,
): Promise<OffsiteBackupEntry[]> {
  const result: OffsiteBackupEntry[] = [];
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
      result.push(entry);
      continue;
    }
    if (!entry.encrypted) {
      const localMatch = localByName.get(entry.filename);
      if (localMatch && localMatch.sizeBytes === entry.sizeBytes && localDir) {
        try {
          const [localHash, remoteHash] = await Promise.all([
            hashFileChunkedAsync(join(localDir, entry.filename)),
            hashFileChunkedAsync(join(offsiteDir, entry.filename)),
          ]);
          if (localHash === remoteHash) continue;
        } catch {
          // Keep visible if comparison fails
        }
      }
    }
    result.push(entry);
  }
  return result;
}

/** Lazy SQLite verifier so the worker avoids loading `node:sqlite` unless verifying a backup. */
async function verifySqliteSnapshotInWorker(
  filePath: string,
  directives?: OffsiteWorkerTestDirectives,
): Promise<{ ok: boolean; integrityOk: boolean; error?: string }> {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    return { ok: false, integrityOk: false, error: `Backup file not found: ${basename(absPath)}` };
  }
  const lst = lstatSync(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return {
      ok: false,
      integrityOk: false,
      error: "Backup path must be a regular non-symlink SQLite file",
    };
  }
  if (lst.size < 100 || !hasSqliteMagicHeader(absPath)) {
    return {
      ok: false,
      integrityOk: false,
      error: "File does not have a valid SQLite 3 header",
    };
  }

  const { DatabaseSync } = await import("node:sqlite");
  let inspection: ReturnType<typeof prepareIsolatedSqliteInspection> | null = null;
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    // Standalone backup snapshots never copy `-wal`/`-shm` sidecars.
    inspection = prepareIsolatedSqliteInspection(absPath, {
      tempPrefix: "b4work-verify-",
      includeSidecars: false,
      copyThresholdBytes: directives?.verifyCopyThresholdBytes,
      allowCowClone: directives?.allowCowClone,
    });

    db = inspection.readOnly
      ? new DatabaseSync(inspection.targetPath, { readOnly: true })
      : new DatabaseSync(inspection.targetPath);
    db.exec("PRAGMA busy_timeout = 5000;");

    const intRows = db.prepare("PRAGMA integrity_check;").all() as Array<{
      integrity_check: string;
    }>;
    const integrityOk = intRows.length === 1 && intRows[0]?.integrity_check === "ok";
    if (!integrityOk) {
      return {
        ok: false,
        integrityOk: false,
        error: `integrity_check failed: ${intRows.map((r) => r.integrity_check).join("; ")}`,
      };
    }

    const fkRows = db.prepare("PRAGMA foreign_key_check;").all();
    if (fkRows.length > 0) {
      return {
        ok: false,
        integrityOk: true,
        error: `foreign_key_check found ${fkRows.length} violation(s)`,
      };
    }

    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name),
    );
    const missingTables = REQUIRED_SCHEMA_TABLES.filter((t) => !tables.has(t));
    const hasCoreMigration =
      tables.has("schema_migrations") &&
      Boolean(
        db.prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 1").get(),
      );
    if (missingTables.length > 0 || !hasCoreMigration) {
      return {
        ok: false,
        integrityOk: true,
        error:
          missingTables.length > 0
            ? `Missing required B4Work tables: ${missingTables.join(", ")}`
            : "Missing core:1 schema migration record",
      };
    }

    const fts = verifyFts5Tables(db, tables, { readOnly: inspection.readOnly });
    if (!fts.ok) {
      return {
        ok: false,
        integrityOk: true,
        error: fts.errors[0] ?? "FTS5 verification failed",
      };
    }

    return { ok: true, integrityOk: true };
  } catch (err) {
    return {
      ok: false,
      integrityOk: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    inspection?.cleanup();
  }
}

async function isCompleteSqliteFileAsync(
  filePath: string,
  directives?: OffsiteWorkerTestDirectives,
): Promise<boolean> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 100) return false;
    if (!hasSqliteMagicHeader(filePath)) return false;
    return (await verifySqliteSnapshotInWorker(filePath, directives)).integrityOk;
  } catch {
    return false;
  }
}

/** Checks known attachment filenames via `lstat` (never calling `readdir` on `files/`). */
async function countSyncedKnownFilesAsync(
  offsiteFilesDir: string,
  localFiles: readonly WorkerLocalFile[],
  encryption?: OffsiteWorkerEncryptionMaterial,
): Promise<number> {
  if (localFiles.length === 0) return 0;

  // Quick check: if `<offsite>/files` doesn't exist yet, zero files are copied and we know for sure.
  try {
    const dirLst = await lstat(offsiteFilesDir);
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    throw err;
  }

  const masterKey = encryption ? Buffer.from(encryption.keyBase64, "base64") : null;
  let synced = 0;
  const batchSize = 8;
  for (let i = 0; i < localFiles.length; i += batchSize) {
    const batch = localFiles.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (file) => {
        try {
          if (masterKey) {
            const opaque = encryptedAttachmentFilename(masterKey, file.filename);
            const lst = await lstat(join(offsiteFilesDir, opaque));
            return (
              !lst.isSymbolicLink() &&
              lst.isFile() &&
              lst.size >= minEncryptedAttachmentSize(file.filename, file.sizeBytes)
            );
          }
          const lst = await lstat(join(offsiteFilesDir, file.filename));
          return !lst.isSymbolicLink() && lst.isFile() && lst.size === file.sizeBytes;
        } catch {
          return false;
        }
      }),
    );
    for (const hit of results) {
      if (hit) synced += 1;
    }
  }
  return synced;
}

async function handleStatus(
  req: Extract<OffsiteWorkerRequest, { op: "status" }>,
): Promise<OffsiteStatusWorkerResult> {
  const directives = req.testDirectives;
  if (directives?.hangAccess) {
    return hangForever();
  }

  const home = resolve(req.homeDir ?? homedir());
  const localBackupNames = req.localBackups.map((b) => b.filename);
  const localByName = new Map(req.localBackups.map((b) => [b.filename, b]));

  const failAccess = (reason: string): OffsiteStatusWorkerResult => {
    const res: OffsiteStatusWorkerResult = {
      destinationAccessible: false,
      statusError: reason,
      syncedFilenames: [],
      syncedFiles: 0,
      onlyOffsite: [],
    };
    send({
      type: "status_known",
      destinationAccessible: false,
      statusError: reason,
      syncedFilenames: [],
      syncedFiles: 0,
    });
    return res;
  };

  try {
    await ensureCloudMountRootExistsAsync(req.dir, home);
  } catch (err) {
    return failAccess(err instanceof Error ? err.message : String(err));
  }

  try {
    const lst = await lstat(req.dir);
    if (lst.isSymbolicLink()) {
      return failAccess("That folder is a link to another folder. Choose the real folder instead.");
    }
    if (!lst.isDirectory()) {
      return failAccess("That is a file, not a folder.");
    }
    if (!(await isReadableWritableDirectoryAsync(req.dir))) {
      return failAccess("B4Work can't write to that folder.");
    }
    if (
      req.expectedNonEmpty &&
      (await isOffsiteDirEffectivelyEmptyAsync(req.dir, localBackupNames, req.computerName))
    ) {
      return failAccess(
        "The folder for backup copies is empty, even though backups were copied there before.",
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (req.lastSyncedAt !== null) {
        return failAccess("The folder for backup copies is gone.");
      }
      if (!(await isReadableDirectoryAsync(dirname(req.dir)))) {
        return failAccess("The folder above this one doesn't exist.");
      }
      // Folder hasn't been created yet, but parent exists
      send({
        type: "status_known",
        destinationAccessible: true,
        statusError: null,
        syncedFilenames: [],
        syncedFiles: 0,
      });
      return {
        destinationAccessible: true,
        statusError: null,
        syncedFilenames: [],
        syncedFiles: 0,
        onlyOffsite: [],
      };
    }
    return failAccess(err instanceof Error ? err.message : String(err));
  }

  // Known local backups via lstat (no directory listing)
  const encryptEnabled = Boolean(req.encrypt);
  const syncedFilenames: string[] = [];
  if (!encryptEnabled || req.encryption) {
    for (const entry of req.localBackups) {
      const targetFilename = encryptEnabled ? `${entry.filename}.enc` : entry.filename;
      const dstPath = join(req.dir, req.computerName, targetFilename);
      try {
        const lst = await lstat(dstPath);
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
  }

  // Known local attachment files via lstat (no directory listing)
  if (directives?.hangFiles) {
    return hangForever();
  }
  const syncedFiles =
    encryptEnabled && !req.encryption
      ? 0
      : await countSyncedKnownFilesAsync(
          join(req.dir, "files"),
          req.localFiles,
          encryptEnabled ? req.encryption : undefined,
        );

  // Publish known counts immediately BEFORE optional `readdir` for other computers' backups.
  send({
    type: "status_known",
    destinationAccessible: true,
    statusError: null,
    syncedFilenames,
    syncedFiles,
  });

  if (directives?.hangReaddir) {
    return hangForever();
  }

  let onlyOffsite: OffsiteBackupEntry[] = [];
  try {
    const allOffsite = await listBackupsAsync(req.dir, {
      includeSubfolders: true,
      source: "offsite",
    });
    onlyOffsite = await filterOnlyOffsiteAsync(
      allOffsite,
      req.localDir,
      req.dir,
      localByName,
      req.computerName,
      encryptEnabled,
    );
  } catch {
    onlyOffsite = [];
  }

  return {
    destinationAccessible: true,
    statusError: null,
    syncedFilenames,
    syncedFiles,
    onlyOffsite,
  };
}

async function handleSync(
  req: Extract<OffsiteWorkerRequest, { op: "sync" }>,
): Promise<OffsiteSyncWorkerResult> {
  const directives = req.testDirectives;
  if (directives?.hangAccess) {
    return hangForever();
  }

  const home = resolve(req.homeDir ?? homedir());
  const encryptEnabled = Boolean(req.encrypt);
  if (encryptEnabled && !req.encryption) {
    throw new B4WorkError(
      "VALIDATION",
      "Backup encryption is on, but the encryption key on this computer is missing. Open Settings → Backups to set your password again or turn encryption off.",
    );
  }
  const encryption = encryptEnabled ? req.encryption : undefined;
  const masterKey = encryption ? Buffer.from(encryption.keyBase64, "base64") : null;

  const safeTarget = resolveSafeBackupCopyDir(req.rawTarget, req.dbPath, { homeDir: req.homeDir });
  const localBackupNames = req.localBackups.map((b) => b.filename);
  const totalBackups = req.localBackups.length;
  const totalFiles = req.localFiles.length;
  const chunkBytes = directives?.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;

  let createdFolder = false;
  let targetExists = false;
  try {
    const targetLst = await lstat(safeTarget);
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
    if (req.alreadyEstablished) {
      throw new B4WorkError(
        "VALIDATION",
        "The folder for backup copies is gone. Reconnect the disk or cloud drive, or choose another folder.",
      );
    }
    const parentDir = dirname(safeTarget);
    let parentIsDir = false;
    try {
      const parentStat = await stat(parentDir);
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
    await ensureCloudMountRootExistsAsync(safeTarget, home);
    if (!(await isReadableWritableDirectoryAsync(parentDir))) {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't create a folder there. Check its permissions, or choose another folder.",
      );
    }
    try {
      await mkdir(safeTarget);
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
        const existingLst = await lstat(safeTarget);
        if (existingLst.isSymbolicLink()) {
          throw new B4WorkError(
            "VALIDATION",
            "That folder is a link to another folder. Choose the real folder instead.",
          );
        }
        if (!existingLst.isDirectory()) {
          throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
        }
        if (!(await isReadableWritableDirectoryAsync(safeTarget))) {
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
    await ensureCloudMountRootExistsAsync(safeTarget, home);
    if (!(await isReadableWritableDirectoryAsync(safeTarget))) {
      throw new B4WorkError(
        "VALIDATION",
        "B4Work can't write to that folder. Check its permissions, or choose another folder.",
      );
    }
    if (
      req.expectedNonEmpty &&
      (await isOffsiteDirEffectivelyEmptyAsync(safeTarget, localBackupNames, [
        req.previousComputerName,
        req.computerName,
      ]))
    ) {
      throw new B4WorkError(
        "VALIDATION",
        "The folder for backup copies is empty, even though backups were copied there before. Check that the disk or cloud drive is connected, or save the folder again in Settings.",
      );
    }
  }

  const computerDir = join(safeTarget, req.computerName);
  assertInsideRoot(safeTarget, computerDir);
  let computerDirExists = false;
  try {
    const computerLst = await lstat(computerDir);
    computerDirExists = true;
    if (computerLst.isSymbolicLink()) {
      throw new B4WorkError(
        "VALIDATION",
        `Refusing to copy backups through symbolic link folder “${req.computerName}”.`,
      );
    }
    if (!computerLst.isDirectory()) {
      throw new B4WorkError(
        "VALIDATION",
        `Can't create computer folder “${req.computerName}” because a file with that name already exists there.`,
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
      await mkdir(computerDir);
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
  const syncedFilenames: string[] = [];
  let doneBackups = 0;
  let doneFiles = 0;
  let firstBackupEmitted = false;

  const emitProgress = (phase: "preparing" | "backups" | "files") => {
    send({
      type: "progress",
      phase,
      copiedBackups: doneBackups,
      totalBackups,
      copiedFiles: doneFiles,
      totalFiles,
      accessible: true,
      targetDir: safeTarget,
      createdFolder,
      syncedFilenames: [...syncedFilenames],
    });
  };

  emitProgress("backups");

  if (req.localBackups.length === 0) {
    firstBackupEmitted = true;
    send({
      type: "first_backup_landed",
      targetDir: safeTarget,
      createdFolder,
      filename: null,
    });
  }

  for (const entry of req.localBackups) {
    if (!isValidBackupFilename(entry.filename)) continue;
    const srcPath = join(req.backupsDir, entry.filename);

    try {
      let srcHash: string | null = null;
      const getSrcHash = async (): Promise<string> => {
        if (srcHash === null) {
          srcHash = await hashFileChunkedAsync(srcPath, {
            chunkBytes,
            onChunk: () => emitProgress("backups"),
          });
        }
        return srcHash;
      };
      let srcMac: string | null = null;
      const getSrcMac = async (): Promise<string> => {
        if (srcMac === null) {
          if (!masterKey) {
            throw new B4WorkError("VALIDATION", "Missing backup encryption key");
          }
          srcMac = await computeContentMacChunkedAsync(masterKey, srcPath, {
            chunkBytes,
            onChunk: () => emitProgress("backups"),
          });
        }
        return srcMac;
      };

      let resolvedAction:
        | { kind: "skip" }
        | { kind: "copy"; dstFilename: string; dstPath: string }
        | { kind: "fail"; error: string } = {
        kind: "fail",
        error: "Too many conflicting backup files with the same timestamp in off-site folder",
      };

      const targetBaseFilename = encryption ? `${entry.filename}.enc` : entry.filename;
      const candidates = offsiteCollisionCandidates(targetBaseFilename);
      for (const candidateFilename of candidates) {
        const candidatePath = join(computerDir, candidateFilename);

        let existingDstStat: Awaited<ReturnType<typeof lstat>> | null = null;
        try {
          existingDstStat = await lstat(candidatePath);
        } catch (err) {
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

        if (encryption) {
          const inspected = await inspectEncryptedHeaderAsync(candidatePath);
          if (inspected.isEncrypted && inspected.valid && inspected.header.kind === "backup") {
            const expectedSize = expectedEncryptedFileSize(
              inspected.header.headerByteLength,
              entry.sizeBytes,
              inspected.header.chunkSize,
            );
            if (
              keyIdsMatch(inspected.header.keyId, encryption.keyId) &&
              inspected.header.contentMac &&
              existingDstStat.size === expectedSize &&
              inspected.header.contentMac === (await getSrcMac())
            ) {
              resolvedAction = { kind: "skip" };
              break;
            }
            if (
              existingDstStat.size >=
              expectedEncryptedFileSize(
                inspected.header.headerByteLength,
                100,
                inspected.header.chunkSize,
              )
            ) {
              continue;
            }
          }
          resolvedAction = { kind: "copy", dstFilename: candidateFilename, dstPath: candidatePath };
          break;
        }

        if (existingDstStat.size === entry.sizeBytes) {
          const [sHash, dHash] = await Promise.all([
            getSrcHash(),
            hashFileChunkedAsync(candidatePath, {
              chunkBytes,
              onChunk: () => emitProgress("backups"),
            }),
          ]);
          if (sHash === dHash) {
            resolvedAction = { kind: "skip" };
            break;
          }
        }

        if (await isCompleteSqliteFileAsync(candidatePath, directives)) {
          continue;
        }

        resolvedAction = { kind: "copy", dstFilename: candidateFilename, dstPath: candidatePath };
        break;
      }

      if (resolvedAction.kind === "skip") {
        skipped.push(targetBaseFilename);
        syncedFilenames.push(entry.filename);
        doneBackups += 1;
        emitProgress("backups");
        if (!firstBackupEmitted) {
          firstBackupEmitted = true;
          send({
            type: "first_backup_landed",
            targetDir: safeTarget,
            createdFolder,
            filename: targetBaseFilename,
          });
        }
        continue;
      }
      if (resolvedAction.kind === "fail") {
        failed.push({ filename: entry.filename, error: resolvedAction.error });
        emitProgress("backups");
        continue;
      }

      const check = await verifySqliteSnapshotInWorker(srcPath, directives);
      if (!check.ok) {
        failed.push({
          filename: entry.filename,
          error: check.error ?? "Snapshot failed integrity verification",
        });
        emitProgress("backups");
        continue;
      }

      if (directives?.backupCopyDelayMs) {
        await sleep(directives.backupCopyDelayMs);
      }

      if (encryption) {
        const contentMac = await getSrcMac();
        await encryptBackupFileChunkedAtomicAsync(srcPath, resolvedAction.dstPath, encryption, {
          contentMac,
          chunkBytes,
          onChunk: () => emitProgress("backups"),
        });
      } else {
        await copyFileChunkedAtomicAsync(srcPath, resolvedAction.dstPath, {
          chunkBytes,
          onChunk: () => emitProgress("backups"),
        });
      }
      copied.push(resolvedAction.dstFilename);
      syncedFilenames.push(entry.filename);
      doneBackups += 1;
      emitProgress("backups");

      if (!firstBackupEmitted) {
        firstBackupEmitted = true;
        send({
          type: "first_backup_landed",
          targetDir: safeTarget,
          createdFolder,
          filename: resolvedAction.dstFilename,
        });
      }
    } catch (err) {
      const fsMessage = describeFolderFsError(err, safeTarget, "write");
      failed.push({
        filename: entry.filename,
        error: fsMessage ?? (err instanceof Error ? err.message : String(err)),
      });
      emitProgress("backups");
    }
  }

  send({
    type: "backups_done",
    targetDir: safeTarget,
    createdFolder,
    copied: [...copied],
    skipped: [...skipped],
    failed: [...failed],
    totalFiles,
  });

  // Stage 2: Copy attached pictures and files using known filenames (NO `readdir` on `files/`!)
  let newlyCopiedFiles = 0;
  if (req.localFiles.length > 0) {
    const maxFileBytes = directives?.maxFileBytes ?? MAX_STORED_FILE_BYTES;
    const filesDst = join(safeTarget, "files");
    assertInsideRoot(safeTarget, filesDst);
    await ensureSafeFilesDirAsync(req.filesDir, { create: false });
    await ensureSafeFilesDirAsync(filesDst, { create: false });
    let ensuredFilesDir = false;
    emitProgress("files");

    for (let i = 0; i < req.localFiles.length; i += 1) {
      const file = req.localFiles[i];
      if (!file) continue;

      if (directives?.stallOnFileIndex === i) {
        return hangForever();
      }
      if (directives?.fileCopyDelayMs) {
        await sleep(directives.fileCopyDelayMs);
      }

      const dstFilename = masterKey
        ? encryptedAttachmentFilename(masterKey, file.filename)
        : file.filename;
      const dstPath = join(filesDst, dstFilename);
      try {
        if (file.sizeBytes > maxFileBytes) {
          failed.push({
            filename: file.filename,
            error: "File exceeds maximum allowed size",
          });
          emitProgress("files");
          continue;
        }

        let alreadyPresent = false;
        try {
          const dstLst = await lstat(dstPath);
          if (dstLst.isSymbolicLink() || !dstLst.isFile()) {
            failed.push({
              filename: file.filename,
              error: "Refusing to overwrite symlink or non-file in off-site folder",
            });
            emitProgress("files");
            continue;
          }
          if (encryption) {
            const minSize = minEncryptedAttachmentSize(file.filename, file.sizeBytes);
            const expectedForCurrent = expectedEncryptedAttachmentSize(
              encryptedAttachmentHeaderByteLength(encryption, chunkBytes),
              file.filename,
              file.sizeBytes,
              chunkBytes,
            );
            if (dstLst.size >= expectedForCurrent) {
              alreadyPresent = true;
            } else if (dstLst.size >= minSize) {
              // Narrow band between the cross-version lower bound and this computer's header length:
              // inspect the header so even a small truncation (e.g. partial GCM tag) is healed while
              // intact copies written by another B4Work version are still skipped.
              const inspected = await inspectEncryptedHeaderAsync(dstPath);
              if (
                inspected.isEncrypted &&
                inspected.valid &&
                inspected.header.kind === "file" &&
                keyIdsMatch(inspected.header.keyId, encryption.keyId) &&
                dstLst.size ===
                  expectedEncryptedAttachmentSize(
                    inspected.header.headerByteLength,
                    file.filename,
                    file.sizeBytes,
                    inspected.header.chunkSize,
                  )
              ) {
                alreadyPresent = true;
              }
            }
          } else if (dstLst.size === file.sizeBytes) {
            alreadyPresent = true;
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            throw translateFolderFsError(err, filesDst, "read");
          }
        }

        if (alreadyPresent) {
          doneFiles += 1;
          emitProgress("files");
          continue;
        }

        if (!ensuredFilesDir) {
          await ensureSafeFilesDirAsync(filesDst, { create: true, mode: 0o700, recursive: false });
          ensuredFilesDir = true;
        }
        if (encryption) {
          await encryptAttachmentFileChunkedAtomicAsync(
            join(req.filesDir, file.filename),
            file.filename,
            dstPath,
            encryption,
            {
              verifyContentHash: true,
              chunkBytes,
              maxFileBytes,
              onChunk: () => emitProgress("files"),
            },
          );
        } else {
          const content = await readRegularFileBoundedAsync(
            join(req.filesDir, file.filename),
            maxFileBytes,
          );
          if (!file.filename.startsWith(idOfBytes(content))) {
            throw new Error("The file is damaged");
          }
          await writeBufferChunkedAtomicAsync(dstPath, content, {
            chunkBytes,
            onChunk: () => emitProgress("files"),
          });
        }
        newlyCopiedFiles += 1;
        doneFiles += 1;
        emitProgress("files");
      } catch (err) {
        const fsMessage = describeFolderFsError(err, filesDst, "write");
        failed.push({
          filename: file.filename,
          error: fsMessage ?? (err instanceof Error ? err.message : String(err)),
        });
        emitProgress("files");
      }
    }
  }

  const hasCopies =
    copied.length > 0 ||
    skipped.length > 0 ||
    doneFiles > 0 ||
    !(await isOffsiteDirEffectivelyEmptyAsync(safeTarget, localBackupNames, req.computerName));

  return {
    targetDir: safeTarget,
    copied,
    skipped,
    copiedFiles: newlyCopiedFiles,
    failed,
    createdFolder,
    hasCopies,
  };
}

async function handleBrowse(
  req: Extract<OffsiteWorkerRequest, { op: "browse" }>,
): Promise<OffsiteBrowseWorkerResult> {
  if (req.testDirectives?.hangAccess || req.testDirectives?.hangReaddir) {
    return hangForever();
  }
  const trimmed = req.rawDir.trim();
  if (trimmed) {
    const home = resolve(req.homeDir ?? homedir());
    const expanded =
      trimmed === "~"
        ? home
        : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
          ? join(home, trimmed.slice(2))
          : trimmed;
    if (expanded.startsWith(sep)) {
      await ensureCloudMountRootExistsAsync(resolve(expanded), home);
    }
  }
  const safeDir = resolveSafeBackupBrowseDir(req.rawDir, req.homeDir);
  const backups = await listBackupsAsync(safeDir, {
    includeSubfolders: true,
    source: "folder",
    checkHeaders: true,
  });
  return { dir: safeDir, backups };
}

async function handleValidateSetup(
  req: Extract<OffsiteWorkerRequest, { op: "validate_setup" }>,
): Promise<{ dir: string; exists: boolean }> {
  if (req.testDirectives?.hangAccess) {
    return hangForever();
  }
  return validateWritableUserFolderDir(req.rawDir, {
    dbPath: req.dbPath,
    homeDir: req.homeDir,
    allowRelative: false,
    purpose: "backup-copy",
  });
}

async function collectUnencryptedCopiesInDirAsync(
  dir: string,
  options: { onlyComputerName?: string } = {},
): Promise<{
  backups: Array<{
    parentDir: string;
    computerName: string | null;
    filename: string;
    fullPath: string;
    sizeBytes: number;
  }>;
  files: Array<{ filename: string; fullPath: string; sizeBytes: number }>;
}> {
  const backups: Array<{
    parentDir: string;
    computerName: string | null;
    filename: string;
    fullPath: string;
    sizeBytes: number;
  }> = [];
  const files: Array<{ filename: string; fullPath: string; sizeBytes: number }> = [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { backups, files };
    throw err;
  }

  for (const name of entries) {
    if (PLAIN_BACKUP_FILE_RE.test(name)) {
      const fullPath = join(dir, name);
      try {
        const lst = await lstat(fullPath);
        if (!lst.isSymbolicLink() && lst.isFile()) {
          backups.push({
            parentDir: dir,
            computerName: null,
            filename: name,
            fullPath,
            sizeBytes: lst.size,
          });
        }
      } catch {
        // ignore vanished file
      }
      continue;
    }
    if (!isSafeComputerSubdirName(name)) continue;
    if (options.onlyComputerName !== undefined && name !== options.onlyComputerName) continue;
    const subDir = join(dir, name);
    let subLst: Awaited<ReturnType<typeof lstat>>;
    try {
      subLst = await lstat(subDir);
    } catch {
      continue;
    }
    if (subLst.isSymbolicLink() || !subLst.isDirectory()) continue;
    let subNames: string[];
    try {
      subNames = await readdir(subDir);
    } catch {
      continue;
    }
    for (const subName of subNames) {
      if (!PLAIN_BACKUP_FILE_RE.test(subName)) continue;
      const fullPath = join(subDir, subName);
      try {
        const lst = await lstat(fullPath);
        if (!lst.isSymbolicLink() && lst.isFile()) {
          backups.push({
            parentDir: subDir,
            computerName: name,
            filename: subName,
            fullPath,
            sizeBytes: lst.size,
          });
        }
      } catch {
        // ignore vanished file
      }
    }
  }

  const filesDir = join(dir, "files");
  try {
    const filesLst = await lstat(filesDir);
    if (!filesLst.isSymbolicLink() && filesLst.isDirectory()) {
      const fileEntries = await readdir(filesDir);
      for (const name of fileEntries) {
        if (!STORED_FILE_NAME_RE.test(name)) continue;
        const fullPath = join(filesDir, name);
        try {
          const lst = await lstat(fullPath);
          if (!lst.isSymbolicLink() && lst.isFile()) {
            files.push({ filename: name, fullPath, sizeBytes: lst.size });
          }
        } catch {
          // ignore vanished file
        }
      }
    }
  } catch {
    // No files/ directory yet
  }

  return { backups, files };
}

async function handleInspectUnencrypted(
  req: Extract<OffsiteWorkerRequest, { op: "inspect_unencrypted" }>,
): Promise<OffsiteInspectUnencryptedWorkerResult> {
  if (req.testDirectives?.hangAccess || req.testDirectives?.hangReaddir) {
    return hangForever();
  }
  const home = resolve(req.homeDir ?? homedir());
  await ensureCloudMountRootExistsAsync(req.dir, home);
  try {
    const lst = await lstat(req.dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { unencryptedBackups: 0, unencryptedFiles: 0 };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { unencryptedBackups: 0, unencryptedFiles: 0 };
    }
    throw translateFolderFsError(err, req.dir, "read");
  }
  const found = await collectUnencryptedCopiesInDirAsync(req.dir);
  return {
    unencryptedBackups: found.backups.length,
    unencryptedFiles: found.files.length,
  };
}

async function handleApplyEncryption(
  req: Extract<OffsiteWorkerRequest, { op: "apply_encryption" }>,
): Promise<OffsiteApplyEncryptionWorkerResult> {
  if (req.testDirectives?.hangAccess) {
    return hangForever();
  }
  const home = resolve(req.homeDir ?? homedir());
  await ensureCloudMountRootExistsAsync(req.dir, home);
  const rootLst = await lstat(req.dir).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw translateFolderFsError(err, req.dir, "write");
  });
  if (!rootLst) {
    return {
      encryptedBackups: 0,
      encryptedFiles: 0,
      deletedBackups: 0,
      deletedFiles: 0,
      failed: [],
    };
  }
  if (rootLst.isSymbolicLink()) {
    throw new B4WorkError(
      "VALIDATION",
      "That folder is a link to another folder. Choose the real folder instead.",
    );
  }
  if (!rootLst.isDirectory()) {
    throw new B4WorkError("VALIDATION", "That is a file, not a folder.");
  }
  if (!(await isReadableWritableDirectoryAsync(req.dir))) {
    throw new B4WorkError(
      "VALIDATION",
      "B4Work can't write to that folder. Check its permissions, or choose another folder.",
    );
  }

  // Signal immediately once the root folder responds so concurrent status/sync callers treat a
  // healthy directory scan and multi-second encryption run as active rather than hung on mount.
  send({
    type: "progress",
    phase: "preparing",
    copiedBackups: 0,
    totalBackups: 0,
    copiedFiles: 0,
    totalFiles: 0,
    accessible: true,
  });

  // Scope `mode: "delete"` to this computer's subfolder + legacy top-level copies + shared files,
  // preserving every other computer's subfolder untouched.
  const found = await collectUnencryptedCopiesInDirAsync(
    req.dir,
    req.mode === "delete" && req.computerName ? { onlyComputerName: req.computerName } : {},
  );
  const chunkBytes = req.testDirectives?.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;
  const maxFileBytes = req.testDirectives?.maxFileBytes ?? MAX_STORED_FILE_BYTES;
  const masterKey = Buffer.from(req.encryption.keyBase64, "base64");
  const failed: Array<{ filename: string; error: string }> = [];
  let encryptedBackups = 0;
  let encryptedFiles = 0;
  let deletedBackups = 0;
  let deletedFiles = 0;

  const heartbeat = (phase: "backups" | "files") => {
    send({
      type: "progress",
      phase,
      copiedBackups: encryptedBackups + deletedBackups,
      totalBackups: found.backups.length,
      copiedFiles: encryptedFiles + deletedFiles,
      totalFiles: found.files.length,
      accessible: true,
    });
  };

  // Signal immediately that the folder is accessible so concurrent status/sync callers know this
  // worker is actively running rather than hung on a mountpoint.
  heartbeat("backups");

  if (req.testDirectives?.applyEncryptionDelayMs) {
    await sleep(req.testDirectives.applyEncryptionDelayMs);
  }

  if (req.mode === "delete") {
    for (const backup of found.backups) {
      try {
        assertInsideRoot(req.dir, backup.fullPath);
        await rm(backup.fullPath, { force: true });
        deletedBackups += 1;
        heartbeat("backups");
      } catch (err) {
        failed.push({
          filename: backup.filename,
          error:
            describeFolderFsError(err, req.dir, "write") ??
            (err instanceof Error ? err.message : String(err)),
        });
      }
    }
    for (const file of found.files) {
      try {
        assertInsideRoot(req.dir, file.fullPath);
        await rm(file.fullPath, { force: true });
        deletedFiles += 1;
        heartbeat("files");
      } catch (err) {
        failed.push({
          filename: file.filename,
          error:
            describeFolderFsError(err, req.dir, "write") ??
            (err instanceof Error ? err.message : String(err)),
        });
      }
    }
    return { encryptedBackups, encryptedFiles, deletedBackups, deletedFiles, failed };
  }

  // mode === "encrypt"
  for (const backup of found.backups) {
    try {
      assertInsideRoot(req.dir, backup.fullPath);
      const srcMac = await computeContentMacChunkedAsync(masterKey, backup.fullPath, {
        chunkBytes,
        onChunk: () => heartbeat("backups"),
      });

      const candidates = offsiteCollisionCandidates(`${backup.filename}.enc`);
      let dstPath: string | null = null;
      let alreadyEncrypted = false;
      for (const candidateFilename of candidates) {
        const candidatePath = join(backup.parentDir, candidateFilename);
        let existingLst: Awaited<ReturnType<typeof lstat>> | null = null;
        try {
          existingLst = await lstat(candidatePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (!existingLst) {
          dstPath = candidatePath;
          break;
        }
        if (existingLst.isSymbolicLink() || !existingLst.isFile()) {
          throw new B4WorkError(
            "VALIDATION",
            "Refusing to overwrite symlink or non-file in off-site folder",
          );
        }
        const inspected = await inspectEncryptedHeaderAsync(candidatePath);
        if (inspected.isEncrypted && inspected.valid && inspected.header.kind === "backup") {
          const expectedSize = expectedEncryptedFileSize(
            inspected.header.headerByteLength,
            backup.sizeBytes,
            inspected.header.chunkSize,
          );
          if (
            keyIdsMatch(inspected.header.keyId, req.encryption.keyId) &&
            inspected.header.contentMac === srcMac &&
            existingLst.size === expectedSize
          ) {
            alreadyEncrypted = true;
            dstPath = candidatePath;
            break;
          }
          if (
            existingLst.size >=
            expectedEncryptedFileSize(
              inspected.header.headerByteLength,
              100,
              inspected.header.chunkSize,
            )
          ) {
            continue;
          }
        }
        dstPath = candidatePath;
        break;
      }

      if (!dstPath) {
        throw new Error("Too many conflicting encrypted backup files in off-site folder");
      }

      if (!alreadyEncrypted) {
        await encryptBackupFileChunkedAtomicAsync(backup.fullPath, dstPath, req.encryption, {
          contentMac: srcMac,
          chunkBytes,
          onChunk: () => heartbeat("backups"),
        });
      }
      await rm(backup.fullPath, { force: true });
      encryptedBackups += 1;
      heartbeat("backups");
    } catch (err) {
      failed.push({
        filename: backup.filename,
        error:
          describeFolderFsError(err, req.dir, "write") ??
          (err instanceof Error ? err.message : String(err)),
      });
    }
  }

  const filesDir = join(req.dir, "files");
  if (found.files.length > 0) {
    await ensureSafeFilesDirAsync(filesDir, { create: false });
  }
  for (const file of found.files) {
    try {
      assertInsideRoot(req.dir, file.fullPath);
      if (file.sizeBytes > maxFileBytes) {
        throw new B4WorkError("PAYLOAD_TOO_LARGE", "File exceeds maximum allowed size");
      }
      const opaqueName = encryptedAttachmentFilename(masterKey, file.filename);
      const dstPath = join(filesDir, opaqueName);
      let alreadyPresent = false;
      try {
        const dstLst = await lstat(dstPath);
        if (dstLst.isSymbolicLink() || !dstLst.isFile()) {
          throw new B4WorkError(
            "VALIDATION",
            "Refusing to overwrite symlink or non-file in off-site folder",
          );
        }
        const inspected = await inspectEncryptedHeaderAsync(dstPath);
        if (
          inspected.isEncrypted &&
          inspected.valid &&
          inspected.header.kind === "file" &&
          keyIdsMatch(inspected.header.keyId, req.encryption.keyId) &&
          dstLst.size ===
            expectedEncryptedAttachmentSize(
              inspected.header.headerByteLength,
              file.filename,
              file.sizeBytes,
              inspected.header.chunkSize,
            )
        ) {
          alreadyPresent = true;
        }
      } catch (err) {
        if (err instanceof B4WorkError) throw err;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      if (!alreadyPresent) {
        await encryptAttachmentFileChunkedAtomicAsync(
          file.fullPath,
          file.filename,
          dstPath,
          req.encryption,
          {
            verifyContentHash: true,
            chunkBytes,
            maxFileBytes,
            onChunk: () => heartbeat("files"),
          },
        );
      }
      await rm(file.fullPath, { force: true });
      encryptedFiles += 1;
      heartbeat("files");
    } catch (err) {
      failed.push({
        filename: file.filename,
        error:
          describeFolderFsError(err, filesDir, "write") ??
          (err instanceof Error ? err.message : String(err)),
      });
    }
  }

  return { encryptedBackups, encryptedFiles, deletedBackups, deletedFiles, failed };
}

async function findBackupFileInDirAsync(
  rootDir: string,
  filename: string,
  computerName?: string | null,
): Promise<{ fullPath: string; computerName: string | null } | null> {
  if (!isValidBackupFilename(filename)) return null;
  try {
    const rootLst = await lstat(rootDir);
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return null;
  } catch {
    return null;
  }

  let targetDir = rootDir;
  let resolvedComputer: string | null = null;
  if (computerName) {
    if (!isSafeComputerSubdirName(computerName)) return null;
    targetDir = join(rootDir, computerName);
    try {
      const subLst = await lstat(targetDir);
      if (subLst.isSymbolicLink() || !subLst.isDirectory()) return null;
    } catch {
      return null;
    }
    resolvedComputer = computerName;
  }

  const fullPath = join(targetDir, filename);
  try {
    assertInsideRoot(resolve(rootDir), fullPath);
    const fileLst = await lstat(fullPath);
    if (fileLst.isSymbolicLink() || !fileLst.isFile()) return null;
    return { fullPath, computerName: resolvedComputer };
  } catch {
    return null;
  }
}

async function findBackupFileAnySubfolderAsync(
  rootDir: string,
  filename: string,
  preferredComputer?: string | null,
): Promise<{ fullPath: string; computerName: string | null } | null> {
  if (preferredComputer) {
    const preferred = await findBackupFileInDirAsync(rootDir, filename, preferredComputer);
    if (preferred) return preferred;
  }
  const legacyRoot = await findBackupFileInDirAsync(rootDir, filename, null);
  if (legacyRoot) return legacyRoot;

  let entries: string[];
  try {
    entries = (await readdir(rootDir)).sort();
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!isSafeComputerSubdirName(name) || name === preferredComputer) continue;
    const hit = await findBackupFileInDirAsync(rootDir, filename, name);
    if (hit) return hit;
  }
  return null;
}

async function handleStageBackup(
  req: Extract<OffsiteWorkerRequest, { op: "stage_backup" }>,
): Promise<OffsiteStageBackupWorkerResult> {
  const directives = req.testDirectives;
  if (directives?.hangAccess) {
    return hangForever();
  }
  if (!isValidBackupFilename(req.filename)) {
    throw new B4WorkError("VALIDATION", "Invalid backup filename");
  }
  if (req.computerName && !isSafeComputerSubdirName(req.computerName)) {
    throw new B4WorkError("VALIDATION", "Invalid computer folder name");
  }

  const home = resolve(req.homeDir ?? homedir());
  let safeDir: string;
  if (req.isBrowseDir) {
    const trimmed = req.rawDir.trim();
    if (trimmed) {
      const expanded =
        trimmed === "~"
          ? home
          : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
            ? join(home, trimmed.slice(2))
            : trimmed;
      if (expanded.startsWith(sep)) {
        await ensureCloudMountRootExistsAsync(resolve(expanded), home);
      }
    }
    safeDir = resolveSafeBackupBrowseDir(req.rawDir, req.homeDir);
  } else {
    safeDir = resolve(req.rawDir);
    await ensureCloudMountRootExistsAsync(safeDir, home);
    try {
      const lst = await lstat(safeDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new B4WorkError("NOT_FOUND", `Backup not found: ${req.filename}`);
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new B4WorkError("NOT_FOUND", `Backup not found: ${req.filename}`);
      }
      throw translateFolderFsError(err, safeDir, "read");
    }
  }

  const found =
    req.computerName !== undefined
      ? await findBackupFileInDirAsync(safeDir, req.filename, req.computerName || null)
      : await findBackupFileAnySubfolderAsync(safeDir, req.filename, req.preferredComputerName);
  if (!found) {
    throw new B4WorkError("NOT_FOUND", `Backup not found: ${req.filename}`);
  }

  const chunkBytes = directives?.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES;
  const emitStageProgress = (
    phase: "backups" | "files",
    copiedBackups: number,
    totalBackups: number,
    copiedFiles: number,
    totalFiles: number,
  ) => {
    send({
      type: "progress",
      phase,
      copiedBackups,
      totalBackups,
      copiedFiles,
      totalFiles,
      accessible: true,
    });
  };

  emitStageProgress("backups", 0, 1, 0, 0);
  if (directives?.backupCopyDelayMs) {
    await sleep(directives.backupCopyDelayMs);
  }

  const stagedPath = join(req.stageDir, req.filename);
  assertInsideRoot(resolve(req.stageDir), stagedPath);
  await copyFileChunkedAtomicAsync(found.fullPath, stagedPath, {
    chunkBytes,
    onChunk: () => emitStageProgress("backups", 0, 1, 0, 0),
  });
  emitStageProgress("backups", 1, 1, 0, 0);

  if (req.includeFiles) {
    const resolvedRoot = resolve(safeDir);
    const parentOfFound = dirname(found.fullPath);
    const grandparentOfFound = dirname(parentOfFound);
    const rawCandidates = [join(parentOfFound, "files"), join(grandparentOfFound, "files")];
    const seenCandidates = new Set<string>();
    const targetFilesReal = req.targetFilesDir
      ? await realpath(req.targetFilesDir).catch(() => resolve(req.targetFilesDir as string))
      : null;
    const existingLocalSet = new Set(req.existingLocalFiles ?? []);
    const maxPlainFileBytes = directives?.maxFileBytes ?? MAX_STORED_FILE_BYTES;
    const maxEncryptedFileBytes = maxPlainFileBytes + 2 * 1024 * 1024;

    for (const candidate of rawCandidates) {
      const resolvedCandidate = resolve(candidate);
      if (seenCandidates.has(resolvedCandidate)) continue;
      seenCandidates.add(resolvedCandidate);
      try {
        assertInsideRoot(resolvedRoot, resolvedCandidate);
      } catch {
        continue;
      }
      let candLst: Awaited<ReturnType<typeof lstat>>;
      try {
        candLst = await lstat(resolvedCandidate);
      } catch {
        continue;
      }
      if (candLst.isSymbolicLink() || !candLst.isDirectory()) continue;
      if (targetFilesReal) {
        const candReal = await realpath(resolvedCandidate).catch(() => resolvedCandidate);
        if (candReal === targetFilesReal) continue;
      }

      let entries: string[];
      try {
        entries = await readdir(resolvedCandidate);
      } catch {
        continue;
      }
      const filesToStage = entries.filter(
        (name) =>
          (STORED_FILE_NAME_RE.test(name) && !existingLocalSet.has(name)) ||
          ENCRYPTED_ATTACHMENT_FILE_RE.test(name),
      );
      if (filesToStage.length > 0) {
        const stagedFilesDir = join(req.stageDir, "files");
        await mkdir(stagedFilesDir, { recursive: true, mode: 0o700 });
        let stagedFiles = 0;
        for (let i = 0; i < filesToStage.length; i += 1) {
          const name = filesToStage[i];
          if (!name) continue;
          if (directives?.stallOnFileIndex === i) {
            return hangForever();
          }
          if (directives?.fileCopyDelayMs) {
            await sleep(directives.fileCopyDelayMs);
          }
          const srcFile = join(resolvedCandidate, name);
          try {
            assertInsideRoot(resolvedCandidate, srcFile);
            const flst = await lstat(srcFile);
            if (flst.isSymbolicLink() || !flst.isFile()) continue;
            const maxAllowed = ENCRYPTED_ATTACHMENT_FILE_RE.test(name)
              ? maxEncryptedFileBytes
              : maxPlainFileBytes;
            if (flst.size > maxAllowed) continue;
            const dstFile = join(stagedFilesDir, name);
            assertInsideRoot(resolve(stagedFilesDir), dstFile);
            await copyFileChunkedAtomicAsync(srcFile, dstFile, {
              chunkBytes,
              onChunk: () => emitStageProgress("files", 1, 1, stagedFiles, filesToStage.length),
            });
            stagedFiles += 1;
            emitStageProgress("files", 1, 1, stagedFiles, filesToStage.length);
          } catch {
            // Skip unreadable/vanished entries cleanly; restore.ts flags any missing referenced files.
          }
        }
      }
      break;
    }
  }

  return {
    stagedPath,
    resolvedDir: safeDir,
    computerName: found.computerName,
  };
}

async function runRequest(req: OffsiteWorkerRequest): Promise<void> {
  try {
    let data: unknown;
    switch (req.op) {
      case "status":
        data = await handleStatus(req);
        break;
      case "sync":
        data = await handleSync(req);
        break;
      case "browse":
        data = await handleBrowse(req);
        break;
      case "validate_setup":
        data = await handleValidateSetup(req);
        break;
      case "inspect_unencrypted":
        data = await handleInspectUnencrypted(req);
        break;
      case "apply_encryption":
        data = await handleApplyEncryption(req);
        break;
      case "stage_backup":
        data = await handleStageBackup(req);
        break;
      default:
        throw new B4WorkError("VALIDATION", "Unknown off-site backup worker operation");
    }
    await sendAsync({ type: "result", data });
  } catch (err) {
    if (isB4WorkError(err)) {
      await sendAsync({ type: "error", code: err.code, message: err.message, isB4WorkError: true });
    } else {
      await sendAsync({
        type: "error",
        code: "STORAGE_ERROR",
        message: err instanceof Error ? err.message : String(err),
        isB4WorkError: false,
      });
    }
  } finally {
    shuttingDownCleanly = true;
    if (process.connected && typeof process.disconnect === "function") {
      process.disconnect();
    }
    process.exitCode = 0;
  }
}

process.once("message", (msg: OffsiteWorkerRequest) => {
  void runRequest(msg);
});

// Signal parent only after Node and this module have booted, so startup cost doesn't skew short test timeouts.
const testBootDelayMs = Number(process.env.B4WORK_TEST_WORKER_BOOT_DELAY_MS ?? "0");
if (Number.isFinite(testBootDelayMs) && testBootDelayMs > 0) {
  setTimeout(() => send({ type: "ready" }), Math.min(testBootDelayMs, 5_000));
} else {
  send({ type: "ready" });
}
