export type CrashRecoveryAction =
  | { action: "ignore" }
  | { action: "reload"; attempt: number; delayMs: number }
  | { action: "prompt"; attempt: number };

const DEFAULT_MAX_CRASHES = 3;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_DELAYS_MS = [500, 1_500, 3_000] as const;

/**
 * Tracks rapid renderer process crashes within a sliding window so windows recover automatically
 * with calm backoff instead of staying dead or infinite crash-reloading.
 */
export function createCrashTracker(options?: {
  maxCrashes?: number;
  windowMs?: number;
  delaysMs?: readonly number[];
  now?: () => number;
}) {
  const maxCrashes = options?.maxCrashes ?? DEFAULT_MAX_CRASHES;
  const windowMs = options?.windowMs ?? DEFAULT_WINDOW_MS;
  const delaysMs = options?.delaysMs ?? DEFAULT_DELAYS_MS;
  const now = options?.now ?? (() => Date.now());
  let recentCrashes: number[] = [];

  return {
    record(reason: string): CrashRecoveryAction {
      if (reason === "clean-exit") return { action: "ignore" };
      const timestamp = now();
      recentCrashes = recentCrashes.filter((t) => timestamp - t <= windowMs);
      recentCrashes.push(timestamp);
      const attempt = recentCrashes.length;
      if (attempt <= maxCrashes) {
        const delayMs = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 3_000;
        return { action: "reload", attempt, delayMs };
      }
      return { action: "prompt", attempt };
    },
    reset(): void {
      recentCrashes = [];
    },
  };
}
