import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { BackupOffsiteCopyProgress } from "@b4work/contracts";
import type { OffsiteWorkerEncryptionMaterial } from "./backupCrypto.ts";
import { B4WorkError, type CoreErrorCode } from "./errors.ts";
import {
  OFFSITE_IO_TIMEOUT_MS,
  OFFSITE_NOT_ANSWERING_MESSAGE,
  OFFSITE_STATUS_TIMEOUT_MS,
  OFFSITE_TIMEOUT_MESSAGE,
} from "./offsiteCommon.ts";
import type {
  OffsiteApplyEncryptionWorkerResult,
  OffsiteBrowseWorkerResult,
  OffsiteInspectUnencryptedWorkerResult,
  OffsiteStatusWorkerResult,
  OffsiteSyncWorkerResult,
  OffsiteWorkerMessage,
  OffsiteWorkerRequest,
  OffsiteWorkerTestDirectives,
  WorkerLocalFile,
} from "./offsiteWorker.ts";

/*
 * Supervises isolated `offsiteWorker` child processes for off-site backup folder I/O:
 *
 * - Runs all cloud-drive / network-disk I/O outside the daemon's 4 libuv threads.
 * - Kills timed-out workers cleanly (`SIGKILL`) and unrefs them so they never hold shutdown.
 * - Tracks per-folder active/lingering workers so overlapping calls never pile up on a hanging
 *   folder and immediately report that the folder isn't answering.
 * - Enforces single-flight for syncs and resets the 15-second inactivity timeout on every
 *   progress heartbeat (backup or file arrival, or chunk written).
 */

/** How long an earlier probe may wait after `ready` before overlapping callers treat it as stalled. */
const OVERLAP_STALL_MS = 150;
const WORKER_BOOT_TIMEOUT_MIN_MS = 10_000;

export interface FirstBackupLandedEvent {
  targetDir: string;
  createdFolder: boolean;
  filename: string | null;
}

export interface BackupsDoneEvent {
  targetDir: string;
  createdFolder: boolean;
  copied: string[];
  skipped: string[];
  failed: Array<{ filename: string; error: string }>;
  totalFiles: number;
}

export interface ActiveOffsiteSyncHandle {
  readonly id: string;
  readonly dbPath: string;
  readonly isJoined: boolean;
  getProgress(): BackupOffsiteCopyProgress;
  getTargetDir(): string | null;
  getCreatedFolder(): boolean;
  getSyncedFilenames(): string[];
  getBackupsDone(): BackupsDoneEvent | null;
  getFirstBackupLanded(): FirstBackupLandedEvent | null;
  onFirstBackupLanded(cb: (ev: FirstBackupLandedEvent) => void): () => void;
  onProgress(cb: (progress: BackupOffsiteCopyProgress) => void): () => void;
  readonly backupsDonePromise: Promise<BackupsDoneEvent>;
  readonly completionPromise: Promise<OffsiteSyncWorkerResult>;
}

export interface OffsiteWorkerTestHooks {
  directives?: OffsiteWorkerTestDirectives;
  /** Override how long an active probe waits before overlapping calls report not answering. */
  overlapStallMs?: number;
  /** Keep a timed-out worker marked lingering until this promise resolves (simulates kernel D-state). */
  holdLingeringUntil?: () => Promise<void>;
  /** Called whenever a worker child process is spawned (useful for verifying single-flight & kill). */
  onSpawn?: (info: { op: OffsiteWorkerRequest["op"]; pid: number | undefined }) => void;
  /** Called when a worker child process is killed due to timeout/cancel. */
  onKill?: (info: { op: OffsiteWorkerRequest["op"]; pid: number | undefined }) => void;
}

let testHooks: OffsiteWorkerTestHooks | null = null;

/** Test-only hook for deterministic hanging-folder, slow-copy, and single-flight unit tests. */
export function setOffsiteWorkerTestHooks(hooks: OffsiteWorkerTestHooks | null): void {
  testHooks = hooks;
}

interface ActiveProbe {
  op: "status" | "browse" | "validate_setup" | "inspect_unencrypted" | "apply_encryption";
  worker: ChildProcess;
  dbPath?: string;
  startedAtMs: number;
  readyAtMs: number | null;
  settled: boolean;
  promise: Promise<unknown>;
}

interface InternalSyncState {
  id: string;
  dbPath: string;
  folderKeys: Set<string>;
  worker: ChildProcess;
  startedAtMs: number;
  readyAtMs: number | null;
  accessibleConfirmed: boolean;
  targetDir: string | null;
  createdFolder: boolean;
  syncedFilenames: string[];
  progress: BackupOffsiteCopyProgress;
  firstBackupLanded: FirstBackupLandedEvent | null;
  backupsDone: BackupsDoneEvent | null;
  firstBackupListeners: Set<(ev: FirstBackupLandedEvent) => void>;
  progressListeners: Set<(progress: BackupOffsiteCopyProgress) => void>;
  accessibleListeners: Set<() => void>;
  backupsDonePromise: Promise<BackupsDoneEvent>;
  completionPromise: Promise<OffsiteSyncWorkerResult>;
  settled: boolean;
  cancel: (reason: B4WorkError) => void;
}

