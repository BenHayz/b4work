import type { BootstrapPayload, Item, TodaySummary } from "@b4work/contracts";
import {
  formatDuration,
  formatMultiDayTitle,
  multiDayPositionOn,
  shiftDateKey,
} from "@b4work/contracts/date";
import { generateOrderKeysBetween } from "@b4work/contracts/order";
import { DndContext, type DraggableSyntheticListeners, DragOverlay } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GripVertical } from "lucide-react";
import { type ReactNode, type RefObject, useMemo, useState } from "react";
import { useCopyItem } from "../../lib/agents.ts";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { dayInWords } from "../../lib/date.ts";
import { effortFromItems } from "../../lib/dayEffort.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { capturedFields } from "../../lib/quickCapture.ts";
import { canSkip } from "../../lib/requests.ts";
import {
  compareByStartTime,
  isCalendarEvent,
  startTimeOf,
  TIMES_OF_DAY,
  type TimeOfDay,
  timeChoices,
  timeInWords,
  timeOfDay,
  toDaySlot,
} from "../../lib/timeOfDay.ts";
import { useToast } from "../../lib/toast.tsx";
import { useDropGroup, useGroupDrag } from "../../lib/useGroupDrag.ts";
import { type ItemActions, itemActionKeys, useItemActions } from "../../lib/useItemActions.ts";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { type ItemSelection, useItemSelection } from "../../lib/useItemSelection.ts";
import { useListKeyboardNav } from "../../lib/useListKeyboardNav.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { UniversalBulkBar } from "../../shell/UniversalBulkBar.tsx";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { CaptureForm } from "../../ui/CaptureForm.tsx";
import { Badge, ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ItemRow } from "../../ui/ItemRow.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { Section } from "../../ui/Section.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import { SnoozePopover } from "../../ui/SnoozePopover.tsx";
import { SubtaskChecklist } from "../../ui/SubtaskChecklist.tsx";
import { SubtasksToggle } from "../../ui/SubtasksToggle.tsx";
import { PlanPicker } from "./PlanPicker.tsx";

type Layout = "list" | "time";

/** Older versions called the second one "day_plan". */
const readLayout = (stored: unknown): Layout =>
  stored === "time" || stored === "day_plan" ? "time" : "list";

/** The one group of a list that isn't sorted by time of day. */
const WHOLE_DAY = "day";

/** What every row needs to know. */
interface RowContext {
  bootstrap: BootstrapPayload;
  summary: TodaySummary;
  todayKey: string;
  layout: Layout;
  actions: ItemActions;
  selection: ItemSelection;
  focusedId: string | null;
  index: ReturnType<typeof useWorkspaceIndex>;
  onSetTime: (item: Item, time: TimeOfDay) => void;
  onOpenItem: (itemId: string) => void;
}

