import { mondayOf } from "./date.ts";
import type { Habit, HabitTargetHistoryEntry, HabitWithProgress } from "./index.ts";

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDateKey(val: string): boolean {
  if (!DATE_KEY_RE.test(val)) return false;
  const [y, m, d] = val.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function coalesceTargetHistory(
  entries: readonly HabitTargetHistoryEntry[],
): HabitTargetHistoryEntry[] {
  const result: HabitTargetHistoryEntry[] = [];
  for (const entry of entries) {
    const prev = result.at(-1);
    if (prev && prev.targetPerWeek === entry.targetPerWeek) continue;
    result.push(entry);
  }
  return result.length <= 1 ? [] : result;
}

/**
 * Normalizes a habit's weekly goal history into a minimal sorted list:
 * either empty (meaning `currentTargetPerWeek` applies to every week), or a baseline entry with
 * `fromWeek: null` followed by strictly increasing Monday date keys where each step changes the goal
 * and the last entry matches `currentTargetPerWeek`.
 */
export function normalizeHabitTargetHistory(
  raw: readonly HabitTargetHistoryEntry[] | null | undefined,
  currentTargetPerWeek: number,
): HabitTargetHistoryEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const byWeek = new Map<string | null, number>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const goal = Math.round(entry.targetPerWeek);
    if (!Number.isFinite(goal) || goal < 1 || goal > 7) continue;
    if (entry.fromWeek === null) {
      byWeek.set(null, goal);
    } else if (typeof entry.fromWeek === "string" && isValidCalendarDateKey(entry.fromWeek)) {
      byWeek.set(mondayOf(entry.fromWeek), goal);
    }
  }
  if (byWeek.size === 0) return [];
  const sorted: HabitTargetHistoryEntry[] = [...byWeek.entries()]
    .sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === null) return -1;
      if (b === null) return 1;
      return a.localeCompare(b);
    })
    .map(([fromWeek, targetPerWeek]) => ({ fromWeek, targetPerWeek }));

  if (sorted[0] && sorted[0].fromWeek !== null) {
    sorted[0] = { fromWeek: null, targetPerWeek: sorted[0].targetPerWeek };
  }

  let coalesced = coalesceTargetHistory(sorted);
  if (coalesced.length === 0) return [];
  const last = coalesced.at(-1);
  if (last && last.targetPerWeek !== currentTargetPerWeek) {
    coalesced = coalesceTargetHistory([
      ...coalesced.slice(0, -1),
      { fromWeek: last.fromWeek, targetPerWeek: currentTargetPerWeek },
    ]);
  }
  return coalesced;
}

/**
 * Records a change to a habit's weekly goal starting from the Monday of `effectiveDateKey`,
 * preserving previous goals for all earlier weeks while replacing/coalescing changes made within
 * the same week.
 */
export function recordHabitTargetChange(
  currentTargetPerWeek: number,
  currentHistory: readonly HabitTargetHistoryEntry[],
  nextTargetPerWeek: number,
  effectiveDateKey: string,
  hasPriorWeeks = true,
): HabitTargetHistoryEntry[] {
  const existing = normalizeHabitTargetHistory(currentHistory, currentTargetPerWeek);
  if (nextTargetPerWeek === currentTargetPerWeek) return existing;
  if (existing.length === 0 && !hasPriorWeeks) return [];

  const effectiveWeek = mondayOf(effectiveDateKey);
  const base: HabitTargetHistoryEntry[] =
    existing.length > 0
      ? existing.filter((entry) => entry.fromWeek === null || entry.fromWeek < effectiveWeek)
      : [{ fromWeek: null, targetPerWeek: currentTargetPerWeek }];

  if (base.length === 0) {
    base.push({ fromWeek: null, targetPerWeek: currentTargetPerWeek });
  }
  base.push({ fromWeek: effectiveWeek, targetPerWeek: nextTargetPerWeek });
  return normalizeHabitTargetHistory(base, nextTargetPerWeek);
}

/** The weekly goal that was in effect during the week containing `dateOrMonday`. */
export function habitTargetForWeek(
  habit: Pick<Habit, "targetPerWeek"> & { targetHistory?: readonly HabitTargetHistoryEntry[] },
  dateOrMonday: string,
): number {
  const history = habit.targetHistory;
  if (!history || history.length === 0) return habit.targetPerWeek;
  const week = mondayOf(dateOrMonday);
  let target = habit.targetPerWeek;
  for (const entry of history) {
    if (entry.fromWeek === null || entry.fromWeek <= week) {
      target = entry.targetPerWeek;
    } else {
      break;
    }
  }
  return target;
}

/** "Every day", "5 days a week" or "1 day a week". */
export function describeHowOften(daysPerWeek: number): string {
  if (daysPerWeek >= 7) return "Every day";
  return daysPerWeek === 1 ? "1 day a week" : `${daysPerWeek} days a week`;
}

/** Such as "3 of 5 days this week", "1 day to spare" and "4 weeks in a row". */
export function describeHabitWeek(
  entry: Pick<HabitWithProgress, "habit" | "completedThisWeek" | "daysToSpare" | "weeksInARow">,
): string[] {
  const { completedThisWeek, daysToSpare, weeksInARow } = entry;
  const goal = entry.habit.targetPerWeek;
  const words = [
    completedThisWeek > goal
      ? `${completedThisWeek} days this week`
      : `${completedThisWeek} of ${goal} ${goal === 1 ? "day" : "days"} this week`,
  ];
  if (daysToSpare)
    words.push(daysToSpare === 1 ? "1 day to spare" : `${daysToSpare} days to spare`);
  if (weeksInARow > 1) words.push(`${weeksInARow} weeks in a row`);
  return words;
}
