import { type B4WorkCore, isRoutineDue } from "@b4work/core";
import { getDefaultTimezoneSync, type TimezoneSync } from "./timezone.ts";

export interface RoutineSchedulerHandle {
  stop: () => void;
  tickNow: () => Promise<void>;
}

/**
 * Lightweight local daemon scheduler for calm built-in routines
 * (daily hot SQLite backups, weekly review pages, optional GitHub sync).
 * Uses an unref'd interval + AbortSignal so daemon shutdown is always instant.
 */
export function startRoutineScheduler(
  core: B4WorkCore,
  options: {
    intervalMs?: number;
    shutdownSignal?: AbortSignal;
    timezoneSync?: TimezoneSync;
    /** When true, only fires the morning reminder when at least one SSE client is listening. */
    onlyEmitMorningReminderWhenListening?: boolean;
  } = {},
): RoutineSchedulerHandle {
  const intervalMs = options.intervalMs ?? 5 * 60 * 1000;
  const timezoneSync = options.timezoneSync ?? getDefaultTimezoneSync();
  let running = false;
  let stopped = false;

  const tickNow = async (): Promise<void> => {
    if (running || stopped || options.shutdownSignal?.aborted) return;
    running = true;
    try {
      timezoneSync.syncNow();
      try {
        const returned = core.returnSilentAgentItems();
        if (returned.length > 0) {
          console.log(
            `[b4work-routine] returned ${returned.length} silent agent item(s) to Needs me`,
          );
        }
      } catch (err) {
        console.warn("[b4work-routine] silent agent check failed:", err);
      }
      try {
        const settled = core.checkFocusSession();
        if (settled) {
          console.log(
            `[b4work-routine] ended paused focus session "${settled.label}" (${settled.status})`,
          );
        }
      } catch (err) {
        console.warn("[b4work-routine] focus timer check failed:", err);
      }
      const now = new Date();
      if (!options.onlyEmitMorningReminderWhenListening || core.hasAlertListeners()) {
        try {
          core.checkMorningReminder(now);
          core.checkTimedItemReminders(now);
        } catch (err) {
          console.warn("[b4work-routine] reminder check failed:", err);
        }
      }
      const routines = core.listRoutines();
      for (const routine of routines) {
        if (stopped || options.shutdownSignal?.aborted) break;
        if (!isRoutineDue(routine, now)) continue;
        try {
          const { run } = await core.runRoutine(routine.id, {
            manual: false,
            signal: options.shutdownSignal,
          });
          console.log(`[b4work-routine] ${routine.name}: ${run.status} — ${run.summary}`);
        } catch (err) {
          console.warn(`[b4work-routine] ${routine.name} failed:`, err);
        }
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tickNow();
  }, intervalMs);
  timer.unref();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  options.shutdownSignal?.addEventListener("abort", stop, { once: true });

  return { stop, tickNow };
}
