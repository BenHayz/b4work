import { Link } from "@tanstack/react-router";
import { dayInWords, formatMonthDay } from "../../lib/date.ts";
import type { CalendarContext } from "./context.ts";

/** The number of a day, which leads to its own page. */
export function DayLink(props: {
  dateKey: string;
  context: Pick<CalendarContext, "todayKey" | "hasDayPages">;
  /** For a day of another month. */
  isQuiet: boolean;
}) {
  const { dateKey } = props;
  const { todayKey, hasDayPages } = props.context;
  const isToday = dateKey === todayKey;
  const number = Number(dateKey.slice(8));
  // The first day of another month says which month that is
  const text = number === 1 && props.isQuiet ? formatMonthDay(dateKey) : number;
  const look = `inline-flex min-h-6 min-w-6 items-center justify-center rounded-full px-1 py-0.5 text-xs ${
    isToday
      ? "bg-accent font-medium text-white forced-colors:border-2 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:font-bold forced-colors:text-[HighlightText]"
      : props.isQuiet
        ? "text-ink-muted"
        : "text-ink-primary"
  }`;
  const current = isToday ? "date" : undefined;
  if (!hasDayPages) {
    return (
      <span aria-current={current} className={look}>
        {text}
      </span>
    );
  }
  return (
    <Link
      to="/today"
      search={isToday ? {} : { date: dateKey }}
      aria-current={current}
      aria-label={`Open ${dayInWords(dateKey, todayKey)}`}
      title="Open this day"
      className={`${look} focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
        isToday ? "hover:bg-accent-hover" : "hover:bg-surface-hover"
      }`}
    >
      {text}
    </Link>
  );
}
