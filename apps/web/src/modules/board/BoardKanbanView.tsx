import type { FieldDefinition, Item, Label, Status } from "@b4work/contracts";
import { generateOrderKeyBetween, generateOrderKeysBetween } from "@b4work/contracts/order";
import { appendSentence, formatSingleEndedRepeatNote } from "@b4work/contracts/recurrence";
import { countOf } from "@b4work/contracts/words";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Archive, ChevronLeft, ChevronRight, GripVertical, Plus } from "lucide-react";
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { formatDoneDate, formatDoneTooltip, useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useToast } from "../../lib/toast.tsx";
import { useCompleteOpenSubtasks } from "../../lib/useCompleteOpenSubtasks.ts";
import { useDropGroup, useGroupDrag } from "../../lib/useGroupDrag.ts";
import { type ItemActions, useItemActions } from "../../lib/useItemActions.ts";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { useItemSelection } from "../../lib/useItemSelection.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { placesInLongList, useNearScreen } from "../../lib/useNearScreen.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON } from "../../ui/buttonStyles.ts";
import { CompleteButton } from "../../ui/CompleteButton.tsx";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { Menu } from "../../ui/Menu.tsx";
import { SelectBox } from "../../ui/SelectBox.tsx";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import type { SpaceViewProps } from "../types.ts";
import { BulkSelectionBar } from "./BulkSelectionBar.tsx";
import { OlderDoneLine } from "./OlderDoneLine.tsx";
import { useAddItem } from "./useAddItem.ts";
import { ViewOptions } from "./ViewOptions.tsx";

/** More than this at once, and little of it gets done. */
const MANY_IN_PROGRESS = 5;

const CARD_TITLE = "b4-bidi text-left text-sm leading-snug break-words";

/** What every card needs to know. */
interface CardContext {
  view: SpaceViewProps;
  actions: ItemActions;
  toggleItem: (id: string, shiftKey?: boolean) => void;
  statusById: ReadonlyMap<string, Status>;
  labelById: ReadonlyMap<string, Label>;
  cycleNameById: ReadonlyMap<string, string>;
  fields: readonly FieldDefinition[];
  todayKey: string;
}

interface ItemOrderSnapshot {
  statusId: string | null;
  position: string;
  completedAt: string | null;
  updatedAt: string;
}

function spaceItemPagesFilter(spaceId: string) {
  return {
    queryKey: queryKeys.itemsPrefix,
    predicate: (query: { queryKey: readonly unknown[] }) =>
      (query.queryKey[1] === "space" || query.queryKey[1] === "list") &&
      query.queryKey[2] === spaceId,
  };
}

