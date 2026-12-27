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

/** More columns than this are too thin for a phone. */
const MAX_DAYS = 31;

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Whether the columns stand for a week each. */
export function isByWeek(days: readonly MetricsDay[]): boolean {
  return days.length > MAX_DAYS;
}

/** What the chart shows: every day, or every seven days when there are many. */
export function toColumns(
  days: readonly MetricsDay[],
  series: readonly Series[],
  todayKey: string,
): Column[] {
  const valuesOf = (some: readonly MetricsDay[]) => series.map(({ of }) => sum(some.map(of)));
  if (!isByWeek(days)) {
    const last = days.length - 1;
    return days.map((day, index) => {
      const { dateKey } = day;
      const isMonday = mondayOf(dateKey) === dateKey;
      const hasRoom = (last - index) / days.length > 0.13; // Or it would touch the last one
      return {
        dateKey,
        name: capitalize(dayInWords(dateKey, todayKey)),
        tick: index === last || (isMonday && hasRoom) ? nameShortly(dateKey, todayKey) : null,
        values: valuesOf([day]),
      };
    });
  }
  const weeks = Array.from({ length: Math.ceil(days.length / 7) }, (_, week) =>
    days.slice(week * 7, week * 7 + 7),
  );
  return weeks.map((week, index) => {
    const dateKey = week[0]?.dateKey ?? "";
    return {
      dateKey,
      name: formatDateRange(dateKey, shiftDateKey(dateKey, 6)),
      tick: index % 3 === 0 ? formatMonthDay(dateKey) : null,
      values: valuesOf(week),
    };
  });
}

function nameShortly(dateKey: string, todayKey: string): string {
  return dateKey === todayKey ? "Today" : formatMonthDay(dateKey);
}

/** What a Monday comes to on average, a Tuesday, and so on. */
export function averageByWeekday(days: readonly MetricsDay[], series: readonly Series[]) {
  return Array.from({ length: 7 }, (_, weekday) => {
    const same = days.filter(({ dateKey }) => diffDateKeys(mondayOf(dateKey), dateKey) === weekday);
    return {
      name: new Date(`${same[0]?.dateKey}T12:00`).toLocaleDateString(undefined, {
        weekday: "long",
      }),
      values: series.map(({ of }) => sum(same.map(of)) / same.length),
    };
  });
}

const COUNT_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const MINUTE_STEPS = [15, 30, 60, 120, 240, 480, 960, 1920];

/** Round numbers from 0 to at least `highest`, for the lines behind the columns. */
export function pickLines(highest: number, isTime: boolean): number[] {
  const steps = isTime ? MINUTE_STEPS : COUNT_STEPS;
  const step = steps.find((size) => highest / size <= 4) ?? Math.ceil(highest / 4);
  return Array.from({ length: Math.ceil(highest / step) + 1 }, (_, index) => index * step);
}
