import type { HabitWithProgress } from "@b4work/contracts";
import {
  describeHabitWeek,
  formatHabitDailyProgress,
  roundHabitValue,
} from "@b4work/contracts/habits";
import { Check, Plus } from "lucide-react";
import { type CSSProperties, useState } from "react";
import { useLogHabit } from "./useLogHabit.ts";

/** Habits to check off (or add daily amounts to) for one day. */
export function HabitChecks(props: { habits: readonly HabitWithProgress[]; dateKey: string }) {
  const { dateKey } = props;
  const { log, latest } = useLogHabit();
  return (
    <div className="@container">
      <div className="grid gap-2 @xl:grid-cols-2">
        {props.habits.map((entry) =>
          entry.habit.dailyTarget != null ? (
            <NumericHabitCheck
              key={entry.habit.id}
              entry={entry}
              dateKey={dateKey}
              log={log}
              latest={latest}
            />
          ) : (
            <YesNoHabitCheck
              key={entry.habit.id}
              entry={entry}
              dateKey={dateKey}
              log={log}
              latest={latest}
            />
          ),
        )}
      </div>
    </div>
  );
}

function YesNoHabitCheck(props: {
  entry: HabitWithProgress;
  dateKey: string;
  log: ReturnType<typeof useLogHabit>["log"];
  latest: ReturnType<typeof useLogHabit>["latest"];
}) {
  const { entry, dateKey, log, latest } = props;
  const { habit, completedToday, completedThisWeek } = entry;
  const { completed } = latest(habit.id, { dateKey, completed: completedToday });
  const goal = entry.targetThisWeek ?? habit.targetPerWeek;
  return (
    <button
      type="button"
      aria-pressed={completed}
      onClick={() => log({ habitId: habit.id, dateKey, completed: !completed })}
      className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2.5 text-left focus-visible:outline-hidden hover:border-border-strong focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span
        className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border-2 border-(color:--habit-color) ${
          completed
            ? "bg-(--habit-color) forced-colors:border-[Highlight] forced-colors:bg-[Highlight]"
            : "forced-colors:border-[ButtonText]"
        }`}
        style={{ "--habit-color": habit.color } as CSSProperties}
      >
        {completed && (
          <Check
            className="h-3 w-3 text-zinc-950 forced-colors:text-[HighlightText]"
            strokeWidth={3}
          />
        )}
      </span>
      <span
        className={`b4-bidi min-w-0 flex-1 truncate text-sm ${
          completed ? "text-ink-secondary" : "text-ink-primary"
        }`}
      >
        {habit.title}
      </span>
      {goal > 0 && (
        <span
          title={describeHabitWeek(entry).join(" · ")}
          className="shrink-0 text-xs text-ink-muted tabular-nums"
        >
          {Math.min(completedThisWeek, goal)} of {goal}
        </span>
      )}
    </button>
  );
}

function NumericHabitCheck(props: {
  entry: HabitWithProgress;
  dateKey: string;
  log: ReturnType<typeof useLogHabit>["log"];
  latest: ReturnType<typeof useLogHabit>["latest"];
}) {
  const { entry, dateKey, log, latest } = props;
  const { habit, completedToday, valueToday } = entry;
  const dailyTarget = habit.dailyTarget as number;
  const day = latest(
    habit.id,
    { dateKey, completed: completedToday, value: valueToday ?? 0 },
    dailyTarget,
  );
  const currentValue = day.value ?? 0;
  const hasPartial = !day.completed && currentValue > 0;
  const [addText, setAddText] = useState("");

  function submitAdd(): void {
    const trimmed = addText.trim();
    const delta = trimmed === "" ? 1 : Number(trimmed);
    if (!Number.isFinite(delta) || delta <= 0) {
      setAddText("");
      return;
    }
    const nextValue = roundHabitValue(Math.min(1_000_000, currentValue + delta));
    log({ habitId: habit.id, dateKey, value: nextValue });
    setAddText("");
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-2 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2">
      <button
        type="button"
        aria-pressed={day.completed}
        aria-label={`${habit.title}, ${formatHabitDailyProgress(currentValue, dailyTarget, habit.unit)}`}
        onClick={() => log({ habitId: habit.id, dateKey, completed: !day.completed })}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
      >
        <span
          className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border-2 border-(color:--habit-color) ${
            day.completed
              ? "bg-(--habit-bg) forced-colors:border-[Highlight] forced-colors:bg-[Highlight]"
              : hasPartial
                ? "bg-(--habit-bg) forced-colors:border-[ButtonText]"
                : "forced-colors:border-[ButtonText]"
          }`}
          style={
            {
              "--habit-color": habit.color,
              ...(day.completed
                ? { "--habit-bg": habit.color }
                : hasPartial
                  ? { "--habit-bg": `${habit.color}45` }
                  : {}),
            } as CSSProperties
          }
        >
          {day.completed && (
            <Check
              className="h-3 w-3 text-zinc-950 forced-colors:text-[HighlightText]"
              strokeWidth={3}
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={`b4-bidi block truncate text-sm ${
              day.completed ? "text-ink-secondary" : "text-ink-primary"
            }`}
          >
            {habit.title}
          </span>
          <span
            title={describeHabitWeek(entry).join(" · ")}
            className="block text-xs text-ink-muted tabular-nums"
          >
            {formatHabitDailyProgress(currentValue, dailyTarget, habit.unit)}
          </span>
        </span>
      </button>
      <form
        className="flex shrink-0 items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          submitAdd();
        }}
      >
        <input
          type="text"
          inputMode="decimal"
          placeholder="Add"
          aria-label={`Add amount for ${habit.title}`}
          value={addText}
          onChange={(e) => setAddText(e.target.value)}
          className="w-16 rounded border border-border-subtle bg-surface-card px-2 py-1 text-xs text-ink-primary tabular-nums placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
        />
        <button
          type="submit"
          aria-label={`Add to ${habit.title}`}
          title={addText.trim() ? `Add ${addText.trim()}` : "Add 1"}
          className="inline-flex h-7 w-7 items-center justify-center rounded border border-border-strong bg-surface-card text-ink-primary hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </form>
    </div>
  );
}