function shallowEqualRecord(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

export default function BoardKanbanView(props: SpaceViewProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const offerUndo = useOfferUndo();
  const completeSubtasks = useCompleteOpenSubtasks();
  const actions = useItemActions();
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const stableActions = useMemo<ItemActions>(
    () => ({
      get todayKey() {
        return actionsRef.current.todayKey;
      },
      change: (...args) => actionsRef.current.change(...args),
      toggleDone: (...args) => actionsRef.current.toggleDone(...args),
      acceptWork: (...args) => actionsRef.current.acceptWork(...args),
      schedule: (...args) => actionsRef.current.schedule(...args),
      scheduleToday: (...args) => actionsRef.current.scheduleToday(...args),
      scheduleTomorrow: (...args) => actionsRef.current.scheduleTomorrow(...args),
      unschedule: (...args) => actionsRef.current.unschedule(...args),
      moveToLater: (...args) => actionsRef.current.moveToLater(...args),
      moveToSpace: (...args) => actionsRef.current.moveToSpace(...args),
      makeStandalone: (...args) => actionsRef.current.makeStandalone(...args),
      setParent: (...args) => actionsRef.current.setParent(...args),
      setStatus: (...args) => actionsRef.current.setStatus(...args),
      archive: (...args) => actionsRef.current.archive(...args),
      restore: (...args) => actionsRef.current.restore(...args),
      skip: (...args) => actionsRef.current.skip(...args),
      remove: (...args) => actionsRef.current.remove(...args),
      setPriority: (...args) => actionsRef.current.setPriority(...args),
      startFocus: (...args) => actionsRef.current.startFocus(...args),
    }),
    [],
  );
  const todayKey = useTodayDateKey();
  const { space, statuses: allStatuses, fieldDefinitions } = props.space;
  const [collapsedIds, setCollapsedIds] = useStoredState(
    `b4work.kanban.collapsed.${space.id}`,
    // Canceled work only takes up room, until someone wants to see it
    (stored): string[] =>
      Array.isArray(stored)
        ? stored
        : allStatuses.filter((st) => st.group === "canceled").map((st) => st.id),
  );

  // Someone who filters by status only wants to see those columns
  const wantedStatusIds = props.filtering?.filters.statusIds;
  const wantedStatusSet = useMemo(() => new Set(wantedStatusIds ?? []), [wantedStatusIds]);
  const collapsedSet = useMemo(() => new Set(collapsedIds), [collapsedIds]);
  const statuses = useMemo(
    () =>
      wantedStatusSet.size > 0
        ? allStatuses.filter((st) => wantedStatusSet.has(st.id))
        : allStatuses,
    [allStatuses, wantedStatusSet],
  );
  const statusById = useMemo(() => new Map(allStatuses.map((st) => [st.id, st])), [allStatuses]);
  const labelById = useMemo(
    () => new Map<string, Label>((props.labels ?? []).map((label) => [label.id, label])),
    [props.labels],
  );
  const cycleNameById = useMemo(
    () => new Map<string, string>((props.cycles ?? []).map(({ cycle }) => [cycle.id, cycle.name])),
    [props.cycles],
  );

  const columns = useMemo(() => {
    const byStatus = new Map<string, Item[]>(allStatuses.map((st) => [st.id, []]));
    for (const item of props.items) byStatus.get(item.statusId ?? "")?.push(item);
    for (const [statusId, column] of byStatus) {
      const group = statusById.get(statusId)?.group;
      if (group === "done" || group === "canceled") {
        column.sort((a, b) => {
          const timeA = a.completedAt ?? a.updatedAt;
          const timeB = b.completedAt ?? b.updatedAt;
          if (timeA !== timeB) return timeA > timeB ? -1 : 1;
          if (a.position !== b.position) return a.position < b.position ? -1 : 1;
          return a.id.localeCompare(b.id);
        });
      } else {
        column.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
      }
    }
    return byStatus;
  }, [props.items, allStatuses, statusById]);

  const isCollapsed = useCallback(
    (statusId: string) => collapsedSet.has(statusId) && !wantedStatusSet.has(statusId),
    [collapsedSet, wantedStatusSet],
  );
  const setCollapsed = (statusId: string, collapsed: boolean) =>
    setCollapsedIds([
      ...collapsedIds.filter((id) => id !== statusId),
      ...(collapsed ? [statusId] : []),
    ]);
  const columnTotal = (statusId: string) => {
    const loaded = columns.get(statusId)?.length ?? 0;
    if (!props.groupCounts) return loaded;
    return Math.max(loaded, props.groupCounts.status[statusId] ?? 0);
  };
  const columnHidden = (statusId: string) => props.hiddenCompletedByStatus?.[statusId] ?? 0;
  const emptyIds = statuses
    .filter((st) => columnTotal(st.id) + columnHidden(st.id) === 0)
    .map((st) => st.id);

  const openColumns = useMemo(
    () => statuses.filter((st) => !isCollapsed(st.id)).map((st) => columns.get(st.id) ?? []),
    [statuses, isCollapsed, columns],
  );
  const openItems = useMemo(() => openColumns.flat(), [openColumns]);
  const places = useMemo(() => placesInLongList(...openColumns), [openColumns]);
  const selection = useItemSelection(openItems);

  const pendingReordersRef = useRef(0);
  const orderTokenRef = useRef(0);
  const latestTokenByItemIdRef = useRef(new Map<string, number>());
  const baselineByItemIdRef = useRef(new Map<string, ItemOrderSnapshot>());

  const reorder = useMutation({
    scope: { id: `board-reorder:${space.id}` },
    mutationFn: ({
      spaceId,
      moves,
      batchId,
    }: {
      spaceId: string;
      moves: Move[];
      batchId: string;
      moved?: { title: string; statusName: string };
    }) => api.reorderItems({ spaceId, moves }, { batchId }),
    meta: { showsOwnError: true },
    onMutate: async ({ spaceId, moves }) => {
      pendingReordersRef.current += 1;
      const token = ++orderTokenRef.current;
      for (const move of moves) {
        latestTokenByItemIdRef.current.set(move.id, token);
      }
      const pages = spaceItemPagesFilter(spaceId);
      await queryClient.cancelQueries(pages);
      const moveById = new Map(moves.map((move) => [move.id, move]));
      const now = new Date().toISOString();
      const confirmedSnapshots = new Map<string, ItemOrderSnapshot>();
      queryClient.setQueriesData(pages, (page: { items?: Item[] } | undefined) => {
        if (!Array.isArray(page?.items) || !page.items.some((item) => moveById.has(item.id))) {
          return page;
        }
        return {
          ...page,
          items: page.items.map((item) => {
            const move = moveById.get(item.id);
            if (!move) return item;
            if (!baselineByItemIdRef.current.has(item.id)) {
              baselineByItemIdRef.current.set(item.id, {
                statusId: item.statusId,
                position: item.position,
                completedAt: item.completedAt,
                updatedAt: item.updatedAt,
              });
            }
            const wasDone = statusById.get(item.statusId ?? "")?.group === "done";
            const targetGroup = statusById.get(move.statusId)?.group;
            const isDone = targetGroup === "done";
            const completedAt = isDone
              ? (item.completedAt ?? now)
              : wasDone
                ? null
                : item.completedAt;
            const updatedAt =
              move.statusId !== item.statusId &&
              (targetGroup === "done" || targetGroup === "canceled")
                ? now
                : item.updatedAt;
            confirmedSnapshots.set(item.id, {
              statusId: move.statusId,
              position: move.position,
              completedAt,
              updatedAt,
            });
            return {
              ...item,
              statusId: move.statusId,
              position: move.position,
              completedAt,
              updatedAt,
            };
          }),
        };
      });
      return { spaceId, token, confirmedSnapshots };
    },
    onError: (_err, vars, context) => {
      if (context) {
        const rollbackById = new Map<string, ItemOrderSnapshot>();
        for (const move of vars.moves) {
          if (latestTokenByItemIdRef.current.get(move.id) === context.token) {
            const baseline = baselineByItemIdRef.current.get(move.id);
            if (baseline) rollbackById.set(move.id, baseline);
          }
        }
        if (rollbackById.size > 0) {
          queryClient.setQueriesData(
            spaceItemPagesFilter(context.spaceId),
            (page: { items?: Item[] } | undefined) => {
              if (
                !Array.isArray(page?.items) ||
                !page.items.some((item) => rollbackById.has(item.id))
              ) {
                return page;
              }
              return {
                ...page,
                items: page.items.map((item) => {
                  const snapshot = rollbackById.get(item.id);
                  return snapshot ? { ...item, ...snapshot } : item;
                }),
              };
            },
          );
        }
      }
      toast.push({ tone: "error", message: "The card couldn't be moved" });
    },
    onSuccess: (res, { batchId, moved }, context) => {
      for (const [id, snapshot] of context?.confirmedSnapshots ?? []) {
        baselineByItemIdRef.current.set(id, snapshot);
      }
      if (!moved) return;
      const subtasks = res.affectedSubtasks
        ? ` and ${countOf(res.affectedSubtasks, "subtask")}`
        : "";
      const repeatNote = res.lastOccurrence
        ? "That was the last time."
        : formatSingleEndedRepeatNote(res);
      const base = appendSentence(
        `Moved "${moved.title}"${subtasks} to ${moved.statusName}`,
        repeatNote,
      );
      if (res.openSubtaskIds && res.openSubtaskIds.length > 0) {
        const n = res.openSubtaskIds.length;
        const openIds = res.openSubtaskIds;
        offerUndo(
          appendSentence(base, `${countOf(n, "subtask")} ${n === 1 ? "is" : "are"} still open`),
          batchId,
          {
            next: {
              label: "Complete them",
              run: () => completeSubtasks.mutate(openIds),
            },
          },
        );
      } else {
        offerUndo(base, batchId);
      }
    },
    onSettled: () => {
      pendingReordersRef.current = Math.max(0, pendingReordersRef.current - 1);
      if (pendingReordersRef.current === 0) {
        baselineByItemIdRef.current.clear();
        latestTokenByItemIdRef.current.clear();
        invalidateWorkspaceItemQueries(queryClient);
      }
    },
  });

  const groupNames = useMemo(
    () => new Map(allStatuses.map((status) => [status.id, status.name])),
    [allStatuses],
  );

  const { draggedId, dndProps } = useGroupDrag({
    groups: columns,
    groupNames,
    collapsed: collapsedIds,
    onDrop: (itemId, statusId, index) => {
      const dragged = props.items.find((item) => item.id === itemId);
      if (!dragged) return;
      const isOtherColumn = dragged.statusId !== statusId;
      const targetGroup = statusById.get(statusId)?.group;
      // Done and Canceled columns are ordered newest-first rather than by manual position.
      if (targetGroup === "done" || targetGroup === "canceled") {
        if (!isOtherColumn) return;
        reorder.mutate({
          spaceId: space.id,
          moves: [{ id: dragged.id, statusId, position: dragged.position }],
          batchId: createClientBatchId(),
          moved: { title: dragged.title, statusName: statusById.get(statusId)?.name ?? "" },
        });
        return;
      }
      const others = (columns.get(statusId) ?? []).filter((item) => item !== dragged);
      const moves = placeBetween(dragged, statusId, others, index);
      if (moves.length === 0) return;
      reorder.mutate({
        spaceId: space.id,
        moves,
        batchId: createClientBatchId(),
        moved: isOtherColumn
          ? { title: dragged.title, statusName: statusById.get(statusId)?.name ?? "" }
          : undefined,
      });
    },
  });
  const draggedItem = props.items.find((item) => item.id === draggedId);
  const shownFields = useMemo(
    () => (props.customFieldsEnabled ? fieldDefinitions.slice(0, 2) : []),
    [props.customFieldsEnabled, fieldDefinitions],
  );
  const card = useMemo<CardContext>(
    () => ({
      view: props,
      actions: stableActions,
      toggleItem: selection.toggleItem,
      statusById,
      labelById,
      cycleNameById,
      fields: shownFields,
      todayKey,
    }),
    [
      props,
      stableActions,
      selection.toggleItem,
      statusById,
      labelById,
      cycleNameById,
      shownFields,
      todayKey,
    ],
  );

  return (
    <div className={selection.selectedCount > 0 ? "pb-20" : ""}>
      <ViewOptions slot={props.optionsSlot}>
        {emptyIds.some((id) => !isCollapsed(id)) && (
          <button
            type="button"
            onClick={() => setCollapsedIds([...new Set([...collapsedIds, ...emptyIds])])}
            className={QUIET_BUTTON}
          >
            Collapse empty
          </button>
        )}
        {statuses.some((st) => isCollapsed(st.id)) && (
          <button type="button" onClick={() => setCollapsedIds([])} className={QUIET_BUTTON}>
            Expand all
          </button>
        )}
        <SelectToggle selection={selection} />
      </ViewOptions>

      <DndContext {...dndProps}>
        <div className="flex items-stretch gap-3 overflow-x-auto pb-4">
          {statuses.map((status) => {
            const colItems = columns.get(status.id) ?? [];
            const total = columnTotal(status.id);
            const hidden = columnHidden(status.id);
            return isCollapsed(status.id) ? (
              <CollapsedColumn
                key={status.id}
                status={status}
                items={colItems}
                total={total}
                hidden={hidden}
                onExpand={() => setCollapsed(status.id, false)}
              />
            ) : (
              <Column
                key={status.id}
                status={status}
                items={colItems}
                total={total}
                hidden={hidden}
                card={card}
                places={places}
                isSelected={selection.isSelected}
                isSelecting={selection.isSelecting}
                onCollapse={() => setCollapsed(status.id, true)}
              />
            );
          })}
        </div>

        <DragOverlay>
          {draggedItem && (
            <div className="rounded-lg border border-accent bg-surface-card p-2.5 shadow-2xl">
              <CardContent item={draggedItem} card={card} isSelecting={selection.isSelecting} />
            </div>
          )}
        </DragOverlay>
      </DndContext>

      <BulkSelectionBar view={props} selection={selection} />
    </div>
  );
}

interface Move {
  id: string;
  statusId: string;
  position: string;
}

/** Puts an item at a place in a column. Mostly that only moves the item itself. */
function placeBetween(item: Item, statusId: string, others: Item[], index: number): Move[] {
  const before = others[index - 1]?.position ?? null;
  const after = others[index]?.position ?? null;
  if (before !== null && after !== null && before >= after) {
    // Re-key only the colliding run so large columns stay well under the 200-move server cap
    let start = index - 1;
    while (start > 0 && (others[start - 1]?.position ?? "") >= before) start -= 1;
    let end = index;
    while (end < others.length - 1 && (others[end + 1]?.position ?? "") <= after) end += 1;
    const leftKey = start > 0 ? (others[start - 1]?.position ?? null) : null;
    const rightKey = end < others.length - 1 ? (others[end + 1]?.position ?? null) : null;
    const run = [...others.slice(start, index), item, ...others.slice(index, end + 1)];
    const positions = generateOrderKeysBetween(leftKey, rightKey, run.length);
    return run.map(({ id }, i) => ({ id, statusId, position: positions[i] as string }));
  }
  const position = generateOrderKeyBetween(before, after);
  if (item.statusId === statusId && item.position === position) return [];
  return [{ id: item.id, statusId, position }];
}

function ColumnCount(props: {
  status: Status;
  loaded: number;
  total: number;
  hidden: number;
  compact?: boolean;
}) {
  const { status, loaded, total, hidden, compact } = props;
  const displayTotal = total + hidden;
  const isMany = status.group === "in_progress" && displayTotal > MANY_IN_PROGRESS;
  const partial = loaded < total;
  const label = !compact && partial ? `${loaded} of ${displayTotal}` : String(displayTotal);
  const title = isMany
    ? "That is a lot to have in progress at once"
    : partial
      ? `${loaded} of ${displayTotal} loaded`
      : hidden > 0
        ? `${loaded} from the last two weeks, ${hidden} older`
        : undefined;
  return (
    <span
      title={title}
      className={`shrink-0 rounded px-1.5 py-0.5 text-2xs tabular-nums ${
        isMany ? "bg-amber-500/15 font-medium text-amber-200" : "text-ink-muted"
      }`}
    >
      {label}
    </span>
  );
}

function CollapsedColumn(props: {
  status: Status;
  items: Item[];
  total: number;
  hidden: number;
  onExpand: () => void;
}) {
  const { status, items, total, hidden } = props;
  const { setNodeRef, isTarget } = useDropGroup(status.id, items);
  return (
    <section
      ref={setNodeRef}
      data-status-id={status.id}
      data-collapsed="true"
      aria-label={`${status.name} column (collapsed)`}
      className={`w-11 shrink-0 self-stretch rounded-lg border transition-colors ${
        isTarget ? "border-accent bg-accent/15" : "border-border-subtle bg-surface-elevated"
      }`}
    >
      <button
        type="button"
        aria-expanded={false}
        aria-label={`Expand ${status.name} column`}
        title={`Expand ${status.name}`}
        onClick={props.onExpand}
        className="flex h-full min-h-40 w-full flex-col items-center gap-2 rounded-lg py-3 text-ink-secondary hover:bg-surface-hover/50 hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
      >
        <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: status.color }}
        />
        <ColumnCount status={status} loaded={items.length} total={total} hidden={hidden} compact />
        <span className="b4-bidi flex-1 text-xs font-semibold [writing-mode:vertical-rl]">
          {status.name}
        </span>
      </button>
    </section>
  );
}

