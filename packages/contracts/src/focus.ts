import type { FocusSession } from "./index.ts";

/** The longest that one focus session can be, in minutes. */
export const MAX_FOCUS_MINUTES = 240;

type FocusTiming = Pick<FocusSession, "startedAt" | "plannedMinutes">;

/**
 * The starting point (in minutes since `startedAt`) from which extending a running focus session
 * counts:
 * - While time remains (`elapsed < plannedMinutes`), extra minutes add to `plannedMinutes`.
 * - Once the time is up (`elapsed >= plannedMinutes`), extra minutes count from now
 *   (`Math.round(elapsedMs / 60_000)`), matching how `completeFocusSession` rounds elapsed time.
 */
export function focusExtendBaseMinutes(session: FocusTiming, nowMs: number): number {
  const startedMs = Date.parse(session.startedAt);
  const elapsedMs = Number.isNaN(startedMs) ? 0 : Math.max(0, nowMs - startedMs);
  const elapsedMinutes = Math.round(elapsedMs / 60_000);
  return Math.max(session.plannedMinutes, elapsedMinutes);
}

/** Whether a running focus session still has room below the 240-minute maximum to be extended. */
export function canExtendFocusSession(session: FocusTiming, nowMs: number): boolean {
  return focusExtendBaseMinutes(session, nowMs) < MAX_FOCUS_MINUTES;
}

/**
 * Computes the updated `plannedMinutes` and how many minutes were actually added (counting from
 * now when the timer's time is already up, and clamped cleanly at `MAX_FOCUS_MINUTES`).
 */
export function planFocusExtension(
  session: FocusTiming,
  addMinutes: number,
  nowMs: number,
): { baseMinutes: number; nextPlannedMinutes: number; addedMinutes: number } {
  const baseMinutes = focusExtendBaseMinutes(session, nowMs);
  const nextPlannedMinutes = Math.min(MAX_FOCUS_MINUTES, baseMinutes + addMinutes);
  const addedMinutes = Math.max(0, nextPlannedMinutes - baseMinutes);
  return { baseMinutes, nextPlannedMinutes, addedMinutes };
}
