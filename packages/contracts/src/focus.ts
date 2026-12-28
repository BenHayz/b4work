import type { FocusSession } from "./index.ts";

/** The longest that one focus session can be, in minutes. */
export const MAX_FOCUS_MINUTES = 240;

/** Hours a paused focus timer may sit before B4Work ends it with the time from before the pause. */
export const PAUSED_AUTO_END_HOURS = 4;
export const PAUSED_AUTO_END_MS = PAUSED_AUTO_END_HOURS * 60 * 60 * 1000;

/** Active focus minutes on an open-ended timer before B4Work asks whether you are still there. */
export const OPEN_ENDED_CHECKIN_MINUTES = 180;
export const OPEN_ENDED_CHECKIN_MS = OPEN_ENDED_CHECKIN_MINUTES * 60_000;

export type FocusTiming = Pick<FocusSession, "startedAt" | "plannedMinutes"> &
  Partial<Pick<FocusSession, "status" | "pausedAt" | "pausedMs" | "checkedInAt">>;

export interface FocusComputedState {
  isOpenEnded: boolean;
  isPaused: boolean;
  elapsedMs: number;
  elapsedSec: number;
  elapsedMinutes: number;
  priorPausedMs: number;
  currentPauseMs: number;
  currentPauseSec: number;
  totalPausedMs: number;
  plannedSec: number | null;
  remainingMs: number | null;
  remainingSec: number | null;
  isDone: boolean;
  isOvertime: boolean;
  overtimeSuggestedMinutes: number | null;
  needsCheckIn: boolean;
  isOverMax: boolean;
  msUntilCheckIn: number | null;
  defaultSaveMinutes: number;
  canExtend: boolean;
}

/** Whether a focus session is still active (running or paused). */
export function isFocusSessionActive(session: Pick<FocusSession, "status">): boolean {
  return session.status === "running" || session.status === "paused";
}

/** Whether a focus session is currently paused. */
export function isFocusSessionPaused(session: Pick<FocusTiming, "status" | "pausedAt">): boolean {
  return session.status === "paused" || Boolean(session.pausedAt);
}

/** Whether a focus session was started without a fixed end length ("Until I stop"). */
export function isFocusSessionOpenEnded(session: Pick<FocusTiming, "plannedMinutes">): boolean {
  return session.plannedMinutes === null;
}

/**
 * Active focused milliseconds excluding all breaks (both completed breaks in `pausedMs` and any
 * ongoing pause starting at `pausedAt`). Handles multiple pauses and pauses spanning midnight.
 */
export function focusActiveElapsedMs(session: FocusTiming, nowMs: number): number {
  const startedMs = Date.parse(session.startedAt);
  if (Number.isNaN(startedMs)) return 0;
  const priorPausedMs = Math.max(0, session.pausedMs ?? 0);
  if (isFocusSessionPaused(session)) {
    const pausedAtMs = session.pausedAt ? Date.parse(session.pausedAt) : Number.NaN;
    const effectiveEndMs = Number.isNaN(pausedAtMs) ? nowMs : pausedAtMs;
    return Math.max(0, effectiveEndMs - startedMs - priorPausedMs);
  }
  return Math.max(0, nowMs - startedMs - priorPausedMs);
}

/** Duration of the current open pause in milliseconds, or 0 when not paused. */
export function focusCurrentPauseMs(session: FocusTiming, nowMs: number): number {
  if (!isFocusSessionPaused(session) || !session.pausedAt) return 0;
  const pausedAtMs = Date.parse(session.pausedAt);
  if (Number.isNaN(pausedAtMs)) return 0;
  return Math.max(0, nowMs - pausedAtMs);
}

/** Total paused milliseconds (prior completed breaks plus any ongoing pause). */
export function focusTotalPausedMs(session: FocusTiming, nowMs: number): number {
  return Math.max(0, session.pausedMs ?? 0) + focusCurrentPauseMs(session, nowMs);
}

/** Rounded whole minutes of break time, returning 0 for sub-30-second accidental pauses. */
export function focusPausedMinutes(pausedMs: number): number {
  return pausedMs < 30_000 ? 0 : Math.round(pausedMs / 60_000);
}

/** Whether a paused focus session has waited long enough to end automatically. */
export function isPausedFocusExpired(session: FocusTiming, nowMs: number): boolean {
  return isFocusSessionPaused(session) && focusCurrentPauseMs(session, nowMs) >= PAUSED_AUTO_END_MS;
}

