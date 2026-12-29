import { type B4WorkCore, isRoutineDue } from "@b4work/core";
import { getDefaultTimezoneSync, type TimezoneSync } from "./timezone.ts";

export interface RoutineSchedulerHandle {
  stop: () => void;
  tickNow: () => Promise<void>;
  /** Stops the scheduler and resolves once any in-flight tick has finished. */
  drain: () => Promise<void>;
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
  let inFlightTick: Promise<void> | null = null;

  const tickNow = async (): Promise<void> => {
    if (running || stopped || options.shutdownSignal?.aborted) return;
    running = true;
    const run = (async () => {
      try {
        try {
          timezoneSync.syncNow();
        } catch (err) {
          console.warn("[b4work-routine] timezone sync failed:", err);
        }
        if (stopped || options.shutdownSignal?.aborted) return;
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
        if (stopped || options.shutdownSignal?.aborted) return;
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
        if (stopped || options.shutdownSignal?.aborted) return;
        const now = new Date();
        if (!options.onlyEmitMorningReminderWhenListening || core.hasAlertListeners()) {
          try {
            if (core.hasAlertListeners()) {
              await core.deliverMorningReminder(now);
              await core.deliverTimedItemReminders(now);
            } else {
              core.checkMorningReminder(now);
              core.checkTimedItemReminders(now);
            }
          } catch (err) {
            console.warn("[b4work-routine] reminder check failed:", err);
          }
        }
        if (stopped || options.shutdownSignal?.aborted) return;
        let routines: ReturnType<B4WorkCore["listRoutines"]>;
        try {
          routines = core.listRoutines();
        } catch (err) {
          console.warn("[b4work-routine] routine listing failed:", err);
          return;
        }
        for (const routine of routines) {
          if (stopped || options.shutdownSignal?.aborted) break;
          if (!isRoutineDue(routine, now)) continue;
          try {
            const { run: routineRun } = await core.runRoutine(routine.id, {
              manual: false,
              signal: options.shutdownSignal,
            });
            console.log(
              `[b4work-routine] ${routine.name}: ${routineRun.status} — ${routineRun.summary}`,
            );
          } catch (err) {
            console.warn(`[b4work-routine] ${routine.name} failed:`, err);
          }
        }
      } catch (err) {
        console.warn("[b4work-routine] tick failed:", err);
      }
    })();
    inFlightTick = run;
    try {
      await run;
    } finally {
      running = false;
      if (inFlightTick === run) inFlightTick = null;
    }
  };

  const timer = setInterval(() => {
    void tickNow().catch((err) => {
      console.warn("[b4work-routine] tick failed:", err);
    });
  }, intervalMs);
  timer.unref();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  const drain = async (): Promise<void> => {
    stop();
    if (inFlightTick) {
      await inFlightTick.catch(() => {});
    }
  };

  options.shutdownSignal?.addEventListener("abort", stop, { once: true });

  return { stop, tickNow, drain };
}