interface FolderTracker {
  lingeringWorkers: Set<ChildProcess>;
  lingeringHolds: number;
  activeStatus: ActiveProbe | null;
  activeOtherProbe: ActiveProbe | null;
  activeSync: InternalSyncState | null;
}

const folderTrackers = new Map<string, FolderTracker>();
const activeWorkerProcesses = new Set<ChildProcess>();
const workersByDbPath = new Map<string, Set<() => void>>();

function getOrCreateTracker(folderKey: string): FolderTracker {
  let tracker = folderTrackers.get(folderKey);
  if (!tracker) {
    tracker = {
      lingeringWorkers: new Set(),
      lingeringHolds: 0,
      activeStatus: null,
      activeOtherProbe: null,
      activeSync: null,
    };
    folderTrackers.set(folderKey, tracker);
  }
  return tracker;
}

function pruneTrackerIfIdle(folderKey: string): void {
  const tracker = folderTrackers.get(folderKey);
  if (!tracker) return;
  if (
    tracker.lingeringWorkers.size === 0 &&
    tracker.lingeringHolds === 0 &&
    tracker.activeStatus === null &&
    tracker.activeOtherProbe === null &&
    tracker.activeSync === null
  ) {
    folderTrackers.delete(folderKey);
  }
}

/** Pure string path canonicalization — never touches the filesystem so it can never hang. */
export function normalizeOffsiteFolderKey(rawDir: string, homeDir?: string): string {
  const trimmed = rawDir.trim();
  const home = resolve(homeDir ?? homedir());
  const expanded =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)
        ? join(home, trimmed.slice(2))
        : trimmed;
  const resolved = resolve(expanded);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function defaultWorkerScriptPath(): string {
  const isSource = import.meta.filename.endsWith(".ts");
  return join(import.meta.dirname, isSource ? "offsiteWorker.ts" : "offsiteWorker.js");
}

function registerDbCancel(dbPath: string | undefined, cancel: () => void): () => void {
  if (!dbPath || dbPath === ":memory:") return () => {};
  const key = resolve(dbPath);
  let set = workersByDbPath.get(key);
  if (!set) {
    set = new Set();
    workersByDbPath.set(key, set);
  }
  set.add(cancel);
  return () => {
    const current = workersByDbPath.get(key);
    if (!current) return;
    current.delete(cancel);
    if (current.size === 0) workersByDbPath.delete(key);
  };
}

function spawnWorkerProcess(op: OffsiteWorkerRequest["op"]): ChildProcess {
  const scriptPath = defaultWorkerScriptPath();
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
    env,
  });
  activeWorkerProcesses.add(child);
  child.once("exit", () => {
    activeWorkerProcesses.delete(child);
  });
  // Drain stderr quietly so the worker can never block on a full stderr pipe.
  child.stderr?.resume();
  testHooks?.onSpawn?.({ op, pid: child.pid });
  return child;
}

function disconnectWorkerSafely(worker: ChildProcess): void {
  try {
    if (worker.connected) worker.disconnect();
  } catch {
    // Ignore race if child already disconnected
  }
}

function killWorkerProcess(
  child: ChildProcess,
  op: OffsiteWorkerRequest["op"],
  trackers: readonly { key: string; tracker: FolderTracker }[] = [],
  trackLingering = true,
): void {
  testHooks?.onKill?.({ op, pid: child.pid });

  if (trackLingering && testHooks?.holdLingeringUntil) {
    const hold = testHooks.holdLingeringUntil();
    for (const { key, tracker } of trackers) {
      tracker.lingeringHolds += 1;
      void hold.finally(() => {
        tracker.lingeringHolds = Math.max(0, tracker.lingeringHolds - 1);
        pruneTrackerIfIdle(key);
      });
    }
  }

  if (child.exitCode === null && child.signalCode === null) {
    if (trackLingering) {
      for (const { key, tracker } of trackers) {
        tracker.lingeringWorkers.add(child);
        child.once("exit", () => {
          tracker.lingeringWorkers.delete(child);
          pruneTrackerIfIdle(key);
        });
      }
    }
    try {
      if (child.connected) child.disconnect();
    } catch {
      // Ignore disconnect races
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Process may have already exited
    }
  }
  // Never let a timed-out or D-state helper child keep the parent process alive.
  child.unref();
}

function isTrackerLingering(tracker: FolderTracker | undefined): boolean {
  return Boolean(tracker && (tracker.lingeringWorkers.size > 0 || tracker.lingeringHolds > 0));
}