function Column(props: {
  status: Status;
  items: Item[];
  total: number;
  hidden: number;
  card: CardContext;
  places: ReadonlyMap<string, number>;
  isSelected: (id: string) => boolean;
  isSelecting: boolean;
  onCollapse: () => void;
}) {
  const { status, items, total, hidden } = props;
  const { view } = props.card;
  const { setNodeRef, isTarget } = useDropGroup(status.id, items);
  const [isAdding, setIsAdding] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const itemIds = useMemo(() => items.map((i) => i.id), [items]);
  const rowFocus = useListRowFocus({
    itemIds,
    emptyFallbackRef: addButtonRef,
    resetKey: status.id,
  });
  const missing = Math.max(0, total - items.length);
  const groupKey = `status:${status.id}`;
  const isLoadingGroup = view.loadingGroupKeys?.has(groupKey) ?? false;

  useEffect(() => {
    if (
      view.showOlderCompleted &&
      status.group === "done" &&
      items.length === 0 &&
      missing > 0 &&
      !isLoadingGroup &&
      !view.hasLoadError
    ) {
      view.onLoadGroupMore?.({ key: groupKey, filter: { statusId: [status.id] } });
    }
  }, [
    view.showOlderCompleted,
    status.group,
    status.id,
    items.length,
    missing,
    isLoadingGroup,
    view.hasLoadError,
    view.onLoadGroupMore,
    groupKey,
  ]);

  function closeAddForm(): void {
    flushSync(() => setIsAdding(false));
    addButtonRef.current?.focus();
  }

  return (
    <section
      ref={setNodeRef}
      data-status-id={status.id}
      aria-label={`${status.name} column`}
      className={`flex min-h-40 max-h-[calc(100dvh-7rem)] max-w-80 min-w-64 flex-1 flex-col rounded-lg border transition-colors ${
        isTarget ? "border-accent/70 bg-accent/5" : "border-border-subtle bg-surface-elevated"
      }`}
    >
      <header className="flex items-center gap-2 py-2 pr-2 pl-3">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: status.color }}
        />
        <h2 className="b4-bidi truncate text-xs font-semibold text-ink-primary">{status.name}</h2>
        <ColumnCount status={status} loaded={items.length} total={total} hidden={hidden} />
        <div className="ml-auto flex shrink-0 items-center text-ink-secondary">
          {status.group === "done" && view.onArchiveDone && (
            <Menu
              label={`Actions for ${status.name}`}
              groups={[
                {
                  entries: [
                    {
                      label: "Archive what is done…",
                      icon: Archive,
                      onSelect: () => view.onArchiveDone?.(status),
                    },
                  ],
                },
              ]}
            />
          )}
          <button
            type="button"
            aria-expanded={true}
            aria-label={`Collapse ${status.name} column`}
            title={`Collapse ${status.name}`}
            onClick={props.onCollapse}
            className="rounded p-1.5 hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <button
            ref={addButtonRef}
            type="button"
            aria-label={`Add card to ${status.name}`}
            title={`Add card to ${status.name}`}
            aria-expanded={isAdding}
            onClick={() => setIsAdding((v) => !v)}
            className="rounded p-1.5 hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {isAdding && <AddCardForm view={view} status={status} onClose={closeAddForm} />}

      <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
        <div
          ref={rowFocus.containerRef}
          onFocusCapture={rowFocus.onFocusCapture}
          className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pt-0.5 pb-6"
        >
          {items.map((item) => (
            <CardPlace
              key={item.id}
              item={item}
              card={props.card}
              rowIndex={props.places.get(item.id)}
              isSelected={props.isSelected(item.id)}
              isSelecting={props.isSelecting}
            />
          ))}
          {missing > 0 && view.onLoadGroupMore && (
            <button
              type="button"
              disabled={isLoadingGroup}
              onClick={() =>
                view.onLoadGroupMore?.({
                  key: groupKey,
                  filter: { statusId: [status.id] },
                })
              }
              className="rounded-md border border-border-subtle bg-surface-card px-2.5 py-1.5 text-center text-xs text-ink-secondary hover:bg-surface-hover hover:text-ink-primary disabled:opacity-50"
            >
              {isLoadingGroup ? "Loading..." : `${missing} more`}
            </button>
          )}
          {hidden > 0 && view.recentCompletedCutoff && (
            <OlderDoneLine
              count={hidden}
              cutoffDateKey={view.recentCompletedCutoff}
              todayKey={props.card.todayKey}
              onShow={view.onShowOlderCompleted}
              className="rounded-md border border-border-subtle bg-surface-card px-2.5 py-2"
            />
          )}
        </div>
      </SortableContext>
    </section>
  );
}

