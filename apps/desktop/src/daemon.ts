import { type ChildProcess, execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { findOwnDaemon } from "../../server/src/daemonDiscovery.ts";
import { layoutOf, USUAL_DB_PATH } from "../../server/src/paths.ts";
import { terminalPath } from "./terminalPath.ts";
import { isOlder } from "./versions.ts";

// The app brings a release of B4Work, and Node to run it with. It puts B4Work on the computer the
// way `b4work install` does in a terminal, so that it makes no difference which one someone uses.

const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;
const DEFAULT_START_TIMEOUT_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_LOGIN_POLL_INTERVAL_MS = 500;
const DEFAULT_LOGIN_MAX_POLLS = 60;

/** Active child processes spawned by `startDaemon`, tracked so quit cleanup leaves no orphans. */
const activeChildren = new Set<ChildProcess>();

/** Validates an explicit `B4WORK_URL` override, refusing non-HTTP(S) schemes and embedded credentials. */
export function parseOverrideUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`B4WORK_URL is not a valid address: "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`B4WORK_URL must use http:// or https:// (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("B4WORK_URL must not contain a username or password.");
  }
  return trimmed;
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "Startup aborted.");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError(signal);
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export interface StartDaemonOptions {
  dbPath: string;
  /** Of the app, and of the B4Work in it. */
  version: string;
  /** The user has just logged in, so the system is starting B4Work too. */
  isLogin: boolean;
  env?: NodeJS.ProcessEnv;
  /** Aborts login polling and cleanly terminates any active `b4work` child process on app quit. */
  signal?: AbortSignal;
  /** Override for tests so `~/.b4work` is never touched. */
  usualDbPath?: string;
  /** Override for tests; defaults to `process.resourcesPath`. */
  resourcesPath?: string;
  /** Override for tests; defaults to `join(resourcesPath, "node")`. */
  nodePath?: string;
  /** Override for tests; defaults to `findOwnDaemon`. */
  findDaemon?: typeof findOwnDaemon;
  /** Override for tests; defaults to `terminalPath`. */
  resolvePath?: () => Promise<string>;
  /** Override for tests; defaults to `execFile`. */
  execFileFn?: typeof execFile;
  /** Bounded timeout for `install` / `start` child processes (ms). */
  timeoutMs?: number;
  /** Grace window between SIGTERM and SIGKILL when aborting or timing out a child (ms). */
  killGraceMs?: number;
  /** Interval between login-wait probes (ms). */
  loginPollIntervalMs?: number;
  /** Maximum login-wait probe iterations. */
  loginMaxPolls?: number;
}

/**
 * Makes sure that B4Work runs, and returns its address. If it isn't on this computer yet, or is
 * older than the app, that changes first.
 */
