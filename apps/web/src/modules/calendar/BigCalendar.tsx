import type { Item } from "@b4work/contracts";
import { formatDuration, shiftDateKey } from "@b4work/contracts/date";
import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  MouseSensor,
  TouchSensor,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { Plus } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createClientBatchId } from "../../lib/batchId.ts";
import { dayInWords } from "../../lib/date.ts";
import { isEditableElement, isFieldGoneSuppressed } from "../../lib/shortcutState.ts";
import { TIMES_OF_DAY, timeOfDay } from "../../lib/timeOfDay.ts";
import { AddOnDay } from "./AddOnDay.tsx";
import { DayLink } from "./DayLink.tsx";
import { EntryCard } from "./EntryCard.tsx";
import type { CalendarContext } from "./context.ts";
import type { Period } from "./days.ts";
import { type Entry, minutesToDo } from "./entries.ts";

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

/** A month or a week as a table. Items can be dragged from day to day, and from and to the list. */
export function BigCalendar(props: {
  period: Period;
  days: ReadonlyMap<string, Entry[]>;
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
  const { period, days, context, onMove } = props;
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
    onMove({ ...entry, dateKey: from }, dateKey, batchId);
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
        style={{ "--table": `calc(100dvh - ${props.around - TABLE_HEAD}px)` } as CSSProperties}
      >
        <div className="flex flex-col gap-4 @min-[53rem]:flex-row @min-[53rem]:items-start">
          <div className="min-w-0 flex-1 overflow-hidden rounded-lg border border-border-subtle bg-surface-elevated">
            <DaysTable
              key={`${period.range}:${period.from}`}
              period={period}
              days={days}
              context={context}
              around={props.around}
              draggedFrom={dragged && "entry" in dragged ? dragged.entry.dateKey : undefined}
              followed={followed}
              onMoveBy={moveBy}
            />
          </div>
          {props.list}
        </div>
      </div>
      <DragOverlay dropAnimation={null}>
        {dragged && (
          <div className="w-fit max-w-56 truncate rounded border border-accent bg-surface-card px-2 py-1 text-xs text-ink-primary shadow-2xl">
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
  context: CalendarContext;
  around: number;
  /** The day of the entry that is being dragged. */
  draggedFrom: string | undefined;
  followed: { current: Followed | null };
  onMoveBy: (entry: Entry, by: number) => void;
}) {
  const { period, days, context, followed } = props;
  const tableRef = useRef<HTMLTableElement | null>(null);
  /** The days that show everything, although it is a lot. */
  const [openDays, setOpenDays] = useState<readonly string[]>([]);

  // All weeks are as high as they have to be to fill the window together
  const windowHeight = useSyncExternalStore(onResize, () => window.innerHeight);
  const line = window.matchMedia("(pointer: coarse)").matches ? LINE_FOR_FINGERS : LINE;
  const height = Math.max(
    DAY_HEAD + 3 * line,
    Math.floor((windowHeight - props.around) / period.weeks.length),
  );
  const isWeek = period.range === "week";
  const lines = isWeek ? Number.POSITIVE_INFINITY : Math.floor((height - DAY_HEAD) / line);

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
              className="h-7 px-2 text-left text-xs font-medium text-ink-muted"
            >
              {new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, { weekday: "short" })}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {period.weeks.map((week) => (
          <tr key={week[0]}>
            {week.map((dateKey) => {
              const entries = days.get(dateKey) ?? [];
              const isOpen = openDays.includes(dateKey);
              const showsAll = isOpen || entries.length <= lines;
              return (
                <Day
                  key={dateKey}
                  dateKey={dateKey}
                  entries={entries}
                  shownCount={showsAll ? entries.length : Math.max(1, lines - 1)}
                  isOutside={!period.has(dateKey)}
                  isWeek={isWeek}
                  draggedFrom={props.draggedFrom}
                  context={context}
                  onShowAll={(all) =>
                    setOpenDays((open) =>
                      all ? [...open, dateKey] : open.filter((day) => day !== dateKey),
                    )
                  }
                  canShowLess={isOpen && entries.length > lines}
                />
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What the arrow keys stop at in a day. */
const stopsOf = (day: HTMLElement) => [...day.querySelectorAll<HTMLElement>("[data-stop]")];

function Day(props: {
  dateKey: string;
  entries: Entry[];
  /** How many of them there is room for. */
  shownCount: number;
  canShowLess: boolean;
  onShowAll: (all: boolean) => void;
  /** Part of the month before or after. */
  isOutside: boolean;
  isWeek: boolean;
  draggedFrom: string | undefined;
  context: CalendarContext;
}) {
  const { dateKey, entries, shownCount, isWeek, context } = props;
  const { todayKey, adding } = context;
  const { setNodeRef, isOver } = useDroppable({ id: `day:${dateKey}`, data: { dateKey } });
  const day = dayInWords(dateKey, todayKey);
  const isAdding = adding.draft?.dateKey === dateKey;
  const minutes = isWeek ? minutesToDo(entries) : 0;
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
      <div className="mb-0.5 flex h-6 items-center justify-between gap-1">
        <DayLink dateKey={dateKey} context={context} isQuiet={props.isOutside} />
        {minutes > 0 && (
          <span
            title="Work that is planned for this day"
            className="mr-auto truncate text-[11px] text-ink-muted"
          >
            ~{formatDuration(minutes)}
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
          className="rounded p-1 text-ink-secondary opacity-0 outline-hidden group-hover/day:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent aria-expanded:opacity-100 pointer-coarse:opacity-100"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
      {isAdding && (
        <div className="mb-1">
          <AddOnDay dateKey={dateKey} context={context} small />
        </div>
      )}
      {isWeek ? (
        inGroups(entries).map(({ label, entries: group }) => (
          <div key={label ?? "first"} className="mb-2">
            {label && <h3 className="px-1 pb-0.5 text-[11px] text-ink-muted">{label}</h3>}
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
          className="mt-0.5 h-[22px] w-full truncate rounded px-1 text-left text-[11px] text-ink-secondary outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:h-7"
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
