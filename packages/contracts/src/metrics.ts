import { diffDateKeys, formatDuration, shiftDateKey } from "./date.ts";
import type { MetricsTotals } from "./index.ts";
import { countOf } from "./words.ts";

/** Largest number of days Metrics can summarize in a single request (covers two full years). */
export const MAX_METRICS_DAYS = 732;

/** Returns every YYYY-MM-DD calendar day from `from` through `to` (inclusive), oldest first. */
export function dateKeysInRange(from: string, to: string, maxDays?: number): string[] {
  const count = diffDateKeys(from, to) + 1;
  if (count <= 0) return [];
  if (maxDays !== undefined && count > maxDays) {
    throw new RangeError(`Date range of ${count} days exceeds the maximum of ${maxDays} days.`);
  }
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(shiftDateKey(from, i));
  }
  return out;
}

/** First and last day of a 1-indexed calendar month (`month1` in `1..12`). */
export function monthRange(year: number, month1: number): { from: string; to: string } {
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const ym = `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}`;
  return {
    from: `${ym}-01`,
    to: `${ym}-${String(lastDay).padStart(2, "0")}`,
  };
}

/** First and last day of a calendar year. */
export function yearRange(year: number): { from: string; to: string } {
  const y = String(year).padStart(4, "0");
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

/** Whether `[from, to]` is an exact single calendar month (`YYYY-MM-01` .. month end). */
export function isFullMonthRange(from: string, to: string): boolean {
  if (!from.endsWith("-01")) return false;
  const year = Number(from.slice(0, 4));
  const month1 = Number(from.slice(5, 7));
  if (!year || !month1) return false;
  return monthRange(year, month1).to === to;
}

/** Whether `[from, to]` is an exact full calendar year (`YYYY-01-01` .. `YYYY-12-31`). */
export function isFullYearRange(from: string, to: string): boolean {
  if (!from.endsWith("-01-01") || !to.endsWith("-12-31")) return false;
  return from.slice(0, 4) === to.slice(0, 4);
}

/**
 * The preceding comparison period for `[from, to]`:
 * - Full calendar month -> previous calendar month (e.g. Nov 1–30 -> Oct 1–31).
 * - Full calendar year -> previous calendar year (e.g. 2025 -> 2024).
 * - Any other range of N days -> the N days right before `from`.
 */
export function previousMetricsPeriod(from: string, to: string): { from: string; to: string } {
  if (isFullYearRange(from, to)) {
    return yearRange(Number(from.slice(0, 4)) - 1);
  }
  if (isFullMonthRange(from, to)) {
    const year = Number(from.slice(0, 4));
    const month1 = Number(from.slice(5, 7));
    return month1 === 1 ? monthRange(year - 1, 12) : monthRange(year, month1 - 1);
  }
  const span = Math.max(1, diffDateKeys(from, to) + 1);
  return { from: shiftDateKey(from, -span), to: shiftDateKey(from, -1) };
}

/** What got done: "5 items done, 2 of them by agents" and "1h 15m of focus time". */
export function describeWork(total: MetricsTotals): string[] {
  const { itemsDone, itemsDoneByAgents, focusMinutes } = total;
  const words: string[] = [];
  if (itemsDone > 0) {
    const byAgents =
      itemsDoneByAgents === 0
        ? ""
        : itemsDoneByAgents < itemsDone
          ? `, ${itemsDoneByAgents} of them by agents`
          : itemsDone === 1
            ? " by an agent"
            : ", all of them by agents";
    words.push(`${countOf(itemsDone, "item")} done${byAgents}`);
  }
  if (focusMinutes > 0) words.push(`${formatDuration(focusMinutes)} of focus time`);
  return words;
}