/**
 * The starting point (in active focused minutes) from which extending a timed focus session counts:
 * - While time remains (`elapsed < plannedMinutes`), extra minutes add to `plannedMinutes`.
 * - Once the time is up (`elapsed >= plannedMinutes`), extra minutes count from now
 *   (`Math.round(activeElapsedMs / 60_000)`), matching how `completeFocusSession` rounds elapsed time.
 * - Open-ended sessions (`plannedMinutes === null`) have no end time to extend.
 */
export function focusExtendBaseMinutes(session: FocusTiming, nowMs: number): number {
  if (session.plannedMinutes === null) return MAX_FOCUS_MINUTES;
  const elapsedMs = focusActiveElapsedMs(session, nowMs);
  const elapsedMinutes = Math.round(elapsedMs / 60_000);
  return Math.max(session.plannedMinutes, elapsedMinutes);
}

/** Whether a timed focus session still has room below the 240-minute maximum to be extended. */
export function canExtendFocusSession(session: FocusTiming, nowMs: number): boolean {
  if (session.plannedMinutes === null) return false;
  return focusExtendBaseMinutes(session, nowMs) < MAX_FOCUS_MINUTES;
}

/**
 * Computes the updated `plannedMinutes` and how many minutes were actually added (counting from
 * now when the timer's time is already up, pause-aware, and clamped cleanly at `MAX_FOCUS_MINUTES`).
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

/**
 * Computes the full display, notification, check-in, overtime, and safe-default-save state of a
 * focus session at `nowMs`. Shared across core, CLI, and web UI so every surface agrees.
 */
export function computeFocusState(session: FocusTiming, nowMs: number): FocusComputedState {
  const isOpenEnded = isFocusSessionOpenEnded(session);
  const isPaused = isFocusSessionPaused(session);
  const elapsedMs = focusActiveElapsedMs(session, nowMs);
  const elapsedSec = Math.floor(elapsedMs / 1000);
  const elapsedMinutes = Math.round(elapsedMs / 60_000);
  const priorPausedMs = Math.max(0, session.pausedMs ?? 0);
  const currentPauseMs = focusCurrentPauseMs(session, nowMs);
  const currentPauseSec = Math.floor(currentPauseMs / 1000);
  const totalPausedMs = priorPausedMs + currentPauseMs;

  const plannedSec = session.plannedMinutes !== null ? session.plannedMinutes * 60 : null;
  const remainingMs = plannedSec !== null ? Math.max(0, plannedSec * 1000 - elapsedMs) : null;
  const remainingSec = plannedSec !== null ? Math.max(0, plannedSec - elapsedSec) : null;
  const isDone = plannedSec !== null && remainingSec === 0;
  const isOvertime = session.plannedMinutes !== null && elapsedMinutes > session.plannedMinutes;
  const overtimeSuggestedMinutes =
    isOvertime && elapsedMinutes <= MAX_FOCUS_MINUTES ? elapsedMinutes : null;

  const hasCheckedIn = Boolean(session.checkedInAt);
  const needsCheckIn =
    isOpenEnded && !isPaused && elapsedMs >= OPEN_ENDED_CHECKIN_MS && !hasCheckedIn;
  const isOverMax = isOpenEnded && elapsedMinutes >= MAX_FOCUS_MINUTES;
  const msUntilCheckIn =
    isOpenEnded && !isPaused && !hasCheckedIn
      ? Math.max(0, OPEN_ENDED_CHECKIN_MS - elapsedMs)
      : null;

  let defaultSaveMinutes: number;
  if (session.plannedMinutes !== null) {
    defaultSaveMinutes = Math.min(session.plannedMinutes, Math.max(1, elapsedMinutes));
  } else {
    const cap = hasCheckedIn ? MAX_FOCUS_MINUTES : OPEN_ENDED_CHECKIN_MINUTES;
    defaultSaveMinutes = Math.min(cap, Math.max(1, elapsedMinutes));
  }

  return {
    isOpenEnded,
    isPaused,
    elapsedMs,
    elapsedSec,
    elapsedMinutes,
    priorPausedMs,
    currentPauseMs,
    currentPauseSec,
    totalPausedMs,
    plannedSec,
    remainingMs,
    remainingSec,
    isDone,
    isOvertime,
    overtimeSuggestedMinutes,
    needsCheckIn,
    isOverMax,
    msUntilCheckIn,
    defaultSaveMinutes,
    canExtend: canExtendFocusSession(session, nowMs),
  };
}
