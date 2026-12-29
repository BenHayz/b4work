import {
  diffDateKeys,
  formatHumanDateKey,
  isValidCalendarDateKey,
  mondayOf,
  shiftDateKey,
} from "./date.ts";
import type { Habit, HabitBreak, HabitTargetHistoryEntry, HabitWithProgress } from "./index.ts";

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

/**
 * Normalizes a habit's break intervals into a sorted, non-overlapping, coalesced list.
 * Each interval is inclusive at both ends (`to === null` means open-ended until manually ended).
 */
export function normalizeHabitBreaks(raw: readonly HabitBreak[] | null | undefined): HabitBreak[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const valid: HabitBreak[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.from !== "string" || !isValidCalendarDateKey(entry.from)) continue;
    let to: string | null = null;
    if (entry.to !== null && entry.to !== undefined) {
      if (typeof entry.to !== "string" || !isValidCalendarDateKey(entry.to)) continue;
      if (entry.to < entry.from) continue;
      to = entry.to;
    }
    valid.push({ from: entry.from, to });
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => {
    if (a.from !== b.from) return a.from.localeCompare(b.from);
    if (a.to === b.to) return 0;
    if (a.to === null) return 1;
    if (b.to === null) return -1;
    return a.to.localeCompare(b.to);
  });

  const merged: HabitBreak[] = [];
  for (const cur of valid) {
    const prev = merged.at(-1);
    if (!prev) {
      merged.push({ ...cur });
      continue;
    }
    if (prev.to === null) {
      // Open-ended break already covers everything from `prev.from` onward
      continue;
    }
    if (cur.from <= shiftDateKey(prev.to, 1)) {
      if (cur.to === null || cur.to > prev.to) {
        prev.to = cur.to;
      }
      continue;
    }
    merged.push({ ...cur });
  }
  return merged;
}

/** Combines explicit breaks with the implicit open break while a habit is currently archived. */
export function effectiveHabitBreaks(
  habit: Pick<Habit, "archivedAt"> & { breaks?: readonly HabitBreak[] },
  archiveDateKey?: string | null,
): HabitBreak[] {
  const base = habit.breaks ?? [];
  if (!habit.archivedAt || !archiveDateKey) return normalizeHabitBreaks(base);
  return normalizeHabitBreaks([...base, { from: archiveDateKey, to: null }]);
}

/** Returns the break interval covering `dateKey`, or null if active on that day. */
export function findActiveBreak(
  breaks: readonly HabitBreak[] | null | undefined,
  dateKey: string,
): HabitBreak | null {
  if (!breaks || breaks.length === 0) return null;
  for (const entry of breaks) {
    if (entry.from <= dateKey && (entry.to === null || dateKey <= entry.to)) {
      return entry;
    }
  }
  return null;
}

/** Whether `dateKey` falls within any break interval. */
export function isDateOnBreak(
  breaks: readonly HabitBreak[] | null | undefined,
  dateKey: string,
): boolean {
  return findActiveBreak(breaks, dateKey) !== null;
}

/**
 * Starts or updates a break interval `[from, to]` (inclusive; `to = null` for open-ended) and
 * normalizes. When an existing break already covers `from`, its earlier start date is preserved
 * while its end date from `from` onward is updated to `to` (supporting shortening, bounding an
 * open-ended break, extending, or reopening). Any future break overlapping `[from, to]` is also
 * folded into the updated interval so the break ends cleanly on `to`.
 */
export function startHabitBreak(
  breaks: readonly HabitBreak[] | null | undefined,
  from: string,
  to: string | null,
): HabitBreak[] {
  const normalized = normalizeHabitBreaks(breaks);
  if (to !== null && to < from) return normalized;

  let effectiveFrom = from;
  const kept: HabitBreak[] = [];
  for (const entry of normalized) {
    if (entry.to !== null && entry.to < from) {
      kept.push(entry);
      continue;
    }
    if (entry.from <= from) {
      // Covers `from`: keep its original start date and replace its end from `from` onward with `to`.
      effectiveFrom = entry.from;
      continue;
    }
    // Starts strictly after `from`: drop if subsumed by open-ended or overlapping `[from, to]`.
    if (to === null || entry.from <= to) {
      continue;
    }
    kept.push(entry);
  }
  return normalizeHabitBreaks([...kept, { from: effectiveFrom, to }]);
}

/**
 * Ends any break active on `today` (as well as any future break starting after `today`):
 * - Breaks that started before `today` close on `yesterday` so past break days stay protected.
 * - Breaks starting on or after `today` are removed.
 */
export function endHabitBreak(
  breaks: readonly HabitBreak[] | null | undefined,
  today: string,
): HabitBreak[] {
  const normalized = normalizeHabitBreaks(breaks);
  const yesterday = shiftDateKey(today, -1);
  const out: HabitBreak[] = [];
  for (const entry of normalized) {
    if (entry.from >= today) {
      continue;
    }
    if (entry.to === null || entry.to >= today) {
      out.push({ from: entry.from, to: yesterday });
    } else {
      out.push(entry);
    }
  }
  return normalizeHabitBreaks(out);
}

/** Counts non-break days in the Monday–Sunday week starting at `weekMonday` on or after `beganDateKey`. */
export function habitActiveDaysInWeek(
  weekMonday: string,
  beganDateKey: string,
  breaks: readonly HabitBreak[] | null | undefined,
): number {
  let active = 0;
  for (let offset = 0; offset < 7; offset += 1) {
    const day = shiftDateKey(weekMonday, offset);
    if (day < beganDateKey) continue;
    if (isDateOnBreak(breaks, day)) continue;
    active += 1;
  }
  return active;
}

