import type { DaySlot, WaitingOn } from "./index.ts";
import { isDateKey } from "./requests.ts";

export interface ScheduleWaitingState {
  scheduledFor: string | null;
  waitingOn: WaitingOn | null;
}

export interface ScheduleWaitingPatch {
  scheduledFor?: string | null;
  waitingOn?: WaitingOn | null;
}

const CLOCK_TIME_INPUT_RE = /^(\d{1,2}):(\d{2})$/;
const SCHEDULED_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[Tt](\d{1,2}):(\d{2})$/;

/**
 * Normalizes a 24-hour clock time (`"9:00"`, `"09:05"`, `"14:30"`) into canonical `"HH:MM"`,
 * or returns `null` when malformed or out of range (`00:00`–`23:59`).
 */
export function normalizeStartTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = CLOCK_TIME_INPUT_RE.exec(trimmed);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export interface ParsedScheduledFor {
  dateKey: string;
  startTime: string | null;
}

/**
 * Parses a `scheduledFor` input accepting either a local calendar day (`"2026-12-28"`)
 * or a local date and 24-hour clock time (`"2026-12-28T14:30"`).
 */
export function parseScheduledForInput(raw: unknown): ParsedScheduledFor | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (isDateKey(trimmed)) {
    return { dateKey: trimmed, startTime: null };
  }
  const dtMatch = SCHEDULED_DATETIME_RE.exec(trimmed);
  if (!dtMatch) return null;
  const dateKey = dtMatch[1] as string;
  if (!isDateKey(dateKey)) return null;
  const startTime = normalizeStartTime(`${dtMatch[2]}:${dtMatch[3]}`);
  if (!startTime) return null;
  return { dateKey, startTime };
}

/** Reads an item's normalized `"HH:MM"` clock time from `item.meta.startTime`, or `null`. */
export function readItemStartTime(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta) return null;
  return normalizeStartTime(meta.startTime);
}

/** Maps a canonical `"HH:MM"` clock time to its matching time-of-day slot. */
export function daySlotForStartTime(startTime: string): DaySlot {
  const hour = Number.parseInt(startTime.slice(0, 2), 10);
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

/** Minutes since local midnight for a valid `"HH:MM"` clock time. */
export function startTimeToMinutes(startTime: string): number {
  const [hour = 0, minute = 0] = startTime.split(":").map(Number);
  return hour * 60 + minute;
}

/** Formats `scheduledFor` with its optional clock time (`"2026-12-28T14:30"` or `"2026-12-28"`). */
export function formatScheduledWithTime(
  scheduledFor: string | null,
  startTime: string | null,
): string | null {
  if (!scheduledFor) return null;
  return startTime ? `${scheduledFor}T${startTime}` : scheduledFor;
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
