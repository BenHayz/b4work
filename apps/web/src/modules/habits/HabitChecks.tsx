import type { HabitWithProgress } from "@b4work/contracts";
import { describeHabitWeek } from "@b4work/contracts/habits";
import { Check } from "lucide-react";
import { useLogHabit } from "./useLogHabit.ts";

/** Habits to check off for one day. */
export function HabitChecks(props: { habits: readonly HabitWithProgress[]; dateKey: string }) {
  const { dateKey } = props;
  const { log, latest } = useLogHabit();
  return (
    <div className="@container">
      <div className="grid gap-2 @xl:grid-cols-2">
        {props.habits.map((entry) => {
          const { habit, completedToday, completedThisWeek } = entry;
          const { completed } = latest(habit.id, { dateKey, completed: completedToday });
          const goal = habit.targetPerWeek;
          return (
            <button
              key={habit.id}
              type="button"
              aria-pressed={completed}
              onClick={() => log({ habitId: habit.id, dateKey, completed: !completed })}
              className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2.5 text-left focus-visible:outline-hidden hover:border-border-strong focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span
                className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border-2 ${
                  completed
                    ? "forced-colors:border-[Highlight] forced-colors:bg-[Highlight]"
                    : "forced-colors:border-[ButtonText]"
                }`}
                style={{
                  borderColor: habit.color,
                  backgroundColor: completed ? habit.color : undefined,
                }}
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
              <span
                title={describeHabitWeek(entry).join(" · ")}
                className="shrink-0 text-xs text-ink-muted tabular-nums"
              >
                {Math.min(completedThisWeek, goal)} of {goal}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
