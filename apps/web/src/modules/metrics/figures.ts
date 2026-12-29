import type { MetricsDay } from "@b4work/contracts";
import { formatDateRange, mondayOf, shiftDateKey } from "@b4work/contracts/date";
import { diffDateKeys } from "@b4work/contracts/recurrence";
import { capitalize } from "@b4work/contracts/words";
import { dayInWords, formatMonthDay } from "../../lib/date.ts";

/** One of the things that bars are made of, such as what agents did. */
export interface Series<From = MetricsDay> {
  name: string;
  /** The class with its color. */
  color: string;
  of: (from: From) => number;
}

/** How to say a number. */
export interface Wording {
  /** Beside a bar: "3", or "1h 15m". */
  short: (value: number) => string;
  /** On its own: "3 items", or "1h 15m". */
  long: (value: number) => string;
}

export interface Column {
  /** The first day in it. */
  dateKey: string;
  name: string;
  /** Under the chart. Most columns have none, so that there is room for the others. */
  tick: string | null;
  /** One for each series. */
  values: number[];
}

export type ChartBucket = "day" | "week" | "month";

/** More columns than this are too thin for a phone. */
const MAX_DAYS = 31;
/** Longer than ~4 months switches from weekly bars to monthly bars. */
const MAX_WEEKLY_DAYS = 120;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** How `days` are grouped into columns on the chart. */
export function bucketOf(days: readonly MetricsDay[]): ChartBucket {
  if (days.length > MAX_WEEKLY_DAYS) return "month";
  if (days.length > MAX_DAYS) return "week";
  return "day";
}

/** Whether the columns stand for a week each. */
export function isByWeek(days: readonly MetricsDay[]): boolean {
  return bucketOf(days) === "week";
}

/** Approximate days per chart bucket, for setting a sensible minimum chart height. */
export function bucketDays(days: readonly MetricsDay[]): number {
  const bucket = bucketOf(days);
  if (bucket === "month") return 30;
  if (bucket === "week") return 7;
  return 1;
}

/** What the chart shows: every day, every seven days, or every month for long ranges. */
export function toColumns(
  days: readonly MetricsDay[],
  series: readonly Series[],
  todayKey: string,
): Column[] {
  const valuesOf = (some: readonly MetricsDay[]) => series.map(({ of }) => sum(some.map(of)));
  const bucket = bucketOf(days);
  if (bucket === "day") {
    const last = days.length - 1;
    return days.map((day, index) => {
      const { dateKey } = day;
      const isMonday = mondayOf(dateKey) === dateKey;
      const hasRoom = days.length > 0 && (last - index) / days.length > 0.13; // Or it would touch the last one
      return {
        dateKey,
        name: capitalize(dayInWords(dateKey, todayKey)),
        tick: index === last || (isMonday && hasRoom) ? nameShortly(dateKey, todayKey) : null,
        values: valuesOf([day]),
      };
    });
  }
  if (bucket === "week") {
    const weeks = Array.from({ length: Math.ceil(days.length / 7) }, (_, week) =>
      days.slice(week * 7, week * 7 + 7),
    );
    return weeks.map((week, index) => {
      const dateKey = week[0]?.dateKey ?? "";
      const lastKey = week.at(-1)?.dateKey ?? shiftDateKey(dateKey, 6);
      return {
        dateKey,
        name: formatDateRange(dateKey, lastKey),
        tick: index % 3 === 0 ? formatMonthDay(dateKey) : null,
        values: valuesOf(week),
      };
    });
  }

  // Monthly grouping for spans > 120 days (such as full-year views)
  const monthOrder: string[] = [];
  const byMonth = new Map<string, MetricsDay[]>();
  for (const day of days) {
    const ym = day.dateKey.slice(0, 7);
    let list = byMonth.get(ym);
    if (!list) {
      list = [];
      byMonth.set(ym, list);
      monthOrder.push(ym);
    }
    list.push(day);
  }
  const tickStep = Math.max(1, Math.ceil(monthOrder.length / 6));
  const spansMultipleYears =
    monthOrder.length > 1 && monthOrder[0]?.slice(0, 4) !== monthOrder.at(-1)?.slice(0, 4);
  return monthOrder.map((ym, index) => {
    const group = byMonth.get(ym) ?? [];
    const dateKey = group[0]?.dateKey ?? `${ym}-01`;
    const sampleDate = new Date(`${ym}-15T12:00`);
    const name = sampleDate.toLocaleDateString(undefined, { month: "long", year: "numeric" });
    const shortTick = sampleDate.toLocaleDateString(undefined, {
      month: "short",
      ...(spansMultipleYears ? { year: "2-digit" } : {}),
    });
    return {
      dateKey,
      name,
      tick: index % tickStep === 0 ? shortTick : null,
      values: valuesOf(group),
    };
  });
}

function nameShortly(dateKey: string, todayKey: string): string {
  return dateKey === todayKey ? "Today" : formatMonthDay(dateKey);
}

/** A known Monday, used to localize weekday names even if a short custom range omits some weekdays. */
const REFERENCE_MONDAY = "2026-01-05";

/** What a Monday comes to on average, a Tuesday, and so on. */
export function averageByWeekday(days: readonly MetricsDay[], series: readonly Series[]) {
  return Array.from({ length: 7 }, (_, weekday) => {
    const same = days.filter(({ dateKey }) => diffDateKeys(mondayOf(dateKey), dateKey) === weekday);
    const labelDay = same[0]?.dateKey ?? shiftDateKey(REFERENCE_MONDAY, weekday);
    return {
      name: new Date(`${labelDay}T12:00`).toLocaleDateString(undefined, {
        weekday: "long",
      }),
      values: series.map(({ of }) => (same.length > 0 ? sum(same.map(of)) / same.length : 0)),
    };
  });
}

const COUNT_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const MINUTE_STEPS = [15, 30, 60, 120, 240, 480, 960, 1920, 3600, 7200, 14400, 28800, 57600];

/** Round numbers from 0 to at least `highest`, for the lines behind the columns. */
export function pickLines(highest: number, isTime: boolean): number[] {
  const steps = isTime ? MINUTE_STEPS : COUNT_STEPS;
  const step = steps.find((size) => highest / size <= 4) ?? Math.ceil(highest / 4);
  return Array.from({ length: Math.ceil(highest / step) + 1 }, (_, index) => index * step);
}
