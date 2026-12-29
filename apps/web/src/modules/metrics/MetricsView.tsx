import type { MetricsSummary, ModuleId } from "@b4work/contracts";
import {
  diffDateKeys,
  formatDateRange,
  formatDuration,
  shiftDateKey,
} from "@b4work/contracts/date";
import {
  isFullMonthRange,
  isFullYearRange,
  MAX_METRICS_DAYS,
  monthRange,
  yearRange,
} from "@b4work/contracts/metrics";
import { countOf } from "@b4work/contracts/words";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  type LucideIcon,
  Repeat,
  Timer,
  X,
} from "lucide-react";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LoadError } from "../../ui/LoadError.tsx";
import type { ModuleRouteProps } from "../types.ts";
import { WithDot } from "./Breakdown.tsx";
import { FocusTime } from "./FocusTime.tsx";
import { HabitDays } from "./HabitDays.tsx";
import { ItemsDone } from "./ItemsDone.tsx";

const PERIODS = [
  { value: "14", label: "2 weeks" },
  { value: "28", label: "4 weeks" },
  { value: "84", label: "12 weeks" },
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "this_year", label: "This year" },
  { value: "last_year", label: "Last year" },
  { value: "custom", label: "Custom" },
] as const;
type Period = (typeof PERIODS)[number]["value"];

const readPeriod = (stored: unknown): Period =>
  PERIODS.find(({ value }) => value === stored)?.value ?? "14";

type Topic = "items" | "focus" | "habits";

const readTopic = (stored: unknown): Topic =>
  stored === "focus" || stored === "habits" ? stored : "items";

const ALL_SPACES = "__all__";
const NO_SPACE = "__none__";

interface MetricsWindow {
  from: string;
  to: string;
  /** Non-null only for rolling 2/4/12 weeks ending today (preserves legacy `/api/metrics?days=`). */
  rollingDays: number | null;
  label: string;
  emptyPeriodPhrase: string;
  tileCurrentPhrase: string;
  tileComparePhrase: string;
  canStepForward: boolean;
  isShifted: boolean;
}

