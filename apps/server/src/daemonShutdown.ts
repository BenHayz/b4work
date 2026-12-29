export interface DaemonShutdownOptions {
  /** Stops timers/accepting new work and signals background loops to exit. */
  stopBackground: () => void;
  /** Closes the HTTP server (resolves once existing connections have closed). */
  closeServer: () => Promise<void>;
  /** Returns in-flight drain promises for background jobs that may still be touching SQLite. */
  getDrainPromises: () => Array<Promise<unknown>>;
  /** Called once after drain completes or `drainTimeoutMs` elapses (closes SQLite, removes PID, exits). */
  finishShutdown: () => void;
  /** Called immediately on a second signal while already shutting down. */
  forceShutdownNow: () => void;
  /** Bounded wait before forcing `finishShutdown` (default 3000 ms). */
  drainTimeoutMs?: number;
}

/**
 * Coordinates graceful daemon shutdown so the HTTP server and background loops drain before
 * SQLite is closed, bounded by a hard timeout so a hung worker can never stall exit indefinitely.
 */
export function createDaemonShutdownController(options: DaemonShutdownOptions): () => void {
  const drainTimeoutMs = options.drainTimeoutMs ?? 3_000;
  let shuttingDown = false;
  let finished = false;

  const finishOnce = () => {
    if (finished) return;
    finished = true;
    options.finishShutdown();
  };

  return function shutdown(): void {
    if (shuttingDown) {
      options.forceShutdownNow();
      return;
    }
    shuttingDown = true;

    options.stopBackground();

    const forceTimer = setTimeout(() => {
      finishOnce();
    }, drainTimeoutMs);
    forceTimer.unref();

    const serverClosed = options.closeServer().catch(() => {});
    const drains = options.getDrainPromises().map((p) => p.catch(() => {}));

    void Promise.allSettled([serverClosed, ...drains]).then(() => {
      clearTimeout(forceTimer);
      finishOnce();
    });
  };
}
