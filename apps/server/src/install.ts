import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_DAEMON_PORT } from "@b4work/contracts";
import {
  classifyStorageError,
  diagnoseStartupStorageProblem,
  getBackupsDir,
  isReadOnlyRecoveryError,
  newBackupPath,
  verifyPartialBackupFile,
} from "@b4work/core";
import { type Background, replaceFile } from "./background.ts";
import { findOwnDaemon, stopDaemon, whyPortIsTaken } from "./daemonDiscovery.ts";
import { EMAIL_PASSWORD_FILE } from "./emailWatcher.ts";
import { acquireInstallLock, INSTALL_LOCK_BUSY_MESSAGE } from "./installLock.ts";
import { isSamePath, type Layout } from "./paths.ts";
import { readPrivateFile } from "./security.ts";

const portFile = (dataDir: string) => join(dataDir, "port");

/** The port chosen with `b4work install --port`, or else the usual one. */
export function readPort(dataDir: string): number {
  return Number(readPrivateFile(portFile(dataDir))) || DEFAULT_DAEMON_PORT;
}

/** Starts B4Work in the background, and returns its address once it answers. */
export async function startApp(
  background: Background,
  { dbPath, log }: Layout,
  options: { signal?: AbortSignal; seconds?: number } = {},
): Promise<string> {
  const logStart = existsSync(log) ? statSync(log).size : 0;
  try {
    background.start();
  } catch (err) {
    const storage = classifyStorageError(err, {
      dbPath,
      targetPath: dirname(log),
      operation: "start",
    });
    if (storage) throw new Error(storage.message);
    throw err;
  }
  const deadline = Date.now() + (options.seconds ?? 30) * 1000;
  while (Date.now() < deadline && !background.hasFailed()) {
    const daemon = await findOwnDaemon(dbPath);
    if (daemon) return daemon.url;
    options.signal?.throwIfAborted();
    await sleep(100);
  }
  const news = existsSync(log) ? readFileSync(log).subarray(logStart).toString().trim() : "";
  const reason = news.split("\n").slice(0, 10).join("\n"); // After that comes where in the code
  if (!reason) {
    const diagnosed = diagnoseStartupStorageProblem(dbPath);
    if (diagnosed) {
      throw new Error(`B4Work did not start. ${diagnosed}`);
    }
  }
  throw new Error(`B4Work did not start.${reason && ` From its log, ${log}:\n\n${reason}\n`}`);
}

/** Stops B4Work, however it was started. Returns false when it wasn't running. */
export async function stopApp(background: Background | null, dbPath: string): Promise<boolean> {
  const wasRunning = (await findOwnDaemon(dbPath)) !== null;
  await background?.stop();
  await stopDaemon(dbPath);
  return wasRunning;
}

/**
 * Puts a release in the user's folder, or replaces the one there, and starts it.
 *
 * The version in use keeps running until the new one is ready to take its place. Every step after
 * that says how to take it back. So when something goes wrong, or the user presses Ctrl-C, the old
 * version is there again with its data.
 */
