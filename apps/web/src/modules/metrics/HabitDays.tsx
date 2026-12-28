import type { MetricsSummary } from "@b4work/contracts";
import { Link } from "@tanstack/react-router";
import { EachHabit, SideBySide, WeekdayAverages } from "./Breakdown.tsx";
import { DayChart } from "./DayChart.tsx";
import { bucketDays, type Series, type Wording } from "./figures.ts";

const SERIES: Series[] = [
  { name: "Habits done", color: "bg-accent", of: ({ habitsDone }) => habitsDone },
];
const WORDING: Wording = {
  short: (value) => String(Math.round(value * 10) / 10),
  long: (value) => `${value} done`,
};

export function HabitDays(props: {
  summary: MetricsSummary;
  todayKey: string;
  /** Without the page for all habits, they are only on in some Spaces. */
  hasPage: boolean;
  isSpaceFiltered?: boolean;
}) {
  const { days, habits } = props.summary;
  if (habits.length === 0) {
    return (
      <p className="text-sm text-ink-secondary">
        {props.isSpaceFiltered ? "No habits in this Space yet." : "You have no habits yet."}{" "}
        {props.hasPage && (
          <Link to="/habits" className="text-link">
            Start one
          </Link>
        )}
      </p>
    );
  }
  return (
    <>
      <DayChart
        days={days}
        series={SERIES}
        wording={WORDING}
        todayKey={props.todayKey}
        atLeast={habits.length * bucketDays(days)}
      />
      <SideBySide>
        <EachHabit title="Each habit" habits={habits} hasPage={props.hasPage} />
        <WeekdayAverages days={days} series={SERIES} wording={WORDING} />
      </SideBySide>
    </>
  );
}
