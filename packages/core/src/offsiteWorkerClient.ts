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
  OffsiteStageBackupWorkerResult,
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
  /** Delay worker boot (`ready` IPC) in ms to deterministically test boot-window overlap handling. */
  bootDelayMs?: number;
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
  op:
    | "status"
    | "browse"
    | "validate_setup"
    | "inspect_unencrypted"
    | "apply_encryption"
    | "stage_backup";
  worker: ChildProcess;
  dbPath?: string;
  startedAtMs: number;
  readyAtMs: number | null;
  lastProgressAtMs: number | null;
  accessibleConfirmed: boolean;
  settled: boolean;
  readyListeners: Set<() => void>;
  accessibleListeners: Set<() => void>;
  promise: Promise<unknown>;
}

export interface StartOffsiteSyncInput {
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
}

interface InternalSyncState {
  id: string;
  dbPath: string;
  encrypt: boolean;
  keyId: string | null;
  computerName: string;
  backupKeys: Set<string>;
  fileKeys: Set<string>;
  input: StartOffsiteSyncInput;
  folderKeys: Set<string>;
  worker: ChildProcess | null;
  started: boolean;
  startedAtMs: number;
  readyAtMs: number | null;
  lastProgressAtMs: number | null;
  accessibleConfirmed: boolean;
  targetDir: string | null;
  createdFolder: boolean;
  syncedFilenames: string[];
  progress: BackupOffsiteCopyProgress;
  firstBackupLanded: FirstBackupLandedEvent | null;
  backupsDone: BackupsDoneEvent | null;
  firstBackupListeners: Set<(ev: FirstBackupLandedEvent) => void>;
  progressListeners: Set<(progress: BackupOffsiteCopyProgress) => void>;
  readyListeners: Set<() => void>;
  accessibleListeners: Set<() => void>;
  backupsDonePromise: Promise<BackupsDoneEvent>;
  completionPromise: Promise<OffsiteSyncWorkerResult>;
  settled: boolean;
  startWorker: () => void;
  mergeInput: (next: StartOffsiteSyncInput) => void;
  cancel: (reason: B4WorkError) => void;
}

type QueuedMutation =
  | {
      kind: "sync";
      state: InternalSyncState;
    }
  | {
      kind: "apply_encryption";
      dbPath?: string;
      start: () => void;
      cancel: (err: Error) => void;
    };

interface FolderTracker {
  lingeringWorkers: Set<ChildProcess>;
  lingeringHolds: number;
  activeStatus: ActiveProbe | null;
  activeOtherProbes: Set<ActiveProbe>;
  activeApplyEncryption: ActiveProbe | null;
  activeSync: InternalSyncState | null;
  mutationQueue: QueuedMutation[];
  draining: boolean;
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
      activeOtherProbes: new Set(),
      activeApplyEncryption: null,
      activeSync: null,
      mutationQueue: [],
      draining: false,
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
    tracker.activeOtherProbes.size === 0 &&
    tracker.activeApplyEncryption === null &&
    tracker.activeSync === null &&
    tracker.mutationQueue.length === 0
  ) {
    folderTrackers.delete(folderKey);
  }
}

function buildSnapshotKeySet(files: readonly WorkerLocalFile[]): Set<string> {
  const set = new Set<string>();
  for (const file of files) {
    set.add(`${file.filename}:${file.sizeBytes}`);
  }
  return set;
}

function mergeWorkerFileLists(
  base: readonly WorkerLocalFile[],
  incoming: readonly WorkerLocalFile[],
): WorkerLocalFile[] {
  const byName = new Map<string, WorkerLocalFile>();
  for (const file of base) byName.set(file.filename, file);
  for (const file of incoming) byName.set(file.filename, file);
  return [...byName.values()];
}

function isSyncCompatible(state: InternalSyncState, input: StartOffsiteSyncInput): boolean {
  const nextEncrypt = Boolean(input.encrypt);
  const nextKeyId = nextEncrypt ? (input.encryption?.keyId ?? null) : null;
  return (
    resolve(state.dbPath) === resolve(input.dbPath) &&
    state.encrypt === nextEncrypt &&
    state.keyId === nextKeyId &&
    state.computerName === input.computerName
  );
}