function isProbeStalled(probe: ActiveProbe | null): boolean {
  if (!probe || probe.settled) return false;
  if (probe.readyAtMs === null) return false;
  const threshold = testHooks?.overlapStallMs ?? OVERLAP_STALL_MS;
  return Date.now() - probe.readyAtMs >= threshold;
}

/** True when a previous call to `dir` timed out and hasn't exited, or is currently stalled. */
export function isOffsiteFolderHanging(dir: string | null | undefined, homeDir?: string): boolean {
  if (!dir?.trim()) return false;
  const tracker = folderTrackers.get(normalizeOffsiteFolderKey(dir, homeDir));
  if (!tracker) return false;
  if (isTrackerLingering(tracker)) return true;
  if (isProbeStalled(tracker.activeStatus) || isProbeStalled(tracker.activeOtherProbe)) return true;
  if (
    tracker.activeSync &&
    !tracker.activeSync.settled &&
    !tracker.activeSync.accessibleConfirmed &&
    tracker.activeSync.readyAtMs !== null
  ) {
    const threshold = testHooks?.overlapStallMs ?? OVERLAP_STALL_MS;
    if (Date.now() - tracker.activeSync.readyAtMs >= threshold) return true;
  }
  return false;
}

/** Returns live copy progress for `dir` when a sync into that folder is currently running. */
export function getActiveOffsiteSyncProgress(
  dir: string | null | undefined,
  homeDir?: string,
): BackupOffsiteCopyProgress | null {
  if (!dir?.trim()) return null;
  const tracker = folderTrackers.get(normalizeOffsiteFolderKey(dir, homeDir));
  if (!tracker?.activeSync || tracker.activeSync.settled) return null;
  if (!tracker.activeSync.accessibleConfirmed) return null;
  return { ...tracker.activeSync.progress };
}

/** Immediately kills any active off-site workers belonging to `dbPath` (called on `core.close()`). */
export function cancelOffsiteWorkersForDb(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:") return;
  const key = resolve(dbPath);
  const cancels = workersByDbPath.get(key);
  if (!cancels) return;
  for (const cancel of [...cancels]) {
    cancel();
  }
}

/** Immediately kills all active off-site worker processes (called on daemon shutdown). */
export function shutdownOffsiteWorkers(): void {
  for (const cancels of [...workersByDbPath.values()]) {
    for (const cancel of [...cancels]) {
      cancel();
    }
  }
  for (const child of [...activeWorkerProcesses]) {
    killWorkerProcess(child, "status", [], false);
  }
}

function reconstructWorkerError(msg: Extract<OffsiteWorkerMessage, { type: "error" }>): Error {
  if (msg.isB4WorkError) {
    return new B4WorkError(msg.code as CoreErrorCode, msg.message);
  }
  return new Error(msg.message);
}

function unresponsiveStatusResult(
  message = OFFSITE_NOT_ANSWERING_MESSAGE,
): OffsiteStatusWorkerResult {
  return {
    destinationAccessible: false,
    statusError: message,
    syncedFilenames: [],
    syncedFiles: 0,
    onlyOffsite: [],
    filesCountUnknown: true,
  };
}

/**
 * Checks off-site folder status in an isolated killable child process.
 * Never consumes a daemon libuv thread, never starts overlapping calls while an earlier call
 * hasn't returned, and returns live copy progress immediately while a sync is actively copying.
 */
