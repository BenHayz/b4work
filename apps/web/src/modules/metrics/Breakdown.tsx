import type { MetricsDay, MetricsHabit, MetricsSpace, MetricsTotals } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Bidi } from "../../ui/BidiText.tsx";
import { Section } from "../../ui/Section.tsx";
import { type Bar, BarList } from "./BarList.tsx";
import { averageByWeekday, type Series, type Wording } from "./figures.ts";

/** Parts of the page that fit beside each other where there is room. */
export function SideBySide(props: { children: ReactNode }) {
  return (
    <div className="grid items-start gap-6 @2xl:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]">
      {props.children}
    </div>
  );
}

export function BarSection(props: { title: string; action?: ReactNode; bars: readonly Bar[] }) {
  return (
    <Section title={props.title} action={props.action}>
      <div className="rounded-lg border border-border-subtle bg-surface-elevated p-4">
        <BarList bars={props.bars} />
      </div>
    </Section>
  );
}

/** On how many of its days each habit was done. */
export function EachHabit(props: {
  title: string;
  habits: readonly MetricsHabit[];
  /** Without the page for all habits, they are only on in some Spaces. */
  hasPage: boolean;
}) {
  return (
    <BarSection
      title={props.title}
      action={
        props.hasPage && (
          <Link to="/habits" className="text-link text-xs">
            Open Habits
          </Link>
        )
      }
      bars={props.habits.map(({ id, title, color, daysDone, daysPlanned }) => ({
        key: id,
        name: <WithDot color={color} name={title} />,
        parts: [
          {
            value: daysPlanned > 0 ? Math.min(daysDone, daysPlanned) : daysDone,
            color: "bg-accent",
          },
        ],
        full: Math.max(daysPlanned, daysDone),
        text:
          daysPlanned === 0 && daysDone === 0
            ? "On break"
            : daysPlanned === 0
              ? countOf(daysDone, "day")
              : `${daysDone} of ${countOf(daysPlanned, "day")}`,
      }))}
    />
  );
}

/** What a Monday, a Tuesday and so on come to. Omitted for ranges shorter than a week. */
export function WeekdayAverages(props: {
  days: readonly MetricsDay[];
  series: readonly Series[];
  wording: Wording;
}) {
  const { series, wording } = props;
  if (props.days.length < 7) return null;
  return (
    <BarSection
      title="Average by weekday"
      bars={averageByWeekday(props.days, series).map(({ name, values }) => ({
        key: name,
        name,
        parts: toParts(series, values),
        text: wording.short(values.reduce((sum, value) => sum + value, 0)),
      }))}
    />
  );
}

/** What each Space has of it. Clicking a Space filters Metrics to that Space. */
export function BySpace(props: {
  spaces: readonly MetricsSpace[];
  series: ReadonlyArray<Series<MetricsTotals>>;
  wording: Wording;
  hide?: boolean;
  onSelectSpace?: (spaceId: string | null) => void;
}) {
  const { series, wording, hide, onSelectSpace } = props;
  if (hide) return null;
  const rows = props.spaces
    .map(({ space, ...totals }) => {
      const values = series.map(({ of }) => of(totals));
      return { space, values, total: values.reduce((sum, value) => sum + value, 0) };
    })
    .filter(({ total }) => total > 0)
    .sort((a, b) => b.total - a.total);
  if (rows.length < 2 && !rows[0]?.space) return null;
  return (
    <BarSection
      title="By Space"
      bars={rows.map(({ space, values, total }) => ({
        key: space?.id ?? "",
        name: space ? (
          <>
            <WithDot color={space.color} name={space.name} />
            {space.archivedAt && <span className="ml-1.5 text-2xs text-ink-muted">(archived)</span>}
          </>
        ) : (
          "No Space"
        ),
        parts: toParts(series, values),
        text: wording.short(total),
        onClick: onSelectSpace ? () => onSelectSpace(space?.id ?? null) : undefined,
      }))}
    />
  );
}

/** A name with the color that it has everywhere. */
export function WithDot(props: { color: string; name: string }) {
  return (
    <>
      <span
        className="mr-1.5 inline-block h-2 w-2 rounded-full"
        style={{ backgroundColor: props.color }}
      />
      <Bidi className="b4-bidi">{props.name}</Bidi>
    </>
  );
}

function toParts(series: ReadonlyArray<{ color: string }>, values: readonly number[]) {
  return series.map(({ color }, index) => ({ color, value: values[index] ?? 0 }));
}
