import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const INSTALL_LOCK_FILE = "install.lock";
export const INSTALL_LOCK_TOKEN_ENV = "B4WORK_INSTALL_LOCK_TOKEN";
export const DEFAULT_STALE_INSTALL_LOCK_MS = 5 * 60 * 1000;
export const INSTALL_LOCK_BUSY_MESSAGE =
  "Another B4Work installation or update is already in progress. Wait for it to finish and try again.";

const RECLAIM_LOCK_STALE_MS = 10_000;
const CORRUPT_LOCK_GRACE_MS = 5_000;
const MAX_ACQUIRE_ATTEMPTS = 4;

export interface InstallLockInfo {
  pid: number;
  token: string;
  startedAt: string;
  source?: string;
}

export interface InstallLockCheckOptions {
  staleMs?: number;
  now?: number;
  isProcessAlive?: (pid: number) => boolean;
}

export interface AcquireInstallLockOptions extends InstallLockCheckOptions {
  source?: string;
  pid?: number;
  /** Inherited lock token from a parent updater process; defaults to `B4WORK_INSTALL_LOCK_TOKEN`. */
  inheritedToken?: string | null;
  /** Remove `B4WORK_INSTALL_LOCK_TOKEN` from `process.env` after reading so child daemons never inherit it. */
  consumeInheritedTokenEnv?: boolean;
}

export interface InstallLockHandle {
  readonly lockPath: string;
  readonly token: string;
  readonly inherited: boolean;
  release(): void;
}

export function installLockPath(dataDir: string): string {
  return join(dataDir, INSTALL_LOCK_FILE);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function constantTimeStringEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface LockFileSnapshot {
  info: InstallLockInfo | null;
  mtimeMs: number;
}

function parseLockInfo(raw: string): InstallLockInfo | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const pid = Number(parsed.pid);
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    const startedAt = typeof parsed.startedAt === "string" ? parsed.startedAt.trim() : "";
    const source = typeof parsed.source === "string" ? parsed.source : undefined;
    if (!Number.isInteger(pid) || pid <= 0 || !token || !startedAt) return null;
    return { pid, token, startedAt, source };
  } catch {
    return null;
  }
}

function readLockSnapshot(lockPath: string): LockFileSnapshot | null {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to use symbolic link for install lock: ${lockPath}`);
  }
  try {
    const raw = readFileSync(lockPath, "utf8");
    return { info: parseLockInfo(raw), mtimeMs: stat.mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function isSnapshotStale(snapshot: LockFileSnapshot, options: InstallLockCheckOptions): boolean {
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_STALE_INSTALL_LOCK_MS;
  const aliveCheck = options.isProcessAlive ?? isProcessAlive;

  if (!snapshot.info) {
    // Allow a brief grace window for another process between O_CREAT|O_EXCL and writing JSON.
    const graceMs = Math.min(CORRUPT_LOCK_GRACE_MS, staleMs);
    return now - snapshot.mtimeMs > graceMs;
  }

  const startedMs = Date.parse(snapshot.info.startedAt);
  const ageMs = Number.isFinite(startedMs) ? now - startedMs : now - snapshot.mtimeMs;
  if (ageMs > staleMs) return true;
  return !aliveCheck(snapshot.info.pid);
}

/**
 * Strictly read-only check for whether `<dataDir>/install.lock` is actively held by a live process
 * within the staleness window. Never creates `dataDir` or modifies files.
 */
export function isInstallLocked(dataDir: string, options: InstallLockCheckOptions = {}): boolean {
  const lockPath = installLockPath(dataDir);
  try {
    const snapshot = readLockSnapshot(lockPath);
    if (!snapshot) return false;
    return !isSnapshotStale(snapshot, options);
  } catch {
    return true;
  }
}

function tryReclaimStaleLock(lockPath: string, options: InstallLockCheckOptions): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(reclaimPath, flags, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    // Recover if a prior reclaimer crashed while holding the reclaim guard.
    try {
      const stat = lstatSync(reclaimPath);
      const now = options.now ?? Date.now();
      if (!stat.isSymbolicLink() && now - stat.mtimeMs > RECLAIM_LOCK_STALE_MS) {
        rmSync(reclaimPath, { force: true });
      }
    } catch {
      // Ignore concurrent cleanup
    }
    return false;
  }

  try {
    closeSync(fd);
    const current = readLockSnapshot(lockPath);
    if (!current) return true;
    if (!isSnapshotStale(current, options)) return false;
    rmSync(lockPath, { force: true });
    return true;
  } finally {
    try {
      rmSync(reclaimPath, { force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

function releaseOwnedLock(lockPath: string, token: string): void {
  try {
    const snapshot = readLockSnapshot(lockPath);
    if (!snapshot?.info) return;
    if (!constantTimeStringEquals(snapshot.info.token, token)) return;
    rmSync(lockPath, { force: true });
  } catch {
    // Best-effort lock release
  }
}

/**
 * Atomically acquires `<dataDir>/install.lock` using `O_CREAT | O_EXCL` with PID + timestamp
 * metadata and safe stale-PID / stale-age recovery. Returns `null` when another live installer or
 * updater holds the lock.
 */
export function acquireInstallLock(
  dataDir: string,
  options: AcquireInstallLockOptions = {},
): InstallLockHandle | null {
  const lockPath = installLockPath(dataDir);
  const consumeEnv = options.consumeInheritedTokenEnv !== false;
  const inheritedToken =
    options.inheritedToken !== undefined
      ? (options.inheritedToken?.trim() ?? "")
      : (process.env[INSTALL_LOCK_TOKEN_ENV]?.trim() ?? "");

  if (
    consumeEnv &&
    options.inheritedToken === undefined &&
    process.env[INSTALL_LOCK_TOKEN_ENV] !== undefined
  ) {
    delete process.env[INSTALL_LOCK_TOKEN_ENV];
  }

  if (inheritedToken) {
    const existing = readLockSnapshot(lockPath);
    if (
      existing?.info &&
      !isSnapshotStale(existing, options) &&
      constantTimeStringEquals(existing.info.token, inheritedToken)
    ) {
      return {
        lockPath,
        token: inheritedToken,
        inherited: true,
        release() {
          // Parent updater owns and releases the lock after child exits.
        },
      };
    }
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    const token = randomUUID();
    const payload: InstallLockInfo = {
      pid: options.pid ?? process.pid,
      token,
      startedAt: new Date(options.now ?? Date.now()).toISOString(),
      ...(options.source ? { source: options.source } : {}),
    };

    try {
      const fd = openSync(lockPath, flags, 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      } catch (writeErr) {
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // Best-effort cleanup
        }
        throw writeErr;
      } finally {
        closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        token,
        inherited: false,
        release() {
          if (released) return;
          released = true;
          releaseOwnedLock(lockPath, token);
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = readLockSnapshot(lockPath);
      if (!existing) continue;
      if (!isSnapshotStale(existing, options)) return null;
      if (!tryReclaimStaleLock(lockPath, options)) {
        // Another process may have just reclaimed or created the lock; re-check once on next loop
        const after = readLockSnapshot(lockPath);
        if (after && !isSnapshotStale(after, options)) return null;
      }
    }
  }

  return null;
}
