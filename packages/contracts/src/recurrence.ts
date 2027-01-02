import { diffDateKeys, normalizeDueAtToDayIso } from "./date.ts";

export { diffDateKeys };

export const REPEAT_FREQUENCIES = ["daily", "weekdays", "weekly", "monthly", "yearly"] as const;
export type RepeatFrequencyLike = (typeof REPEAT_FREQUENCIES)[number];

/** Canonical Monday-first weekday keys, matching B4Work's Monday–Sunday weeks. */
export const REPEAT_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type RepeatWeekday = (typeof REPEAT_WEEKDAYS)[number];

/** Ordinal week of a month: 1st through 4th, or -1 for last. */
export const REPEAT_MONTH_WEEKS = [1, 2, 3, 4, -1] as const;
export type RepeatMonthWeek = (typeof REPEAT_MONTH_WEEKS)[number];

export interface RepeatMonthWeekday {
  week: RepeatMonthWeek;
  weekday: RepeatWeekday;
}

export interface RepeatBreak {
  from: string;
  to: string;
}

export const MAX_REPEAT_INTERVAL = 365;
export const MAX_REPEAT_COUNT = 999;
export const MAX_REPEAT_BREAKS = 24;

export interface RepeatRuleLike {
  frequency: RepeatFrequencyLike;
  interval: number;
  from: "scheduled" | "completion";
  weekdays?: readonly RepeatWeekday[];
  monthWeekday?: RepeatMonthWeekday;
  monthLastDay?: boolean;
  until?: string;
  count?: number;
  breaks?: readonly RepeatBreak[];
}

export interface RecurringItemLike {
  scheduledFor: string | null;
  dueAt: string | null;
  repeatRule: RepeatRuleLike | null;
  meta: Record<string, unknown>;
}

export interface NextOccurrenceResult {
  /** Next YYYY-MM-DD date key, or `null` when the series has reached its end (`count` or `until`). */
  dateKey: string | null;
  /** Remembered day of the month to store in `meta.recurrenceAnchorDay`, only when clamped by a shorter month. */
  recurrenceAnchorDay: number | undefined;
  /** Remaining occurrences to store on the spawned successor when `rule.count` is set. */
  nextCount?: number;
  /** True when no further occurrence exists (`count <= 1` on complete, or next date > `until`). */
  ended?: true;
}

const KNOWN_FREQUENCIES = new Set<string>(REPEAT_FREQUENCIES);
const KNOWN_WEEKDAYS = new Set<string>(REPEAT_WEEKDAYS);
const KNOWN_MONTH_WEEKS = new Set<number>(REPEAT_MONTH_WEEKS);

const WEEKDAY_SHORT: Record<RepeatWeekday, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

const WEEKDAY_FULL: Record<RepeatWeekday, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

const ORDINAL_WEEK_WORDS: Record<RepeatMonthWeek, string> = {
  1: "first",
  2: "second",
  3: "third",
  4: "fourth",
  [-1]: "last",
};

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function isKnownRepeatFrequency(value: unknown): value is RepeatFrequencyLike {
  return typeof value === "string" && KNOWN_FREQUENCIES.has(value);
}

/** True when the rule pins occurrences to specific calendar weekdays or month positions (never completion-based). */
export function isCalendarAnchoredRepeatRule(
  rule: Pick<RepeatRuleLike, "weekdays" | "monthWeekday" | "monthLastDay">,
): boolean {
  return Boolean(
    (rule.weekdays && rule.weekdays.length > 0) || rule.monthWeekday || rule.monthLastDay,
  );
}

