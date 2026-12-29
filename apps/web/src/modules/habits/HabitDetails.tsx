import type { HabitDayCell, HabitWithProgress } from "@b4work/contracts";
import { mondayOf, shiftDateKey } from "@b4work/contracts/date";
import {
  describeHabitAmounts,
  formatHabitAmount,
  formatHabitDailyProgress,
  formatHabitNumber,
  roundHabitValue,
} from "@b4work/contracts/habits";
import { diffDateKeys } from "@b4work/contracts/recurrence";
import { capitalize, countOf } from "@b4work/contracts/words";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { type CSSProperties, useEffect, useId, useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords, formatHumanDateKey, weekdayLetter } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { FIELD } from "../../ui/fieldStyles.ts";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { useLogHabit } from "./useLogHabit.ts";

const WEEKS = 26;
const LATEST_NOTES = 5;
const MAX_NOTE_LENGTH = 300;

/** The last half year of a habit, with the notes. Every day can still be changed. */
export function HabitDetails(props: {
  entry: HabitWithProgress;
  todayKey: string;
  /** Opens directly on this day (e.g. from searching a habit note). */
  initialDateKey?: string;
}) {
  const { entry, todayKey, initialDateKey } = props;
  const { habit, totalCompletions, mostWeeksInARow } = entry;
  const { log, latest } = useLogHabit();
  const [picked, setPicked] = useState<string | null>(initialDateKey ?? null);
  const [showAllNotes, setShowAllNotes] = useState(false);

  useEffect(() => {
    if (initialDateKey) setPicked(initialDateKey);
  }, [initialDateKey]);

  const firstDay = shiftDateKey(mondayOf(todayKey), -7 * (WEEKS - 1));
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.habitHistory(habit.id, todayKey),
    queryFn: () =>
      api.getHabitHistory(habit.id, {
        dateKey: todayKey,
        days: diffDateKeys(firstDay, todayKey) + 1,
      }),
  });

  const notesQuery = useQuery({
    queryKey: queryKeys.habitNotes(habit.id),
    queryFn: () => api.listHabitNotes(habit.id),
  });

  if (!data) {
    return isError ? (
      <LoadError message="Could not load the earlier days." onRetry={() => void refetch()} />
    ) : (
      <p className="min-h-32 text-xs text-ink-secondary">Loading...</p>
    );
  }

  const days = data.days.map((day) => latest(habit.id, day, habit.dailyTarget));
  const allNotes = (notesQuery.data?.notes ?? days.filter(({ note }) => note).reverse()).map(
    (noteDay) => latest(habit.id, noteDay, habit.dailyTarget),
  );
  const visibleNotes = allNotes.filter(({ note }) => Boolean(note));
  const shownNotes = showAllNotes ? visibleNotes : visibleNotes.slice(0, LATEST_NOTES);

  const day =
    days.find(({ dateKey }) => dateKey === picked) ??
    allNotes.find(({ dateKey }) => dateKey === picked) ??
    (picked
      ? latest(habit.id, { dateKey: picked, completed: false }, habit.dailyTarget)
      : undefined) ??
    days.at(-1);

  const halfYearTotal =
    habit.dailyTarget != null
      ? roundHabitValue(days.reduce((sum, d) => sum + (d.value ?? 0), 0))
      : 0;
  const weeklyAmounts =
    habit.dailyTarget != null
      ? describeHabitAmounts(entry.totalThisWeek, entry.totalLastWeek, habit.unit)
      : null;

  return (
    <div className="flex flex-wrap gap-x-8 gap-y-4 text-xs">
      <div className="min-w-0 max-w-full space-y-2">
        <HabitCalendar
          color={habit.color}
          dailyTarget={habit.dailyTarget}
          unit={habit.unit}
          days={days}
          value={day?.dateKey}
          onPick={(dateKey) => setPicked(dateKey)}
        />
        <p className="text-ink-secondary">
          Done on {countOf(totalCompletions, "day")}
          {mostWeeksInARow > 1 && ` · Best: ${mostWeeksInARow} weeks in a row`}
        </p>
        {habit.dailyTarget != null && (weeklyAmounts || halfYearTotal > 0) && (
          <p className="text-ink-secondary">
            {[
              weeklyAmounts,
              halfYearTotal > 0
                ? `${formatHabitAmount(halfYearTotal, habit.unit)} in the last half year`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
      </div>
      <div className="min-w-56 flex-1 space-y-3">
        {day && (
          <DayForm
            key={day.dateKey}
            title={capitalize(dayInWords(day.dateKey, todayKey))}
            day={day}
            dailyTarget={habit.dailyTarget}
            unit={habit.unit}
            onChange={(values) =>
              log({
                habitId: habit.id,
                dateKey: day.dateKey,
                ...(values.completed !== undefined
                  ? { completed: values.completed }
                  : values.value === undefined
                    ? { completed: day.completed }
                    : {}),
                ...(values.value !== undefined ? { value: values.value } : {}),
                ...(values.note !== undefined ? { note: values.note } : {}),
              })
            }
          />
        )}
        {visibleNotes.length > 0 && (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-ink-muted">Latest notes</h3>
              {visibleNotes.length > LATEST_NOTES && (
                <button
                  type="button"
                  onClick={() => setShowAllNotes((prev) => !prev)}
                  className="rounded px-1 py-0.5 text-xs text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {showAllNotes ? "Show fewer" : `Show all (${visibleNotes.length})`}
                </button>
              )}
            </div>
            <ul>
              {shownNotes.map(({ dateKey, note, value }) => (
                <li key={dateKey}>
                  <button
                    type="button"
                    onClick={() => setPicked(dateKey)}
                    className={`flex w-full gap-2 rounded px-1 py-0.5 text-left text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent ${
                      day?.dateKey === dateKey ? "bg-surface-hover" : ""
                    }`}
                  >
                    <span className="shrink-0 text-ink-muted tabular-nums">
                      {formatHumanDateKey(dateKey)}
                    </span>
                    {habit.dailyTarget != null && value != null && value > 0 && (
                      <span className="shrink-0 text-ink-muted tabular-nums">
                        {formatHabitAmount(value, habit.unit)} ·
                      </span>
                    )}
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
  dailyTarget: number | null;
  unit: string;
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
            {week.map(({ dateKey, completed, value, note, onBreak }) => {
              const hasPartial = !completed && typeof value === "number" && value > 0;
              const hasUntickedNote = !completed && Boolean(note);
              const isBreakEmpty = Boolean(onBreak) && !completed && !hasPartial;
              const aboutParts = [formatHumanDateKey(dateKey)];
              if (props.dailyTarget != null && typeof value === "number" && value > 0) {
                aboutParts.push(formatHabitDailyProgress(value, props.dailyTarget, props.unit));
              }
              if (completed) aboutParts.push("done");
              else if (isBreakEmpty) aboutParts.push("on break");
              const about = aboutParts.join(", ");
              const squareStyle = (
                completed
                  ? { "--habit-bg": props.color }
                  : hasPartial
                    ? { "--habit-bg": `${props.color}55` }
                    : undefined
              ) as CSSProperties | undefined;
              return (
                <input
                  key={dateKey}
                  type="radio"
                  name={name}
                  aria-label={about}
                  title={note ? `${about}: ${note}` : about}
                  data-partial={hasPartial ? "true" : undefined}
                  data-has-note={hasUntickedNote ? "true" : undefined}
                  data-on-break={isBreakEmpty ? "true" : undefined}
                  checked={dateKey === props.value}
                  onChange={() => props.onPick(dateKey)}
                  style={squareStyle}
                  className={`h-[0.8125rem] w-full cursor-pointer appearance-none rounded-[0.1875rem] focus-visible:outline-hidden checked:ring-2 checked:ring-ink-primary focus-visible:ring-2 focus-visible:ring-accent forced-colors:border pointer-coarse:h-[1.125rem] ${
                    completed
                      ? "bg-(--habit-bg) forced-colors:border-[CanvasText] forced-colors:bg-[CanvasText]"
                      : hasPartial
                        ? hasUntickedNote
                          ? "border border-ink-secondary bg-(--habit-bg) forced-colors:border-[CanvasText]"
                          : "bg-(--habit-bg) forced-colors:border-[CanvasText]"
                        : hasUntickedNote
                          ? "border border-ink-secondary bg-surface-elevated forced-colors:border-[CanvasText]"
                          : isBreakEmpty
                            ? "border border-dashed border-border-strong bg-transparent forced-colors:border-[GrayText]"
                            : "bg-surface-hover forced-colors:border-[ButtonBorder]"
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

/** Whether the habit was done on a day, its amount (if numeric), and a note about it. */
function DayForm(props: {
  title: string;
  day: HabitDayCell;
  dailyTarget: number | null;
  unit: string;
  onChange: (values: { completed?: boolean; value?: number | null; note?: string }) => void;
}) {
  const { day, dailyTarget, unit, onChange } = props;
  const saved = day.note ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const noteLength = value.trim().length;
  const isTooLong = noteLength > MAX_NOTE_LENGTH;

  const savedAmount = day.value != null ? formatHabitNumber(day.value) : "";
  const [amountDraft, setAmountDraft] = useState<string | null>(null);
  const amountText = amountDraft ?? savedAmount;

  function saveNote() {
    if (isTooLong) return;
    const note = draft?.trim() ?? saved;
    if (note !== saved) onChange({ note });
    setDraft(null);
  }

  function saveAmount() {
    if (amountDraft === null) return;
    const trimmed = amountDraft.trim();
    if (trimmed === "") {
      if (day.value != null) onChange({ value: null });
      setAmountDraft(null);
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 1_000_000) {
      setAmountDraft(null);
      return;
    }
    const rounded = num <= 0 ? null : roundHabitValue(num);
    if (rounded !== (day.value ?? null)) {
      onChange({ value: rounded });
    }
    setAmountDraft(null);
  }

  return (
    <fieldset className="space-y-2">
      <legend className="font-medium text-ink-primary">{props.title}</legend>
      {dailyTarget != null ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-ink-secondary">
            <label className="flex items-center gap-1.5">
              <span>Amount</span>
              <input
                type="text"
                inputMode="decimal"
                aria-label="Amount"
                value={amountText}
                onChange={(e) => setAmountDraft(e.target.value)}
                onBlur={saveAmount}
                onKeyDown={(e) => {
                  if (e.key === "Enter") saveAmount();
                }}
                className={`${FIELD} w-20 tabular-nums`}
              />
            </label>
            <span className="text-ink-muted tabular-nums">
              of {formatHabitAmount(dailyTarget, unit)}
            </span>
            <button
              type="button"
              aria-label="Add 1"
              onClick={() => onChange({ value: roundHabitValue((day.value ?? 0) + 1) })}
              className={SECONDARY_BUTTON}
            >
              <Plus className="h-3 w-3" />1
            </button>
          </div>
          <label className="flex w-fit items-center gap-2 text-ink-secondary">
            <input
              type="checkbox"
              checked={day.completed}
              onChange={() => onChange({ completed: !day.completed })}
              className="h-4 w-4 accent-accent"
            />
            Done
          </label>
        </div>
      ) : (
        <label className="flex w-fit items-center gap-2 text-ink-secondary">
          <input
            type="checkbox"
            checked={day.completed}
            onChange={() => onChange({ completed: !day.completed })}
            className="h-4 w-4 accent-accent"
          />
          Done
        </label>
      )}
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
