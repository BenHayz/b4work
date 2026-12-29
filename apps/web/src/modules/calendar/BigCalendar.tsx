import type { BootstrapActiveCycle, Item } from "@b4work/contracts";
import {
  diffDateKeys,
  formatDateRange,
  multiDaySpanOf,
  shiftDateKey,
} from "@b4work/contracts/date";
import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, Flag, Plus } from "lucide-react";
import {
  type CSSProperties,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createClientBatchId } from "../../lib/batchId.ts";
import { dayInWords } from "../../lib/date.ts";
import { formatDaySumCompact } from "../../lib/dayEffort.ts";
import { useRootFontScale } from "../../lib/rootFontScale.ts";
import { isEditableElement, isFieldGoneSuppressed } from "../../lib/shortcutState.ts";
import { TIMES_OF_DAY, timeOfDay } from "../../lib/timeOfDay.ts";
import { Bidi } from "../../ui/BidiText.tsx";
import { AddOnDay } from "./AddOnDay.tsx";
import type { CalendarContext } from "./context.ts";
import { DayLink } from "./DayLink.tsx";
import type { Period } from "./days.ts";
import { EntryCard } from "./EntryCard.tsx";
import {
  type CycleWeekSegment,
  type Entry,
  effortOfEntries,
  packCyclesForWeek,
  previewDayEffort,
} from "./entries.ts";

/** Where an item loses its day. */
export const NO_DAY = "no-day";

/** What someone is dragging: something on a day, or an item that has none yet. */
export type Dragged = { entry: Entry } | { item: Item };

/** Whether it loses its day in the list. */
export const isPlanned = (dragged: Dragged | undefined): dragged is { entry: Entry } =>
  dragged !== undefined && "entry" in dragged && dragged.entry.kind === "planned";

/** Moves an entry to another day. Moves with the same batch id are undone together. */
type Move = (entry: Entry, dateKey: string, batchId?: string) => void;

/** An entry that the keyboard took to another day, and should stay at there. */
interface Followed {
  key: string;
  dateKey: string;
  batchId: string;
  at: number;
}

/** How long the keyboard stays with an entry, and how long the screen takes to show a step at most. */
const FOLLOWS = 3000;
const SHOWS = 300;

/** A project Space or Space Project whose target date falls on a calendar day. */
export interface ProjectTargetMilestone {
  spaceId: string;
  spaceName: string;
  spaceSlug: string;
  spaceColor: string;
  projectId?: string;
  projectName?: string;
  projectSlug?: string;
  projectColor?: string;
  targetDate: string;
}