export async function runOffsiteStatusInWorker(input: {
  dir: string;
  computerName: string;
  homeDir?: string;
  dbPath?: string;
  expectedNonEmpty: boolean;
  lastSyncedAt: string | null;
  localDir: string | null;
  localBackups: WorkerLocalFile[];
  localFiles: WorkerLocalFile[];
  encrypt?: boolean;
  encryption?: OffsiteWorkerEncryptionMaterial;
  timeoutMs?: number;
}): Promise<OffsiteStatusWorkerResult> {
  const timeoutMs = input.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;
  const folderKey = normalizeOffsiteFolderKey(input.dir, input.homeDir);
  const tracker = getOrCreateTracker(folderKey);

  // 1. If a killed worker for this folder is still unexited (kernel D-state), fail fast immediately.
  if (isTrackerLingering(tracker)) {
    return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
  }

  // 2. If a sync is currently running for this folder, do not spawn an overlapping worker!
  if (tracker.activeSync && !tracker.activeSync.settled) {
    const sync = tracker.activeSync;
    if (sync.accessibleConfirmed) {
      return {
        destinationAccessible: true,
        statusError: null,
        syncedFilenames: [...sync.syncedFilenames],
        syncedFiles: sync.progress.copiedFiles,
        onlyOffsite: [],
      };
    }
    // Sync hasn't confirmed folder access yet — don't spawn a second worker!
    const elapsed = sync.readyAtMs !== null ? Date.now() - sync.readyAtMs : 0;
    const stallThreshold = testHooks?.overlapStallMs ?? OVERLAP_STALL_MS;
    if (sync.readyAtMs !== null && elapsed >= Math.min(timeoutMs, stallThreshold)) {
      return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
    }
    const waitMs = Math.max(0, Math.min(timeoutMs, stallThreshold) - elapsed);
    const confirmed = await new Promise<boolean>((resolveWait) => {
      if (sync.accessibleConfirmed || sync.settled) {
        resolveWait(sync.accessibleConfirmed);
        return;
      }
      const timer = setTimeout(() => {
        sync.accessibleListeners.delete(onAccess);
        resolveWait(false);
      }, waitMs);
      timer.unref();
      const onAccess = () => {
        clearTimeout(timer);
        sync.accessibleListeners.delete(onAccess);
        resolveWait(sync.accessibleConfirmed);
      };
      sync.accessibleListeners.add(onAccess);
    });
    if (confirmed) {
      return {
        destinationAccessible: true,
        statusError: null,
        syncedFilenames: [...sync.syncedFilenames],
        syncedFiles: sync.progress.copiedFiles,
        onlyOffsite: [],
      };
    }
    return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
  }

  // 3. If another status probe is already running for this folder, never start an overlapping call!
  if (tracker.activeStatus && !tracker.activeStatus.settled) {
    if (isProbeStalled(tracker.activeStatus)) {
      return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
    }
    // Coalesce concurrent requests arriving within the brief boot/fast-response window.
    const existing = tracker.activeStatus;
    return new Promise<OffsiteStatusWorkerResult>((resolveCoalesce) => {
      const cap = setTimeout(() => {
        resolveCoalesce(unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE));
      }, timeoutMs);
      cap.unref();
      existing.promise.then(
        (res) => {
          clearTimeout(cap);
          resolveCoalesce(res as OffsiteStatusWorkerResult);
        },
        () => {
          clearTimeout(cap);
          resolveCoalesce(unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE));
        },
      );
    });
  }

  if (tracker.activeOtherProbe && !tracker.activeOtherProbe.settled) {
    return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
  }

  // 4. Spawn a dedicated killable worker for this status check.
  const worker = spawnWorkerProcess("status");
  let knownStatus: Extract<OffsiteWorkerMessage, { type: "status_known" }> | null = null;
  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let resolvePromise!: (value: OffsiteStatusWorkerResult) => void;
  const promise = new Promise<OffsiteStatusWorkerResult>((res) => {
    resolvePromise = res;
  });

  const probe: ActiveProbe = {
    op: "status",
    worker,
    dbPath: input.dbPath,
    startedAtMs: Date.now(),
    readyAtMs: null,
    settled: false,
    promise,
  };
  tracker.activeStatus = probe;

  const cleanupTimers = () => {
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  let unregisterDb = () => {};
  const finish = (value: OffsiteStatusWorkerResult) => {
    if (probe.settled) return;
    probe.settled = true;
    cleanupTimers();
    unregisterDb();
    if (tracker.activeStatus === probe) {
      tracker.activeStatus = null;
    }
    pruneTrackerIfIdle(folderKey);
    resolvePromise(value);
  };

  const onTimeout = () => {
    killWorkerProcess(worker, "status", [{ key: folderKey, tracker }], true);
    if (knownStatus) {
      // Fast known-name lstat checks succeeded; only optional `readdir` for other computers stalled.
      finish({
        destinationAccessible: knownStatus.destinationAccessible,
        statusError: knownStatus.statusError,
        syncedFilenames: knownStatus.syncedFilenames,
        syncedFiles: knownStatus.syncedFiles,
        onlyOffsite: [],
        filesCountUnknown: false,
      });
      return;
    }
    finish(unresponsiveStatusResult(OFFSITE_TIMEOUT_MESSAGE));
  };

  const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      watchdogTimer = setTimeout(onTimeout, timeoutMs);
      watchdogTimer.unref();
    }
  };

  unregisterDb = registerDbCancel(input.dbPath, () => {
    if (probe.settled) return;
    killWorkerProcess(worker, "status", [], false);
    finish(unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE));
  });

  bootTimer = setTimeout(onTimeout, Math.max(timeoutMs, WORKER_BOOT_TIMEOUT_MIN_MS));
  bootTimer.unref();

  const request: OffsiteWorkerRequest = {
    op: "status",
    dir: input.dir,
    computerName: input.computerName,
    homeDir: input.homeDir,
    expectedNonEmpty: input.expectedNonEmpty,
    lastSyncedAt: input.lastSyncedAt,
    localDir: input.localDir,
    localBackups: input.localBackups,
    localFiles: input.localFiles,
    ...(input.encrypt ? { encrypt: true } : {}),
    ...(input.encryption ? { encryption: input.encryption } : {}),
    ...(testHooks?.directives ? { testDirectives: testHooks.directives } : {}),
  };

  worker.on("message", (msg: OffsiteWorkerMessage) => {
    if (probe.settled) return;
    if (msg.type === "ready") {
      if (bootTimer) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      probe.readyAtMs = Date.now();
      resetWatchdog();
      if (worker.connected) {
        worker.send(request);
      }
      return;
    }
    if (msg.type === "status_known") {
      knownStatus = msg;
      resetWatchdog();
      return;
    }
    if (msg.type === "result") {
      disconnectWorkerSafely(worker);
      finish(msg.data as OffsiteStatusWorkerResult);
      return;
    }
    if (msg.type === "error") {
      disconnectWorkerSafely(worker);
      finish(unresponsiveStatusResult(msg.message));
    }
  });

  worker.once("error", () => {
    finish(unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE));
  });

  // Listen to `close` (not `exit`) so all buffered Windows named-pipe IPC messages arrive first.
  worker.once("close", () => {
    if (!probe.settled) {
      finish(
        knownStatus
          ? {
              destinationAccessible: knownStatus.destinationAccessible,
              statusError: knownStatus.statusError,
              syncedFilenames: knownStatus.syncedFilenames,
              syncedFiles: knownStatus.syncedFiles,
              onlyOffsite: [],
              filesCountUnknown: false,
            }
          : unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE),
      );
    }
  });

  return promise;
}

