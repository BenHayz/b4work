import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { B4WORK_VERSION, DEFAULT_DAEMON_PORT } from "@b4work/contracts";
import {
  B4WorkCore,
  classifyStorageError,
  ensureDailyBackup,
  isB4WorkError,
  recordBackupFailure,
  shutdownOffsiteWorkers,
  syncBackupsToOffsiteDir,
} from "@b4work/core";
import { serve } from "@hono/node-server";
import { agentConnections, agentServerFor } from "./agentConnections.ts";
import { createApp } from "./app.ts";
import { assertNotInstalledFromCheckout } from "./checkoutGuard.ts";
import { createEmailWatcher } from "./emailWatcher.ts";
import { usualDbPath, WEB_DIR } from "./paths.ts";
import { startRoutineScheduler } from "./scheduler.ts";
import {
  assertDistinctTokens,
  assertSafeBind,
  isLoopbackHost,
  loadOrCreateAgentToken,
  loadOrCreateCalendarToken,
  loadOrCreateDaemonToken,
} from "./security.ts";
import { createT3Work } from "./t3Work.ts";
import { getDefaultTimezoneSync } from "./timezone.ts";
import { createUpdateChecker } from "./updates.ts";

// Everything this writes is personal, so nobody else who uses this computer can read it
process.umask(0o077);

const port = Number(process.env.B4WORK_PORT ?? DEFAULT_DAEMON_PORT);
const host = process.env.B4WORK_HOST ?? "127.0.0.1";
const explicitToken = process.env.B4WORK_TOKEN;
const explicitCalendarToken = process.env.B4WORK_CALENDAR_TOKEN;