export async function install(options: {
  layout: Layout;
  background: Background;
  releaseDir: string;
  /** Leave out to keep the one in use. */
  port?: number;
  signal?: AbortSignal;
  secondsToStart?: number;
  /** Optional backup helper override for deterministic retry tests. */
  saveData?: (dbPath: string) => string;
}): Promise<{ url: string; isNew: boolean }> {
  const { layout, background, releaseDir, signal } = options;
  const { dataDir, appDir, dbPath } = layout;
  const newDir = `${appDir}.new`;
  const oldDir = `${appDir}.old`;

  mkdirSync(dataDir, { recursive: true });
  chmodSync(dataDir, 0o700);

  const lock = acquireInstallLock(dataDir, { source: "install" });
  if (!lock) {
    throw new Error(INSTALL_LOCK_BUSY_MESSAGE);
  }

  try {
    // Left behind by an update that was cut off, for example when the computer lost power
    if (existsSync(oldDir) && !existsSync(appDir)) await move(oldDir, appDir);
    for (const dir of [newDir, oldDir]) removeFolder(dir);

    const isNew = !existsSync(appDir);
    const running = await findOwnDaemon(dbPath);
    const wasStarted = running !== null && background.isRegistered();
    const port = options.port ?? readPort(dataDir);
    if (running?.port !== port) await checkPort(port);

    const undo: Array<() => unknown> = [];
    let newAppStarted = false;
    try {
      // The installed app can also do this to itself, for example to use another port
      const hasNewFiles = !isSamePath(releaseDir, appDir);
      if (hasNewFiles) {
        await cp(releaseDir, newDir, { recursive: true });
        chmodSync(join(newDir, "b4work.mjs"), 0o755); // So that it can be a command in the terminal
        if (!isNew) keepOldEntryPoints(appDir, newDir);
      }
      signal?.throwIfAborted();

      if (wasStarted) undo.push(() => startApp(background, layout));
      await stopApp(background, dbPath);
      signal?.throwIfAborted();

      const doSaveData = options.saveData ?? saveData;
      const backup = existsSync(dbPath) ? await keepTrying(() => doSaveData(dbPath)) : null;
      if (backup) {
        undo.push(() =>
          keepTrying(() => putDataBack(dbPath, backup, { forceRestore: newAppStarted })),
        );
      }

      if (hasNewFiles) {
        if (!isNew) await move(appDir, oldDir);
        undo.push(async () => {
          removeFolder(appDir);
          if (!isNew) await move(oldDir, appDir);
        });
        await move(newDir, appDir);
      }
      if (port !== readPort(dataDir)) undo.push(replaceFile(portFile(dataDir), `${port}\n`));
      undo.push(background.register());

      undo.push(() => stopApp(background, dbPath));
      newAppStarted = true;
      const url = await startApp(background, layout, {
        signal,
        seconds: options.secondsToStart,
      });
      tidyUp(oldDir);
      return { url, isNew };
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      try {
        for (const step of undo.reverse()) await step();
      } catch (undoErr) {
        const undoProblem = undoErr instanceof Error ? undoErr.message : String(undoErr);
        throw new Error(`${problem}\nPutting the old version back failed too. ${undoProblem}`);
      }
      const outcome = isNew
        ? "Nothing was installed."
        : `The version you had is ${wasStarted ? "running again" : "still there"}.`;
      throw new Error(`${problem}\n${outcome}`);
    } finally {
      tidyUp(newDir);
    }
  } finally {
    lock.release();
  }
}

export interface UninstallResult {
  dataDir: string;
  /** Path to the saved mailbox app password, if one is still in the data folder. */
  emailPasswordPath: string | null;
}

/** Removes the app. The data stays. */
export async function uninstall(layout: Layout, background: Background): Promise<UninstallResult> {
  const lock = existsSync(layout.dataDir)
    ? acquireInstallLock(layout.dataDir, { source: "uninstall" })
    : null;
  if (existsSync(layout.dataDir) && !lock) {
    throw new Error(INSTALL_LOCK_BUSY_MESSAGE);
  }
  try {
    await stopApp(background, layout.dbPath);
    background.unregister();
    removeFolder(layout.appDir);
    const passwordPath = join(layout.dataDir, EMAIL_PASSWORD_FILE);
    return {
      dataDir: layout.dataDir,
      emailPasswordPath: existsSync(passwordPath) ? passwordPath : null,
    };
  } finally {
    lock?.release();
  }
}

/** Plain-language summary printed by `b4work uninstall`. */
export function formatUninstallMessage(result: UninstallResult): string {
  const lines = [`B4Work is removed. Your data is still in ${result.dataDir}`];
  if (result.emailPasswordPath) {
    lines.push(
      `A saved mailbox app password is still in ${result.emailPasswordPath}. Delete it (and revoke it in your mail account) if you no longer need it.`,
    );
  }
  return lines.join("\n");
}

function removeFolder(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 10 });
}

/** For what is only left over, so not worth failing for. The next installation removes it too. */
function tidyUp(path: string): void {
  try {
    removeFolder(path);
  } catch {
    // Some program still uses a file in it
  }
}

/**
 * Windows refuses for as long as a virus scanner is looking at the files, and for a moment after the
 * program that had them open was ended. So this keeps trying.
 */
async function keepTrying<Result>(step: () => Result): Promise<Result> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return step();
    } catch (err) {
      if (attempt === 20) throw err;
      await sleep(250);
    }
  }
}

const move = (from: string, to: string) => keepTrying(() => renameSync(from, to));