/** What someone wants to do on a day, in an order of their own or by time of day. */
export function DayPlan(props: {
  bootstrap: BootstrapPayload;
  summary: TodaySummary;
  todayKey: string;
  /** What is still to do. */
  open: readonly Item[];
  /** Open items due on this day without a planned day yet. */
  unscheduledDue?: readonly Item[];
  /** Done or canceled. */
  closed: readonly Item[];
  isPicking: boolean;
  onPick: (isPicking: boolean) => void;
  addRef: RefObject<HTMLInputElement | null>;
  onOpenItem: (itemId: string) => void;
}) {
  const {
    bootstrap,
    summary,
    todayKey,
    open,
    unscheduledDue = [],
    closed,
    isPicking,
    onPick,
    onOpenItem,
  } = props;
  const dayEffort = useMemo(
    () => effortFromItems([...open, ...unscheduledDue]),
    [open, unscheduledDue],
  );
  const { dateKey } = summary;
  const isPast = dateKey < todayKey;
  const day = dayInWords(dateKey, todayKey);
  const queryClient = useQueryClient();
  const toast = useToast();
  const offerUndo = useOfferUndo();
  const actions = useItemActions();
  const copyItem = useCopyItem(bootstrap);
  const index = useWorkspaceIndex(bootstrap);
  const [layout, setLayout] = useStoredState("b4work-today-mode", readLayout);

  const groups = useMemo(
    () =>
      layout === "list"
        ? new Map<string, readonly Item[]>([[WHOLE_DAY, open]])
        : new Map<string, readonly Item[]>(
            TIMES_OF_DAY.map(({ value }) => [
              value,
              open.filter((item) => timeOfDay(item) === value).sort(compareByStartTime),
            ]),
          ),
    [open, layout],
  );
  const shownItems = useMemo(() => [...groups.values(), closed].flat(), [groups, closed]);

  function setTime(item: Item, time: TimeOfDay): void {
    const daySlot = toDaySlot(time);
    const clearsStartTime = !isCalendarEvent(item) && startTimeOf(item) !== null;
    if (daySlot === item.daySlot && !clearsStartTime) return;
    const patch = clearsStartTime ? { daySlot, startTime: null } : { daySlot };
    const message = `Planned "${item.title}" for ${timeInWords(time, item)}`;
    actions.change(item, patch, message, "plan");
  }

  const selection = useItemSelection(shownItems);
  const { focusedId } = useListKeyboardNav({
    items: shownItems,
    onOpen: (item) => onOpenItem(item.id),
    onToggleSelect: (item, shiftKey) => selection.toggleItem(item.id, shiftKey),
    ...itemActionKeys(actions),
    onScheduleToday: dateKey === todayKey ? undefined : actions.scheduleToday,
    onScheduleTomorrow: (item) =>
      actions.schedule(item, shiftDateKey(isPast ? todayKey : dateKey, 1)),
    onStartFocus: bootstrap.activeFocusSession ? undefined : actions.startFocus,
    onCopyPrompt: (item) => void copyItem(item),
    onCycleDaySlot: (item) => {
      const times = TIMES_OF_DAY.map(({ value }) => value);
      const next = times[(times.indexOf(timeOfDay(item)) + 1) % times.length];
      if (next) setTime(item, next);
    },
  });

  const reorder = useMutation({
    mutationFn: ({ items, moved, batchId }: Reorder) => {
      const positions = generateOrderKeysBetween(null, null, items.length);
      const moves = items.map((item, idx) => ({
        id: item.id,
        position: positions[idx] as string,
        ...(item === moved ? { daySlot: item.daySlot } : {}),
      }));
      return api.reorderTodayItems({ dateKey, moves }, { batchId });
    },
    meta: { showsOwnError: true },
    onMutate: async ({ items }) => {
      const key = queryKeys.todaySummary(dateKey);
      await queryClient.cancelQueries({ queryKey: key });
      const before = queryClient.getQueryData(key);
      queryClient.setQueryData(key, {
        summary: { ...summary, scheduledItems: [...items, ...closed] },
      });
      return { before };
    },
    onError: (_err, _vars, context) => {
      queryClient.setQueryData(queryKeys.todaySummary(dateKey), context?.before);
      toast.push({ tone: "error", message: "The order couldn't be saved" });
    },
    onSuccess: (_res, { batchId, message }) => {
      if (message) offerUndo(message, batchId, { topic: "plan" });
    },
    onSettled: () => invalidateWorkspaceItemQueries(queryClient),
  });

  const groupNames = useMemo(
    () =>
      layout === "list"
        ? new Map([[WHOLE_DAY, `Plan for ${day}`]])
        : new Map<string, string>(TIMES_OF_DAY.map(({ value, label }) => [value, label])),
    [layout, day],
  );

  const { draggedId, dndProps } = useGroupDrag({
    groups,
    groupNames,
    onDrop: (itemId, group, toIndex) => {
      const item = open.find(({ id }) => id === itemId);
      if (!item) return;
      let moved = item;
      let message: string | undefined;
      if (group !== WHOLE_DAY && group !== timeOfDay(item)) {
        const time = group as TimeOfDay;
        const nextDaySlot = toDaySlot(time);
        const clearsStartTime = !isCalendarEvent(item) && startTimeOf(item) !== null;
        if (nextDaySlot === item.daySlot && !clearsStartTime) {
          toast.push({
            tone: "info",
            message: `"${item.title}" is at ${startTimeOf(item)}, so it stays in ${timeInWords(timeOfDay(item))}`,
          });
          return;
        }
        const nextMeta = clearsStartTime
          ? (({ startTime: _omit, ...rest }) => rest)(item.meta)
          : item.meta;
        moved = { ...item, daySlot: nextDaySlot, meta: nextMeta };
        message = `Planned "${item.title}" for ${timeInWords(time, item)}`;
      }
      // Next to its new neighbor, so that nothing else changes its place in the day
      const others = open.filter((other) => other !== item);
      const neighbors = (groups.get(group) ?? []).filter((other) => other !== item);
      const next = neighbors[toIndex];
      const last = neighbors.at(-1);
      const at = next ? others.indexOf(next) : last ? others.indexOf(last) + 1 : open.indexOf(item);
      const items = [...others.slice(0, at), moved, ...others.slice(at)];
      reorder.mutate({ items, moved, batchId: createClientBatchId(), message });
    },
  });
  const dragged = open.find(({ id }) => id === draggedId);

  const row: RowContext = {
    bootstrap,
    summary,
    todayKey,
    layout,
    actions,
    selection,
    focusedId,
    index,
    onSetTime: setTime,
    onOpenItem,
  };
  const closedIds = useMemo(() => closed.map((item) => item.id), [closed]);
  const closedRowFocus = useListRowFocus({
    itemIds: closedIds,
    emptyFallbackRef: props.addRef,
    resetKey: `${dateKey}:${layout}`,
  });
  const closedRows = closed.map((item) => <PlanRow key={item.id} item={item} row={row} closed />);

  const openTotal = Math.max(open.length, summary.scheduledOpenTotal ?? open.length);
  const scheduledTotal = Math.max(
    summary.scheduledItems.length,
    summary.scheduledTotal ?? summary.scheduledItems.length,
  );
  const headingCount = openTotal > open.length ? `${open.length} of ${openTotal}` : open.length;

  return (
    <Section
      title={`Plan for ${day}`}
      count={headingCount}
      action={
        (shownItems.length > 0 || isPicking) && (
          <div className="flex items-center gap-2">
            <SegmentedControl
              label="Show the plan as"
              value={layout}
              options={[
                { value: "list", label: "List" },
                { value: "time", label: "Time of day" },
              ]}
              onChange={setLayout}
            />
            <SelectToggle selection={selection} />
          </div>
        )
      }
    >
      {!isPast && (
        <CaptureForm
          bootstrap={bootstrap}
          label={`Add something for ${day}`}
          placeholder={`Add something for ${day}… (try #space, !high, 14:30 or ~30m)`}
          submitLabel="Add"
          inputRef={props.addRef}
          defaultDateKey={dateKey}
          toItem={(parsed) => ({
            type: "task",
            ...capturedFields(parsed),
            spaceId: parsed.spaceId ?? null,
            scheduledFor: parsed.scheduledFor ?? dateKey,
          })}
          describeOtherPlace={({ scheduledFor }) =>
            scheduledFor && scheduledFor !== dateKey
              ? `for ${dayInWords(scheduledFor, todayKey)}`
              : null
          }
        />
      )}
      {isPicking && (
        <PlanPicker
          bootstrap={bootstrap}
          dateKey={dateKey}
          todayKey={todayKey}
          byTime={layout === "time"}
          dayEffort={dayEffort}
          actions={actions}
          onOpenItem={onOpenItem}
          onClose={() => onPick(false)}
        />
      )}
      {shownItems.length > 0 ? (
        <DndContext {...dndProps}>
          <div className={LIST_CARD}>
            {open.length > 0 &&
              (layout === "list" ? (
                <DropGroup
                  id={WHOLE_DAY}
                  items={open}
                  row={row}
                  emptyFallbackRef={props.addRef}
                  resetKey={`${dateKey}:${layout}`}
                />
              ) : (
                TIMES_OF_DAY.map(({ value, label }) => (
                  <section key={value} aria-label={label}>
                    <DropGroup
                      id={value}
                      items={groups.get(value) ?? []}
                      row={row}
                      emptyFallbackRef={props.addRef}
                      resetKey={`${dateKey}:${layout}:${value}`}
                      heading={<TimeHeading label={label} items={groups.get(value) ?? []} />}
                    />
                  </section>
                ))
              ))}
            {closed.length > 0 && layout === "list" && (
              <div
                ref={closedRowFocus.containerRef}
                onFocusCapture={closedRowFocus.onFocusCapture}
                className="divide-y divide-border-subtle"
              >
                {closedRows}
              </div>
            )}
            {closed.length > 0 && layout === "time" && (
              <section aria-label="Done">
                <TimeHeading label="Done" />
                <div
                  ref={closedRowFocus.containerRef}
                  onFocusCapture={closedRowFocus.onFocusCapture}
                  className="divide-y divide-border-subtle"
                >
                  {closedRows}
                </div>
              </section>
            )}
            {scheduledTotal > summary.scheduledItems.length && (
              <div className="px-3 py-2 text-xs text-ink-muted">
                Showing {summary.scheduledItems.length} of {scheduledTotal} planned for {day}
              </div>
            )}
          </div>
          <DragOverlay>
            {dragged && (
              <div className="b4-bidi truncate rounded-lg border border-accent bg-surface-card px-3 py-2 text-sm text-ink-primary shadow-2xl">
                {dragged.title}
              </div>
            )}
          </DragOverlay>
        </DndContext>
      ) : (
        !isPicking && (
          <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-center text-sm text-ink-secondary">
            <p>{isPast ? `Nothing was planned for ${day}.` : `Nothing planned for ${day} yet.`}</p>
            {!isPast && (
              <button type="button" onClick={() => onPick(true)} className={SECONDARY_BUTTON}>
                Pick from your items
              </button>
            )}
          </div>
        )
      )}

      <UniversalBulkBar
        selectedItems={selection.selectedItems}
        selectableCount={selection.selectableCount}
        spaces={bootstrap.spaces}
        labels={bootstrap.labels}
        agentsEnabled={agentsModeOf(bootstrap) !== "disabled"}
        globalAgentsMode={agentsModeOf(bootstrap)}
        todayEnabled
        onSelectAll={selection.toggleAllVisible}
        onClear={selection.clearSelection}
      />
    </Section>
  );
}