function hasNewSnapshots(state: InternalSyncState, input: StartOffsiteSyncInput): boolean {
  for (const backup of input.localBackups) {
    if (!state.backupKeys.has(`${backup.filename}:${backup.sizeBytes}`)) return true;
  }
  for (const file of input.localFiles) {
    if (!state.fileKeys.has(`${file.filename}:${file.sizeBytes}`)) return true;
  }
  return false;
}

function drainMutationQueue(folderKey: string): void {
  const tracker = folderTrackers.get(folderKey);
  if (!tracker || tracker.draining) return;
  if (
    (tracker.activeSync && !tracker.activeSync.settled) ||
    (tracker.activeApplyEncryption && !tracker.activeApplyEncryption.settled)
  ) {
    return;
  }
  tracker.draining = true;
  try {
    while (tracker.mutationQueue.length > 0) {
      if (
        (tracker.activeSync && !tracker.activeSync.settled) ||
        (tracker.activeApplyEncryption && !tracker.activeApplyEncryption.settled)
      ) {
        return;
      }
      const next = tracker.mutationQueue.shift();
      if (!next) break;
      if (next.kind === "sync") {
        if (next.state.settled) continue;
        next.state.startWorker();
        if (tracker.activeSync && !tracker.activeSync.settled) return;
        continue;
      }
      next.start();
      if (tracker.activeApplyEncryption && !tracker.activeApplyEncryption.settled) return;
    }
  } finally {
    tracker.draining = false;
    pruneTrackerIfIdle(folderKey);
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
  if (
    testHooks?.bootDelayMs !== undefined &&
    Number.isFinite(testHooks.bootDelayMs) &&
    testHooks.bootDelayMs > 0
  ) {
    env.B4WORK_TEST_WORKER_BOOT_DELAY_MS = String(Math.floor(testHooks.bootDelayMs));
  } else {
    delete env.B4WORK_TEST_WORKER_BOOT_DELAY_MS;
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
  if (probe.accessibleConfirmed) return false;
  if (probe.readyAtMs === null) return false;
  const threshold = testHooks?.overlapStallMs ?? OVERLAP_STALL_MS;
  const referenceMs = probe.lastProgressAtMs ?? probe.readyAtMs;
  return Date.now() - referenceMs >= threshold;
}

function hasAnyStalledOtherProbe(tracker: FolderTracker): boolean {
  if (isProbeStalled(tracker.activeApplyEncryption)) return true;
  for (const probe of tracker.activeOtherProbes) {
    if (isProbeStalled(probe)) return true;
  }
  return false;
}

function isActiveSyncStalled(sync: InternalSyncState | null): boolean {
  if (!sync || sync.settled || sync.accessibleConfirmed || sync.readyAtMs === null) return false;
  const threshold = testHooks?.overlapStallMs ?? OVERLAP_STALL_MS;
  const referenceMs = sync.lastProgressAtMs ?? sync.readyAtMs;
  return Date.now() - referenceMs >= threshold;
}

interface AccessWaitTarget {
  readyAtMs: number | null;
  lastProgressAtMs: number | null;
  accessibleConfirmed: boolean;
  settled: boolean;
  readyListeners: Set<() => void>;
  accessibleListeners: Set<() => void>;
}

function isTargetHealthy(target: AccessWaitTarget): boolean {
  return target.accessibleConfirmed || target.lastProgressAtMs !== null;
}

/**
 * Waits for an active worker (`sync` or probe) to confirm folder access or settle, deferring
 * the `OVERLAP_STALL_MS` overlap stall timer until the worker has finished booting (`readyAtMs !== null`).
 */
async function waitForAccessWithBootGrace(
  target: AccessWaitTarget,
  timeoutMs: number,
): Promise<"accessible" | "settled" | "stalled"> {
  if (isTargetHealthy(target)) return "accessible";
  if (target.settled) return "settled";

  const stallThreshold = testHooks?.overlapStallMs ?? OVERLAP_STALL_MS;
  const stallWindowMs = Math.min(timeoutMs, stallThreshold);
  const bootCapMs = Math.max(timeoutMs, WORKER_BOOT_TIMEOUT_MIN_MS);

  return new Promise<"accessible" | "settled" | "stalled">((resolveWait) => {
    if (isTargetHealthy(target)) {
      resolveWait("accessible");
      return;
    }
    if (target.settled) {
      resolveWait("settled");
      return;
    }

    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let bootTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
      if (bootTimer) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      target.accessibleListeners.delete(onAccessOrSettle);
      target.readyListeners.delete(onReady);
    };

    const onAccessOrSettle = () => {
      cleanup();
      if (isTargetHealthy(target)) resolveWait("accessible");
      else resolveWait("settled");
    };

    const armStallTimer = () => {
      if (stallTimer || isTargetHealthy(target) || target.settled) return;
      if (bootTimer) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      const refMs = target.lastProgressAtMs ?? target.readyAtMs;
      const elapsed = refMs !== null ? Date.now() - refMs : 0;
      const remaining = Math.max(0, stallWindowMs - elapsed);
      if (remaining === 0) {
        cleanup();
        resolveWait("stalled");
        return;
      }
      stallTimer = setTimeout(() => {
        cleanup();
        resolveWait(
          isTargetHealthy(target) ? "accessible" : target.settled ? "settled" : "stalled",
        );
      }, remaining);
      stallTimer.unref();
    };

    const onReady = () => {
      if (isTargetHealthy(target) || target.settled) {
        onAccessOrSettle();
        return;
      }
      armStallTimer();
    };

    target.accessibleListeners.add(onAccessOrSettle);
    if (target.readyAtMs !== null) {
      armStallTimer();
    } else {
      target.readyListeners.add(onReady);
      bootTimer = setTimeout(() => {
        cleanup();
        resolveWait(
          isTargetHealthy(target) ? "accessible" : target.settled ? "settled" : "stalled",
        );
      }, bootCapMs);
      bootTimer.unref();
    }
  });
}

/** True when a previous call to `dir` timed out and hasn't exited, or is currently stalled. */
export function isOffsiteFolderHanging(dir: string | null | undefined, homeDir?: string): boolean {
  if (!dir?.trim()) return false;
  const tracker = folderTrackers.get(normalizeOffsiteFolderKey(dir, homeDir));
  if (!tracker) return false;
  if (isTrackerLingering(tracker)) return true;
  if (isProbeStalled(tracker.activeStatus) || hasAnyStalledOtherProbe(tracker)) return true;
  if (isActiveSyncStalled(tracker.activeSync)) return true;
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
    const outcome = await waitForAccessWithBootGrace(sync, timeoutMs);
    if (outcome === "accessible" || sync.accessibleConfirmed) {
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

  if (tracker.activeApplyEncryption && !tracker.activeApplyEncryption.settled) {
    const existingApply = tracker.activeApplyEncryption;
    if (isProbeStalled(existingApply)) {
      return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
    }
    const accessOutcome = await waitForAccessWithBootGrace(existingApply, timeoutMs);
    if (accessOutcome === "stalled") {
      return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
    }
    if (accessOutcome === "accessible" && !existingApply.settled) {
      const settledInTime = await new Promise<boolean>((resolveWait) => {
        const cap = setTimeout(() => resolveWait(false), timeoutMs);
        cap.unref();
        existingApply.promise.then(
          () => {
            clearTimeout(cap);
            resolveWait(true);
          },
          () => {
            clearTimeout(cap);
            resolveWait(true);
          },
        );
      });
      if (!settledInTime) {
        if (
          !isTrackerLingering(tracker) &&
          !isProbeStalled(existingApply) &&
          isTargetHealthy(existingApply)
        ) {
          return {
            destinationAccessible: true,
            statusError: null,
            syncedFilenames: [],
            syncedFiles: 0,
            onlyOffsite: [],
            filesCountUnknown: true,
          };
        }
        return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
      }
    }
    if (isTrackerLingering(tracker)) {
      return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
    }
    // Re-enter cleanly now that the active encryption migration has settled.
    return runOffsiteStatusInWorker(input);
  }

  if (tracker.activeOtherProbes.size > 0) {
    if (hasAnyStalledOtherProbe(tracker)) {
      return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
    }
    const activeProbe = [...tracker.activeOtherProbes].find((p) => !p.settled);
    if (activeProbe) {
      const accessOutcome = await waitForAccessWithBootGrace(activeProbe, timeoutMs);
      if (accessOutcome === "stalled") {
        return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
      }
      if (accessOutcome === "accessible" && !activeProbe.settled) {
        const settledInTime = await new Promise<boolean>((resolveWait) => {
          const cap = setTimeout(() => resolveWait(false), timeoutMs);
          cap.unref();
          activeProbe.promise.then(
            () => {
              clearTimeout(cap);
              resolveWait(true);
            },
            () => {
              clearTimeout(cap);
              resolveWait(true);
            },
          );
        });
        if (!settledInTime) {
          if (
            !isTrackerLingering(tracker) &&
            !hasAnyStalledOtherProbe(tracker) &&
            isTargetHealthy(activeProbe)
          ) {
            return {
              destinationAccessible: true,
              statusError: null,
              syncedFilenames: [],
              syncedFiles: 0,
              onlyOffsite: [],
              filesCountUnknown: true,
            };
          }
          return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
        }
      }
      if (isTrackerLingering(tracker) || hasAnyStalledOtherProbe(tracker)) {
        return unresponsiveStatusResult(OFFSITE_NOT_ANSWERING_MESSAGE);
      }
      return runOffsiteStatusInWorker(input);
    }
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
    lastProgressAtMs: null,
    accessibleConfirmed: false,
    settled: false,
    readyListeners: new Set(),
    accessibleListeners: new Set(),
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
 * Starts (or joins a compatible single-flight) off-site backup sync in a dedicated killable
 * child process. Never joins an active sync whose encryption mode, key ID, computer name, or
 * database differs (serializing via a per-folder queue instead), and queues one coalesced
 * follow-up sync whenever new local backups or files arrive while a compatible sync is in flight.
 */
export function startOffsiteSyncInWorker(input: StartOffsiteSyncInput): ActiveOffsiteSyncHandle {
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

  // Never spawn or queue behind a lingering or stalled folder operation.
  if (
    isTrackerLingering(tracker) ||
    isProbeStalled(tracker.activeStatus) ||
    hasAnyStalledOtherProbe(tracker) ||
    isActiveSyncStalled(tracker.activeSync)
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

  const hasActiveSync = Boolean(tracker.activeSync && !tracker.activeSync.settled);
  const hasActiveApply = Boolean(
    tracker.activeApplyEncryption && !tracker.activeApplyEncryption.settled,
  );

  // Single-flight: join ONLY when the active sync has matching dbPath/encrypt/keyId/computerName,
  // no queued mutations are ahead, AND no new local backups or files arrived since it started.
  if (
    hasActiveSync &&
    tracker.activeSync &&
    tracker.mutationQueue.length === 0 &&
    isSyncCompatible(tracker.activeSync, input) &&
    !hasNewSnapshots(tracker.activeSync, input)
  ) {
    return makeHandle(tracker.activeSync, true);
  }

  // If a compatible sync is already queued at the tail of the mutation queue (not yet started),
  // coalesce this request's snapshots into that single follow-up sync and join it.
  if (hasActiveSync || hasActiveApply || tracker.mutationQueue.length > 0) {
    const tail = tracker.mutationQueue.at(-1);
    if (tail?.kind === "sync" && !tail.state.settled && isSyncCompatible(tail.state, input)) {
      tail.state.mergeInput(input);
      return makeHandle(tail.state, true);
    }
  }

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

  const stateInput: StartOffsiteSyncInput = {
    ...input,
    localBackups: [...input.localBackups],
    localFiles: [...input.localFiles],
  };

  const state: InternalSyncState = {
    id: randomUUID(),
    dbPath: input.dbPath,
    encrypt: Boolean(input.encrypt),
    keyId: input.encrypt ? (input.encryption?.keyId ?? null) : null,
    computerName: input.computerName,
    backupKeys: buildSnapshotKeySet(input.localBackups),
    fileKeys: buildSnapshotKeySet(input.localFiles),
    input: stateInput,
    folderKeys: new Set([folderKey]),
    worker: null,
    started: false,
    startedAtMs: Date.now(),
    readyAtMs: null,
    lastProgressAtMs: null,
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
    readyListeners: new Set(),
    accessibleListeners: new Set(),
    backupsDonePromise,
    completionPromise,
    settled: false,
    startWorker: () => {},
    mergeInput: (next) => {
      state.input.localBackups = mergeWorkerFileLists(state.input.localBackups, next.localBackups);
      state.input.localFiles = mergeWorkerFileLists(state.input.localFiles, next.localFiles);
      state.backupKeys = buildSnapshotKeySet(state.input.localBackups);
      state.fileKeys = buildSnapshotKeySet(state.input.localFiles);
      state.input.alreadyEstablished = state.input.alreadyEstablished && next.alreadyEstablished;
      state.input.expectedNonEmpty = state.input.expectedNonEmpty && next.expectedNonEmpty;
      if (next.timeoutMs !== undefined) {
        state.input.timeoutMs = Math.max(
          state.input.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS,
          next.timeoutMs,
        );
      }
      state.progress = {
        ...state.progress,
        totalBackups: state.input.localBackups.length,
        totalFiles: state.input.localFiles.length,
      };
    },
    cancel: () => {},
  };

  const allTrackerEntries = () =>
    [...state.folderKeys].map((key) => ({ key, tracker: getOrCreateTracker(key) }));

  const registerCanonicalKey = (canonicalDir: string) => {
    const canonKey = normalizeOffsiteFolderKey(canonicalDir, state.input.homeDir);
    if (state.folderKeys.has(canonKey)) return;
    state.folderKeys.add(canonKey);
    const canonTracker = getOrCreateTracker(canonKey);
    if (state.started && !state.settled) {
      canonTracker.activeSync = state;
    }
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

  const notifyReadyWaiters = () => {
    for (const cb of [...state.readyListeners]) {
      cb();
    }
    state.readyListeners.clear();
  };

  const notifyAccessibleWaiters = () => {
    for (const cb of [...state.accessibleListeners]) {
      cb();
    }
    state.accessibleListeners.clear();
  };

  let unregisterDb = () => {};
  let removeAbortListener = () => {};

  const removeFromQueues = () => {
    for (const key of state.folderKeys) {
      const t = folderTrackers.get(key);
      if (!t) continue;
      const idx = t.mutationQueue.findIndex((q) => q.kind === "sync" && q.state === state);
      if (idx !== -1) t.mutationQueue.splice(idx, 1);
    }
  };

  const finalize = (
    outcome: { ok: true; data: OffsiteSyncWorkerResult } | { ok: false; err: Error },
  ) => {
    if (state.settled) return;
    state.settled = true;
    cleanupTimers();
    unregisterDb();
    removeAbortListener();
    removeFromQueues();

    const keysToDrain = [...state.folderKeys];
    for (const key of keysToDrain) {
      const t = folderTrackers.get(key);
      if (t && t.activeSync === state) {
        t.activeSync = null;
      }
    }
    notifyReadyWaiters();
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
          totalFiles: state.input.localFiles.length,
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

    for (const key of keysToDrain) {
      drainMutationQueue(key);
    }
  };

  const abortWith = (err: Error, trackLingering: boolean) => {
    if (state.settled) return;
    if (state.worker) {
      killWorkerProcess(state.worker, "sync", allTrackerEntries(), trackLingering);
    }
    finalize({ ok: false, err });
  };

  state.cancel = (err) => abortWith(err, false);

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

  state.startWorker = () => {
    if (state.settled || state.started) return;
    if (
      isTrackerLingering(tracker) ||
      isProbeStalled(tracker.activeStatus) ||
      hasAnyStalledOtherProbe(tracker) ||
      isActiveSyncStalled(tracker.activeSync)
    ) {
      finalize({ ok: false, err: new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE) });
      return;
    }

    state.started = true;
    state.startedAtMs = Date.now();
    for (const key of state.folderKeys) {
      getOrCreateTracker(key).activeSync = state;
    }

    const timeoutMs = state.input.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS;
    const worker = spawnWorkerProcess("sync");
    state.worker = worker;

    const resetWatchdog = () => {
      if (watchdogTimer) clearTimeout(watchdogTimer);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        watchdogTimer = setTimeout(() => {
          abortWith(new B4WorkError("VALIDATION", OFFSITE_TIMEOUT_MESSAGE), true);
        }, timeoutMs);
        watchdogTimer.unref();
      }
    };

    bootTimer = setTimeout(
      () => {
        abortWith(new B4WorkError("VALIDATION", OFFSITE_TIMEOUT_MESSAGE), true);
      },
      Math.max(timeoutMs, WORKER_BOOT_TIMEOUT_MIN_MS),
    );
    bootTimer.unref();

    const request: OffsiteWorkerRequest = {
      op: "sync",
      rawTarget: state.input.rawTarget,
      dbPath: state.input.dbPath,
      backupsDir: state.input.backupsDir,
      filesDir: state.input.filesDir,
      computerName: state.input.computerName,
      previousComputerName: state.input.previousComputerName,
      homeDir: state.input.homeDir,
      alreadyEstablished: state.input.alreadyEstablished,
      expectedNonEmpty: state.input.expectedNonEmpty,
      localBackups: state.input.localBackups,
      localFiles: state.input.localFiles,
      ...(state.input.encrypt ? { encrypt: true } : {}),
      ...(state.input.encryption ? { encryption: state.input.encryption } : {}),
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
        notifyReadyWaiters();
        resetWatchdog();
        if (worker.connected) {
          worker.send(request);
        }
        return;
      }
      if (msg.type === "progress") {
        state.lastProgressAtMs = Date.now();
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
        state.lastProgressAtMs = Date.now();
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
        state.lastProgressAtMs = Date.now();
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
  };

  if (hasActiveSync || hasActiveApply || tracker.mutationQueue.length > 0) {
    tracker.mutationQueue.push({ kind: "sync", state });
  } else {
    state.startWorker();
  }

  return makeHandle(state, false);
}

/** Runs a one-shot probe in an isolated killable child process. */
async function runSimpleProbeInWorker<T>(
  request: Extract<
    OffsiteWorkerRequest,
    {
      op: "browse" | "validate_setup" | "inspect_unencrypted" | "apply_encryption" | "stage_backup";
    }
  >,
  options: { timeoutMs?: number; dbPath?: string; isApplyEncryption?: boolean } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? OFFSITE_STATUS_TIMEOUT_MS;
  const rawFolder = "rawDir" in request ? request.rawDir : request.dir;
  const folderKey = normalizeOffsiteFolderKey(rawFolder, request.homeDir);
  const tracker = getOrCreateTracker(folderKey);

  if (
    isTrackerLingering(tracker) ||
    isProbeStalled(tracker.activeStatus) ||
    hasAnyStalledOtherProbe(tracker) ||
    isActiveSyncStalled(tracker.activeSync)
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
    lastProgressAtMs: null,
    accessibleConfirmed: false,
    settled: false,
    readyListeners: new Set(),
    accessibleListeners: new Set(),
    promise,
  };
  if (options.isApplyEncryption) {
    tracker.activeApplyEncryption = probe;
  } else {
    tracker.activeOtherProbes.add(probe);
  }

  const notifyProbeReady = () => {
    for (const cb of [...probe.readyListeners]) cb();
    probe.readyListeners.clear();
  };

  const notifyProbeAccessible = () => {
    for (const cb of [...probe.accessibleListeners]) cb();
    probe.accessibleListeners.clear();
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

  let unregisterDb = () => {};
  const finish = (outcome: { ok: true; value: T } | { ok: false; err: Error }) => {
    if (probe.settled) return;
    probe.settled = true;
    cleanupTimers();
    unregisterDb();
    if (options.isApplyEncryption) {
      if (tracker.activeApplyEncryption === probe) {
        tracker.activeApplyEncryption = null;
      }
    } else {
      tracker.activeOtherProbes.delete(probe);
    }
    notifyProbeReady();
    notifyProbeAccessible();
    if (outcome.ok) resolvePromise(outcome.value);
    else rejectPromise(outcome.err);
    if (options.isApplyEncryption) {
      drainMutationQueue(folderKey);
    } else {
      pruneTrackerIfIdle(folderKey);
    }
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
      notifyProbeReady();
      resetWatchdog();
      if (worker.connected) {
        worker.send(wireRequest);
      }
      return;
    }
    if (msg.type === "progress") {
      probe.lastProgressAtMs = Date.now();
      resetWatchdog();
      if (msg.accessible) {
        probe.accessibleConfirmed = true;
      }
      notifyProbeAccessible();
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

export function runOffsiteStageBackupInWorker(input: {
  rawDir: string;
  isBrowseDir?: boolean;
  filename: string;
  computerName?: string | null;
  preferredComputerName?: string | null;
  stageDir: string;
  includeFiles?: boolean;
  targetFilesDir?: string;
  existingLocalFiles?: string[];
  dbPath?: string;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<OffsiteStageBackupWorkerResult> {
  return runSimpleProbeInWorker<OffsiteStageBackupWorkerResult>(
    {
      op: "stage_backup",
      rawDir: input.rawDir,
      isBrowseDir: input.isBrowseDir,
      filename: input.filename,
      computerName: input.computerName,
      preferredComputerName: input.preferredComputerName,
      stageDir: input.stageDir,
      includeFiles: input.includeFiles,
      targetFilesDir: input.targetFilesDir,
      existingLocalFiles: input.existingLocalFiles,
      homeDir: input.homeDir,
    },
    { timeoutMs: input.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS, dbPath: input.dbPath },
  );
}

export function runOffsiteApplyEncryptionInWorker(input: {
  dir: string;
  mode: "encrypt" | "delete";
  encryption: OffsiteWorkerEncryptionMaterial;
  computerName?: string;
  dbPath?: string;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<OffsiteApplyEncryptionWorkerResult> {
  const folderKey = normalizeOffsiteFolderKey(input.dir, input.homeDir);
  const tracker = getOrCreateTracker(folderKey);

  if (
    isTrackerLingering(tracker) ||
    isProbeStalled(tracker.activeStatus) ||
    hasAnyStalledOtherProbe(tracker) ||
    isActiveSyncStalled(tracker.activeSync)
  ) {
    return Promise.reject(new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE));
  }

  const request: Extract<OffsiteWorkerRequest, { op: "apply_encryption" }> = {
    op: "apply_encryption",
    dir: input.dir,
    mode: input.mode,
    encryption: input.encryption,
    ...(input.computerName ? { computerName: input.computerName } : {}),
    homeDir: input.homeDir,
  };
  const probeOptions = {
    timeoutMs: input.timeoutMs ?? OFFSITE_IO_TIMEOUT_MS,
    dbPath: input.dbPath,
    isApplyEncryption: true,
  };

  const hasActiveMutation =
    (tracker.activeSync !== null && !tracker.activeSync.settled) ||
    (tracker.activeApplyEncryption !== null && !tracker.activeApplyEncryption.settled) ||
    tracker.mutationQueue.length > 0;

  if (!hasActiveMutation) {
    return runSimpleProbeInWorker<OffsiteApplyEncryptionWorkerResult>(request, probeOptions);
  }

  // Serialize against active syncs and overlapping apply_encryption runs via the per-folder queue.
  return new Promise<OffsiteApplyEncryptionWorkerResult>((resolveQueued, rejectQueued) => {
    let settled = false;
    let unregisterDb = () => {};
    const entry: QueuedMutation = {
      kind: "apply_encryption",
      dbPath: input.dbPath,
      start: () => {
        if (settled) return;
        unregisterDb();
        runSimpleProbeInWorker<OffsiteApplyEncryptionWorkerResult>(request, probeOptions).then(
          (res) => {
            if (settled) return;
            settled = true;
            resolveQueued(res);
          },
          (err) => {
            if (settled) return;
            settled = true;
            rejectQueued(err);
          },
        );
      },
      cancel: (err) => {
        if (settled) return;
        settled = true;
        unregisterDb();
        const idx = tracker.mutationQueue.indexOf(entry);
        if (idx !== -1) tracker.mutationQueue.splice(idx, 1);
        pruneTrackerIfIdle(folderKey);
        rejectQueued(err);
      },
    };
    unregisterDb = registerDbCancel(input.dbPath, () => {
      entry.cancel(new B4WorkError("VALIDATION", OFFSITE_NOT_ANSWERING_MESSAGE));
    });
    tracker.mutationQueue.push(entry);
  });
}
