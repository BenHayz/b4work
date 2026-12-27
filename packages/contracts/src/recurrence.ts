import { diffDateKeys, normalizeDueAtToDayIso, shiftDateKey } from "./date.ts";

export { diffDateKeys };

export interface RepeatRuleLike {
  frequency: "daily" | "weekdays" | "weekly" | "monthly";
  interval: number;
  from: "scheduled" | "completion";
}

export interface RecurringItemLike {
  scheduledFor: string | null;
  dueAt: string | null;
  repeatRule: RepeatRuleLike | null;
  meta: Record<string, unknown>;
}

export interface NextOccurrenceResult {
  dateKey: string;
  /** Remembered day of the month to store in `meta.recurrenceAnchorDay`, only when clamped by a shorter month. */
  recurrenceAnchorDay: number | undefined;
}

function parseDateKeyParts(dateKey: string): [number, number, number] {
  const parts = dateKey.split("-").map(Number);
  return [parts[0] ?? 2026, parts[1] ?? 1, parts[2] ?? 1];
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function formatParts(year: number, month1: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * The day of the month that counts for a monthly repeat counted from its planned day.
 * A remembered day only applies when the item sits on the last day of a shorter month
 * (e.g. Feb 28 with 31 remembered -> Mar 31); everywhere else the current planned day wins,
 * and non-monthly or completion-based rules have no remembered anchor day.
 */
export function effectiveMonthlyAnchorDay(
  rule: RepeatRuleLike,
  baseDateKey: string,
  rememberedDay?: unknown,
): number | undefined {
  if (rule.frequency !== "monthly" || rule.from !== "scheduled") return undefined;
  const [year, month, day] = parseDateKeyParts(baseDateKey);
  const remembered =
    typeof rememberedDay === "number" &&
    Number.isInteger(rememberedDay) &&
    rememberedDay >= 1 &&
    rememberedDay <= 31
      ? rememberedDay
      : undefined;
  if (remembered !== undefined && day === daysInMonth(year, month) && remembered > day) {
    return remembered;
  }
  return day;
}

/**
 * The monthly anchor day to store in `meta.recurrenceAnchorDay` for `dateKey`,
 * only when a shorter month clamped the anchor day (e.g. 31 clamped to Feb 28 or Apr 30).
 */
export function rememberedMonthlyAnchorDay(
  rule: RepeatRuleLike,
  dateKey: string,
  anchorDay: number | undefined,
): number | undefined {
  if (rule.frequency !== "monthly" || rule.from !== "scheduled" || anchorDay === undefined) {
    return undefined;
  }
  const [, , day] = parseDateKeyParts(dateKey);
  return anchorDay > day ? anchorDay : undefined;
}

/**
 * Computes the next local YYYY-MM-DD occurrence date from a base date key.
 * Handles weekday skipping, month-end clamping with optional anchorDay preservation
 * (e.g. Jan 31 -> Feb 28 -> Mar 31), and optional overdue catch-up (minDateKey).
 */
export function computeNextOccurrenceDate(
  rule: RepeatRuleLike,
  baseDateKey: string,
  options: { anchorDay?: number; minDateKey?: string } = {},
): string {
  const interval = Math.max(1, Math.floor(rule.interval || 1));
  const stepOnce = (fromKey: string): string => {
    switch (rule.frequency) {
      case "daily":
        return shiftDateKey(fromKey, interval);

      case "weekdays": {
        let cursor = fromKey;
        let remaining = interval;
        while (remaining > 0) {
          cursor = shiftDateKey(cursor, 1);
          const [y, m, d] = parseDateKeyParts(cursor);
          const dow = new Date(y, m - 1, d).getDay(); // 0=Sun, 6=Sat
          if (dow !== 0 && dow !== 6) {
            remaining -= 1;
          }
        }
        return cursor;
      }

      case "weekly":
        return shiftDateKey(fromKey, interval * 7);

      case "monthly": {
        const [y, m, d] = parseDateKeyParts(fromKey);
        const preferredDay = options.anchorDay ?? d;
        const totalMonths = y * 12 + (m - 1) + interval;
        const nextYear = Math.floor(totalMonths / 12);
        const nextMonth0 = totalMonths % 12;
        const daysInTargetMonth = new Date(nextYear, nextMonth0 + 1, 0).getDate();
        const clampedDay = Math.min(preferredDay, daysInTargetMonth);
        return formatParts(nextYear, nextMonth0 + 1, clampedDay);
      }
    }
  };

  let next = stepOnce(baseDateKey);
  if (options.minDateKey && next < options.minDateKey) {
    // O(1) arithmetic catch-up so overdue tasks from years ago never stall behind minDateKey!
    const gapDays = diffDateKeys(baseDateKey, options.minDateKey);
    if (gapDays > 0) {
      if (rule.frequency === "daily") {
        const steps = Math.max(1, Math.ceil(gapDays / interval));
        next = shiftDateKey(baseDateKey, steps * interval);
      } else if (rule.frequency === "weekly") {
        const stepDays = interval * 7;
        const steps = Math.max(1, Math.ceil(gapDays / stepDays));
        next = shiftDateKey(baseDateKey, steps * stepDays);
      } else if (rule.frequency === "monthly") {
        const [by, bm, bd] = parseDateKeyParts(baseDateKey);
        const [my, mm] = parseDateKeyParts(options.minDateKey);
        const preferredDay = options.anchorDay ?? bd;
        const monthDiff = Math.max(0, (my - by) * 12 + (mm - bm));
        let steps = Math.max(1, Math.floor(monthDiff / interval));
        const computeMonthlyStep = (k: number): string => {
          const totalMonths = by * 12 + (bm - 1) + k * interval;
          const ny = Math.floor(totalMonths / 12);
          const nm0 = totalMonths % 12;
          const daysInTarget = new Date(ny, nm0 + 1, 0).getDate();
          return formatParts(ny, nm0 + 1, Math.min(preferredDay, daysInTarget));
        };
        next = computeMonthlyStep(steps);
        while (next < options.minDateKey) {
          steps += 1;
          next = computeMonthlyStep(steps);
        }
      } else {
        // Weekdays: jump strictly in exact phase-preserving cycle multiples (weeksPerCycle = interval / gcd(interval, 5))
        // so every cycle advances weeksPerCycle * 5 weekdays (always an exact multiple of interval) with zero drift!
        const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
        const weeksPerCycle = interval / gcd(interval, 5);
        const approxWholeWeeks = Math.floor(gapDays / 7);
        const cycles = Math.floor(Math.max(0, approxWholeWeeks - 1) / weeksPerCycle);
        if (cycles > 0) {
          next = shiftDateKey(baseDateKey, cycles * weeksPerCycle * 7);
        }
      }
    }
    let guard = 0;
    while (next < options.minDateKey && guard < 1000) {
      next = stepOnce(next);
      guard += 1;
    }
  }
  return next;
}

/**
 * Computes the next occurrence date and remembered monthly anchor day when a repeating item
 * is completed or skipped. Shared across spawning, skipping, proposal previews, and the UI.
 */
export function nextOccurrenceForItem(
  item: Omit<RecurringItemLike, "repeatRule"> & { repeatRule: RepeatRuleLike },
  todayKey: string,
  mode: "complete" | "skip",
): NextOccurrenceResult {
  const rule = item.repeatRule;
  const plannedDay = item.scheduledFor ?? item.dueAt?.slice(0, 10) ?? todayKey;
  const isLate = plannedDay < todayKey;
  const baseDate =
    rule.from === "completion" && (mode === "complete" || isLate) ? todayKey : plannedDay;
  const anchorDay = effectiveMonthlyAnchorDay(rule, baseDate, item.meta.recurrenceAnchorDay);
  const floorDate = mode === "skip" && plannedDay > todayKey ? plannedDay : todayKey;
  const dateKey = computeNextOccurrenceDate(rule, baseDate, {
    anchorDay,
    minDateKey: shiftDateKey(floorDate, 1),
  });
  return {
    dateKey,
    recurrenceAnchorDay: rememberedMonthlyAnchorDay(rule, dateKey, anchorDay),
  };
}

/**
 * The days in a time on which an item comes back after the one it is on now, if it gets done in time.
 * Nobody can know them for an item that repeats from the day it was done.
 */
export function comingDates(
  item: RecurringItemLike,
  time: { from: string; to: string; todayKey: string },
): string[] {
  const rule = item.repeatRule;
  const day = item.scheduledFor ?? item.dueAt?.slice(0, 10);
  if (rule?.from !== "scheduled" || !day) return [];
  let anchorDay = effectiveMonthlyAnchorDay(rule, day, item.meta.recurrenceAnchorDay);
  // One that is late can be done today at the earliest
  const doneOn = day > time.todayKey ? day : time.todayKey;
  const earliest = shiftDateKey(doneOn, 1);
  let next = computeNextOccurrenceDate(rule, day, {
    anchorDay,
    minDateKey: time.from > earliest ? time.from : earliest,
  });
  const dates: string[] = [];
  while (next <= time.to) {
    dates.push(next);
    const storedAnchor = rememberedMonthlyAnchorDay(rule, next, anchorDay);
    anchorDay = effectiveMonthlyAnchorDay(rule, next, storedAnchor);
    next = computeNextOccurrenceDate(rule, next, { anchorDay });
  }
  return dates;
}

export function shiftIsoByDays(iso: string, deltaDays: number): string {
  const normalized = normalizeDueAtToDayIso(iso);
  if (normalized) {
    return `${shiftDateKey(normalized.dueAt.slice(0, 10), deltaDays)}T23:59:59.000Z`;
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString();
}

export function formatRepeatRuleLabel(
  rule: Pick<RepeatRuleLike, "frequency" | "interval">,
): string {
  if (rule.frequency === "daily") {
    return rule.interval === 1 ? "Daily" : `Every ${rule.interval} days`;
  }
  if (rule.frequency === "weekdays") {
    return rule.interval === 1 ? "Weekdays" : `Every ${rule.interval} weekdays`;
  }
  if (rule.frequency === "weekly") {
    return rule.interval === 1 ? "Weekly" : `Every ${rule.interval} weeks`;
  }
  return rule.interval === 1 ? "Monthly" : `Every ${rule.interval} months`;
}

/** Joins a follow-up sentence onto a message without producing double periods. */
export function appendSentence(base: string, extra: string | null | undefined): string {
  if (!extra) return base;
  const trimmed = extra.trim();
  if (!trimmed) return base;
  return base.endsWith(".") ? `${base} ${trimmed}` : `${base}. ${trimmed}`;
}

/**
 * Plain-language sentence explaining that an item's (or its subtasks') live repeat ended when
 * archived or canceled. Shared across web toasts, CLI output, and MCP responses.
 */
export function formatSingleEndedRepeatNote(params: {
  endedRepeat?: boolean;
  endedRepeatCount?: number;
}): string | null {
  const count = params.endedRepeatCount ?? (params.endedRepeat ? 1 : 0);
  if (count <= 0) return null;
  if (params.endedRepeat) {
    if (count === 1) return "It won't come back.";
    return `${count} of them repeat and won't come back.`;
  }
  return count === 1
    ? "1 subtask repeats and won't come back."
    : `${count} subtasks repeat and won't come back.`;
}

/**
 * Plain-language sentence for bulk actions and "Archive all" when one or more items had a live
 * repeat that ended.
 */
export function formatBulkEndedRepeatNote(
  endedRepeatCount: number | undefined,
  totalAffectedCount?: number,
): string | null {
  if (!endedRepeatCount || endedRepeatCount <= 0) return null;
  if (totalAffectedCount === 1 && endedRepeatCount === 1) {
    return "It won't come back.";
  }
  return endedRepeatCount === 1
    ? "1 of them repeats and won't come back."
    : `${endedRepeatCount} of them repeat and won't come back.`;
}