const dbPath = resolve(process.env.B4WORK_DB_PATH ?? usualDbPath());
try {
  assertNotInstalledFromCheckout({ dbPath, port, host });
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

function failStartup(err: unknown): never {
  const storage = classifyStorageError(err, { dbPath, operation: "start" });
  if (storage) {
    if (storage.corrupt) {
      recordBackupFailure(dbPath, {
        reason: "the database is damaged",
        message: "Your B4Work database is damaged.",
        corrupt: true,
        at: new Date().toISOString(),
      });
    }
    console.error(storage.message);
    process.exit(1);
  }
  if (isB4WorkError(err)) {
    console.error(err.message);
    process.exit(1);
  }
  if (process.env.B4WORK_DEBUG === "1") {
    console.error(err);
  } else {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exit(1);
}

let token: string;
let daemonTokenPath: string | null;
let agentToken: string;
let calendarToken: string;
try {
  assertSafeBind(host, explicitToken);
  ({ token, tokenPath: daemonTokenPath } = loadOrCreateDaemonToken(dbPath, explicitToken));
  ({ token: agentToken } = loadOrCreateAgentToken(dbPath, process.env.B4WORK_AGENT_TOKEN));
  ({ token: calendarToken } = loadOrCreateCalendarToken(dbPath, explicitCalendarToken));
  assertDistinctTokens({ daemonToken: token, agentToken, calendarToken });
} catch (err) {
  failStartup(err);
}

const allowedHosts = (process.env.B4WORK_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter((h) => h.length > 0 && h !== "*");
if (!isLoopbackHost(host) && host !== "0.0.0.0" && host !== "::" && host !== "[::]") {
  const normalizedHost =
    host.includes(":") && !host.startsWith("[") ? `[${host.toLowerCase()}]` : host.toLowerCase();
  if (!allowedHosts.includes(normalizedHost)) {
    allowedHosts.push(normalizedHost);
  }
}

const webDistDir = existsSync(WEB_DIR) ? WEB_DIR : undefined;

const shutdownController = new AbortController();
let core!: B4WorkCore;
try {
  core = new B4WorkCore(dbPath, { allowMigrate: true });
  // Verify the database and its folder are writable right at startup (without changing a byte)
  // so read-only files or a full disk fail immediately with a plain-language message.
  core.conn.db.exec("BEGIN IMMEDIATE; DELETE FROM app_state WHERE 0; ROLLBACK;");
} catch (err) {
  try {
    core?.close();
  } catch {
    // Ignore close errors after a failed open
  }
  failStartup(err);
}
if (core.conn.preUpgradeBackupPath) {
  console.log(
    `[b4work-daemon] saved pre-upgrade backup: ${basename(core.conn.preUpgradeBackupPath)}`,
  );
}

// Automatic daily hot SQLite backup (VACUUM INTO, rolling 14-day retention)
try {
  const backup = ensureDailyBackup(core);
  if (backup) {
    console.log(`[b4work-daemon] daily backup ready: ${backup.filename}`);
  }
} catch (err) {
  console.warn(
    "[b4work-daemon] daily backup skipped:",
    err instanceof Error ? err.message : String(err),
  );
}

async function copyBackups(): Promise<void> {
  if (shutdownController.signal.aborted) return;
  const { dir, autoCopy } = core.getBackupOffsiteConfig();
  if (!dir || !autoCopy) return;
  try {
    const { copied, copiedFiles } = await syncBackupsToOffsiteDir(core, {
      signal: shutdownController.signal,
    });
    if (copied.length + copiedFiles > 0) {
      console.log(
        `[b4work-daemon] copied to the other folder: ${copied.length} backup(s), ${copiedFiles} file(s)`,
      );
    }
  } catch (err) {
    if (shutdownController.signal.aborted) return;
    const problem = err instanceof Error ? err.message : String(err);
    try {
      core.recordBackupOffsiteSync({ error: problem });
    } catch {
      // Core may already be closed during shutdown
    }
    console.warn("[b4work-daemon] backups not copied to the other folder:", problem);
  }
}

const emailWatcher = createEmailWatcher(core, {
  dataDir: dirname(dbPath),
  shutdownSignal: shutdownController.signal,
});

const timezoneSync = getDefaultTimezoneSync();
const t3Work = createT3Work(core, { shutdownSignal: shutdownController.signal });
const updateChecker = createUpdateChecker(core, { shutdownSignal: shutdownController.signal });

const app = createApp(core, {
  authToken: token,
  daemonTokenPath,
  daemonTokenPinnedByEnv: Boolean(explicitToken?.trim()),
  agentToken,
  calendarToken,
  calendarTokenPinnedByEnv: Boolean(explicitCalendarToken?.trim()),
  allowedHosts,
  allowDevViteOrigin: isLoopbackHost(host) && process.env.B4WORK_ALLOW_DEV_VITE === "1",
  devVitePort: process.env.B4WORK_WEB_PORT,
  shutdownSignal: shutdownController.signal,
  emailWatcher,
  t3Work,
  updateChecker,
  timezoneSync,
  webDistDir,
  allowAutoCookie: isLoopbackHost(host),
  agentConnector: agentConnections(agentServerFor(dbPath)),
});

const pidFilePath = `${dbPath}.pid`;

const server = serve({ fetch: app.fetch, port, hostname: host }, () => {
  // Record PID & address beside the database, so the CLI and MCP server can find this daemon and
  // restore refuses to swap an active DB. Only once listening: a daemon that failed to start must
  // not overwrite the file of the one already running.
  try {
    writeFileSync(
      pidFilePath,
      JSON.stringify({ pid: process.pid, host, port, startedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal if filesystem is read-only
  }
  const url = `http://${host}:${port}`;
  if (process.stdout.isTTY) {
    console.log(`B4Work is running at ${url}\nPress Ctrl-C to stop it.`);
  } else {
    console.log(`${new Date().toISOString()} B4Work ${B4WORK_VERSION} is running at ${url}`);
  }
  // Not before: a daemon that finds its port in use must leave these to the other one
  try {
    emailWatcher.start();
    t3Work.start();
    updateChecker.start();
  } catch (err) {
    try {
      server.close();
      core.close();
    } catch {
      // Ignore cleanup errors during startup failure
    }
    failStartup(err);
  }
  // Nobody has to wait for this, which can take a while with many files or slow cloud drives
  setImmediate(() => {
    if (!shutdownController.signal.aborted) void copyBackups();
  });
});

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(
    err.code === "EADDRINUSE"
      ? `[b4work-daemon] port ${port} is already in use. Is B4Work already running?`
      : `[b4work-daemon] could not listen on http://${host}:${port}: ${err.message}`,
  );
  core.close();
  process.exit(1);
});

function removeOwnPidFile(): void {
  try {
    if (!existsSync(pidFilePath)) return;
    const raw = JSON.parse(readFileSync(pidFilePath, "utf8")) as { pid?: number };
    if (raw.pid === process.pid) {
      unlinkSync(pidFilePath);
    }
  } catch {
    // ignore cleanup errors
  }
}

const routineScheduler = startRoutineScheduler(core, {
  shutdownSignal: shutdownController.signal,
  timezoneSync,
  onlyEmitMorningReminderWhenListening: true,
});

const BLOCKING_LIBUV_RESOURCES = new Set([
  "FSReqCallback",
  "FSReqPromise",
  "FSReqWrap",
  "FileHandleCloseReq",
  "GetAddrInfoReqWrap",
  "GetNameInfoReqWrap",
]);

function hasPendingBlockingIo(): boolean {
  try {
    return process
      .getActiveResourcesInfo()
      .some((resource) => BLOCKING_LIBUV_RESOURCES.has(resource));
  } catch {
    return false;
  }
}

let coreClosed = false;
function closeCoreOnce(): void {
  if (coreClosed) return;
  coreClosed = true;
  try {
    core.close();
  } catch {
    // Ignore close errors during shutdown
  }
}

const rawShutdownGraceMs = Number(process.env.B4WORK_SHUTDOWN_GRACE_MS);
const shutdownGraceMs =
  Number.isFinite(rawShutdownGraceMs) && rawShutdownGraceMs > 0 ? rawShutdownGraceMs : 2_000;

let shuttingDown = false;
let finishingShutdown = false;

function finishShutdown(): void {
  if (finishingShutdown) return;
  finishingShutdown = true;

  shutdownOffsiteWorkers();
  closeCoreOnce();
  removeOwnPidFile();

  // Normal path: no libuv threadpool I/O call is blocked, so exit cleanly right away.
  if (!hasPendingBlockingIo()) {
    process.exit(0);
  }

  // If a libuv threadpool I/O call is still stuck, calling `process.exit(0)` would hang in
  // libuv's threadpool join at exit. Wait a short grace period for it to finish cleanly, then
  // force-exit so `b4work stop` and updates never hang after SQLite is already closed.
  process.exitCode = 0;
  const poll = setInterval(() => {
    if (!hasPendingBlockingIo()) {
      clearInterval(poll);
      process.exit(0);
    }
  }, 100);
  poll.unref();

  const hardExit = setTimeout(() => {
    clearInterval(poll);
    process.kill(process.pid, "SIGKILL");
  }, shutdownGraceMs);
  hardExit.unref();
}

function shutdown(): void {
  if (shuttingDown) {
    shutdownOffsiteWorkers();
    closeCoreOnce();
    removeOwnPidFile();
    process.kill(process.pid, "SIGKILL");
    return;
  }
  shuttingDown = true;

  // Immediately end active SSE streams, background scheduler, and any off-site worker processes.
  routineScheduler.stop();
  shutdownController.abort();
  shutdownOffsiteWorkers();

  const forceTimer = setTimeout(() => {
    finishShutdown();
  }, 3000);
  forceTimer.unref();

  if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }

  server.close(() => {
    clearTimeout(forceTimer);
    finishShutdown();
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", removeOwnPidFile);