const agentsModeOf = ({ modules }: BootstrapPayload) =>
  modules.find(({ manifest }) => manifest.id === "agents")?.globalMode ?? "disabled";

interface Reorder {
  /** Everything that is still to do, in its new order. */
  items: Item[];
  /** The one that was dragged, with its new time. */
  moved: Item;
  batchId: string;
  message?: string;
}

/** Items that can be dragged to another place, also to and from another group. */
function DropGroup(props: {
  id: string;
  items: readonly Item[];
  row: RowContext;
  emptyFallbackRef?: RefObject<HTMLElement | null>;
  resetKey?: string;
  heading?: ReactNode;
}) {
  const { items } = props;
  const { setNodeRef, isTarget } = useDropGroup(props.id, items);
  const itemIds = useMemo(() => items.map(({ id }) => id), [items]);
  const rowFocus = useListRowFocus({
    itemIds,
    emptyFallbackRef: props.emptyFallbackRef,
    resetKey: props.resetKey,
  });
  return (
    <div ref={setNodeRef} className={isTarget ? "bg-accent/15" : ""}>
      {props.heading}
      <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
        <div
          ref={rowFocus.containerRef}
          onFocusCapture={rowFocus.onFocusCapture}
          className="divide-y divide-border-subtle"
        >
          {items.map((item) => (
            <SortableRow key={item.id} item={item} row={props.row} />
          ))}
        </div>
      </SortableContext>
    </div>
  );
}