export async function startDaemon(
  options: StartDaemonOptions,
): Promise<{ url: string /** Why the older version still runs. */; problem?: string }> {
  const {
    dbPath,
    version,
    isLogin,
    env = process.env,
    signal,
    usualDbPath = USUAL_DB_PATH,
    resourcesPath = process.resourcesPath,
    nodePath,
    findDaemon = findOwnDaemon,
    resolvePath = terminalPath,
    execFileFn = execFile,
    timeoutMs,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    loginPollIntervalMs = DEFAULT_LOGIN_POLL_INTERVAL_MS,
    loginMaxPolls = DEFAULT_LOGIN_MAX_POLLS,
  } = options;
  if (env.B4WORK_URL?.trim()) return { url: parseOverrideUrl(env.B4WORK_URL) };

  throwIfAborted(signal);

  let daemon = await withAbort(findDaemon(dbPath), signal);
  for (let i = 0; isLogin && !daemon && i < loginMaxPolls; i += 1) {
    throwIfAborted(signal);
    await sleep(loginPollIntervalMs, undefined, { signal });
    throwIfAborted(signal);
    daemon = await withAbort(findDaemon(dbPath), signal);
  }
  throwIfAborted(signal);

  const bundledScript = join(resourcesPath, "b4work/b4work.mjs");
  const resolvedNodePath = nodePath ?? join(resourcesPath, "node");
  const runCommand = (scriptPath: string, commandTimeoutMs: number, ...args: string[]) =>
    b4work({
      dbPath,
      nodePath: resolvedNodePath,
      scriptPath,
      args,
      env,
      signal,
      resolvePath,
      execFileFn,
      timeoutMs: timeoutMs ?? commandTimeoutMs,
      killGraceMs,
    });

  let installed: string | null = null;
  let problem: string | undefined;
  // Another database is for trying something out, which leaves the installed version alone
  if (dbPath === usualDbPath) {
    installed = installedVersion(usualDbPath);
    try {
      if (!installed || isOlder(installed, version)) {
        await runCommand(bundledScript, DEFAULT_INSTALL_TIMEOUT_MS, "install", "--no-open");
        throwIfAborted(signal);
        daemon = await withAbort(findDaemon(dbPath), signal);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!installed) throw err;
      problem = (err as Error).message;
      // Re-probe after a failed install: it may have stopped the old daemon or already started one.
      daemon = await withAbort(findDaemon(dbPath), signal);
    }
  }
  if (!daemon) {
    throwIfAborted(signal);
    // When an equal-or-newer version is already installed (e.g. after an in-app update), or after
    // a failed upgrade rolled back to the older installed copy, run the installed CLI instead of
    // the stale bundled script (falling back to the bundled script only if missing).
    const installedCommand = layoutOf(usualDbPath).command;
    const useInstalledCommand =
      dbPath === usualDbPath &&
      installed !== null &&
      (!isOlder(installed, version) || Boolean(problem)) &&
      existsSync(installedCommand);
    const startScript = useInstalledCommand ? installedCommand : bundledScript;
    await runCommand(startScript, DEFAULT_START_TIMEOUT_MS, "start");
    throwIfAborted(signal);
    daemon = await withAbort(findDaemon(dbPath), signal);
  }
  if (!daemon) throw new Error("It has started, but gives no answer.");
  return { url: daemon.url, problem };
}

function installedVersion(usualDbPath: string): string | null {
  try {
    const manifest = join(layoutOf(usualDbPath).appDir, "package.json");
    const version = JSON.parse(readFileSync(manifest, "utf8")).version;
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

/** Runs a B4Work CLI command with active child tracking, quit abort handling, and a bounded timeout. */
async function b4work(options: {
  dbPath: string;
  nodePath: string;
  scriptPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  resolvePath: () => Promise<string>;
  execFileFn: typeof execFile;
  timeoutMs: number;
  killGraceMs: number;
}): Promise<void> {
  const {
    dbPath,
    nodePath,
    scriptPath,
    args,
    env: baseEnv,
    signal,
    resolvePath,
    execFileFn,
    timeoutMs,
    killGraceMs,
  } = options;
  throwIfAborted(signal);
  const pathEnv = await withAbort(resolvePath(), signal);
  throwIfAborted(signal);

  const env = {
    ...baseEnv,
    B4WORK_DB_PATH: dbPath,
    // Where B4Work is going to look for git, agents and other programs
    PATH: pathEnv,
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let killGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupWaiters = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanupWaiters();
      fn();
    };

    const child = execFileFn(nodePath, [scriptPath, ...args], { env }, (err, _, stderr) => {
      const problem = String(stderr ?? "")
        .trim()
        .replace(/^Error: /, "");
      settle(() => {
        if (err) reject(new Error(problem || err.message));
        else resolve();
      });
    });

    const releaseChild = () => {
      activeChildren.delete(child);
      if (killGraceTimer !== null) {
        clearTimeout(killGraceTimer);
        killGraceTimer = null;
      }
    };

    activeChildren.add(child);
    child.once("exit", releaseChild);
    child.once("error", releaseChild);

    const terminateChild = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      } catch {
        // Process already exited
      }
      if (killGraceTimer === null && child.exitCode === null && child.signalCode === null) {
        killGraceTimer = setTimeout(() => {
          killGraceTimer = null;
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Process already exited
          }
        }, killGraceMs);
        killGraceTimer.unref();
      }
    };

    const onAbort = () => {
      terminateChild();
      settle(() => reject(createAbortError(signal)));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        terminateChild();
        const command = args[0] ?? "command";
        settle(() =>
          reject(
            new Error(`B4Work ${command} did not finish within ${Math.ceil(timeoutMs / 1000)}s.`),
          ),
        );
      }, timeoutMs);
      timeoutTimer.unref();
    }
  });
}