function AddCardForm(props: { view: SpaceViewProps; status: Status; onClose: () => void }) {
  const { status } = props;
  const addItem = useAddItem(props.view.space, { filtering: props.view.filtering });
  const [title, setTitle] = useState("");
  const submittingRef = useRef(false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const typed = title.trim();
        if (!typed || submittingRef.current || addItem.isPending) return;
        submittingRef.current = true;
        setTitle("");
        addItem.mutate(
          { title: typed, statusId: status.id },
          {
            onError: () => setTitle((now) => now || typed),
            onSettled: () => {
              submittingRef.current = false;
            },
          },
        );
      }}
      className="space-y-2 border-y border-border-subtle p-2"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
        autoFocus
        dir="auto"
        aria-label={`New card in ${status.name}`}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            props.onClose();
          }
        }}
        placeholder="Card title..."
        className="w-full rounded border border-border-subtle bg-surface-card px-2.5 py-1.5 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
      />
      <div className="flex justify-end gap-1.5">
        <button type="button" onClick={props.onClose} className={QUIET_BUTTON}>
          Cancel
        </button>
        <button
          type="submit"
          disabled={!title.trim() || addItem.isPending}
          className={PRIMARY_BUTTON}
        >
          Add
        </button>
      </div>
    </form>
  );
}