function TimeHeading(props: { label: string; items?: readonly Item[] }) {
  const { items } = props;
  const minutes = items?.reduce((sum, item) => sum + (item.estimatedMinutes ?? 0), 0) ?? 0;
  return (
    <h3 className="px-3 pt-3 pb-1.5 text-xs font-medium text-ink-secondary">
      {props.label}
      <span className="ml-2 font-normal text-ink-muted">
        {items?.length === 0 ? "Nothing yet" : minutes > 0 && `~${formatDuration(minutes)}`}
      </span>
    </h3>
  );
}

function SortableRow(props: { item: Item; row: RowContext }) {
  const { item } = props;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: item.id });
  const { onKeyDown: _ignoredKeyDown, ...pointerListeners } = listeners ?? {};
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={`group/drag relative ${isDragging ? "opacity-40" : ""}`}
    >
      <PlanRow item={item} row={props.row} dragListeners={pointerListeners} />
      {/* The mouse and a finger can also drag the row by its title. The keyboard needs this. */}
      <button
        ref={setActivatorNodeRef}
        type="button"
        {...attributes}
        {...listeners}
        aria-roledescription={undefined}
        aria-label={`Drag "${item.title}"`}
        title="Drag, or press Space and use the arrow keys"
        className="absolute top-1.5 left-0 z-10 flex h-7.5 w-3 cursor-grab items-center justify-center rounded text-ink-muted opacity-0 focus-visible:outline-hidden group-hover/drag:opacity-100 hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:hidden"
      >
        <GripVertical className="h-3.5 w-3.5 shrink-0" />
      </button>
    </div>
  );
}

