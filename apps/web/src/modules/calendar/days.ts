import { formatDateRange, mondayOf, shiftDateKey } from "@b4work/contracts/date";

/** How much time the calendar shows at once. */
export type Range = "month" | "week";

export interface Period {
  range: Range;
  /** Whole weeks, from Monday to Sunday. Those of a month can have days of the months around it. */
  weeks: string[][];
  /** The first and the last day in these weeks. */
  from: string;
  to: string;
  /** "December 2026" or "Dec 21 – 27". */
  name: string;
  /** Whether a day belongs to it, and not to the month before or after. */
  has: (dateKey: string) => boolean;
}

const firstOfMonth = (dateKey: string): string => `${dateKey.slice(0, 7)}-01`;
const firstOfNextMonth = (dateKey: string): string =>
  firstOfMonth(shiftDateKey(firstOfMonth(dateKey), 31));

const weekFrom = (monday: string): string[] =>
  Array.from({ length: 7 }, (_, day) => shiftDateKey(monday, day));

/** The month or the week that a day is in. */
export function periodOf(range: Range, dateKey: string): Period {
  if (range === "week") {
    const from = mondayOf(dateKey);
    const to = shiftDateKey(from, 6);
    return {
      range,
      weeks: [weekFrom(from)],
      from,
      to,
      name: formatDateRange(from, to),
      has: (day) => day >= from && day <= to,
    };
  }
  const first = firstOfMonth(dateKey);
  const next = firstOfNextMonth(dateKey);
  const from = mondayOf(first);
  const weeks: string[][] = [];
  for (let monday = from; monday < next; monday = shiftDateKey(monday, 7)) {
    weeks.push(weekFrom(monday));
  }
  return {
    range,
    weeks,
    from,
    to: shiftDateKey(from, weeks.length * 7 - 1),
    name: new Date(`${first}T12:00`).toLocaleDateString(undefined, {
      month: "long",
      year: "numeric",
    }),
    has: (day) => day >= first && day < next,
  };
}

/** The day to go to for the period before or after: today if that is in it, or its first day. */
export function stepTo(range: Range, dateKey: string, by: -1 | 1, todayKey: string): string {
  const { from } = periodOf("week", dateKey);
  const first =
    range === "week"
      ? shiftDateKey(from, by * 7)
      : by > 0
        ? firstOfNextMonth(dateKey)
        : firstOfMonth(shiftDateKey(firstOfMonth(dateKey), -1));
  return periodOf(range, first).has(todayKey) ? todayKey : first;
}
