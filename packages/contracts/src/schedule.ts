import type { WaitingOn } from "./index.ts";

export interface ScheduleWaitingState {
  scheduledFor: string | null;
  waitingOn: WaitingOn | null;
}

export interface ScheduleWaitingPatch {
  scheduledFor?: string | null;
  waitingOn?: WaitingOn | null;
}

/**
 * Keeps an item's planned day (`scheduledFor`) and "A later date" (`waitingOn === "date"`)
 * mutually exclusive:
 * - Giving an item a planned day ends `"date"` (`waitingOn` becomes `null`).
 * - Putting an item in Later (`waitingOn: "date"`) clears `scheduledFor`.
 * - When a single change sets both a day and `"date"`, the day counts (`waitingOn` becomes `null`).
 * - Waiting on a person, an agent, or yourself (`"me" | "agent" | "other"`) keeps its planned day.
 */
export function reconcileScheduleAndWaiting(
  current: ScheduleWaitingState,
  patch: ScheduleWaitingPatch,
): ScheduleWaitingState {
  const hasScheduledFor = patch.scheduledFor !== undefined;
  const hasWaitingOn = patch.waitingOn !== undefined;
  let scheduledFor: string | null =
    patch.scheduledFor !== undefined ? patch.scheduledFor : current.scheduledFor;
  let waitingOn: WaitingOn | null =
    patch.waitingOn !== undefined ? patch.waitingOn : current.waitingOn;

  if (scheduledFor !== null && waitingOn === "date") {
    if (hasWaitingOn && !hasScheduledFor) {
      scheduledFor = null;
    } else {
      waitingOn = null;
    }
  }

  return { scheduledFor, waitingOn };
}