/** Fails when another program uses the port. */
export async function checkPort(port: number): Promise<void> {
  const err = await whyPortIsTaken(port);
  if (!err) return;
  const reason = err.code === "EADDRINUSE" ? "in use by another program" : `(${err.message})`;
  throw new Error(
    `Port ${port} is ${reason}. Choose another one, for example: b4work install --port ${port + 1}`,
  );
}

/** Unlike the usual backup, this doesn't upgrade the database first. */
export function saveData(
  dbPath: string,
  deps: { openDb?: (path: string, options?: { readOnly?: boolean }) => DatabaseSync } = {},
): string {
  const dir = getBackupsDir(dbPath) ?? dirname(dbPath);
  mkdirSync(dir, { recursive: true });
  const backup = newBackupPath(dir);
  const partial = `${backup}.partial`;
  const openDb =
    deps.openDb ??
    ((path: string, options?: { readOnly?: boolean }) =>
      options?.readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path));
  const vacuumInto = (readOnly: boolean) => {
    const db = openDb(dbPath, { readOnly });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec(`VACUUM INTO '${partial.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
  };
  try {
    try {
      vacuumInto(true);
    } catch (err) {
      rmSync(partial, { force: true }); // Half of a copy would look like a whole one
      if (!isReadOnlyRecoveryError(err, dbPath)) throw err;
      // Unrecovered WAL without -shm rejects SQLITE_OPEN_READONLY with SQLITE_READONLY_RECOVERY;
      // retry read-write so SQLite can recover the WAL cleanly before snapshotting.
      vacuumInto(false);
    }
    verifyPartialBackupFile(partial);
    renameSync(partial, backup);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
  return backup;
}

export interface PutDataBackOptions {
  /**
   * Always restore `backup` even when `schema_migrations` count did not change (for example, when
   * the new daemon started and may have partially mutated data or `app_state` before failing).
   */
  forceRestore?: boolean;
  /** Optional rename override for deterministic failure-recovery tests. */
  renameFile?: typeof renameSync;
}

/**
 * Restores the pre-upgrade backup atomically when rollback is needed.
 *
 * Any error opening or querying `dbPath` (damaged file, truncated write, or corrupted/unrecovered
 * WAL) unconditionally restores `backup` so rollback never aborts recovery.
 */
export function putDataBack(
  dbPath: string,
  backup: string,
  options: PutDataBackOptions = {},
): void {
  const hasSidecar =
    existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`) || existsSync(`${dbPath}-journal`);
  let shouldRestore = options.forceRestore === true || hasSidecar;
  if (!shouldRestore) {
    try {
      const currentCount = countUpgrades(dbPath);
      const backupCount = countUpgrades(backup);
      shouldRestore =
        typeof currentCount !== "number" ||
        typeof backupCount !== "number" ||
        currentCount !== backupCount;
    } catch {
      shouldRestore = true;
    }
  }
  if (!shouldRestore) return;

  const partial = `${dbPath}.restore-${randomUUID().slice(0, 8)}.partial`;
  const doRename = options.renameFile ?? renameSync;
  try {
    copyFileSync(backup, partial);
    if (process.platform !== "win32") {
      try {
        chmodSync(partial, 0o600);
      } catch {
        // Ignore platform chmod limitations
      }
    }
    const fd = openSync(partial, "r+");
    try {
      fsyncSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "ENOTSUP") throw err;
    } finally {
      closeSync(fd);
    }
    doRename(partial, dbPath);
    // Remove stale sidecars ONLY after renameSync succeeds so a failed rename never destroys
    // the existing database's uncheckpointed WAL or rollback journal.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

function countUpgrades(dbPath: string): unknown {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.prepare("SELECT count(*) AS count FROM schema_migrations").get()?.count;
  } finally {
    db.close();
  }
}

/** Agents that were connected before there were releases start these files of the app. */
function keepOldEntryPoints(appDir: string, newDir: string): void {
  const folder = "apps/server/src";
  if (!existsSync(join(appDir, folder))) return;
  mkdirSync(join(newDir, folder), { recursive: true });
  writeFileSync(join(newDir, folder, "mcp-entry.ts"), 'import "../../../lib/mcp.js";\n');
  writeFileSync(join(newDir, folder, "cli.ts"), 'import "../../../b4work.mjs";\n');
}