interface SortableHandle {
  setNodeRef: (node: HTMLElement | null) => void;
  setActivatorNodeRef: (node: HTMLElement | null) => void;
  attributes: ReturnType<typeof useSortable>["attributes"];
  listeners: ReturnType<typeof useSortable>["listeners"];
  transform: string | undefined;
  transition: string | undefined;
  isDragging: boolean;
}

/** Registers a card with dnd-kit only while it is near the screen, keeping the title button mounted. */
function SortableBridge(props: {
  id: string;
  cardElRef: RefObject<HTMLDivElement | null>;
  handleElRef: RefObject<HTMLButtonElement | null>;
  onChange: (handle: SortableHandle | null) => void;
}) {
  const { id, cardElRef, handleElRef, onChange } = props;
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  const transformCss = CSS.Transform.toString(transform);
  const listenersRef = useRef(listeners);
  listenersRef.current = listeners;
  const listenerKeys = listeners ? Object.keys(listeners).sort().join(",") : "";
  const stableListeners = useMemo(() => {
    if (!listenerKeys) return undefined;
    const delegated: Record<string, (event: unknown) => void> = {};
    for (const key of listenerKeys.split(",")) {
      delegated[key] = (event: unknown) => {
        const handler = (listenersRef.current as Record<string, unknown> | undefined)?.[key];
        if (typeof handler === "function") (handler as (e: unknown) => void)(event);
      };
    }
    return delegated as ReturnType<typeof useSortable>["listeners"];
  }, [listenerKeys]);
  const prevHandleRef = useRef<SortableHandle | null>(null);
  const registeredNodeRef = useRef<HTMLElement | null>(null);
  const registeredNodeSetterRef = useRef<((node: HTMLElement | null) => void) | null>(null);
  const registeredActivatorRef = useRef<HTMLElement | null>(null);
  const registeredActivatorSetterRef = useRef<((node: HTMLElement | null) => void) | null>(null);

  useLayoutEffect(() => {
    if (
      registeredNodeRef.current !== cardElRef.current ||
      registeredNodeSetterRef.current !== setNodeRef
    ) {
      registeredNodeRef.current = cardElRef.current;
      registeredNodeSetterRef.current = setNodeRef;
      setNodeRef(cardElRef.current);
    }
    if (
      registeredActivatorRef.current !== handleElRef.current ||
      registeredActivatorSetterRef.current !== setActivatorNodeRef
    ) {
      registeredActivatorRef.current = handleElRef.current;
      registeredActivatorSetterRef.current = setActivatorNodeRef;
      setActivatorNodeRef(handleElRef.current);
    }
    const prev = prevHandleRef.current;
    if (
      prev &&
      prev.setNodeRef === setNodeRef &&
      prev.setActivatorNodeRef === setActivatorNodeRef &&
      prev.listeners === stableListeners &&
      prev.transform === transformCss &&
      prev.transition === transition &&
      prev.isDragging === isDragging &&
      shallowEqualRecord(
        prev.attributes as unknown as Record<string, unknown>,
        attributes as unknown as Record<string, unknown>,
      )
    ) {
      return;
    }
    const next: SortableHandle = {
      setNodeRef,
      setActivatorNodeRef,
      attributes,
      listeners: stableListeners,
      transform: transformCss,
      transition,
      isDragging,
    };
    prevHandleRef.current = next;
    onChange(next);
  });

  useLayoutEffect(
    () => () => {
      prevHandleRef.current = null;
      registeredNodeRef.current = null;
      registeredNodeSetterRef.current = null;
      registeredActivatorRef.current = null;
      registeredActivatorSetterRef.current = null;
      setNodeRef(null);
      setActivatorNodeRef(null);
      onChange(null);
    },
    [onChange, setNodeRef, setActivatorNodeRef],
  );

  return null;
}

