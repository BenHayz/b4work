import { shiftDateKey } from "./date.ts";

export interface RepeatRuleLike {
  frequency: "daily" | "weekdays" | "weekly" | "monthly";
  interval: number;
  from: "scheduled" | "completion";
}

function parseDateKeyParts(dateKey: string): [number, number, number] {
  const parts = dateKey.split("-").map(Number);
  return [parts[0] ?? 2026, parts[1] ?? 1, parts[2] ?? 1];
}

function formatParts(year: number, month1: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function diffDateKeys(fromKey: string, toKey: string): number {
  const [y1, m1, d1] = parseDateKeyParts(fromKey);
  const [y2, m2, d2] = parseDateKeyParts(toKey);
  const utcA = Date.UTC(y1, m1 - 1, d1);
  const utcB = Date.UTC(y2, m2 - 1, d2);
  return Math.round((utcB - utcA) / 86_400_000);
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
 * The days in a time on which an item comes back after the one it is on now, if it gets done in time.
 * Nobody can know them for an item that repeats from the day it was done.
 */
export function comingDates(
  item: {
    scheduledFor: string | null;
    dueAt: string | null;
    repeatRule: RepeatRuleLike | null;
    meta: Record<string, unknown>;
  },
  time: { from: string; to: string; todayKey: string },
): string[] {
  const rule = item.repeatRule;
  const day = item.scheduledFor ?? item.dueAt?.slice(0, 10);
  if (rule?.from !== "scheduled" || !day) return [];
  const { recurrenceAnchorDay } = item.meta;
  // The 31st stays the 31st, also after a month with fewer days
  const anchorDay =
    typeof recurrenceAnchorDay === "number" ? recurrenceAnchorDay : Number(day.slice(8));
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
    next = computeNextOccurrenceDate(rule, next, { anchorDay });
  }
  return dates;
}

export function shiftIsoByDays(iso: string, deltaDays: number): string {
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
