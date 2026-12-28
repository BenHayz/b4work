import type { HabitDayCell, HabitWithProgress } from "@b4work/contracts";
import { mondayOf, shiftDateKey } from "@b4work/contracts/date";
import { diffDateKeys } from "@b4work/contracts/recurrence";
import { capitalize, countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords, formatHumanDateKey, weekdayLetter } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { useLogHabit } from "./useLogHabit.ts";

const WEEKS = 26;
const LATEST_NOTES = 5;
const MAX_NOTE_LENGTH = 300;

/** The last half year of a habit, with the notes. Every day can still be changed. */
export function HabitDetails(props: { entry: HabitWithProgress; todayKey: string }) {
  const { entry, todayKey } = props;
  const { habit, totalCompletions, mostWeeksInARow } = entry;
  const { log, latest } = useLogHabit();
  const [picked, setPicked] = useState<string | null>(null);
  const firstDay = shiftDateKey(mondayOf(todayKey), -7 * (WEEKS - 1));
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.habitHistory(habit.id, todayKey),
    queryFn: () =>
      api.getHabitHistory(habit.id, {
        dateKey: todayKey,
        days: diffDateKeys(firstDay, todayKey) + 1,
      }),
  });

  if (!data) {
    return isError ? (
      <LoadError message="Could not load the earlier days." onRetry={() => void refetch()} />
    ) : (
      <p className="min-h-32 text-xs text-ink-secondary">Loading...</p>
    );
  }

  const days = data.days.map((day) => latest(habit.id, day));
  const day = days.find(({ dateKey }) => dateKey === picked) ?? days.at(-1);
  const notes = days.filter(({ note }) => note).reverse();
  return (
    <div className="flex flex-wrap gap-x-8 gap-y-4 text-xs">
      <div className="min-w-0 max-w-full space-y-2">
        <HabitCalendar
          color={habit.color}
          days={days}
          value={day?.dateKey}
          onPick={(dateKey) => setPicked(dateKey)}
        />
        <p className="text-ink-secondary">
          Done on {countOf(totalCompletions, "day")}
          {mostWeeksInARow > 1 && ` · Best: ${mostWeeksInARow} weeks in a row`}
        </p>
      </div>
      <div className="min-w-56 flex-1 space-y-3">
        {day && (
          <DayForm
            key={day.dateKey}
            title={capitalize(dayInWords(day.dateKey, todayKey))}
            day={day}
            onChange={(values) =>
              log({
                habitId: habit.id,
                dateKey: day.dateKey,
                completed: day.completed,
                ...values,
              })
            }
          />
        )}
        {notes.length > 0 && (
          <div className="space-y-1">
            <h3 className="text-ink-muted">Latest notes</h3>
            <ul>
              {notes.slice(0, LATEST_NOTES).map(({ dateKey, note }) => (
                <li key={dateKey}>
                  <button
                    type="button"
                    onClick={() => setPicked(dateKey)}
                    className="flex w-full gap-2 rounded px-1 py-0.5 text-left text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <span className="shrink-0 text-ink-muted tabular-nums">
                      {formatHumanDateKey(dateKey)}
                    </span>
                    <span className="b4-bidi min-w-0 break-words text-ink-primary">{note}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

/** What fits: the older weeks only show where there is room for them. */
function showsWhere(weeksAgo: number): string {
  if (weeksAgo < 12) return "";
  return weeksAgo < 18 ? "@max-md:hidden" : "@max-2xl:hidden";
}

/** A column for each week and a square for each day, to pick one. */
function HabitCalendar(props: {
  color: string;
  /** The first one is a Monday. */
  days: readonly HabitDayCell[];
  value: string | undefined;
  onPick: (dateKey: string) => void;
}) {
  const name = useId();
  const weeks = Array.from({ length: WEEKS }, (_, i) => props.days.slice(i * 7, i * 7 + 7));
  return (
    <div className="max-w-full overflow-x-auto pb-1">
      <fieldset aria-label="Day" className="flex w-max gap-[0.1875rem]">
        <div
          aria-hidden="true"
          className="flex min-w-4 flex-col gap-[0.1875rem] pt-4 text-2xs leading-none text-ink-muted"
        >
          {weeks[0]?.map(({ dateKey }, i) => (
            <span
              key={dateKey}
              className="flex h-[0.8125rem] items-center pointer-coarse:h-[1.125rem]"
            >
              {i % 2 === 0 && weekdayLetter(dateKey)}
            </span>
          ))}
        </div>
        {weeks.map((week, i) => (
          <div
            key={week[0]?.dateKey}
            className={`flex w-[0.8125rem] shrink-0 flex-col gap-[0.1875rem] pointer-coarse:w-[1.125rem] ${showsWhere(WEEKS - 1 - i)}`}
          >
            <span
              aria-hidden="true"
              className="flex h-[0.8125rem] items-center whitespace-nowrap text-2xs leading-none text-ink-muted"
            >
              {week.map(({ dateKey }) => (dateKey.endsWith("-01") ? monthName(dateKey) : ""))}
            </span>
            {week.map(({ dateKey, completed, note }) => {
              const about = `${formatHumanDateKey(dateKey)}${completed ? ", done" : ""}`;
              return (
                <input
                  key={dateKey}
                  type="radio"
                  name={name}
                  aria-label={about}
                  title={note ? `${about}: ${note}` : about}
                  checked={dateKey === props.value}
                  onChange={() => props.onPick(dateKey)}
                  style={completed ? { backgroundColor: props.color } : undefined}
                  className={`h-[0.8125rem] w-full cursor-pointer appearance-none rounded-[0.1875rem] bg-surface-hover focus-visible:outline-hidden checked:ring-2 checked:ring-ink-primary focus-visible:ring-2 focus-visible:ring-accent forced-colors:border pointer-coarse:h-[1.125rem] ${
                    completed
                      ? "forced-colors:border-[CanvasText] forced-colors:bg-[CanvasText]"
                      : "forced-colors:border-[ButtonBorder]"
                  } forced-colors:checked:border-2 forced-colors:checked:border-[Highlight]`}
                />
              );
            })}
          </div>
        ))}
      </fieldset>
    </div>
  );
}

function monthName(dateKey: string): string {
  return new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, { month: "short" });
}

/** Whether the habit was done on a day, and a note about it. */
function DayForm(props: {
  title: string;
  day: HabitDayCell;
  onChange: (values: { completed?: boolean; note?: string }) => void;
}) {
  const { day, onChange } = props;
  const saved = day.note ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const noteLength = value.trim().length;
  const isTooLong = noteLength > MAX_NOTE_LENGTH;

  function saveNote() {
    if (isTooLong) return;
    const note = draft?.trim() ?? saved;
    if (note !== saved) onChange({ note });
    setDraft(null);
  }

  return (
    <fieldset className="space-y-2">
      <legend className="font-medium text-ink-primary">{props.title}</legend>
      <label className="flex w-fit items-center gap-2 text-ink-secondary">
        <input
          type="checkbox"
          checked={day.completed}
          onChange={() => onChange({ completed: !day.completed })}
          className="h-4 w-4 accent-accent"
        />
        Done
      </label>
      <label className="block space-y-1 text-ink-secondary">
        Note
        <input
          dir="auto"
          aria-invalid={isTooLong || undefined}
          value={value}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={saveNote}
          onKeyDown={(e) => {
            if (e.key === "Enter") saveNote();
          }}
          className={FIELD}
        />
        <LengthNotice length={noteLength} max={MAX_NOTE_LENGTH} label="A note" />
      </label>
    </fieldset>
  );
}