/**
 * Computes the fair goal for a week given its full-week `baseGoal` (1–7) and how many `activeDays`
 * (0–7) the habit was active (after its start day and outside breaks):
 * - Full-break weeks (`activeDays === 0`) have `goal: 0` and are neutral (neither add to nor break a streak).
 * - Partial weeks ask for their rounded share of the week (`Math.round(baseGoal * activeDays / 7)`),
 *   matching Metrics. When that share rounds below 1, doing 1+ day still counts while 0 stays neutral.
 */
export function habitEffectiveWeekGoal(
  baseGoal: number,
  activeDays: number,
): { goal: number; isNeutral: boolean } {
  if (activeDays <= 0) return { goal: 0, isNeutral: true };
  if (activeDays >= 7) return { goal: baseGoal, isNeutral: false };
  const raw = Math.round((baseGoal * activeDays) / 7);
  if (raw <= 0) return { goal: 1, isNeutral: true };
  return { goal: Math.min(activeDays, raw), isNeutral: false };
}

/** Counts remaining non-break days in the current week starting from `today` (or tomorrow if already done today). */
export function countAvailableDaysLeftInWeek(
  today: string,
  completedToday: boolean,
  breaks: readonly HabitBreak[] | null | undefined,
): number {
  const lastDay = shiftDateKey(mondayOf(today), 6);
  const startOffset = completedToday ? 1 : 0;
  const totalSpan = diffDateKeys(today, lastDay);
  let count = 0;
  for (let offset = startOffset; offset <= totalSpan; offset += 1) {
    const day = shiftDateKey(today, offset);
    if (!isDateOnBreak(breaks, day)) count += 1;
  }
  return count;
}

/** Rounds a numeric habit value cleanly to avoid floating-point artifacts (up to 2 decimal places). */
export function roundHabitValue(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/** Formats a numeric habit amount cleanly without trailing decimal zeros. */
export function formatHabitNumber(value: number): string {
  const rounded = roundHabitValue(value);
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

/** Formats an amount with its optional unit, such as "30 push-ups" or "30". */
export function formatHabitAmount(value: number, unit?: string | null): string {
  const num = formatHabitNumber(value);
  const trimmed = unit?.trim() ?? "";
  return trimmed ? `${num} ${trimmed}` : num;
}

/** Formats a daily progress phrase such as "10 of 30 push-ups" or "10 of 30". */
export function formatHabitDailyProgress(
  value: number,
  dailyTarget: number,
  unit?: string | null,
): string {
  const trimmed = unit?.trim() ?? "";
  const base = `${formatHabitNumber(value)} of ${formatHabitNumber(dailyTarget)}`;
  return trimmed ? `${base} ${trimmed}` : base;
}

/** Formats weekly comparison amounts such as "97 push-ups this week, 80 the week before". */
export function describeHabitAmounts(
  totalThisWeek: number | undefined,
  totalLastWeek: number | undefined,
  unit?: string | null,
): string | null {
  const thisWeek = roundHabitValue(totalThisWeek ?? 0);
  const lastWeek = roundHabitValue(totalLastWeek ?? 0);
  if (thisWeek <= 0 && lastWeek <= 0) return null;
  const thisPart = `${formatHabitAmount(thisWeek, unit)} this week`;
  if (lastWeek > 0) {
    return `${thisPart}, ${formatHabitNumber(lastWeek)} the week before`;
  }
  return thisPart;
}

/** Describes an active break in plain words, such as "On break until Sun, Jan 3" or "On break". */
export function describeHabitBreak(activeBreak: HabitBreak | null | undefined): string {
  if (!activeBreak) return "";
  return activeBreak.to ? `On break until ${formatHumanDateKey(activeBreak.to)}` : "On break";
}

/** "Every day", "5 days a week" or "1 day a week". */
export function describeHowOften(daysPerWeek: number): string {
  if (daysPerWeek >= 7) return "Every day";
  return daysPerWeek === 1 ? "1 day a week" : `${daysPerWeek} days a week`;
}

/** Such as "3 of 5 days this week", "1 day to spare", "97 push-ups this week, 80 the week before", and "4 weeks in a row". */
export function describeHabitWeek(
  entry: Pick<HabitWithProgress, "habit" | "completedThisWeek" | "daysToSpare" | "weeksInARow"> &
    Partial<
      Pick<
        HabitWithProgress,
        "targetThisWeek" | "onBreak" | "activeBreak" | "totalThisWeek" | "totalLastWeek"
      >
    >,
): string[] {
  const { completedThisWeek, daysToSpare, weeksInARow } = entry;
  const goal = entry.targetThisWeek ?? entry.habit.targetPerWeek;
  const words: string[] = [];

  if (entry.onBreak && entry.activeBreak) {
    words.push(describeHabitBreak(entry.activeBreak));
  }

  if (goal > 0) {
    words.push(
      completedThisWeek > goal
        ? `${completedThisWeek} ${completedThisWeek === 1 ? "day" : "days"} this week`
        : `${completedThisWeek} of ${goal} ${goal === 1 ? "day" : "days"} this week`,
    );
  } else if (completedThisWeek > 0) {
    words.push(`${completedThisWeek} ${completedThisWeek === 1 ? "day" : "days"} this week`);
  }

  if (entry.habit.dailyTarget != null) {
    const amounts = describeHabitAmounts(
      entry.totalThisWeek,
      entry.totalLastWeek,
      entry.habit.unit,
    );
    if (amounts) words.push(amounts);
  }

  if (daysToSpare) {
    words.push(daysToSpare === 1 ? "1 day to spare" : `${daysToSpare} days to spare`);
  }
  if (weeksInARow > 1) words.push(`${weeksInARow} weeks in a row`);
  return words;
}