function isValidCalendarDateKey(raw: unknown): raw is string {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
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

/** Pure UTC date-key shift so recurrence math is 100% immune to local DST transitions. */
function shiftDateKeyUtc(dateKey: string, deltaDays: number): string {
  const [y, m, d] = parseDateKeyParts(dateKey);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return formatParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/** Monday = 0 .. Sunday = 6 (pure UTC, DST-proof). */
function weekdayIndexMon0(dateKey: string): number {
  const [y, m, d] = parseDateKeyParts(dateKey);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/** Returns the canonical weekday key (`mon`..`sun`) for a YYYY-MM-DD calendar date. */
export function weekdayOfDateKey(dateKey: string): RepeatWeekday {
  return REPEAT_WEEKDAYS[weekdayIndexMon0(dateKey)] ?? "mon";
}

/** Monday of the Monday–Sunday week containing `dateKey` (pure UTC). */
function mondayOfUtc(dateKey: string): string {
  return shiftDateKeyUtc(dateKey, -weekdayIndexMon0(dateKey));
}

/** Describes how `dateKey` sits inside its month for Monthly picker choices ("on the 5th", "on the first Tuesday", "on the last day"). */
export function describeMonthPosition(dateKey: string): {
  day: number;
  weekday: RepeatWeekday;
  week: 1 | 2 | 3 | 4 | 5;
  isLastWeekday: boolean;
  isLastDay: boolean;
} {
  const [year, month, day] = parseDateKeyParts(dateKey);
  const dim = daysInMonth(year, month);
  const week = (Math.floor((day - 1) / 7) + 1) as 1 | 2 | 3 | 4 | 5;
  return {
    day,
    weekday: weekdayOfDateKey(dateKey),
    week,
    isLastWeekday: day + 7 > dim,
    isLastDay: day === dim,
  };
}

/** Ordinal day of month in words: `"1st"`, `"2nd"`, `"3rd"`, `"5th"`, `"21st"`, `"31st"`. */
export function formatOrdinalDay(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

function nthWeekdayOfMonth(
  year: number,
  month1: number,
  week: RepeatMonthWeek,
  weekday: RepeatWeekday,
): string {
  const targetDow = REPEAT_WEEKDAYS.indexOf(weekday);
  if (week === -1) {
    const lastDay = daysInMonth(year, month1);
    const lastDow = (new Date(Date.UTC(year, month1 - 1, lastDay)).getUTCDay() + 6) % 7;
    const diff = (lastDow - targetDow + 7) % 7;
    return formatParts(year, month1, lastDay - diff);
  }
  const firstDow = (new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay() + 6) % 7;
  const offset = (targetDow - firstDow + 7) % 7;
  const day = 1 + offset + (week - 1) * 7;
  return formatParts(year, month1, Math.min(day, daysInMonth(year, month1)));
}

function normalizeWeekdayIndices(weekdays: readonly RepeatWeekday[] | undefined): number[] {
  if (!weekdays || weekdays.length === 0) return [];
  const seen = new Set<number>();
  for (const day of weekdays) {
    const idx = REPEAT_WEEKDAYS.indexOf(day);
    if (idx !== -1) seen.add(idx);
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function mergeBreakIntervals(breaks: readonly RepeatBreak[] | undefined): RepeatBreak[] {
  if (!breaks || breaks.length === 0) return [];
  const valid = breaks
    .filter((b) => isValidCalendarDateKey(b.from) && isValidCalendarDateKey(b.to) && b.from <= b.to)
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  if (valid.length === 0) return [];
  const merged: RepeatBreak[] = [];
  for (const brk of valid) {
    const prev = merged[merged.length - 1];
    if (prev && brk.from <= shiftDateKeyUtc(prev.to, 1)) {
      if (brk.to > prev.to) prev.to = brk.to;
    } else {
      merged.push({ from: brk.from, to: brk.to });
    }
  }
  return merged;
}

function findContainingBreak(
  dateKey: string,
  mergedBreaks: readonly RepeatBreak[],
): RepeatBreak | null {
  for (const brk of mergedBreaks) {
    if (dateKey < brk.from) return null;
    if (dateKey <= brk.to) return brk;
  }
  return null;
}

export type RepeatRuleValidationResult =
  { ok: true; value: RepeatRuleLike } | { ok: false; error: string };

/**
 * Validates and canonicalizes a repeat rule for both core mutations and API/MCP schemas.
 * Rejects impossible combinations (such as specific weekdays or monthly weekday rules counted from
 * completion) with plain-language sentences.
 */
export function validateRepeatRule(raw: unknown): RepeatRuleValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Repeat rule isn't in the right format." };
  }
  const obj = raw as Record<string, unknown>;

  if (!isKnownRepeatFrequency(obj.frequency)) {
    return {
      ok: false,
      error: "Repeat frequency must be daily, weekdays, weekly, monthly, or yearly.",
    };
  }
  const frequency = obj.frequency;

  const rawInterval = obj.interval === undefined ? 1 : obj.interval;
  if (
    typeof rawInterval !== "number" ||
    !Number.isInteger(rawInterval) ||
    rawInterval < 1 ||
    rawInterval > MAX_REPEAT_INTERVAL
  ) {
    return {
      ok: false,
      error: `Repeat interval must be a whole number from 1 to ${MAX_REPEAT_INTERVAL}.`,
    };
  }
  const interval = rawInterval;

  const rawFrom = obj.from === undefined ? "scheduled" : obj.from;
  if (rawFrom !== "scheduled" && rawFrom !== "completion") {
    return {
      ok: false,
      error: "Count repeats from either the planned day or the day it is done.",
    };
  }
  const from = rawFrom;

  let weekdays: RepeatWeekday[] | undefined;
  if (obj.weekdays !== undefined) {
    if (!Array.isArray(obj.weekdays) || obj.weekdays.length === 0 || obj.weekdays.length > 7) {
      return { ok: false, error: "Pick at least one day of the week (Mon to Sun)." };
    }
    const seen = new Set<RepeatWeekday>();
    for (const entry of obj.weekdays) {
      if (typeof entry !== "string" || !KNOWN_WEEKDAYS.has(entry)) {
        return {
          ok: false,
          error: "Weekdays must be mon, tue, wed, thu, fri, sat, or sun.",
        };
      }
      seen.add(entry as RepeatWeekday);
    }
    if (frequency !== "weekly") {
      return { ok: false, error: "Specific days of the week only work with weekly repeats." };
    }
    if (from === "completion") {
      return {
        ok: false,
        error:
          "Specific days of the week can't be counted from the day an item is done. Count them from the planned day instead.",
      };
    }
    weekdays = REPEAT_WEEKDAYS.filter((day) => seen.has(day));
  }

  let monthWeekday: RepeatMonthWeekday | undefined;
  if (obj.monthWeekday !== undefined) {
    if (
      !obj.monthWeekday ||
      typeof obj.monthWeekday !== "object" ||
      Array.isArray(obj.monthWeekday)
    ) {
      return {
        ok: false,
        error: "A weekday of the month needs a week (1 to 4, or -1 for last) and a weekday.",
      };
    }
    const mw = obj.monthWeekday as Record<string, unknown>;
    if (
      typeof mw.week !== "number" ||
      !KNOWN_MONTH_WEEKS.has(mw.week) ||
      typeof mw.weekday !== "string" ||
      !KNOWN_WEEKDAYS.has(mw.weekday)
    ) {
      return {
        ok: false,
        error: "A weekday of the month needs a week (1 to 4, or -1 for last) and a weekday.",
      };
    }
    if (frequency !== "monthly") {
      return { ok: false, error: "A weekday of the month only works with monthly repeats." };
    }
    if (from === "completion") {
      return {
        ok: false,
        error:
          "A weekday of the month can't be counted from the day an item is done. Count it from the planned day instead.",
      };
    }
    monthWeekday = {
      week: mw.week as RepeatMonthWeek,
      weekday: mw.weekday as RepeatWeekday,
    };
  }

  let monthLastDay: true | undefined;
  if (obj.monthLastDay !== undefined) {
    if (typeof obj.monthLastDay !== "boolean") {
      return { ok: false, error: "The last-day option must be true or false." };
    }
    if (obj.monthLastDay) {
      if (frequency !== "monthly") {
        return { ok: false, error: "The last day of the month only works with monthly repeats." };
      }
      if (monthWeekday) {
        return {
          ok: false,
          error: "Choose either a weekday of the month or the last day of the month, not both.",
        };
      }
      if (from === "completion") {
        return {
          ok: false,
          error:
            "The last day of the month can't be counted from the day an item is done. Count it from the planned day instead.",
        };
      }
      monthLastDay = true;
    }
  }

  let until: string | undefined;
  if (obj.until !== undefined) {
    if (!isValidCalendarDateKey(obj.until)) {
      return {
        ok: false,
        error: "The repeat end date must be a valid calendar date, such as 2027-01-10.",
      };
    }
    until = obj.until;
  }

  let count: number | undefined;
  if (obj.count !== undefined) {
    if (
      typeof obj.count !== "number" ||
      !Number.isInteger(obj.count) ||
      obj.count < 1 ||
      obj.count > MAX_REPEAT_COUNT
    ) {
      return {
        ok: false,
        error: `The number of times to repeat must be a whole number from 1 to ${MAX_REPEAT_COUNT}.`,
      };
    }
    count = obj.count;
  }

  let breaks: RepeatBreak[] | undefined;
  if (obj.breaks !== undefined) {
    if (!Array.isArray(obj.breaks)) {
      return { ok: false, error: "Repeat breaks must be a list of date ranges." };
    }
    if (obj.breaks.length > MAX_REPEAT_BREAKS) {
      return { ok: false, error: `You can add at most ${MAX_REPEAT_BREAKS} repeat breaks.` };
    }
    const cleaned: RepeatBreak[] = [];
    const seenKeys = new Set<string>();
    for (const entry of obj.breaks) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return {
          ok: false,
          error: "Each repeat break needs valid start and end dates (YYYY-MM-DD).",
        };
      }
      const brk = entry as Record<string, unknown>;
      if (!isValidCalendarDateKey(brk.from) || !isValidCalendarDateKey(brk.to)) {
        return {
          ok: false,
          error: "Each repeat break needs valid start and end dates (YYYY-MM-DD).",
        };
      }
      if (brk.from > brk.to) {
        return {
          ok: false,
          error: "A repeat break's end date must be on or after its start date.",
        };
      }
      const dedupeKey = `${brk.from}:${brk.to}`;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        cleaned.push({ from: brk.from, to: brk.to });
      }
    }
    if (cleaned.length > 0) {
      cleaned.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
      breaks = cleaned;
    }
  }

  const normalized: RepeatRuleLike = {
    frequency,
    interval,
    from,
    ...(weekdays ? { weekdays } : {}),
    ...(monthWeekday ? { monthWeekday } : {}),
    ...(monthLastDay ? { monthLastDay: true } : {}),
    ...(until ? { until } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(breaks ? { breaks } : {}),
  };
  return { ok: true, value: normalized };
}

/**
 * The day of the month that counts for a monthly (or Feb 29 yearly) repeat counted from its planned day.
 * A remembered day only applies when the item sits on the last day of a shorter month
 * (e.g. Feb 28 with 31 remembered -> Mar 31, or Feb 28 with 29 remembered on yearly -> Feb 29);
 * everywhere else the current planned day wins, and weekday/last-day/completion rules have no anchor day.
 */
export function effectiveMonthlyAnchorDay(
  rule: RepeatRuleLike,
  baseDateKey: string,
  rememberedDay?: unknown,
): number | undefined {
  if (rule.from !== "scheduled") return undefined;
  const isPlainMonthly = rule.frequency === "monthly" && !rule.monthWeekday && !rule.monthLastDay;
  const isYearly = rule.frequency === "yearly";
  if (!isPlainMonthly && !isYearly) return undefined;
  const [year, month, day] = parseDateKeyParts(baseDateKey);
  if (isYearly && month !== 2) return undefined;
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
 * The anchor day to store in `meta.recurrenceAnchorDay` for `dateKey`,
 * only when a shorter month clamped the anchor day (e.g. 31 clamped to Feb 28 or Apr 30,
 * or Feb 29 clamped to Feb 28 on a yearly repeat).
 */
export function rememberedMonthlyAnchorDay(
  rule: RepeatRuleLike,
  dateKey: string,
  anchorDay: number | undefined,
): number | undefined {
  if (rule.from !== "scheduled" || anchorDay === undefined) return undefined;
  const isPlainMonthly = rule.frequency === "monthly" && !rule.monthWeekday && !rule.monthLastDay;
  const isYearly = rule.frequency === "yearly";
  if (!isPlainMonthly && !isYearly) return undefined;
  const [, month, day] = parseDateKeyParts(dateKey);
  if (isYearly && month !== 2) return undefined;
  return anchorDay > day ? anchorDay : undefined;
}

function computeCadenceDate(
  rule: RepeatRuleLike,
  baseDateKey: string,
  options: { anchorDay?: number; minDateKey?: string } = {},
): string {
  const interval = Math.max(1, Math.floor(rule.interval || 1));
  const weekdayIndices = rule.frequency === "weekly" ? normalizeWeekdayIndices(rule.weekdays) : [];

  const computeMonthlyStep = (by: number, bm: number, preferredDay: number, k: number): string => {
    const totalMonths = by * 12 + (bm - 1) + k * interval;
    const ny = Math.floor(totalMonths / 12);
    const nm1 = (totalMonths % 12) + 1;
    if (rule.monthLastDay) {
      return formatParts(ny, nm1, daysInMonth(ny, nm1));
    }
    if (rule.monthWeekday) {
      return nthWeekdayOfMonth(ny, nm1, rule.monthWeekday.week, rule.monthWeekday.weekday);
    }
    return formatParts(ny, nm1, Math.min(preferredDay, daysInMonth(ny, nm1)));
  };

  const computeYearlyStep = (by: number, bm: number, preferredDay: number, k: number): string => {
    const ny = by + k * interval;
    return formatParts(ny, bm, Math.min(preferredDay, daysInMonth(ny, bm)));
  };

  const stepOnce = (fromKey: string): string => {
    switch (rule.frequency) {
      case "daily":
        return shiftDateKeyUtc(fromKey, interval);

      case "weekdays": {
        let cursor = fromKey;
        let remaining = interval;
        while (remaining > 0) {
          cursor = shiftDateKeyUtc(cursor, 1);
          const dow = weekdayIndexMon0(cursor); // 0=Mon..4=Fri, 5=Sat, 6=Sun
          if (dow < 5) {
            remaining -= 1;
          }
        }
        return cursor;
      }

      case "weekly": {
        if (weekdayIndices.length === 0) {
          return shiftDateKeyUtc(fromKey, interval * 7);
        }
        const fromDow = weekdayIndexMon0(fromKey);
        const fromWeekMon = mondayOfUtc(fromKey);
        const laterInSameWeek = weekdayIndices.find((idx) => idx > fromDow);
        if (laterInSameWeek !== undefined) {
          return shiftDateKeyUtc(fromWeekMon, laterInSameWeek);
        }
        const nextWeekMon = shiftDateKeyUtc(fromWeekMon, interval * 7);
        return shiftDateKeyUtc(nextWeekMon, weekdayIndices[0] ?? 0);
      }

      case "monthly": {
        const [y, m, d] = parseDateKeyParts(fromKey);
        const preferredDay = options.anchorDay ?? d;
        return computeMonthlyStep(y, m, preferredDay, 1);
      }

      case "yearly": {
        const [y, m, d] = parseDateKeyParts(fromKey);
        const preferredDay = options.anchorDay ?? d;
        return computeYearlyStep(y, m, preferredDay, 1);
      }

      default:
        // Forward-compatibility fallback: an unknown frequency from a newer B4Work never loses the day.
        return shiftDateKeyUtc(fromKey, interval);
    }
  };

  let next = stepOnce(baseDateKey);
  if (options.minDateKey && next < options.minDateKey) {
    // O(1) arithmetic catch-up so overdue tasks from years ago (or across long breaks) never stall!
    const gapDays = diffDateKeys(baseDateKey, options.minDateKey);
    if (gapDays > 0) {
      if (rule.frequency === "daily") {
        const steps = Math.max(1, Math.ceil(gapDays / interval));
        next = shiftDateKeyUtc(baseDateKey, steps * interval);
      } else if (rule.frequency === "weekly" && weekdayIndices.length === 0) {
        const stepDays = interval * 7;
        const steps = Math.max(1, Math.ceil(gapDays / stepDays));
        next = shiftDateKeyUtc(baseDateKey, steps * stepDays);
      } else if (rule.frequency === "weekly" && weekdayIndices.length > 0) {
        const baseWeekMon = mondayOfUtc(baseDateKey);
        const minWeekMon = mondayOfUtc(options.minDateKey);
        const weeksDiff = Math.max(0, Math.floor(diffDateKeys(baseWeekMon, minWeekMon) / 7));
        const k = Math.floor(weeksDiff / interval);
        const weekMonK = shiftDateKeyUtc(baseWeekMon, k * interval * 7);
        let found: string | undefined;
        for (const idx of weekdayIndices) {
          const candidate = shiftDateKeyUtc(weekMonK, idx);
          if (candidate >= options.minDateKey && candidate > baseDateKey) {
            found = candidate;
            break;
          }
        }
        if (found) {
          next = found;
        } else {
          const nextWeekMon = shiftDateKeyUtc(baseWeekMon, (k + 1) * interval * 7);
          next = shiftDateKeyUtc(nextWeekMon, weekdayIndices[0] ?? 0);
        }
      } else if (rule.frequency === "monthly") {
        const [by, bm, bd] = parseDateKeyParts(baseDateKey);
        const [my, mm] = parseDateKeyParts(options.minDateKey);
        const preferredDay = options.anchorDay ?? bd;
        const monthDiff = Math.max(0, (my - by) * 12 + (mm - bm));
        let steps = Math.max(1, Math.floor(monthDiff / interval));
        next = computeMonthlyStep(by, bm, preferredDay, steps);
        while (next < options.minDateKey) {
          steps += 1;
          next = computeMonthlyStep(by, bm, preferredDay, steps);
        }
      } else if (rule.frequency === "yearly") {
        const [by, bm, bd] = parseDateKeyParts(baseDateKey);
        const [my] = parseDateKeyParts(options.minDateKey);
        const preferredDay = options.anchorDay ?? bd;
        const yearDiff = Math.max(0, my - by);
        let steps = Math.max(1, Math.floor(yearDiff / interval));
        next = computeYearlyStep(by, bm, preferredDay, steps);
        while (next < options.minDateKey) {
          steps += 1;
          next = computeYearlyStep(by, bm, preferredDay, steps);
        }
      } else if (rule.frequency === "weekdays") {
        // Weekdays: jump strictly in exact phase-preserving cycle multiples (weeksPerCycle = interval / gcd(interval, 5))
        // so every cycle advances weeksPerCycle * 5 weekdays (always an exact multiple of interval) with zero drift!
        const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
        const weeksPerCycle = interval / gcd(interval, 5);
        const approxWholeWeeks = Math.floor(gapDays / 7);
        const cycles = Math.floor(Math.max(0, approxWholeWeeks - 1) / weeksPerCycle);
        if (cycles > 0) {
          next = shiftDateKeyUtc(baseDateKey, cycles * weeksPerCycle * 7);
        }
      } else {
        const steps = Math.max(1, Math.ceil(gapDays / interval));
        next = shiftDateKeyUtc(baseDateKey, steps * interval);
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
 * Computes the next local YYYY-MM-DD occurrence date from a base date key.
 * Handles specific weekly weekdays, monthly ordinal weekdays and last day, yearly (including Feb 29),
 * weekday skipping, month-end clamping with optional anchorDay preservation, repeat breaks,
 * overdue catch-up (minDateKey), and unknown future frequencies without ever returning an empty date.
 */
export function computeNextOccurrenceDate(
  rule: RepeatRuleLike,
  baseDateKey: string,
  options: { anchorDay?: number; minDateKey?: string } = {},
): string {
  const mergedBreaks = mergeBreakIntervals(rule.breaks);
  let next = computeCadenceDate(rule, baseDateKey, options);
  if (mergedBreaks.length === 0) return next;

  for (let guard = 0; guard <= mergedBreaks.length; guard += 1) {
    const hit = findContainingBreak(next, mergedBreaks);
    if (!hit) return next;
    const afterBreak = shiftDateKeyUtc(hit.to, 1);
    const minDateKey =
      options.minDateKey && options.minDateKey > afterBreak ? options.minDateKey : afterBreak;
    next = computeCadenceDate(rule, baseDateKey, {
      anchorDay: options.anchorDay,
      minDateKey,
    });
  }
  return next;
}

/**
 * Computes the first YYYY-MM-DD occurrence on or after `startDateKey` that matches `rule`'s
 * calendar cadence (weekdays, specific weekly weekdays, monthly ordinal weekday, or monthly last
 * day) and skips any `rule.breaks` covering it. Non-calendar-anchored rules stay on `startDateKey`
 * unless `startDateKey` itself falls inside a break.
 */
export function firstOccurrenceOnOrAfter(rule: RepeatRuleLike, startDateKey: string): string {
  let candidate = startDateKey;
  if (rule.frequency === "weekdays") {
    while (weekdayIndexMon0(candidate) >= 5) {
      candidate = shiftDateKeyUtc(candidate, 1);
    }
  } else if (rule.frequency === "weekly" && rule.weekdays && rule.weekdays.length > 0) {
    const indices = normalizeWeekdayIndices(rule.weekdays);
    if (indices.length > 0) {
      const startDow = weekdayIndexMon0(startDateKey);
      const weekMon = mondayOfUtc(startDateKey);
      const matchInWeek = indices.find((idx) => idx >= startDow);
      candidate =
        matchInWeek !== undefined
          ? shiftDateKeyUtc(weekMon, matchInWeek)
          : shiftDateKeyUtc(weekMon, 7 + (indices[0] ?? 0));
    }
  } else if (rule.frequency === "monthly" && rule.monthLastDay) {
    const [y, m] = parseDateKeyParts(startDateKey);
    candidate = formatParts(y, m, daysInMonth(y, m));
  } else if (rule.frequency === "monthly" && rule.monthWeekday) {
    const [y, m] = parseDateKeyParts(startDateKey);
    const inStartMonth = nthWeekdayOfMonth(y, m, rule.monthWeekday.week, rule.monthWeekday.weekday);
    if (inStartMonth >= startDateKey) {
      candidate = inStartMonth;
    } else {
      const nextY = m === 12 ? y + 1 : y;
      const nextM = m === 12 ? 1 : m + 1;
      candidate = nthWeekdayOfMonth(
        nextY,
        nextM,
        rule.monthWeekday.week,
        rule.monthWeekday.weekday,
      );
    }
  }

  const mergedBreaks = mergeBreakIntervals(rule.breaks);
  if (mergedBreaks.length === 0) return candidate;
  const hit = findContainingBreak(candidate, mergedBreaks);
  if (!hit) return candidate;
  return computeNextOccurrenceDate(rule, candidate, {
    minDateKey: shiftDateKeyUtc(hit.to, 1),
  });
}

/**
 * Computes the next occurrence date, remembered anchor day, and remaining count when a repeating item
 * is completed or skipped. Shared across spawning, skipping, proposal previews, and the UI.
 *
 * - On `"complete"`, `count <= 1` ends the series (`dateKey: null, ended: true`); otherwise `nextCount = count - 1`.
 * - On `"skip"`, `count` is NOT consumed (Decision iii), so even the final occurrence can be skipped
 *   to a later date unless blocked by `until`.
 * - If the computed date falls after `until`, returns `{ dateKey: null, recurrenceAnchorDay: undefined, ended: true }`.
 */
export function nextOccurrenceForItem(
  item: Omit<RecurringItemLike, "repeatRule"> & { repeatRule: RepeatRuleLike },
  todayKey: string,
  mode: "complete" | "skip",
): NextOccurrenceResult {
  const rule = item.repeatRule;
  const hasCount = typeof rule.count === "number" && Number.isInteger(rule.count);
  if (mode === "complete" && hasCount && (rule.count as number) <= 1) {
    return { dateKey: null, recurrenceAnchorDay: undefined, ended: true };
  }

  const plannedDay = item.scheduledFor ?? item.dueAt?.slice(0, 10) ?? todayKey;
  const isLate = plannedDay < todayKey;
  const baseDate =
    rule.from === "completion" && (mode === "complete" || isLate) ? todayKey : plannedDay;
  const anchorDay = effectiveMonthlyAnchorDay(rule, baseDate, item.meta.recurrenceAnchorDay);
  const floorDate = mode === "skip" && plannedDay > todayKey ? plannedDay : todayKey;
  const dateKey = computeNextOccurrenceDate(rule, baseDate, {
    anchorDay,
    minDateKey: shiftDateKeyUtc(floorDate, 1),
  });

  if (rule.until && dateKey > rule.until) {
    return { dateKey: null, recurrenceAnchorDay: undefined, ended: true };
  }

  const nextCount = mode === "complete" && hasCount ? (rule.count as number) - 1 : undefined;
  return {
    dateKey,
    recurrenceAnchorDay: rememberedMonthlyAnchorDay(rule, dateKey, anchorDay),
    ...(nextCount !== undefined ? { nextCount } : {}),
  };
}

/**
 * The days in a time window on which an item comes back after the one it is on now, if it gets done
 * in time. Nobody can know them for an item that repeats from the day it was done, or for an unknown
 * frequency from a future version. Respects `until`, `count` (the open item counts as 1), and `breaks`.
 */
export function comingDates(
  item: RecurringItemLike,
  time: { from: string; to: string; todayKey: string },
): string[] {
  const rule = item.repeatRule;
  const day = item.scheduledFor ?? item.dueAt?.slice(0, 10);
  if (rule?.from !== "scheduled" || !day || !isKnownRepeatFrequency(rule.frequency)) {
    return [];
  }
  const hasCount = typeof rule.count === "number" && Number.isInteger(rule.count);
  if (hasCount && (rule.count as number) <= 1) return [];

  const upperBound = rule.until && rule.until < time.to ? rule.until : time.to;
  // One that is late can be done today at the earliest
  const doneOn = day > time.todayKey ? day : time.todayKey;
  const earliest = shiftDateKeyUtc(doneOn, 1);
  if (earliest > upperBound) return [];

  const dates: string[] = [];
  let anchorDay = effectiveMonthlyAnchorDay(rule, day, item.meta.recurrenceAnchorDay);

  if (hasCount) {
    // Count occurrences starting from the first future one so earlier rounds consume `count`
    // even when viewing a later Calendar month (`time.from > earliest`).
    const maxFuture = Math.min((rule.count as number) - 1, MAX_REPEAT_COUNT);
    let next = computeNextOccurrenceDate(rule, day, { anchorDay, minDateKey: earliest });
    let produced = 0;
    while (produced < maxFuture && next <= upperBound) {
      if (next >= time.from) {
        dates.push(next);
      }
      produced += 1;
      const storedAnchor = rememberedMonthlyAnchorDay(rule, next, anchorDay);
      anchorDay = effectiveMonthlyAnchorDay(rule, next, storedAnchor);
      next = computeNextOccurrenceDate(rule, next, { anchorDay });
    }
    return dates;
  }

  const startMin = time.from > earliest ? time.from : earliest;
  if (startMin > upperBound) return [];

  let next = computeNextOccurrenceDate(rule, day, { anchorDay, minDateKey: startMin });
  let guard = 0;
  while (next <= upperBound && guard < 2000) {
    dates.push(next);
    const storedAnchor = rememberedMonthlyAnchorDay(rule, next, anchorDay);
    anchorDay = effectiveMonthlyAnchorDay(rule, next, storedAnchor);
    next = computeNextOccurrenceDate(rule, next, { anchorDay });
    guard += 1;
  }
  return dates;
}

export function shiftIsoByDays(iso: string, deltaDays: number): string {
  const normalized = normalizeDueAtToDayIso(iso);
  if (normalized) {
    return `${shiftDateKeyUtc(normalized.dueAt.slice(0, 10), deltaDays)}T23:59:59.000Z`;
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString();
}

function joinWithAnd(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function formatRepeatDate(dateKey: string, refYear?: number): string {
  if (!isValidCalendarDateKey(dateKey)) return dateKey;
  const [y, m, d] = parseDateKeyParts(dateKey);
  const month = SHORT_MONTHS[m - 1] ?? String(m);
  return refYear !== undefined && y === refYear ? `${month} ${d}` : `${month} ${d}, ${y}`;
}

export function formatRepeatBreakRange(brk: RepeatBreak, refYear?: number): string {
  if (!isValidCalendarDateKey(brk.from) || !isValidCalendarDateKey(brk.to)) {
    return `${brk.from} – ${brk.to}`;
  }
  const [fy, fm, fd] = parseDateKeyParts(brk.from);
  const [ty, tm, td] = parseDateKeyParts(brk.to);
  const fromMonth = SHORT_MONTHS[fm - 1] ?? String(fm);
  const toMonth = SHORT_MONTHS[tm - 1] ?? String(tm);

  if (brk.from === brk.to) {
    return refYear !== undefined && fy === refYear
      ? `${fromMonth} ${fd}`
      : `${fromMonth} ${fd}, ${fy}`;
  }
  if (fy === ty && fm === tm) {
    return refYear !== undefined && fy === refYear
      ? `${fromMonth} ${fd}–${td}`
      : `${fromMonth} ${fd}–${td}, ${fy}`;
  }
  if (fy === ty) {
    return refYear !== undefined && fy === refYear
      ? `${fromMonth} ${fd} – ${toMonth} ${td}`
      : `${fromMonth} ${fd} – ${toMonth} ${td}, ${fy}`;
  }
  return `${fromMonth} ${fd}, ${fy} – ${toMonth} ${td}, ${ty}`;
}

/** Concise interval label for the Repeat frequency picker (`Daily`, `Every 2 weeks`, `Yearly`). */
export function formatRepeatIntervalLabel(
  rule: Pick<RepeatRuleLike, "frequency" | "interval">,
): string {
  const interval = rule.interval ?? 1;
  switch (rule.frequency) {
    case "daily":
      return interval === 1 ? "Daily" : `Every ${interval} days`;
    case "weekdays":
      return interval === 1 ? "Weekdays" : `Every ${interval} weekdays`;
    case "weekly":
      return interval === 1 ? "Weekly" : `Every ${interval} weeks`;
    case "monthly":
      return interval === 1 ? "Monthly" : `Every ${interval} months`;
    case "yearly":
      return interval === 1 ? "Yearly" : `Every ${interval} years`;
    default: {
      const unknownFreq = String(rule.frequency);
      return interval === 1
        ? unknownFreq.charAt(0).toUpperCase() + unknownFreq.slice(1)
        : `Every ${interval} ${unknownFreq}`;
    }
  }
}

function formatRepeatCorePhrase(
  rule: Pick<
    RepeatRuleLike,
    "frequency" | "interval" | "weekdays" | "monthWeekday" | "monthLastDay"
  >,
): string {
  const interval = rule.interval ?? 1;
  if (rule.frequency === "weekly" && rule.weekdays && rule.weekdays.length > 0) {
    const ordered = normalizeWeekdayIndices(rule.weekdays).map(
      (idx) => WEEKDAY_SHORT[REPEAT_WEEKDAYS[idx] as RepeatWeekday],
    );
    const list = joinWithAnd(ordered);
    return interval === 1 ? `Every ${list}` : `Every ${interval} weeks on ${list}`;
  }
  if (rule.frequency === "monthly" && rule.monthLastDay) {
    const base = interval === 1 ? "Monthly" : `Every ${interval} months`;
    return `${base} on the last day`;
  }
  if (rule.frequency === "monthly" && rule.monthWeekday) {
    const base = interval === 1 ? "Monthly" : `Every ${interval} months`;
    const ord = ORDINAL_WEEK_WORDS[rule.monthWeekday.week];
    const day = WEEKDAY_FULL[rule.monthWeekday.weekday];
    return `${base} on the ${ord} ${day}`;
  }
  return formatRepeatIntervalLabel(rule);
}

/**
 * Concise plain-language label for badges, quick-capture previews, and CLI output.
 * Preserves exact existing strings for plain daily/weekdays/weekly/monthly rules.
 */
export function formatRepeatRuleLabel(
  rule: Pick<
    RepeatRuleLike,
    | "frequency"
    | "interval"
    | "weekdays"
    | "monthWeekday"
    | "monthLastDay"
    | "until"
    | "count"
    | "breaks"
  >,
  options: { refYear?: number } = {},
): string {
  const parts: string[] = [formatRepeatCorePhrase(rule)];
  if (typeof rule.count === "number" && Number.isInteger(rule.count)) {
    parts.push(rule.count === 1 ? "last time" : `${rule.count} times`);
  }
  if (rule.until) {
    parts.push(`until ${formatRepeatDate(rule.until, options.refYear)}`);
  }
  if (rule.breaks && rule.breaks.length > 0) {
    if (rule.breaks.length <= 2) {
      const formatted = rule.breaks.map((b) => formatRepeatBreakRange(b, options.refYear));
      parts.push(`not ${joinWithAnd(formatted)}`);
    } else {
      parts.push(`${rule.breaks.length} breaks`);
    }
  }
  return parts.join(", ");
}

/** Full plain-language sentence/phrase for History diffs and MCP agents (`inWords`). */
export function formatRepeatRuleDescription(
  rule: RepeatRuleLike,
  options: { refYear?: number } = {},
): string {
  const parts: string[] = [formatRepeatCorePhrase(rule)];
  if (rule.from === "completion") {
    parts.push("counted from the day it is done");
  }
  if (typeof rule.count === "number" && Number.isInteger(rule.count)) {
    parts.push(rule.count === 1 ? "last time" : `${rule.count} times`);
  }
  if (rule.until) {
    parts.push(`until ${formatRepeatDate(rule.until, options.refYear)}`);
  }
  if (rule.breaks && rule.breaks.length > 0) {
    const formatted = rule.breaks.map((b) => formatRepeatBreakRange(b, options.refYear));
    parts.push(`not ${joinWithAnd(formatted)}`);
  }
  return parts.join(", ");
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