/** A month or a week as a table. Items can be dragged from day to day, and from and to the list. */
export function BigCalendar(props: {
  period: Period;
  days: ReadonlyMap<string, Entry[]>;
  cycles?: readonly BootstrapActiveCycle[];
  projectTargets?: ReadonlyMap<string, readonly ProjectTargetMilestone[]>;
  context: CalendarContext;
  /** How much room the page needs above and below the table, in pixels. */
  around: number;
  onMove: Move;
  onPlan: (item: Item, dateKey: string) => void;
  /** Shows another month or week, for an entry that leaves this one. */
  onLeave: (dateKey: string) => void;
  /** Items without a day, next to the table. */
  list: ReactNode;
}) {
  const { period, days, cycles = [], projectTargets, context, onMove } = props;
  const fontScale = useRootFontScale();
  const [dragged, setDragged] = useState<Dragged | null>(null);
  const followed = useRef<Followed | null>(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // A finger that moves right away scrolls. One that waits picks up the item.
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
  );

  function onDragEnd({ active, over }: DragEndEvent): void {
    setDragged(null);
    const what = active.data.current as Dragged | undefined;
    if (!what || !over) return;
    const dateKey = over.data.current?.dateKey as string | undefined;
    if (!dateKey) {
      // Only what is planned has a day to lose. A due date is not one.
      if (isPlanned(what)) context.actions.unschedule(what.entry.item);
    } else if ("entry" in what) onMove(what.entry, dateKey);
    else props.onPlan(what.item, dateKey);
  }

  /** Several steps of the same entry after each other count as one move. */
  function moveBy(entry: Entry, by: number): void {
    const now = Date.now();
    const last = followed.current;
    const isNext = last?.key === entry.key && now - last.at < FOLLOWS;
    // The next step can come before the screen shows the last one
    const from = isNext && now - last.at < SHOWS ? last.dateKey : entry.dateKey;
    const dateKey = shiftDateKey(from, by);
    const batchId = isNext ? last.batchId : createClientBatchId();
    followed.current = { key: entry.key, dateKey, batchId, at: now };
    let movedItem = entry.item;
    if (from !== entry.dateKey && entry.kind === "planned") {
      const pendingShift = diffDateKeys(entry.dateKey, from);
      const span = multiDaySpanOf(entry.item);
      if (span) {
        movedItem = {
          ...entry.item,
          scheduledFor: shiftDateKey(span.startDate, pendingShift),
          meta: { ...entry.item.meta, endDate: shiftDateKey(span.endDate, pendingShift) },
        };
      } else if (entry.item.scheduledFor) {
        movedItem = {
          ...entry.item,
          scheduledFor: shiftDateKey(entry.item.scheduledFor, pendingShift),
        };
      }
    }
    onMove({ ...entry, item: movedItem, dateKey: from }, dateKey, batchId);
    if (dateKey < period.from || dateKey > period.to) props.onLeave(dateKey);
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={underPointer}
      onDragStart={({ active }) => setDragged((active.data.current as Dragged) ?? null)}
      onDragCancel={() => setDragged(null)}
      onDragEnd={onDragEnd}
    >
      <div
        className="@container"
        // The list next to the table is as high as a table that fills the window
        style={
          {
            "--table": `calc(100dvh - ${Math.round((props.around - TABLE_HEAD) * fontScale)}px)`,
          } as CSSProperties
        }
      >
        <div className="flex flex-col gap-4 @min-[53rem]:flex-row @min-[53rem]:items-start">
          <div className="min-w-0 flex-1 overflow-hidden rounded-lg border border-border-subtle bg-surface-elevated">
            <DaysTable
              key={`${period.range}:${period.from}`}
              period={period}
              days={days}
              cycles={cycles}
              projectTargets={projectTargets}
              context={context}
              around={props.around}
              dragged={dragged}
              followed={followed}
              onMoveBy={moveBy}
            />
          </div>
          {props.list}
        </div>
      </div>
      <DragOverlay dropAnimation={null}>
        {dragged && (
          <div className="b4-bidi w-fit max-w-56 truncate rounded border border-accent bg-surface-card px-2 py-1 text-xs text-ink-primary shadow-2xl">
            {("entry" in dragged ? dragged.entry.item : dragged.item).title}
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}

/**
 * Where the pointer is. The list can cover some days, and stays where it is when the page scrolls, so
 * it is asked first and measured each time.
 */
const underPointer: CollisionDetection = (args) => {
  const { pointerCoordinates: pointer, droppableContainers } = args;
  const list = droppableContainers.find(({ id }) => id === NO_DAY);
  const box = list?.node.current?.getBoundingClientRect();
  if (!list || !box || !pointer) return pointerWithin(args);
  const isOverList =
    pointer.x >= box.left &&
    pointer.x <= box.right &&
    pointer.y >= box.top &&
    pointer.y <= box.bottom;
  if (isOverList) return [{ id: list.id, data: { droppableContainer: list, value: 0 } }];
  const days = droppableContainers.filter((each) => each !== list);
  return pointerWithin({ ...args, droppableContainers: days });
};

/** What the arrow keys do in days. */
const STEPS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -7,
  ArrowDown: 7,
};

/** The heights of the names of the weekdays, of what is above the first line of a day, and of a line. */
const TABLE_HEAD = 30;
const DAY_HEAD = 34;
const LINE = 24;
const LINE_FOR_FINGERS = 30;

function onResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function DaysTable(props: {
  period: Period;
  days: ReadonlyMap<string, Entry[]>;
  cycles: readonly BootstrapActiveCycle[];
  projectTargets?: ReadonlyMap<string, readonly ProjectTargetMilestone[]>;
  context: CalendarContext;
  around: number;
  /** What is currently being dragged, for live effort preview on hovered days. */
  dragged: Dragged | null;
  followed: { current: Followed | null };
  onMoveBy: (entry: Entry, by: number) => void;
}) {
  const { period, days, cycles, projectTargets, context, dragged, followed } = props;
  const draggedFrom = dragged && "entry" in dragged ? dragged.entry.dateKey : undefined;
  const tableRef = useRef<HTMLTableElement | null>(null);
  /** The days that show everything, although it is a lot. */
  const [openDays, setOpenDays] = useState<readonly string[]>([]);

  // All weeks are as high as they have to be to fill the window together
  const windowHeight = useSyncExternalStore(onResize, () => window.innerHeight);
  const fontScale = useRootFontScale();
  const line =
    (window.matchMedia("(pointer: coarse)").matches ? LINE_FOR_FINGERS : LINE) * fontScale;
  const isWeek = period.range === "week";
  const dayHead = (!isWeek && context.dailyCapacityMinutes ? DAY_HEAD + 8 : DAY_HEAD) * fontScale;
  const height = Math.max(
    Math.ceil(dayHead + 3 * line),
    Math.floor((windowHeight - props.around * fontScale) / period.weeks.length),
  );
  const lines = isWeek ? Number.POSITIVE_INFINITY : Math.floor((height - dayHead) / line);

  // An entry that moves to another day is a new element there, which the keyboard has to find again
  useLayoutEffect(() => {
    const last = followed.current;
    if (!last || Date.now() - last.at > FOLLOWS) return;
    const isElsewhere = document.activeElement !== null && document.activeElement !== document.body;
    if (isElsewhere) return;
    const day = tableRef.current?.querySelector(`[data-date-key="${last.dateKey}"]`);
    const stop = day?.querySelector<HTMLElement>(
      `[data-entry="${CSS.escape(last.key)}"] [data-stop]`,
    );
    if (stop) stop.focus();
    else if (day && days.get(last.dateKey)?.some(({ key }) => key === last.key)) {
      setOpenDays((open) => (open.includes(last.dateKey) ? open : [...open, last.dateKey]));
    }
  });

  function onKeyDown(e: KeyboardEvent<HTMLElement>): void {
    const by = STEPS[e.key];
    if (
      !by ||
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      isEditableElement(e.target) ||
      isFieldGoneSuppressed(e.nativeEvent)
    ) {
      return;
    }
    const from = e.target as HTMLElement;
    const day = from.closest<HTMLElement>("[data-date-key]");
    const dateKey = day?.dataset.dateKey;
    if (!day || !dateKey) return;
    e.preventDefault();
    const key = from.closest<HTMLElement>("[data-entry]")?.dataset.entry;
    if (e.shiftKey) {
      const entry = days.get(dateKey)?.find((each) => each.key === key);
      if (entry && entry.kind !== "coming") props.onMoveBy(entry, by);
      return;
    }
    const at = stopsOf(day).findIndex((stop) => stop.closest("[data-entry]")?.contains(from));
    const isVertical = Math.abs(by) > 1;
    const next = isVertical && stopsOf(day)[at + Math.sign(by)];
    if (next) {
      next.focus();
      return;
    }
    if (isVertical && isWeek) return;
    const other = tableRef.current?.querySelector<HTMLElement>(
      `[data-date-key="${shiftDateKey(dateKey, by)}"]`,
    );
    if (!other) return;
    const stops = stopsOf(other);
    const stop = isVertical ? stops.at(by > 0 ? 0 : -1) : stops[Math.min(at, stops.length - 1)];
    (stop ?? stops[0] ?? other.querySelector<HTMLElement>("[data-add]"))?.focus();
  }

  return (
    // The keys work on what has the focus in it
    <table
      ref={tableRef}
      aria-label={period.name}
      onKeyDown={onKeyDown}
      style={{ "--day": `${height}px` } as CSSProperties}
      className="w-full table-fixed border-collapse"
    >
      <thead>
        <tr>
          {period.weeks[0]?.map((dateKey) => (
            <th
              key={dateKey}
              scope="col"
              className="min-h-7 px-2 py-1 text-left text-xs font-medium text-ink-muted"
            >
              {new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, { weekday: "short" })}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {period.weeks.map((week) => {
          const cycleLanes = packCyclesForWeek(cycles, week);
          return (
            <Fragment key={week[0]}>
              {cycleLanes.length > 0 && (
                <CycleWeekRow lanes={cycleLanes} hidesSpaces={context.hidesSpaces} />
              )}
              <tr>
                {week.map((dateKey) => {
                  const entries = days.get(dateKey) ?? [];
                  const dayTargets = projectTargets?.get(dateKey) ?? [];
                  const availableLines = isWeek
                    ? Number.POSITIVE_INFINITY
                    : Math.max(1, lines - dayTargets.length);
                  const isOpen = openDays.includes(dateKey);
                  const showsAll = isOpen || entries.length <= availableLines;
                  return (
                    <Day
                      key={dateKey}
                      dateKey={dateKey}
                      entries={entries}
                      projectTargets={dayTargets}
                      shownCount={showsAll ? entries.length : Math.max(1, availableLines - 1)}
                      isOutside={!period.has(dateKey)}
                      isWeek={isWeek}
                      dragged={dragged}
                      draggedFrom={draggedFrom}
                      context={context}
                      onShowAll={(all) =>
                        setOpenDays((open) =>
                          all ? [...open, dateKey] : open.filter((day) => day !== dateKey),
                        )
                      }
                      canShowLess={isOpen && entries.length > availableLines}
                    />
                  );
                })}
              </tr>
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/** What the arrow keys stop at in a day. */
const stopsOf = (day: HTMLElement) => [...day.querySelectorAll<HTMLElement>("[data-stop]")];

function CycleWeekRow(props: { lanes: readonly CycleWeekSegment[][]; hidesSpaces: boolean }) {
  return (
    <tr data-cycle-lane="">
      <td colSpan={7} className="border-t border-border-subtle bg-surface-base/40 px-1 py-1">
        <div className="space-y-1">
          {props.lanes.map((lane, laneIndex) => (
            <div key={`${lane[0]?.cycle.id ?? laneIndex}`} className="grid grid-cols-7 gap-x-1">
              {lane.map((seg) => {
                const { cycle } = seg;
                const dates = formatDateRange(cycle.startDate, cycle.endDate);
                const label = props.hidesSpaces ? cycle.name : `${cycle.name} · ${cycle.spaceName}`;
                const progress =
                  cycle.totalItems > 0 ? `${cycle.completedItems} of ${cycle.totalItems} done` : "";
                const fullDescription = [label, dates, progress].filter(Boolean).join(" · ");
                const isDone = cycle.status === "completed";
                const isOverdue = cycle.status === "overdue";
                return (
                  <Link
                    key={cycle.id}
                    to="/s/$slug"
                    params={{ slug: cycle.spaceSlug }}
                    search={{ view: "cycles", cycle: cycle.id }}
                    data-cycle-id={cycle.id}
                    data-cycle-start={seg.startsThisWeek ? "true" : undefined}
                    data-cycle-end={seg.endsThisWeek ? "true" : undefined}
                    aria-label={fullDescription}
                    title={fullDescription}
                    style={
                      {
                        gridColumn: `${seg.startCol} / ${seg.endCol + 1}`,
                        "--cycle-tint": cycle.spaceColor,
                      } as CSSProperties
                    }
                    className={`flex min-h-5 min-w-0 items-center gap-1.5 px-1.5 py-0.5 text-2xs leading-tight focus-visible:outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-accent ${
                      seg.startsThisWeek
                        ? "rounded-l border-l-2 border-l-(--cycle-tint)"
                        : "border-l border-dashed border-l-(--cycle-tint)/60"
                    } ${
                      seg.endsThisWeek
                        ? "rounded-r border-r-2 border-r-(--cycle-tint)"
                        : "border-r border-dashed border-r-(--cycle-tint)/60"
                    } ${
                      isOverdue
                        ? "bg-warning/15 text-warning hover:bg-warning/25"
                        : isDone
                          ? "bg-surface-hover/50 text-ink-muted hover:bg-surface-hover"
                          : "bg-[color-mix(in_oklab,var(--cycle-tint)_14%,var(--color-surface-elevated))] text-ink-primary hover:bg-[color-mix(in_oklab,var(--cycle-tint)_24%,var(--color-surface-elevated))]"
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">
                      <Bidi className="b4-bidi">{cycle.name}</Bidi>
                      {!props.hidesSpaces && (
                        <>
                          {" "}
                          · <Bidi className="b4-bidi">{cycle.spaceName}</Bidi>
                        </>
                      )}
                    </span>
                    {seg.endsThisWeek && (
                      <span
                        aria-hidden="true"
                        className="shrink-0 text-2xs font-normal text-ink-muted"
                      >
                        ends
                      </span>
                    )}
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      </td>
    </tr>
  );
}

function Day(props: {
  dateKey: string;
  entries: Entry[];
  projectTargets: readonly ProjectTargetMilestone[];
  /** How many of them there is room for. */
  shownCount: number;
  canShowLess: boolean;
  onShowAll: (all: boolean) => void;
  /** Part of the month before or after. */
  isOutside: boolean;
  isWeek: boolean;
  dragged: Dragged | null;
  draggedFrom: string | undefined;
  context: CalendarContext;
}) {
  const { dateKey, entries, projectTargets, shownCount, isWeek, dragged, context } = props;
  const { todayKey, adding, dailyCapacityMinutes } = context;
  const { setNodeRef, isOver } = useDroppable({ id: `day:${dateKey}`, data: { dateKey } });
  const day = dayInWords(dateKey, todayKey);
  const isAdding = adding.draft?.dateKey === dateKey;
  const isPreviewing = isOver && dragged !== null && props.draggedFrom !== dateKey;
  const effort = isPreviewing
    ? previewDayEffort(entries, dateKey, dragged)
    : effortOfEntries(entries);
  const sum = formatDaySumCompact(effort, dailyCapacityMinutes);
  const showsSumText = effort.minutes > 0 && (isWeek || sum.overCapacity || isPreviewing);
  const showsCapacityBar =
    !isWeek && dailyCapacityMinutes !== null && dailyCapacityMinutes > 0 && effort.minutes > 0;
  const fillPercent =
    showsCapacityBar && dailyCapacityMinutes
      ? Math.min(100, Math.round((effort.minutes / dailyCapacityMinutes) * 100))
      : 0;
  // Text that someone has started comes along to the day they click next
  const add = () => adding.setDraft((now) => ({ dateKey, text: now?.text ?? "" }));

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard has the button for this
    <td
      ref={setNodeRef}
      data-date-key={dateKey}
      onClick={(e) => {
        if (e.target === e.currentTarget) add();
      }}
      className={`group/day h-(--day) border-t border-l border-border-subtle p-1 align-top first:border-l-0 ${
        props.isOutside ? "bg-surface-base/60" : ""
      } ${isOver && props.draggedFrom !== dateKey ? "bg-accent/15 ring-1 ring-accent/70 ring-inset" : ""}`}
    >
      <div className="mb-0.5 flex min-h-6 items-center justify-between gap-1">
        <DayLink dateKey={dateKey} context={context} isQuiet={props.isOutside} />
        {showsSumText && (
          <span
            title={sum.title}
            data-day-sum=""
            data-over-capacity={sum.overCapacity ? "true" : undefined}
            data-drag-preview={isPreviewing ? "true" : undefined}
            className={`mr-auto inline-flex min-w-0 items-center gap-0.5 truncate text-2xs ${
              sum.overCapacity
                ? "font-medium text-warning"
                : isPreviewing
                  ? "font-medium text-accent"
                  : "text-ink-muted"
            }`}
          >
            {sum.overCapacity && <AlertTriangle aria-hidden="true" className="h-3 w-3 shrink-0" />}
            <span className="truncate">{sum.text}</span>
          </span>
        )}
        <button
          type="button"
          data-add
          aria-label={`Add an item for ${day}`}
          title="Add an item"
          aria-expanded={isAdding}
          // The field would lose the keyboard, and close by itself before the click arrives
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (isAdding ? adding.setDraft(null) : add())}
          className="rounded p-1 text-ink-secondary opacity-0 focus-visible:outline-hidden group-hover/day:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent aria-expanded:opacity-100 pointer-coarse:opacity-100"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
      {showsCapacityBar && dailyCapacityMinutes && (
        <div
          title={sum.title}
          data-capacity-bar="true"
          data-capacity-fill={fillPercent}
          data-over-capacity={sum.overCapacity ? "true" : undefined}
          className="mb-1 h-1 w-full overflow-hidden rounded-full bg-border-subtle/80"
        >
          <span className="sr-only">{sum.title}</span>
          <div
            style={{ width: `${fillPercent}%` }}
            className={`h-full rounded-full transition-[width] ${
              sum.overCapacity ? "bg-warning" : isPreviewing ? "bg-accent" : "bg-accent/65"
            }`}
          />
        </div>
      )}
      {isWeek && effort.minutes > 0 && effort.unestimatedCount > 0 && (
        <p className="mb-1 px-1 text-2xs text-ink-muted">
          and {effort.unestimatedCount} without an estimate
        </p>
      )}
      {isAdding && (
        <div className="mb-1">
          <AddOnDay dateKey={dateKey} context={context} small />
        </div>
      )}
      {projectTargets.length > 0 && (
        <ul className="mb-0.5 space-y-0.5">
          {projectTargets.map((target) => {
            const key = target.projectId
              ? `project:${target.projectId}`
              : `space:${target.spaceId}`;
            const color = target.projectColor ?? target.spaceColor;
            const title = target.projectName ?? target.spaceName;
            const label = target.projectName
              ? context.hidesSpaces
                ? `${target.projectName} · target day`
                : `${target.projectName} (${target.spaceName}) · target day`
              : context.hidesSpaces
                ? "Target day"
                : `${target.spaceName} · target day`;
            const targetClass =
              "flex min-h-[1.375rem] w-full items-center gap-1 rounded border-l-2 border-l-(--target-tint) bg-[color-mix(in_oklab,var(--target-tint)_12%,var(--color-surface-elevated))] px-1 py-0.5 text-2xs leading-tight text-ink-primary transition-colors focus-visible:outline-hidden hover:bg-[color-mix(in_oklab,var(--target-tint)_22%,var(--color-surface-elevated))] focus-visible:ring-2 focus-visible:ring-accent";
            const inner = (
              <>
                <Flag aria-hidden="true" className="h-3 w-3 shrink-0" style={{ color }} />
                <span className="b4-bidi min-w-0 flex-1 truncate font-medium">{label}</span>
              </>
            );
            return (
              <li key={key}>
                {target.projectSlug ? (
                  <Link
                    to="/s/$slug/p/$projectSlug"
                    params={{ slug: target.spaceSlug, projectSlug: target.projectSlug }}
                    data-project-target={target.projectId ?? target.spaceId}
                    title={`${title} (${target.spaceName}) · Done by ${day}`}
                    aria-label={`${title} in ${target.spaceName}, target day`}
                    style={{ "--target-tint": color } as CSSProperties}
                    className={targetClass}
                  >
                    {inner}
                  </Link>
                ) : (
                  <Link
                    to="/s/$slug"
                    params={{ slug: target.spaceSlug }}
                    search={{ view: "overview" }}
                    data-project-target={target.spaceId}
                    title={`${target.spaceName} · Done by ${day}`}
                    aria-label={`${target.spaceName}, target day`}
                    style={{ "--target-tint": color } as CSSProperties}
                    className={targetClass}
                  >
                    {inner}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {isWeek ? (
        inGroups(entries).map(({ label, entries: group }) => (
          <div key={label ?? "first"} className="mb-2">
            {label && <h3 className="px-1 pb-0.5 text-2xs text-ink-muted">{label}</h3>}
            <Entries entries={group} context={context} whole />
          </div>
        ))
      ) : (
        <Entries entries={entries.slice(0, shownCount)} context={context} />
      )}
      {(entries.length > shownCount || props.canShowLess) && (
        <button
          type="button"
          data-stop
          aria-expanded={props.canShowLess}
          aria-label={
            props.canShowLess
              ? `Show less for ${day}`
              : `Show ${entries.length - shownCount} more for ${day}`
          }
          onClick={() => props.onShowAll(!props.canShowLess)}
          className="mt-0.5 min-h-[1.375rem] w-full truncate rounded px-1 py-0.5 text-left text-2xs text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:min-h-7"
        >
          {props.canShowLess ? "Show less" : `+${entries.length - shownCount} more`}
        </button>
      )}
    </td>
  );
}

function Entries(props: { entries: readonly Entry[]; context: CalendarContext; whole?: boolean }) {
  if (props.entries.length === 0) return null;
  return (
    <ul className={props.whole ? "space-y-1" : "space-y-0.5"}>
      {props.entries.map((entry) => (
        <EntryCard key={entry.key} entry={entry} context={props.context} whole={props.whole} />
      ))}
    </ul>
  );
}

/** A day by the time of day, once something on it has one. What is only due comes before that. */
function inGroups(entries: readonly Entry[]): Array<{ label?: string; entries: Entry[] }> {
  const isTimed = entries.some(({ item, isClosed }) => !isClosed && timeOfDay(item) !== "any");
  if (!isTimed) return [{ entries: [...entries] }];
  const isOnlyDue = ({ kind, isClosed }: Entry) => kind === "due" && !isClosed;
  return [
    { entries: entries.filter(isOnlyDue) },
    ...TIMES_OF_DAY.map(({ value, label }) => ({
      label,
      entries: entries.filter(
        (entry) => !entry.isClosed && !isOnlyDue(entry) && timeOfDay(entry.item) === value,
      ),
    })),
    { label: "Done", entries: entries.filter(({ isClosed }) => isClosed) },
  ].filter((group) => group.entries.length > 0);
}
