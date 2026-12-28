import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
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
  hashFileChunkedAsync,
  hasSqliteMagicHeader,
  IGNORED_OS_METADATA,
  idOfBytes,
  inspectBackupFileValidity,
  isSafeComputerSubdirName,
  isValidBackupFilename,
  locationKeyForBackup,
  type OffsiteBackupEntry,
  type OffsiteBackupInvalidReason,
  type OffsiteBackupSource,
  offsiteCollisionCandidates,
  sortBackupEntries,
  writeBufferChunkedAtomicAsync,
} from "./offsiteCommon.ts";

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

const REQUIRED_SCHEMA_TABLES = [
  "spaces",
  "statuses",
  "items",
  "pages",
  "module_configs",
  "event_log",
  "proposals",
] as const;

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
  chunkBytes?: number;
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
    };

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
  computerName?: string | null,
): Promise<boolean> {
  for (const name of localBackupNames) {
    if (computerName && isSafeComputerSubdirName(computerName)) {
      try {
        const subSt = await lstat(join(dirPath, computerName, name));
        if (!subSt.isSymbolicLink() && subSt.isFile()) return true;
      } catch {
        // Not in per-computer subfolder yet
      }
    }
    try {
      const st = await lstat(join(dirPath, name));
      if (!st.isSymbolicLink() && st.isFile()) return true;
    } catch {
      // Not at legacy root either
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
  computerName?: string | null,
): Promise<boolean> {
  if (await hasKnownCopyInOffsiteDirAsync(dirPath, localBackupNames, computerName)) {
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
        const invalidReason: OffsiteBackupInvalidReason | undefined = options.checkHeaders
          ? inspectBackupFileValidity(fullPath, lst.size)
          : lst.size === 0
            ? "empty"
            : lst.size < 100
              ? "invalid"
              : undefined;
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
        const invalidReason: OffsiteBackupInvalidReason | undefined = options.checkHeaders
          ? inspectBackupFileValidity(fullPath, lst.size)
          : lst.size === 0
            ? "empty"
            : lst.size < 100
              ? "invalid"
              : undefined;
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
): Promise<OffsiteBackupEntry[]> {
  const result: OffsiteBackupEntry[] = [];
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
          hashFileChunkedAsync(join(localDir, entry.filename)),
          hashFileChunkedAsync(join(offsiteDir, entry.filename)),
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

/** Lazy SQLite verifier so the worker avoids loading `node:sqlite` unless verifying a backup. */
async function verifySqliteSnapshotInWorker(
  filePath: string,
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
  let tempDir: string | null = null;
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    let targetPath = absPath;
    let readOnly = false;
    if (lst.size <= 200 * 1024 * 1024) {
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

    for (const ftsTable of ["items_fts", "pages_fts"] as const) {
      if (!tables.has(ftsTable)) {
        return { ok: false, integrityOk: true, error: `Missing FTS5 table: ${ftsTable}` };
      }
      db.exec(`INSERT INTO ${ftsTable}(${ftsTable}, rank) VALUES('integrity-check', 1);`);
    }

    const hasCore7 =
      tables.has("schema_migrations") &&
      Boolean(
        db.prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 7").get(),
      );
    if (tables.has("item_comments_fts")) {
      db.exec(
        "INSERT INTO item_comments_fts(item_comments_fts, rank) VALUES('integrity-check', 1);",
      );
    } else if (hasCore7) {
      return { ok: false, integrityOk: true, error: "Missing FTS5 table: item_comments_fts" };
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
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

async function isCompleteSqliteFileAsync(filePath: string): Promise<boolean> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 100) return false;
    if (!hasSqliteMagicHeader(filePath)) return false;
    return (await verifySqliteSnapshotInWorker(filePath)).integrityOk;
  } catch {
    return false;
  }
}

/** Checks known attachment filenames via `lstat` (never calling `readdir` on `files/`). */
async function countSyncedKnownFilesAsync(
  offsiteFilesDir: string,
  localFiles: readonly WorkerLocalFile[],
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

  let synced = 0;
  const batchSize = 8;
  for (let i = 0; i < localFiles.length; i += batchSize) {
    const batch = localFiles.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (file) => {
        try {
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
  const syncedFilenames: string[] = [];
  for (const entry of req.localBackups) {
    const dstPath = join(req.dir, req.computerName, entry.filename);
    try {
      const lst = await lstat(dstPath);
      if (!lst.isSymbolicLink() && lst.isFile() && lst.size === entry.sizeBytes) {
        syncedFilenames.push(entry.filename);
      }
    } catch {
      // Not copied yet
    }
  }

  // Known local attachment files via lstat (no directory listing)
  if (directives?.hangFiles) {
    return hangForever();
  }
  const syncedFiles = await countSyncedKnownFilesAsync(join(req.dir, "files"), req.localFiles);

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
      (await isOffsiteDirEffectivelyEmptyAsync(
        safeTarget,
        localBackupNames,
        req.previousComputerName ?? req.computerName,
      ))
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

        if (await isCompleteSqliteFileAsync(candidatePath)) {
          continue;
        }

        resolvedAction = { kind: "copy", dstFilename: candidateFilename, dstPath: candidatePath };
        break;
      }

      if (resolvedAction.kind === "skip") {
        skipped.push(entry.filename);
        syncedFilenames.push(entry.filename);
        doneBackups += 1;
        emitProgress("backups");
        if (!firstBackupEmitted) {
          firstBackupEmitted = true;
          send({
            type: "first_backup_landed",
            targetDir: safeTarget,
            createdFolder,
            filename: entry.filename,
          });
        }
        continue;
      }
      if (resolvedAction.kind === "fail") {
        failed.push({ filename: entry.filename, error: resolvedAction.error });
        emitProgress("backups");
        continue;
      }

      const check = await verifySqliteSnapshotInWorker(srcPath);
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

      await copyFileChunkedAtomicAsync(srcPath, resolvedAction.dstPath, {
        chunkBytes,
        onChunk: () => emitProgress("backups"),
      });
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
    const filesDst = join(safeTarget, "files");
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

      const dstPath = join(filesDst, file.filename);
      try {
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
          if (dstLst.size === file.sizeBytes) {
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

        const content = await readFile(join(req.filesDir, file.filename));
        if (!file.filename.startsWith(idOfBytes(content))) {
          throw new Error("The file is damaged");
        }
        if (!ensuredFilesDir) {
          await mkdir(filesDst, { recursive: true, mode: 0o700 });
          ensuredFilesDir = true;
        }
        await writeBufferChunkedAtomicAsync(dstPath, content, {
          chunkBytes,
          onChunk: () => emitProgress("files"),
        });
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
send({ type: "ready" });