/**
 * Starts (or joins an already-running single-flight) off-site backup sync in a dedicated killable
 * child process. Resets the inactivity timeout on every progress heartbeat (each backup/file or
 * chunk written) so copying many large pictures never spuriously times out.
 */
export function startOffsiteSyncInWorker(input: {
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
  timeoutMs?: number;
  signal?: AbortSignal;
}): ActiveOffsiteSyncHandle {
  const timeoutMs = input.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS;
  const folderKey = normalizeOffsiteFolderKey(input.rawTarget, input.homeDir);
  const tracker = getOrCreateTracker(folderKey);

  const makeHandle = (state: InternalSyncState, isJoined: boolean): ActiveOffsiteSyncHandle => ({
    id: state.id,
    dbPath: state.dbPath,
    isJoined,
    getProgress: () => ({ ...state.progress }),
    getTargetDir: () => state.targetDir,
    getCreatedFolder: () => state.createdFolder,
    getSyncedFilenames: () => [...state.syncedFilenames],
    getBackupsDone: () => state.backupsDone,
    getFirstBackupLanded: () => state.firstBackupLanded,
    onFirstBackupLanded: (cb) => {
      if (state.firstBackupLanded) {
        cb(state.firstBackupLanded);
        return () => {};
      }
      state.firstBackupListeners.add(cb);
      return () => state.firstBackupListeners.delete(cb);
    },
    onProgress: (cb) => {
      state.progressListeners.add(cb);
      return () => state.progressListeners.delete(cb);
    },
    backupsDonePromise: state.backupsDonePromise,
    completionPromise: state.completionPromise,
  });

  // Single-flight: if a sync is already running for this folder and database, join it!
  if (
    tracker.activeSync &&
    !tracker.activeSync.settled &&
    resolve(tracker.activeSync.dbPath) === resolve(input.dbPath)
  ) {
    return makeHandle(tracker.activeSync, true);
  }

  // Never spawn an overlapping worker while a previous worker for this folder is lingering or stalled.
  if (
    isTrackerLingering(tracker) ||
    isProbeStalled(tracker.activeStatus) ||
    isProbeStalled(tracker.activeOtherProbe)
  ) {
    const err = new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE);
    const rejectedBackups = Promise.reject(err);
    const rejectedComplete = Promise.reject(err);
    rejectedBackups.catch(() => {});
    rejectedComplete.catch(() => {});
    return {
      id: randomUUID(),
      dbPath: input.dbPath,
      isJoined: false,
      getProgress: () => ({
        phase: "preparing",
        copiedBackups: 0,
        totalBackups: input.localBackups.length,
        copiedFiles: 0,
        totalFiles: input.localFiles.length,
      }),
      getTargetDir: () => null,
      getCreatedFolder: () => false,
      getSyncedFilenames: () => [],
      getBackupsDone: () => null,
      getFirstBackupLanded: () => null,
      onFirstBackupLanded: () => () => {},
      onProgress: () => () => {},
      backupsDonePromise: rejectedBackups,
      completionPromise: rejectedComplete,
    };
  }

  const worker = spawnWorkerProcess("sync");
  let resolveBackupsDone!: (ev: BackupsDoneEvent) => void;
  let rejectBackupsDone!: (err: Error) => void;
  const backupsDonePromise = new Promise<BackupsDoneEvent>((res, rej) => {
    resolveBackupsDone = res;
    rejectBackupsDone = rej;
  });
  // Prevent unhandled rejections if caller only awaits `completionPromise`.
  backupsDonePromise.catch(() => {});

  let resolveComplete!: (res: OffsiteSyncWorkerResult) => void;
  let rejectComplete!: (err: Error) => void;
  const completionPromise = new Promise<OffsiteSyncWorkerResult>((res, rej) => {
    resolveComplete = res;
    rejectComplete = rej;
  });
  completionPromise.catch(() => {});

  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let backupsDoneSettled = false;

  const state: InternalSyncState = {
    id: randomUUID(),
    dbPath: input.dbPath,
    folderKeys: new Set([folderKey]),
    worker,
    startedAtMs: Date.now(),
    readyAtMs: null,
    accessibleConfirmed: false,
    targetDir: null,
    createdFolder: false,
    syncedFilenames: [],
    progress: {
      phase: "preparing",
      copiedBackups: 0,
      totalBackups: input.localBackups.length,
      copiedFiles: 0,
      totalFiles: input.localFiles.length,
    },
    firstBackupLanded: null,
    backupsDone: null,
    firstBackupListeners: new Set(),
    progressListeners: new Set(),
    accessibleListeners: new Set(),
    backupsDonePromise,
    completionPromise,
    settled: false,
    cancel: () => {},
  };

  tracker.activeSync = state;

  const allTrackerEntries = () =>
    [...state.folderKeys].map((key) => ({ key, tracker: getOrCreateTracker(key) }));

  const registerCanonicalKey = (canonicalDir: string) => {
    const canonKey = normalizeOffsiteFolderKey(canonicalDir, input.homeDir);
    if (state.folderKeys.has(canonKey)) return;
    state.folderKeys.add(canonKey);
    const canonTracker = getOrCreateTracker(canonKey);
    canonTracker.activeSync = state;
  };

  const cleanupTimers = () => {
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const notifyAccessibleWaiters = () => {
    for (const cb of [...state.accessibleListeners]) {
      cb();
    }
    state.accessibleListeners.clear();
  };

  let unregisterDb = () => {};
  let removeAbortListener = () => {};

  const finalize = (
    outcome: { ok: true; data: OffsiteSyncWorkerResult } | { ok: false; err: Error },
  ) => {
    if (state.settled) return;
    state.settled = true;
    cleanupTimers();
    unregisterDb();
    removeAbortListener();
    for (const key of state.folderKeys) {
      const t = folderTrackers.get(key);
      if (t && t.activeSync === state) {
        t.activeSync = null;
      }
      pruneTrackerIfIdle(key);
    }
    notifyAccessibleWaiters();

    if (outcome.ok) {
      if (!backupsDoneSettled) {
        backupsDoneSettled = true;
        const synthetic: BackupsDoneEvent = {
          targetDir: outcome.data.targetDir,
          createdFolder: outcome.data.createdFolder,
          copied: outcome.data.copied,
          skipped: outcome.data.skipped,
          failed: outcome.data.failed,
          totalFiles: input.localFiles.length,
        };
        state.backupsDone = synthetic;
        resolveBackupsDone(synthetic);
      }
      resolveComplete(outcome.data);
    } else {
      if (!backupsDoneSettled) {
        backupsDoneSettled = true;
        rejectBackupsDone(outcome.err);
      }
      rejectComplete(outcome.err);
    }
  };

  const abortWith = (err: Error, trackLingering: boolean) => {
    if (state.settled) return;
    killWorkerProcess(worker, "sync", allTrackerEntries(), trackLingering);
    finalize({ ok: false, err });
  };

  state.cancel = (err) => abortWith(err, false);

  const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      watchdogTimer = setTimeout(() => {
        abortWith(new B4WorkError("VALIDATION", OFFSITE_TIMEOUT_MESSAGE), true);
      }, timeoutMs);
      watchdogTimer.unref();
    }
  };

  unregisterDb = registerDbCancel(input.dbPath, () => {
    abortWith(new B4WorkError("CONFLICT", "Off-site backup copy canceled"), false);
  });

  if (input.signal) {
    if (input.signal.aborted) {
      abortWith(new B4WorkError("CONFLICT", "Off-site backup copy canceled"), false);
      return makeHandle(state, false);
    }
    const onAbort = () => {
      abortWith(new B4WorkError("CONFLICT", "Off-site backup copy canceled"), false);
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => input.signal?.removeEventListener("abort", onAbort);
  }

  bootTimer = setTimeout(
    () => {
      abortWith(new B4WorkError("VALIDATION", OFFSITE_TIMEOUT_MESSAGE), true);
    },
    Math.max(timeoutMs, WORKER_BOOT_TIMEOUT_MIN_MS),
  );
  bootTimer.unref();

  const request: OffsiteWorkerRequest = {
    op: "sync",
    rawTarget: input.rawTarget,
    dbPath: input.dbPath,
    backupsDir: input.backupsDir,
    filesDir: input.filesDir,
    computerName: input.computerName,
    previousComputerName: input.previousComputerName,
    homeDir: input.homeDir,
    alreadyEstablished: input.alreadyEstablished,
    expectedNonEmpty: input.expectedNonEmpty,
    localBackups: input.localBackups,
    localFiles: input.localFiles,
    ...(input.encrypt ? { encrypt: true } : {}),
    ...(input.encryption ? { encryption: input.encryption } : {}),
    ...(testHooks?.directives ? { testDirectives: testHooks.directives } : {}),
  };

  worker.on("message", (msg: OffsiteWorkerMessage) => {
    if (state.settled) return;
    if (msg.type === "ready") {
      if (bootTimer) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      state.readyAtMs = Date.now();
      resetWatchdog();
      if (worker.connected) {
        worker.send(request);
      }
      return;
    }
    if (msg.type === "progress") {
      resetWatchdog();
      state.progress = {
        phase: msg.phase,
        copiedBackups: msg.copiedBackups,
        totalBackups: msg.totalBackups,
        copiedFiles: msg.copiedFiles,
        totalFiles: msg.totalFiles,
      };
      if (msg.targetDir) {
        state.targetDir = msg.targetDir;
        registerCanonicalKey(msg.targetDir);
      }
      if (msg.createdFolder !== undefined) {
        state.createdFolder = msg.createdFolder;
      }
      if (msg.syncedFilenames) {
        state.syncedFilenames = msg.syncedFilenames;
      }
      if (msg.accessible && !state.accessibleConfirmed) {
        state.accessibleConfirmed = true;
        notifyAccessibleWaiters();
      }
      const snapshot = { ...state.progress };
      for (const cb of [...state.progressListeners]) {
        cb(snapshot);
      }
      return;
    }
    if (msg.type === "first_backup_landed") {
      resetWatchdog();
      state.targetDir = msg.targetDir;
      state.createdFolder = msg.createdFolder;
      registerCanonicalKey(msg.targetDir);
      if (!state.accessibleConfirmed) {
        state.accessibleConfirmed = true;
        notifyAccessibleWaiters();
      }
      const ev: FirstBackupLandedEvent = {
        targetDir: msg.targetDir,
        createdFolder: msg.createdFolder,
        filename: msg.filename,
      };
      state.firstBackupLanded = ev;
      for (const cb of [...state.firstBackupListeners]) {
        cb(ev);
      }
      state.firstBackupListeners.clear();
      return;
    }
    if (msg.type === "backups_done") {
      resetWatchdog();
      state.targetDir = msg.targetDir;
      state.createdFolder = msg.createdFolder;
      registerCanonicalKey(msg.targetDir);
      const ev: BackupsDoneEvent = {
        targetDir: msg.targetDir,
        createdFolder: msg.createdFolder,
        copied: msg.copied,
        skipped: msg.skipped,
        failed: msg.failed,
        totalFiles: msg.totalFiles,
      };
      state.backupsDone = ev;
      if (!backupsDoneSettled) {
        backupsDoneSettled = true;
        resolveBackupsDone(ev);
      }
      return;
    }
    if (msg.type === "result") {
      disconnectWorkerSafely(worker);
      finalize({ ok: true, data: msg.data as OffsiteSyncWorkerResult });
      return;
    }
    if (msg.type === "error") {
      disconnectWorkerSafely(worker);
      finalize({ ok: false, err: reconstructWorkerError(msg) });
    }
  });

  worker.once("error", (err) => {
    finalize({
      ok: false,
      err: new B4WorkError("STORAGE_ERROR", err.message || OFFSITE_NOT_ANSWERING_MESSAGE),
    });
  });

  // Listen to `close` (not `exit`) so all buffered Windows named-pipe IPC messages arrive first.
  worker.once("close", (code, signal) => {
    if (!state.settled) {
      finalize({
        ok: false,
        err: new B4WorkError(
          "STORAGE_ERROR",
          signal || code
            ? OFFSITE_NOT_ANSWERING_MESSAGE
            : "Off-site backup worker exited unexpectedly",
        ),
      });
    }
  });

  return makeHandle(state, false);
}

