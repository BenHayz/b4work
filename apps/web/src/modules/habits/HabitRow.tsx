import type { HabitDayCell, HabitWithProgress } from "@b4work/contracts";
import { mondayOf } from "@b4work/contracts/date";
import { describeHabitWeek } from "@b4work/contracts/habits";
import { capitalize } from "@b4work/contracts/words";
import { Archive, ChevronRight, Pencil, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords, weekdayLetter } from "../../lib/date.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { HabitDetails } from "./HabitDetails.tsx";
import { useLogHabit } from "./useLogHabit.ts";

/** A habit, how its week is going, and the last seven days to check off. */
export function HabitRow(props: {
  entry: HabitWithProgress;
  todayKey: string;
  /** Where habits of several Spaces show together. */
  spaceName?: string;
  onEdit: () => void;
}) {
  const { entry, todayKey } = props;
  const { habit } = entry;
  const { log, latest } = useLogHabit();
  const change = useUndoableChange();
  const [isOpen, setIsOpen] = useState(false);
  const detailsId = useId();

  return (
    <li className="@container px-4 py-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 @xl:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="flex min-w-0 items-start gap-2">
          <span
            className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: habit.color }}
          />
          <div className="min-w-0">
            <button
              type="button"
              aria-expanded={isOpen}
              aria-controls={isOpen ? detailsId : undefined}
              onClick={() => setIsOpen(!isOpen)}
              className="group flex max-w-full items-center gap-1 rounded text-left text-sm text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              <span className="b4-bidi truncate">{habit.title}</span>
              <ChevronRight
                className={`h-3.5 w-3.5 shrink-0 text-ink-muted group-hover:text-ink-primary ${
                  isOpen ? "rotate-90" : ""
                }`}
              />
            </button>
            <p className="text-xs text-ink-secondary">
              {props.spaceName && (
                <>
                  <Bidi className="b4-bidi">{props.spaceName}</Bidi> ·{" "}
                </>
              )}
              {describeHabitWeek(entry).join(" · ")}
            </p>
          </div>
        </div>
        <div className="order-last col-span-2 flex flex-wrap gap-1 pl-4 @xl:order-none @xl:col-span-1 @xl:pl-0">
          {entry.recentDays.slice(-7).map((saved) => {
            const day = latest(habit.id, saved);
            return (
              <DayButton
                key={day.dateKey}
                title={habit.title}
                color={habit.color}
                day={day}
                todayKey={todayKey}
                onToggle={() =>
                  log({ habitId: habit.id, dateKey: day.dateKey, completed: !day.completed })
                }
              />
            );
          })}
        </div>
        <Menu
          label={`Actions for "${habit.title}"`}
          groups={[
            {
              entries: [
                { label: "Edit...", icon: Pencil, onSelect: props.onEdit },
                {
                  label: "Archive",
                  icon: Archive,
                  onSelect: () =>
                    change.mutate({
                      run: async (options) => {
                        const archivedAt = new Date().toISOString();
                        await api.updateHabit(habit.id, { archivedAt }, options);
                        return `Archived “${habit.title}”`;
                      },
                    }),
                },
              ],
            },
            {
              entries: [
                {
                  label: "Delete",
                  icon: Trash2,
                  danger: true,
                  onSelect: () =>
                    change.mutate({
                      run: async (options) => {
                        await api.deleteHabit(habit.id, options);
                        return `Deleted “${habit.title}”`;
                      },
                    }),
                },
              ],
            },
          ]}
        />
      </div>
      {isOpen && (
        <div id={detailsId} className="mt-3 border-t border-border-subtle pt-3">
          <HabitDetails entry={entry} todayKey={todayKey} />
        </div>
      )}
    </li>
  );
}

function DayButton(props: {
  title: string;
  color: string;
  day: HabitDayCell;
  todayKey: string;
  onToggle: () => void;
}) {
  const { day, todayKey } = props;
  const name = dayInWords(day.dateKey, todayKey);
  return (
    <button
      type="button"
      aria-pressed={day.completed}
      aria-label={`${props.title}, ${name}${day.note ? `. Note: ${day.note}` : ""}`}
      title={capitalize(name) + (day.note ? `: ${day.note}` : "")}
      onClick={props.onToggle}
      style={day.completed ? { backgroundColor: props.color, borderColor: props.color } : undefined}
      className={`relative flex size-7 items-center justify-center rounded-full border text-2xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-elevated pointer-coarse:size-9 ${
        day.completed
          ? "font-semibold text-zinc-950 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
          : "border-border-strong text-ink-secondary hover:bg-surface-hover hover:text-ink-primary forced-colors:border-[ButtonText]"
      } ${day.dateKey === mondayOf(day.dateKey) ? "not-first:ml-2" : ""}`}
    >
      {weekdayLetter(day.dateKey)}
      {day.dateKey === todayKey && (
        <span className="absolute -bottom-1.5 h-0.5 w-3 rounded-full bg-ink-muted forced-colors:bg-[CanvasText]" />
      )}
      {day.note && (
        <span className="absolute top-0 right-0 h-2 w-2 rounded-full border border-surface-elevated bg-ink-primary" />
      )}
    </button>
  );
}
