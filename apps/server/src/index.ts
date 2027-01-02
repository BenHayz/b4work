import { existsSync, unlinkSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DEFAULT_DAEMON_PORT } from "@b4work/contracts";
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
import { currentDisplayVersion } from "./buildInfo.ts";
import { assertNotInstalledFromCheckout } from "./checkoutGuard.ts";
import { formatHttpHost, parseDaemonPort } from "./daemonDiscovery.ts";
import { createDaemonShutdownController } from "./daemonShutdown.ts";
import { createEmailWatcher } from "./emailWatcher.ts";
import { usualDbPath, WEB_DIR } from "./paths.ts";
import { type RoutineSchedulerHandle, startRoutineScheduler } from "./scheduler.ts";
import {
  assertDistinctTokens,
  assertSafeBind,
  isLoopbackHost,
  loadOrCreateAgentToken,
  loadOrCreateCalendarToken,
  loadOrCreateDaemonToken,
  readPrivateFile,
  writePrivateFile,
} from "./security.ts";
import { createT3Work } from "./t3Work.ts";
import { getDefaultTimezoneSync } from "./timezone.ts";
import { createUpdateChecker } from "./updates.ts";

// Everything this writes is personal, so nobody else who uses this computer can read it
process.umask(0o077);

let port: number;
try {
  port = parseDaemonPort(process.env.B4WORK_PORT, "B4WORK_PORT") ?? DEFAULT_DAEMON_PORT;
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const host = process.env.B4WORK_HOST?.trim() || "127.0.0.1";
const bindHostname = host.replace(/^\[|\]$/g, "");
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
  const normalizedHost = formatHttpHost(host.toLowerCase());
  if (!allowedHosts.includes(normalizedHost)) {
    allowedHosts.push(normalizedHost);
  }
}

const webDistDir = existsSync(WEB_DIR) ? WEB_DIR : undefined;

const shutdownController = new AbortController();
let core!: B4WorkCore;
try {
  core = new B4WorkCore(dbPath, { allowMigrate: true });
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

async function copyBackups(): Promise<void> {
  if (shutdownController.signal.aborted) return;
  let dir: string | null = null;
  let autoCopy = false;
  try {
    ({ dir, autoCopy } = core.getBackupOffsiteConfig());
  } catch {
    return;
  }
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
let routineScheduler: RoutineSchedulerHandle | null = null;
let copyBackupsPromise: Promise<void> | null = null;

const server = serve({ fetch: app.fetch, port, hostname: bindHostname }, (info) => {
  if (shutdownController.signal.aborted) return;

  // Verify the database and its folder are writable only once this daemon owns the port, so a
  // second daemon that hits EADDRINUSE never takes a SQLite write lock or runs VACUUM INTO.
  try {
    core.conn.db.exec("BEGIN IMMEDIATE; DELETE FROM app_state WHERE 0; ROLLBACK;");
  } catch (err) {
    try {
      server.close();
      core.close();
    } catch {
      // Ignore cleanup errors during startup failure
    }
    failStartup(err);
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

  const boundPort = info.port;
  // Record PID & actual bound address atomically beside the database, without following symlinks,
  // so the CLI and MCP server can find this daemon and restore refuses to swap an active DB.
  try {
    writePrivateFile(
      pidFilePath,
      JSON.stringify({
        pid: process.pid,
        host,
        port: boundPort,
        startedAt: new Date().toISOString(),
      }),
    );
  } catch (err) {
    console.warn(
      "[b4work-daemon] could not write PID file:",
      err instanceof Error ? err.message : String(err),
    );
  }
  const url = `http://${formatHttpHost(host)}:${boundPort}`;
  if (process.stdout.isTTY) {
    console.log(`B4Work is running at ${url}\nPress Ctrl-C to stop it.`);
  } else {
    console.log(
      `${new Date().toISOString()} B4Work ${currentDisplayVersion()} is running at ${url}`,
    );
  }
  // Not before: a daemon that finds its port in use must leave these to the other one
  try {
    routineScheduler = startRoutineScheduler(core, {
      shutdownSignal: shutdownController.signal,
      timezoneSync,
      onlyEmitMorningReminderWhenListening: true,
    });
    emailWatcher.start();
    t3Work.start();
    updateChecker.start();
  } catch (err) {
    try {
      routineScheduler?.stop();
      server.close();
      core.close();
    } catch {
      // Ignore cleanup errors during startup failure
    }
    failStartup(err);
  }
  // Nobody has to wait for this, which can take a while with many files or slow cloud drives
  setImmediate(() => {
    if (!shutdownController.signal.aborted) {
      copyBackupsPromise = copyBackups().finally(() => {
        copyBackupsPromise = null;
      });
    }
  });
});

server.on("error", (err: NodeJS.ErrnoException) => {
  console.error(
    err.code === "EADDRINUSE"
      ? `[b4work-daemon] port ${port} is already in use. Is B4Work already running?`
      : `[b4work-daemon] could not listen on http://${formatHttpHost(host)}:${port}: ${err.message}`,
  );
  core.close();
  process.exit(1);
});

function removeOwnPidFile(): void {
  try {
    const rawText = readPrivateFile(pidFilePath);
    if (!rawText) return;
    const raw = JSON.parse(rawText) as { pid?: number };
    if (raw.pid === process.pid) {
      unlinkSync(pidFilePath);
    }
  } catch {
    // ignore cleanup errors
  }
}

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

const shutdown = createDaemonShutdownController({
  stopBackground: () => {
    // Immediately end active SSE streams, background loops, and any off-site worker processes.
    routineScheduler?.stop();
    emailWatcher.stop();
    t3Work.stop();
    shutdownController.abort();
    shutdownOffsiteWorkers();
  },
  closeServer: () => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    if (!server.listening) return Promise.resolve();
    return new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  },
  getDrainPromises: () => [
    routineScheduler ? routineScheduler.drain() : Promise.resolve(),
    emailWatcher.drain(),
    t3Work.drain(),
    copyBackupsPromise ?? Promise.resolve(),
  ],
  finishShutdown,
  forceShutdownNow: () => {
    shutdownOffsiteWorkers();
    closeCoreOnce();
    removeOwnPidFile();
    process.kill(process.pid, "SIGKILL");
  },
  drainTimeoutMs: 3_000,
});

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", removeOwnPidFile);