/** Runs a one-shot probe or migration request in an isolated killable child process. */
async function runSimpleProbeInWorker<T>(
  request: Extract<
    OffsiteWorkerRequest,
    { op: "browse" | "validate_setup" | "inspect_unencrypted" | "apply_encryption" }
  >,
  options: { timeoutMs?: number; dbPath?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;
  const rawFolder = "rawDir" in request ? request.rawDir : request.dir;
  const folderKey = normalizeOffsiteFolderKey(rawFolder, request.homeDir);
  const tracker = getOrCreateTracker(folderKey);

  if (
    isTrackerLingering(tracker) ||
    isProbeStalled(tracker.activeStatus) ||
    isProbeStalled(tracker.activeOtherProbe)
  ) {
    throw new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE);
  }

  const worker = spawnWorkerProcess(request.op);
  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let resolvePromise!: (val: T) => void;
  let rejectPromise!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });

  const probe: ActiveProbe = {
    op: request.op,
    worker,
    dbPath: options.dbPath,
    startedAtMs: Date.now(),
    readyAtMs: null,
    settled: false,
    promise,
  };
  tracker.activeOtherProbe = probe;

  const cleanupTimers = () => {
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  let unregisterDb = () => {};
  const finish = (outcome: { ok: true; value: T } | { ok: false; err: Error }) => {
    if (probe.settled) return;
    probe.settled = true;
    cleanupTimers();
    unregisterDb();
    if (tracker.activeOtherProbe === probe) {
      tracker.activeOtherProbe = null;
    }
    pruneTrackerIfIdle(folderKey);
    if (outcome.ok) resolvePromise(outcome.value);
    else rejectPromise(outcome.err);
  };

  const onTimeout = () => {
    killWorkerProcess(worker, request.op, [{ key: folderKey, tracker }], true);
    finish({ ok: false, err: new B4WorkError("VALIDATION", OFFSITE_TIMEOUT_MESSAGE) });
  };

  const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      watchdogTimer = setTimeout(onTimeout, timeoutMs);
      watchdogTimer.unref();
    }
  };

  unregisterDb = registerDbCancel(options.dbPath, () => {
    if (probe.settled) return;
    killWorkerProcess(worker, request.op, [], false);
    finish({ ok: false, err: new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE) });
  });

  bootTimer = setTimeout(onTimeout, Math.max(timeoutMs, WORKER_BOOT_TIMEOUT_MIN_MS));
  bootTimer.unref();

  const wireRequest: OffsiteWorkerRequest = {
    ...request,
    ...(testHooks?.directives ? { testDirectives: testHooks.directives } : {}),
  };

  worker.on("message", (msg: OffsiteWorkerMessage) => {
    if (probe.settled) return;
    if (msg.type === "ready") {
      if (bootTimer) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      probe.readyAtMs = Date.now();
      resetWatchdog();
      if (worker.connected) {
        worker.send(wireRequest);
      }
      return;
    }
    if (msg.type === "progress") {
      resetWatchdog();
      return;
    }
    if (msg.type === "result") {
      disconnectWorkerSafely(worker);
      finish({ ok: true, value: msg.data as T });
      return;
    }
    if (msg.type === "error") {
      disconnectWorkerSafely(worker);
      finish({ ok: false, err: reconstructWorkerError(msg) });
    }
  });

  worker.once("error", (err) => {
    finish({
      ok: false,
      err: new B4WorkError("STORAGE_ERROR", err.message || OFFSITE_NOT_ANSWERING_MESSAGE),
    });
  });

  // Listen to `close` (not `exit`) so all buffered Windows named-pipe IPC messages arrive first.
  worker.once("close", () => {
    if (!probe.settled) {
      finish({ ok: false, err: new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE) });
    }
  });

  return promise;
}