const CardPlace = memo(function CardPlace(props: {
  item: Item;
  card: CardContext;
  rowIndex?: number;
  isSelected: boolean;
  isSelecting: boolean;
}) {
  const { item, card, rowIndex, isSelected, isSelecting } = props;
  const { ref, isNear, style } = useNearScreen(rowIndex);
  const cardElRef = useRef<HTMLDivElement | null>(null);
  const handleElRef = useRef<HTMLButtonElement | null>(null);
  const [sortable, setSortable] = useState<SortableHandle | null>(null);
  const { view } = card;
  const canceled = card.statusById.get(item.statusId ?? "")?.group === "canceled";
  const isClosed = Boolean(item.completedAt) || canceled;
  const doneLabel = item.completedAt ? formatDoneDate(item.completedAt, card.todayKey) : null;
  const doneTooltip = item.completedAt ? formatDoneTooltip(item.completedAt) : undefined;
  const activeSortable = isNear ? sortable : null;

  return (
    <div ref={ref} style={style} data-card-id={item.id} data-row-id={item.id} className="shrink-0">
      {isNear && (
        <SortableBridge
          id={item.id}
          cardElRef={cardElRef}
          handleElRef={handleElRef}
          onChange={setSortable}
        />
      )}
      {/* The mouse and a finger can take the card anywhere. The keyboard needs the handle for it.
          Even far from the screen, the title stays a real button in the same tree position so Tab
          and Shift+Tab never skip cards or drop focus when a card scrolls into view. */}
      <div
        ref={(el) => {
          cardElRef.current = el;
          activeSortable?.setNodeRef(el);
        }}
        style={
          activeSortable
            ? { transform: activeSortable.transform, transition: activeSortable.transition }
            : undefined
        }
        {...activeSortable?.listeners}
        className={`group relative touch-manipulation rounded-lg border p-2.5 ${
          isSelected
            ? "border-accent bg-accent/10 forced-colors:border-2 forced-colors:border-[Highlight]"
            : "border-border-subtle bg-surface-card hover:border-border-strong"
        } ${activeSortable?.isDragging ? "opacity-40" : ""}`}
      >
        <div className={`flex items-start gap-2 ${isNear ? "" : "pl-6.5"}`}>
          {isNear && (
            <CompleteButton
              title={item.title}
              done={Boolean(item.completedAt)}
              canceled={canceled}
              onToggle={() => card.actions.toggleDone(item)}
            />
          )}
          <button
            type="button"
            data-row-action="open"
            data-item-trigger={item.id}
            aria-label={item.parentTitle ? `${item.title}, part of ${item.parentTitle}` : undefined}
            onClick={(e) => {
              if (isSelecting) card.toggleItem(item.id, e.shiftKey);
              else view.onOpenItem(item.id);
            }}
            onKeyDown={(e) => {
              if (
                isSelecting &&
                e.key === "Enter" &&
                !e.altKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.shiftKey
              ) {
                e.preventDefault();
                view.onOpenItem(item.id);
              }
            }}
            className={`min-w-0 flex-1 ${CARD_TITLE} focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-accent ${
              isClosed ? "text-ink-muted line-through" : "text-ink-primary"
            } ${isNear && isSelecting ? "pr-16" : ""}`}
          >
            {item.title}
          </button>
        </div>
        {isNear && (
          <>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 empty:hidden">
              <ItemBadges
                item={item}
                closed={isClosed}
                todayKey={card.todayKey}
                labelById={card.labelById}
                cycleName={item.cycleId ? card.cycleNameById.get(item.cycleId) : undefined}
                compactWaiting
                blockerCount={view.activeBlockerCounts?.[item.id]}
                blockingCount={view.activeBlockingCounts?.[item.id]}
                subtaskCount={view.subtaskCounts[item.id]}
                fields={card.fields}
              />
              {doneLabel && (
                <span title={doneTooltip} className="text-2xs text-ink-muted">
                  {doneLabel}
                </span>
              )}
            </div>
            <div
              className={`absolute top-1 right-1 z-10 flex items-center gap-0.5 rounded bg-surface-card p-1 ${
                isSelecting ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"
              }`}
            >
              {isSelecting && (
                <button
                  type="button"
                  aria-label={`Open "${item.title}"`}
                  onClick={(e) => {
                    e.stopPropagation();
                    view.onOpenItem(item.id);
                  }}
                  className="rounded px-1.5 py-0.5 text-2xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Open
                </button>
              )}
              <SelectBox
                title={item.title}
                checked={isSelected}
                selecting={isSelecting}
                onToggle={(shiftKey) => card.toggleItem(item.id, shiftKey)}
              />
              <button
                ref={(el) => {
                  handleElRef.current = el;
                  activeSortable?.setActivatorNodeRef(el);
                }}
                type="button"
                {...activeSortable?.attributes}
                aria-roledescription={undefined}
                aria-label={`Drag "${item.title}"`}
                title="Drag, or press Space and use the arrow keys"
                className="cursor-grab rounded p-0.5 text-ink-muted focus-visible:outline-hidden hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:hidden"
              >
                <GripVertical className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
});

function CardContent(props: {
  item: Item;
  card: CardContext;
  isSelecting: boolean;
  onOpen?: () => void;
}) {
  const { item, card, isSelecting } = props;
  const { view } = card;
  const canceled = card.statusById.get(item.statusId ?? "")?.group === "canceled";
  const isClosed = Boolean(item.completedAt) || canceled;
  const doneLabel = item.completedAt ? formatDoneDate(item.completedAt, card.todayKey) : null;
  const doneTooltip = item.completedAt ? formatDoneTooltip(item.completedAt) : undefined;
  return (
    <>
      <div className="flex items-start gap-2">
        <CompleteButton
          title={item.title}
          done={Boolean(item.completedAt)}
          canceled={canceled}
          onToggle={() => card.actions.toggleDone(item)}
        />
        <button
          type="button"
          aria-label={item.parentTitle ? `${item.title}, part of ${item.parentTitle}` : undefined}
          onClick={props.onOpen}
          className={`min-w-0 flex-1 ${CARD_TITLE} focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-accent ${
            isClosed ? "text-ink-muted line-through" : "text-ink-primary"
          } ${isSelecting ? "pr-6" : ""}`}
        >
          {item.title}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5 empty:hidden">
        <ItemBadges
          item={item}
          closed={isClosed}
          todayKey={card.todayKey}
          labelById={card.labelById}
          cycleName={item.cycleId ? card.cycleNameById.get(item.cycleId) : undefined}
          compactWaiting
          blockerCount={view.activeBlockerCounts?.[item.id]}
          blockingCount={view.activeBlockingCounts?.[item.id]}
          subtaskCount={view.subtaskCounts[item.id]}
          fields={card.fields}
        />
        {doneLabel && (
          <span title={doneTooltip} className="text-2xs text-ink-muted">
            {doneLabel}
          </span>
        )}
      </div>
    </>
  );
}
