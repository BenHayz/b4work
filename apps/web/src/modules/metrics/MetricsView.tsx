import type { MetricsSummary, ModuleId } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, type LucideIcon, Repeat, Timer } from "lucide-react";
import { useId } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import type { ModuleRouteProps } from "../types.ts";
import { FocusTime } from "./FocusTime.tsx";
import { HabitDays } from "./HabitDays.tsx";
import { ItemsDone } from "./ItemsDone.tsx";

/** Whole weeks, so that there is as much of every weekday. */
const PERIODS = [
  { value: "14", label: "2 weeks" },
  { value: "28", label: "4 weeks" },
  { value: "84", label: "12 weeks" },
] as const;
type Period = (typeof PERIODS)[number]["value"];

const readPeriod = (stored: unknown): Period =>
  PERIODS.find(({ value }) => value === stored)?.value ?? "14";

type Topic = "items" | "focus" | "habits";

const readTopic = (stored: unknown): Topic =>
  stored === "focus" || stored === "habits" ? stored : "items";

/** Three numbers about the last weeks, and what is behind the one that is picked. */
export default function MetricsView(props: ModuleRouteProps) {
  const { bootstrap, onOpenItem } = props;
  const todayKey = useTodayDateKey();
  const [period, setPeriod] = useStoredState("b4work-metrics-period", readPeriod);
  const [picked, setPicked] = useStoredState("b4work-metrics-topic", readTopic);
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.metrics(Number(period), todayKey),
    queryFn: () => api.getMetrics(Number(period), todayKey),
    placeholderData: keepPreviousData,
  });

  // Some modules can be on in a few Spaces only. Their numbers count too.
  const isInUse = (id: ModuleId) =>
    bootstrap.modules.some((m) => m.manifest.id === id && m.globalMode !== "disabled");
  const hasFocus = isInUse("today");
  const hasHabits = isInUse("habits");
  const about = new Intl.ListFormat("en").format([
    "What got done",
    ...(hasFocus ? ["where your time went"] : []),
    ...(hasHabits ? ["how your habits are going"] : []),
  ]);

  const summary = data?.metrics;
  const tiles = summary
    ? describeSummary(summary).filter(
        ({ topic }) => topic === "items" || (topic === "focus" ? hasFocus : hasHabits),
      )
    : [];
  const topic = tiles.some((tile) => tile.topic === picked) ? picked : "items";

  return (
    <div className="@container mx-auto max-w-4xl space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="mb-1 text-xl font-semibold text-ink-primary">Metrics</h1>
          <p className="text-sm text-ink-secondary">{about}.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasFocus && (
            <Link to="/review" className={QUIET_BUTTON}>
              Weekly review
            </Link>
          )}
          <SegmentedControl label="Period" value={period} options={PERIODS} onChange={setPeriod} />
        </div>
      </div>

      {summary ? (
        <>
          <Tiles tiles={tiles} picked={topic} onPick={setPicked} />
          {topic === "items" && (
            <ItemsDone
              summary={summary}
              todayKey={todayKey}
              withAgents={isInUse("agents")}
              onOpenItem={onOpenItem}
            />
          )}
          {topic === "focus" && (
            <FocusTime
              summary={summary}
              todayKey={todayKey}
              spaces={bootstrap.spaces}
              onOpenItem={onOpenItem}
            />
          )}
          {topic === "habits" && (
            <HabitDays
              summary={summary}
              todayKey={todayKey}
              hasPage={bootstrap.modules.some(
                (m) => m.manifest.id === "habits" && m.effectiveEnabled,
              )}
            />
          )}
        </>
      ) : isError ? (
        <LoadError message="Could not load your metrics." onRetry={() => void refetch()} />
      ) : (
        <p className="text-sm text-ink-secondary">Loading...</p>
      )}
    </div>
  );
}

interface Tile {
  topic: Topic;
  icon: LucideIcon;
  label: string;
  value: string;
  detail: string;
}

function describeSummary({ days, total, before, habits }: MetricsSummary): Tile[] {
  const weeks = countOf(days.length / 7, "week");
  const compare = (earlier: number, text: string) =>
    earlier > 0 ? `${text} in the ${weeks} before` : `in the last ${weeks}`;
  const daysOf = (key: "daysDone" | "daysPlanned") =>
    habits.reduce((sum, habit) => sum + habit[key], 0);
  return [
    {
      topic: "items",
      icon: CheckCircle2,
      label: "Items done",
      value: String(total.itemsDone),
      detail: compare(before.itemsDone, String(before.itemsDone)),
    },
    {
      topic: "focus",
      icon: Timer,
      label: "Focus time",
      value: formatDuration(total.focusMinutes),
      detail: compare(before.focusMinutes, formatDuration(before.focusMinutes)),
    },
    {
      topic: "habits",
      icon: Repeat,
      label: "Habits",
      value: habits.length > 0 ? `${daysOf("daysDone")} of ${daysOf("daysPlanned")}` : "0",
      detail: habits.length > 0 ? `planned days of ${countOf(habits.length, "habit")}` : "none yet",
    },
  ];
}

/** The numbers. Each one is also the choice to see more about it. */
function Tiles(props: { tiles: readonly Tile[]; picked: Topic; onPick: (topic: Topic) => void }) {
  const name = useId();
  return (
    <fieldset aria-label="Show" className="grid gap-2 @xl:grid-cols-3 @xl:gap-3">
      {props.tiles.map(({ topic, icon: Icon, label, value, detail }) => (
        <label
          key={topic}
          className="relative grid grid-cols-[1fr_auto] items-center gap-x-3 rounded-lg border border-border-subtle bg-surface-elevated px-4 py-3 has-focus-visible:ring-2 has-focus-visible:ring-accent hover:border-border-strong has-checked:border-accent has-checked:bg-accent/10 forced-colors:has-checked:border-2 forced-colors:has-checked:border-[Highlight] forced-colors:has-checked:bg-[Highlight] forced-colors:has-checked:text-[HighlightText] forced-colors:has-checked:[&_span]:text-[HighlightText] @xl:grid-cols-1 @xl:gap-y-1"
        >
          {/* Covers its label, so it is what gets clicked */}
          <input
            type="radio"
            name={name}
            checked={topic === props.picked}
            onChange={() => props.onPick(topic)}
            className="absolute inset-0 cursor-pointer appearance-none focus-visible:outline-hidden"
          />
          <span className="flex items-center gap-1.5 text-xs text-ink-secondary">
            <Icon className="h-3.5 w-3.5" />
            {label}
          </span>
          <span className="col-start-2 row-span-2 row-start-1 text-2xl font-semibold text-ink-primary @xl:col-start-1 @xl:row-span-1 @xl:row-start-auto">
            {value}
          </span>
          <span className="text-xs text-ink-muted">{detail}</span>
        </label>
      ))}
    </fieldset>
  );
}