function PlanRow(props: {
  item: Item;
  row: RowContext;
  closed?: boolean;
  dragListeners?: DraggableSyntheticListeners;
}) {
  const { item, row, closed = false } = props;
  const { bootstrap, summary, todayKey, actions, selection, index } = row;
  const [showsSubtasks, setShowsSubtasks] = useState(false);
  const entry = index.spaceById.get(item.spaceId ?? "");
  const span = multiDayPositionOn(item, summary.dateKey);
  const displayTitle = span ? formatMultiDayTitle(item.title, span) : undefined;
  const startTime = !span || span.day === 1 ? startTimeOf(item) : null;
  // The title of an event starts with its time, unless someone changed it
  const visibleStartTime = startTime && !item.title.includes(startTime) ? startTime : null;
  const isCalendar = isCalendarEvent(item);
  const time =
    item.daySlot && row.layout === "list"
      ? [
          timeChoices(item).find(({ value }) => value === item.daySlot)?.label,
          isCalendar ? visibleStartTime : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : visibleStartTime;

  const isFollowUp = !closed && item.waitingOn === "other" && !/^ask again\b/i.test(item.title);

  return (
    <div>
      <ItemRow
        item={item}
        titlePrefix={isFollowUp ? "Ask again:" : undefined}
        displayTitle={displayTitle}
        canceled={closed && !item.completedAt}
        focused={row.focusedId === item.id}
        // The boxes only show in select mode, so that all lists on the page start at the same place
        selection={selection.isSelecting ? selection : undefined}
        onToggleDone={() => actions.toggleDone(item)}
        onOpen={() => row.onOpenItem(item.id)}
        dragListeners={props.dragListeners}
        badges={
          <>
            <SubtasksToggle
              title={item.title}
              count={summary.subtaskCounts?.[item.id]}
              open={showsSubtasks}
              onToggle={() => setShowsSubtasks((v) => !v)}
            />
            <ItemBadges
              item={item}
              closed={closed}
              todayKey={todayKey}
              labelById={index.labelById}
              space={entry?.space}
              hideDay
              onOpenParent={row.onOpenItem}
              blockerCount={summary.activeBlockerCounts?.[item.id]}
              blockingCount={summary.activeBlockingCounts?.[item.id]}
            />
            {!closed && time && <Badge>{time}</Badge>}
            {!closed && item.estimatedMinutes !== null && (
              <Badge title="Estimate">~{formatDuration(item.estimatedMinutes)}</Badge>
            )}
          </>
        }
        menu={
          <>
            {!closed && (
              <SnoozePopover
                todayKey={todayKey}
                currentDateKey={summary.dateKey}
                itemTitle={item.title}
                onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
                onSelectLater={() => actions.moveToLater(item)}
                onSkipOccurrence={canSkip(item, entry) ? () => actions.skip(item) : undefined}
              />
            )}
            <ItemMenu
              item={item}
              actions={actions}
              canFocus={!bootstrap.activeFocusSession}
              statuses={entry?.statuses}
              extraGroup={
                closed
                  ? undefined
                  : {
                      heading: "Time of day",
                      entries: timeChoices(item).map(({ value, label }) => ({
                        label,
                        checked:
                          !isCalendar && startTimeOf(item) !== null
                            ? false
                            : item.daySlot === toDaySlot(value),
                        onSelect: () => row.onSetTime(item, value),
                      })),
                    }
              }
            />
          </>
        }
      />
      {showsSubtasks && <SubtaskChecklist belowRow parentItem={item} onOpenItem={row.onOpenItem} />}
    </div>
  );
}