export function runOffsiteBrowseInWorker(input: {
  rawDir: string;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<OffsiteBrowseWorkerResult> {
  return runSimpleProbeInWorker<OffsiteBrowseWorkerResult>(
    { op: "browse", rawDir: input.rawDir, homeDir: input.homeDir },
    { timeoutMs: input.timeoutMs },
  );
}

export function runOffsiteValidateSetupInWorker(input: {
  rawDir: string;
  dbPath?: string;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<{ dir: string; exists: boolean }> {
  return runSimpleProbeInWorker<{ dir: string; exists: boolean }>(
    { op: "validate_setup", rawDir: input.rawDir, dbPath: input.dbPath, homeDir: input.homeDir },
    { timeoutMs: input.timeoutMs, dbPath: input.dbPath },
  );
}

export function runOffsiteInspectUnencryptedInWorker(input: {
  dir: string;
  dbPath?: string;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<OffsiteInspectUnencryptedWorkerResult> {
  return runSimpleProbeInWorker<OffsiteInspectUnencryptedWorkerResult>(
    { op: "inspect_unencrypted", dir: input.dir, homeDir: input.homeDir },
    { timeoutMs: input.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS, dbPath: input.dbPath },
  );
}

export function runOffsiteApplyEncryptionInWorker(input: {
  dir: string;
  mode: "encrypt" | "delete";
  encryption: OffsiteWorkerEncryptionMaterial;
  dbPath?: string;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<OffsiteApplyEncryptionWorkerResult> {
  return runSimpleProbeInWorker<OffsiteApplyEncryptionWorkerResult>(
    {
      op: "apply_encryption",
      dir: input.dir,
      mode: input.mode,
      encryption: input.encryption,
      homeDir: input.homeDir,
    },
    { timeoutMs: input.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS, dbPath: input.dbPath },
  );
}