function formatMonthYear(dateKey: string): string {
  return new Date(`${dateKey.slice(0, 7)}-15T12:00`).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function resolveMetricsWindow(
  period: Period,
  offset: number,
  customRange: { from: string; to: string },
  todayKey: string,
): MetricsWindow {
  const todayYear = Number(todayKey.slice(0, 4)) || 2026;
  const todayMonth1 = Number(todayKey.slice(5, 7)) || 1;

  if (period === "14" || period === "28" || period === "84") {
    const daysCount = Number(period);
    const safeOffset = Math.min(0, offset);
    const to = shiftDateKey(todayKey, safeOffset * daysCount);
    const from = shiftDateKey(to, -(daysCount - 1));
    const weeksLabel = countOf(daysCount / 7, "week");
    const rangeLabel = formatDateRange(from, to);
    return {
      from,
      to,
      rollingDays: safeOffset === 0 ? daysCount : null,
      label: rangeLabel,
      emptyPeriodPhrase: safeOffset === 0 ? `in the last ${weeksLabel}` : `in ${rangeLabel}`,
      tileCurrentPhrase: safeOffset === 0 ? `in the last ${weeksLabel}` : `in ${rangeLabel}`,
      tileComparePhrase: `in the ${weeksLabel} before`,
      canStepForward: safeOffset < 0,
      isShifted: safeOffset < 0,
    };
  }

  if (period === "this_month" || period === "last_month") {
    const todayMonthIndex = todayYear * 12 + (todayMonth1 - 1);
    const baseOffset = period === "last_month" ? -1 : 0;
    const targetMonthIndex = Math.min(todayMonthIndex, todayMonthIndex + baseOffset + offset);
    const year = Math.floor(targetMonthIndex / 12);
    const month1 = (((targetMonthIndex % 12) + 12) % 12) + 1;
    const { from, to: monthEnd } = monthRange(year, month1);
    const to = monthEnd > todayKey ? todayKey : monthEnd;
    const label = formatMonthYear(from);
    const span = Math.max(1, diffDateKeys(from, to) + 1);
    const fullMonth = isFullMonthRange(from, to);
    return {
      from,
      to,
      rollingDays: null,
      label,
      emptyPeriodPhrase: `in ${label}`,
      tileCurrentPhrase: `in ${label}`,
      tileComparePhrase: fullMonth
        ? "in the month before"
        : `in the ${countOf(span, "day")} before`,
      canStepForward: targetMonthIndex < todayMonthIndex,
      isShifted: offset !== 0,
    };
  }

  if (period === "this_year" || period === "last_year") {
    const baseOffset = period === "last_year" ? -1 : 0;
    const year = Math.min(todayYear, todayYear + baseOffset + offset);
    const { from, to: yearEnd } = yearRange(year);
    const to = yearEnd > todayKey ? todayKey : yearEnd;
    const label = String(year);
    const span = Math.max(1, diffDateKeys(from, to) + 1);
    const fullYear = isFullYearRange(from, to);
    return {
      from,
      to,
      rollingDays: null,
      label,
      emptyPeriodPhrase: `in ${label}`,
      tileCurrentPhrase: `in ${label}`,
      tileComparePhrase: fullYear ? `in ${year - 1}` : `in the ${countOf(span, "day")} before`,
      canStepForward: year < todayYear,
      isShifted: offset !== 0,
    };
  }

  // Custom date range
  let from = customRange.from;
  const to = customRange.to > todayKey ? todayKey : customRange.to;
  if (from > to) from = to;
  const span = diffDateKeys(from, to) + 1;
  if (span > MAX_METRICS_DAYS) {
    from = shiftDateKey(to, -(MAX_METRICS_DAYS - 1));
  }
  const effectiveSpan = Math.max(1, diffDateKeys(from, to) + 1);
  const label = formatDateRange(from, to);
  return {
    from,
    to,
    rollingDays: null,
    label,
    emptyPeriodPhrase: `from ${label}`,
    tileCurrentPhrase: `in ${label}`,
    tileComparePhrase: isFullYearRange(from, to)
      ? `in ${Number(from.slice(0, 4)) - 1}`
      : isFullMonthRange(from, to)
        ? "in the month before"
        : `in the ${countOf(effectiveSpan, "day")} before`,
    canStepForward: to < todayKey,
    isShifted: false,
  };
}

/** Three numbers about the chosen period, and what is behind the one that is picked. */
export default function MetricsView(props: ModuleRouteProps) {
  const { bootstrap, onOpenItem } = props;
  const todayKey = useTodayDateKey();
  const [period, setStoredPeriod] = useStoredState("b4work-metrics-period", readPeriod);
  const [picked, setPicked] = useStoredState("b4work-metrics-topic", readTopic);
  const [offset, setOffset] = useState(0);
  const [customRange, setCustomRange] = useState<{ from: string; to: string }>(() => ({
    from: shiftDateKey(todayKey, -29),
    to: todayKey,
  }));
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null | undefined>(undefined);
  const periodRadioName = useId();

  const win = resolveMetricsWindow(period, offset, customRange, todayKey);
  const useRollingEndpoint = win.rollingDays !== null && selectedSpaceId === undefined;
  const { data, isError, refetch } = useQuery({
    queryKey: useRollingEndpoint
      ? queryKeys.metrics(win.rollingDays as number, todayKey)
      : queryKeys.metricsRange(win.from, win.to, todayKey, selectedSpaceId),
    queryFn: () =>
      useRollingEndpoint
        ? api.getMetrics(win.rollingDays as number, todayKey)
        : api.getMetrics({
            from: win.from,
            to: win.to,
            dateKey: todayKey,
            spaceId: selectedSpaceId,
          }),
    placeholderData: keepPreviousData,
  });

  function selectPeriod(next: Period) {
    if (next === "custom" && period !== "custom") {
      setCustomRange({ from: win.from, to: win.to });
    }
    setStoredPeriod(next);
    setOffset(0);
  }

  function stepPeriod(by: -1 | 1) {
    if (by > 0 && !win.canStepForward) return;
    if (period === "custom") {
      const span = Math.max(1, diffDateKeys(win.from, win.to) + 1);
      if (by < 0) {
        setCustomRange({
          from: shiftDateKey(win.from, -span),
          to: shiftDateKey(win.to, -span),
        });
      } else {
        const nextTo = shiftDateKey(win.to, span);
        const clampedTo = nextTo > todayKey ? todayKey : nextTo;
        setCustomRange({
          from: shiftDateKey(clampedTo, -(span - 1)),
          to: clampedTo,
        });
      }
      return;
    }
    setOffset((prev) => prev + by);
  }

  function updateCustomFrom(nextFrom: string) {
    if (!nextFrom) return;
    const clampedFrom = nextFrom > todayKey ? todayKey : nextFrom;
    let nextTo = customRange.to;
    if (clampedFrom > nextTo) nextTo = clampedFrom;
    if (diffDateKeys(clampedFrom, nextTo) + 1 > MAX_METRICS_DAYS) {
      nextTo = shiftDateKey(clampedFrom, MAX_METRICS_DAYS - 1);
      if (nextTo > todayKey) nextTo = todayKey;
    }
    setCustomRange({ from: clampedFrom, to: nextTo });
  }

  function updateCustomTo(nextTo: string) {
    if (!nextTo) return;
    const clampedTo = nextTo > todayKey ? todayKey : nextTo;
    let nextFrom = customRange.from;
    if (nextFrom > clampedTo) nextFrom = clampedTo;
    if (diffDateKeys(nextFrom, clampedTo) + 1 > MAX_METRICS_DAYS) {
      nextFrom = shiftDateKey(clampedTo, -(MAX_METRICS_DAYS - 1));
    }
    setCustomRange({ from: nextFrom, to: clampedTo });
  }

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

  const selectedSpace =
    typeof selectedSpaceId === "string"
      ? (bootstrap.spaces.find(({ space }) => space.id === selectedSpaceId)?.space ?? null)
      : null;
  const isSpaceFiltered = selectedSpaceId !== undefined;

  const summary = data?.metrics;
  const tiles = summary
    ? describeSummary(summary, win).filter(
        ({ topic }) => topic === "items" || (topic === "focus" ? hasFocus : hasHabits),
      )
    : [];
  const topic = tiles.some((tile) => tile.topic === picked) ? picked : "items";

  return (
    <div className="@container mx-auto max-w-4xl space-y-6">
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="mb-1 text-xl font-semibold text-ink-primary">Metrics</h1>
            <p className="text-sm text-ink-secondary">{about}.</p>
          </div>
          {hasFocus && (
            <Link to="/review" className={QUIET_BUTTON}>
              Weekly review
            </Link>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset
            aria-label="Period"
            className="flex min-w-0 max-w-full flex-wrap gap-0.5 rounded-lg border border-border-subtle bg-surface-card p-0.5 text-xs dark:bg-surface-base"
          >
            {PERIODS.map(({ value, label }) => (
              <label
                key={value}
                className="relative flex items-center rounded-md px-2.5 py-1 font-medium text-ink-secondary transition-colors hover:text-ink-primary has-checked:bg-surface-elevated has-checked:text-ink-primary has-checked:shadow-xs has-checked:ring-1 has-checked:ring-border-subtle dark:has-checked:bg-surface-hover dark:has-checked:ring-border-strong/70 forced-colors:has-checked:bg-[Highlight] forced-colors:has-checked:text-[HighlightText] has-focus-visible:ring-2 has-focus-visible:ring-accent has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-surface-base"
              >
                <input
                  type="radio"
                  name={periodRadioName}
                  value={value}
                  checked={period === value}
                  onChange={() => selectPeriod(value)}
                  className="absolute inset-0 cursor-pointer appearance-none focus-visible:outline-hidden"
                />
                {label}
              </label>
            ))}
          </fieldset>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Previous period"
                title="Previous period"
                onClick={() => stepPeriod(-1)}
                className="rounded p-1.5 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span
                aria-live="polite"
                className="min-w-24 text-center font-medium text-ink-primary"
              >
                {win.label}
              </span>
              <button
                type="button"
                aria-label="Next period"
                title="Next period"
                disabled={!win.canStepForward}
                onClick={() => stepPeriod(1)}
                className="rounded p-1.5 text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-35"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            {win.isShifted && (
              <button type="button" onClick={() => setOffset(0)} className={QUIET_BUTTON}>
                Back to now
              </button>
            )}
            {bootstrap.spaces.length > 0 && (
              <select
                aria-label="Filter by Space"
                value={
                  selectedSpaceId === undefined
                    ? ALL_SPACES
                    : selectedSpaceId === null
                      ? NO_SPACE
                      : selectedSpaceId
                }
                onChange={(e) => {
                  const val = e.target.value;
                  setSelectedSpaceId(
                    val === ALL_SPACES ? undefined : val === NO_SPACE ? null : val,
                  );
                }}
                className="max-w-44 rounded-md border border-border-subtle bg-surface-card px-2 py-1 text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
              >
                <option value={ALL_SPACES}>All Spaces</option>
                {bootstrap.spaces.map(({ space }) => (
                  <option key={space.id} value={space.id}>
                    {space.archivedAt ? `${space.name} (archived)` : space.name}
                  </option>
                ))}
                <option value={NO_SPACE}>No Space</option>
              </select>
            )}
          </div>
        </div>

        {period === "custom" && (
          <div className="flex flex-wrap items-center gap-3 text-xs text-ink-secondary">
            <label className="flex items-center gap-1.5">
              <span>From</span>
              <input
                type="date"
                aria-label="From date"
                max={todayKey}
                value={win.from}
                onChange={(e) => updateCustomFrom(e.target.value)}
                className={`${FIELD} w-auto`}
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span>To</span>
              <input
                type="date"
                aria-label="To date"
                min={win.from}
                max={todayKey}
                value={win.to}
                onChange={(e) => updateCustomTo(e.target.value)}
                className={`${FIELD} w-auto`}
              />
            </label>
          </div>
        )}

        {isSpaceFiltered && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border-strong py-0.5 pr-1 pl-2.5 text-ink-primary">
              <span className="truncate">
                <span className="text-ink-secondary">Space:</span>{" "}
                {selectedSpace ? (
                  <WithDot color={selectedSpace.color} name={selectedSpace.name} />
                ) : (
                  <Bidi className="b4-bidi">No Space</Bidi>
                )}
              </span>
              <button
                type="button"
                aria-label="Clear Space filter"
                onClick={() => setSelectedSpaceId(undefined)}
                className="shrink-0 rounded-full p-0.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
            <button
              type="button"
              onClick={() => setSelectedSpaceId(undefined)}
              className={QUIET_BUTTON}
            >
              Show all Spaces
            </button>
          </div>
        )}
      </div>

      {summary ? (
        <>
          <Tiles tiles={tiles} picked={topic} onPick={setPicked} />
          {topic === "items" && (
            <ItemsDone
              summary={summary}
              todayKey={todayKey}
              withAgents={isInUse("agents")}
              emptyPeriodPhrase={win.emptyPeriodPhrase}
              isSpaceFiltered={isSpaceFiltered}
              onSelectSpace={setSelectedSpaceId}
              onOpenItem={onOpenItem}
            />
          )}
          {topic === "focus" && (
            <FocusTime
              summary={summary}
              todayKey={todayKey}
              spaces={bootstrap.spaces}
              emptyPeriodPhrase={win.emptyPeriodPhrase}
              spaceId={selectedSpaceId}
              onSelectSpace={setSelectedSpaceId}
              onOpenItem={onOpenItem}
            />
          )}
          {topic === "habits" && (
            <HabitDays
              summary={summary}
              todayKey={todayKey}
              isSpaceFiltered={isSpaceFiltered}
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

function describeSummary({ total, before, habits }: MetricsSummary, win: MetricsWindow): Tile[] {
  const compare = (earlier: number, text: string) =>
    earlier > 0 ? `${text} ${win.tileComparePhrase}` : win.tileCurrentPhrase;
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
