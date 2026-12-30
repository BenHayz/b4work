import type { HabitDayCell, HabitWithProgress } from "@b4work/contracts";
import { mondayOf } from "@b4work/contracts/date";
import { describeHabitWeek, formatHabitDailyProgress } from "@b4work/contracts/habits";
import { capitalize } from "@b4work/contracts/words";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  GripVertical,
  PauseCircle,
  Pencil,
  PlayCircle,
  Trash2,
} from "lucide-react";
import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { dayInWords, weekdayLetter } from "../../lib/date.ts";
import { useUndoableChange } from "../../lib/useUndoableChange.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { Menu } from "../../ui/Menu.tsx";
import { HabitDetails } from "./HabitDetails.tsx";
import { useLogHabit } from "./useLogHabit.ts";

/** A habit, how its week is going, and the last seven days to check off. */
export function HabitRow(props: {
  entry: HabitWithProgress;
  todayKey: string;
  /** Where habits of several Spaces show together. */
  spaceName?: string;
  /** Position in the active list (for Move up / Move down and drag-and-drop). */
  index?: number;
  total?: number;
  onMove?: (nextIndex: number) => void;
  onEdit: () => void;
  onTakeBreak: () => void;
  onEndBreak: () => void;
  /** Opens expanded (and at this day if given) when navigated from search. */
  initialOpen?: boolean;
  initialDateKey?: string;
}) {
  const { entry, todayKey, index = 0, total = 1, onMove, initialOpen, initialDateKey } = props;
  const { habit } = entry;
  const { log, latest } = useLogHabit();
  const change = useUndoableChange();
  const [isOpen, setIsOpen] = useState(Boolean(initialOpen));
  const rowRef = useRef<HTMLLIElement | null>(null);
  const detailsId = useId();

  useEffect(() => {
    if (initialOpen) {
      setIsOpen(true);
      rowRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [initialOpen]);

  const canReorder = total > 1 && onMove !== undefined;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: habit.id, disabled: !canReorder });

  const setRefs = (node: HTMLLIElement | null) => {
    rowRef.current = node;
    setNodeRef(node);
  };

  return (
    <li
      ref={setRefs}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`group/drag @container relative px-4 py-3 ${isDragging ? "opacity-40" : ""}`}
    >
      {canReorder && (
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          aria-roledescription={undefined}
          aria-label={`Drag "${habit.title}"`}
          title="Drag, or press Space and use the arrow keys"
          className="absolute top-3 left-0.5 z-10 flex h-7 w-3.5 cursor-grab items-center justify-center rounded text-ink-muted opacity-0 focus-visible:outline-hidden group-hover/drag:opacity-100 hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:hidden"
        >
          <GripVertical className="h-3.5 w-3.5 shrink-0" />
        </button>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 @xl:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="flex min-w-0 items-start gap-2">
          <span
            className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: habit.color }}
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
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
              {entry.onBreak && (
                <button
                  type="button"
                  onClick={props.onEndBreak}
                  aria-label={`End break for "${habit.title}"`}
                  className={`${QUIET_BUTTON} py-0 text-xs text-link`}
                >
                  End break
                </button>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-ink-secondary">
              {props.spaceName && (
                <>
                  <Bidi className="b4-bidi">{props.spaceName}</Bidi>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <span>{describeHabitWeek(entry).join(" · ")}</span>
            </p>
          </div>
        </div>
        <div className="order-last col-span-2 flex flex-wrap gap-1 pl-4 @xl:order-none @xl:col-span-1 @xl:pl-0">
          {entry.recentDays.slice(-7).map((saved) => {
            const day = latest(habit.id, saved, habit.dailyTarget);
            return (
              <DayButton
                key={day.dateKey}
                title={habit.title}
                color={habit.color}
                dailyTarget={habit.dailyTarget}
                unit={habit.unit}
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
                ...(entry.onBreak
                  ? [
                      {
                        label: "Change break...",
                        icon: PauseCircle,
                        onSelect: props.onTakeBreak,
                      },
                      {
                        label: "End break",
                        icon: PlayCircle,
                        onSelect: props.onEndBreak,
                      },
                    ]
                  : [
                      {
                        label: "Take a break...",
                        icon: PauseCircle,
                        onSelect: props.onTakeBreak,
                      },
                    ]),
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
            ...(canReorder
              ? [
                  {
                    entries: [
                      {
                        label: "Move up",
                        icon: ArrowUp,
                        disabled: index === 0,
                        onSelect: () => onMove(index - 1),
                      },
                      {
                        label: "Move down",
                        icon: ArrowDown,
                        disabled: index === total - 1,
                        onSelect: () => onMove(index + 1),
                      },
                    ],
                  },
                ]
              : []),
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
          <HabitDetails
            entry={entry}
            todayKey={todayKey}
            initialDateKey={initialOpen ? initialDateKey : undefined}
          />
        </div>
      )}
    </li>
  );
}

function DayButton(props: {
  title: string;
  color: string;
  dailyTarget: number | null;
  unit: string;
  day: HabitDayCell;
  todayKey: string;
  onToggle: () => void;
}) {
  const { day, todayKey, dailyTarget, unit } = props;
  const name = dayInWords(day.dateKey, todayKey);
  const hasPartial = !day.completed && typeof day.value === "number" && day.value > 0;
  const isBreakEmpty = Boolean(day.onBreak) && !day.completed && !hasPartial;
  const amountDetail =
    dailyTarget != null && typeof day.value === "number" && day.value > 0
      ? ` (${formatHabitDailyProgress(day.value, dailyTarget, unit)})`
      : "";
  const breakDetail = isBreakEmpty ? ", on break" : "";
  return (
    <button
      type="button"
      aria-pressed={day.completed}
      aria-label={`${props.title}, ${name}${amountDetail}${breakDetail}${day.note ? `. Note: ${day.note}` : ""}`}
      title={`${capitalize(name)}${amountDetail}${breakDetail}${day.note ? `: ${day.note}` : ""}`}
      onClick={props.onToggle}
      style={
        day.completed
          ? ({ "--habit-bg": props.color, "--habit-border": props.color } as CSSProperties)
          : hasPartial
            ? ({ "--habit-bg": `${props.color}40`, "--habit-border": props.color } as CSSProperties)
            : undefined
      }
      className={`relative flex size-7 items-center justify-center rounded-full border text-2xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface-elevated pointer-coarse:size-9 ${
        day.completed
          ? "border-(color:--habit-border) bg-(--habit-bg) font-semibold text-zinc-950 forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
          : hasPartial
            ? "border-(color:--habit-border) bg-(--habit-bg) font-medium text-ink-primary forced-colors:border-[CanvasText]"
            : isBreakEmpty
              ? "border-dashed border-border-subtle text-ink-muted hover:bg-surface-hover hover:text-ink-primary forced-colors:border-[GrayText]"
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
