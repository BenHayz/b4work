import type { BootstrapPayload, Item, Status, SubtaskCount } from "@b4work/contracts";
import {
  computeIndentMoves,
  computeOutdentMoves,
  computeSiblingReorderMoves,
  flattenOutline,
  MAX_VISUAL_OUTLINE_DEPTH,
  type OutlineNode,
  type OutlineReorderMove,
  projectOutlineDrop,
} from "@b4work/contracts/outline";
import {
  itemStatusChoices,
  selectedItemStatusId,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CornerDownRight,
  CornerUpLeft,
  Focus,
  GripVertical,
  ListChecks,
  Plus,
} from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { formatDoneDate, formatDoneTooltip, useTodayDateKey } from "../../lib/date.ts";
import type { ItemSection } from "../../lib/itemSections.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { capturedFields } from "../../lib/quickCapture.ts";
import { parseQuickCapture } from "../../lib/quickParse.ts";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { CaptureDetails } from "../../ui/CaptureDetails.tsx";
import { CompleteButton } from "../../ui/CompleteButton.tsx";
import { FIELD, QUIET_FIELD } from "../../ui/fieldStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ROW_CONTROL } from "../../ui/ItemRow.tsx";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import type { MenuEntry } from "../../ui/Menu.tsx";
import { PickItemDialog } from "../../ui/PickItemDialog.tsx";
import { SelectBox } from "../../ui/SelectBox.tsx";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import type { SpaceViewProps } from "../types.ts";
import { BulkSelectionBar } from "./BulkSelectionBar.tsx";
import { OlderDoneLine } from "./OlderDoneLine.tsx";
import { SpaceItemRow } from "./SpaceItemRow.tsx";
import { useAddItem } from "./useAddItem.ts";
import { type SpaceListShared, useSpaceList } from "./useSpaceList.ts";
import { ViewOptions } from "./ViewOptions.tsx";

const MAX_TITLE_LENGTH = 240;
/** Horizontal pixels per indent level while dragging (matches ~1.25rem at default root size). */
const DRAG_INDENT_PX = 24;
const MAX_STORED_EXPANDED = 300;
const SHOWN_FIELDS = 2;
const GUIDE_LEVELS = Array.from({ length: MAX_VISUAL_OUTLINE_DEPTH }, (_, i) => i);

function readExpandedIds(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  return stored
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    .slice(0, MAX_STORED_EXPANDED);
}

function readCollapsedClosed(stored: unknown): Record<string, boolean> {
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? (stored as Record<string, boolean>)
    : {};
}

interface OutlineDragState {
  activeId: string;
  overId: string;
  deltaX: number;
}

/**
 * Unlimited-depth indented outline view for a Space or Project.
 * Supports expand/collapse to arbitrary depth, live keyboard & drag-and-drop indent/outdent/reorder,
 * inline child creation, branch focus/zoom, and single-step Undo.
 */
export function OutlineView(props: {
  view: SpaceViewProps;
  sections: ReadonlyArray<{ section: ItemSection; total: number; hidden: number }>;
  groupingControl: ReactNode;
}) {
  const { view, sections, groupingControl } = props;
  const { space, statuses } = view.space;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const isFiltering = view.filtering?.isFiltering ?? false;
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(space);
  const lockedSingleProjectId =
    view.filtering?.filters.projectIds.length === 1
      ? (view.filtering.filters.projectIds[0] ?? null)
      : null;

  const bootstrapCache = useQuery<BootstrapPayload>({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
    enabled: false,
  });
  const allSpaces = view.allSpaces ?? bootstrapCache.data?.spaces ?? [view.space];
  const spaceLabels = useMemo(
    () =>
      (view.labels ?? bootstrapCache.data?.labels ?? []).filter(
        (label) => label.spaceId === null || label.spaceId === space.id,
      ),
    [view.labels, bootstrapCache.data?.labels, space.id],
  );

  const [storedExpanded, setStoredExpanded] = useStoredState(
    `b4work-outline-expanded:${space.id}`,
    readExpandedIds,
  );
  const [closedCollapsed, setClosedCollapsed] = useStoredState(
    `b4work-outline-closed:${space.id}`,
    readCollapsedClosed,
  );
  const [focusedRootId, setFocusedRootId] = useState<string | null>(null);
  const [addingChildForId, setAddingChildForId] = useState<string | null>(null);
  const [isAddingRoot, setIsAddingRoot] = useState(false);
  const [movingItem, setMovingItem] = useState<Item | null>(null);
  const [dragState, setDragState] = useState<OutlineDragState | null>(null);

  const expandedSet = useMemo(() => new Set(storedExpanded), [storedExpanded]);

  const setExpanded = useCallback(
    (updater: (prev: Set<string>) => Set<string>) => {
      const next = Array.from(updater(new Set(storedExpanded))).slice(-MAX_STORED_EXPANDED);
      setStoredExpanded(next);
    },
    [storedExpanded, setStoredExpanded],
  );

  const expandId = useCallback(
    (id: string) => {
      if (expandedSet.has(id)) return;
      setExpanded((prev) => {
        prev.add(id);
        return prev;
      });
    },
    [expandedSet, setExpanded],
  );

  const toggleExpand = useCallback(
    (id: string) => {
      setExpanded((prev) => {
        if (prev.has(id)) prev.delete(id);
        else prev.add(id);
        return prev;
      });
    },
    [setExpanded],
  );

  const openSectionEntry = sections.find(({ section }) => section.key === "outline:open");
  const doneSectionEntry = sections.find(({ section }) => section.key === "outline:done");
  const canceledSectionEntry = sections.find(({ section }) => section.key === "outline:canceled");

  const openItems = openSectionEntry?.section.items ?? [];

  // When filtering, `view.items` may include both parents and matching subtasks; link matches into a local tree.
  const { baseRoots, filteredChildrenByParent, filteredExpandedIds } = useMemo(() => {
    if (!isFiltering) {
      return {
        baseRoots: openItems,
        filteredChildrenByParent: new Map<string, Item[]>(),
        filteredExpandedIds: new Set<string>(),
      };
    }
    const byId = new Map(openItems.map((it) => [it.id, it]));
    const roots: Item[] = [];
    const byParent = new Map<string, Item[]>();
    const autoExpanded = new Set<string>();
    for (const item of openItems) {
      if (item.parentId && byId.has(item.parentId)) {
        const list = byParent.get(item.parentId) ?? [];
        list.push(item);
        byParent.set(item.parentId, list);
        autoExpanded.add(item.parentId);
      } else {
        roots.push(item);
      }
    }
    return {
      baseRoots: roots,
      filteredChildrenByParent: byParent,
      filteredExpandedIds: autoExpanded,
    };
  }, [isFiltering, openItems]);

  // If zoomed into a branch, fetch its item detail (for breadcrumbs + direct children).
  const focusedDetailQuery = useQuery({
    queryKey: focusedRootId ? queryKeys.item(focusedRootId) : ["items", "detail", "none"],
    queryFn: () => api.getItem(focusedRootId as string),
    enabled: Boolean(focusedRootId),
  });
  const focusedItem = focusedDetailQuery.data?.item ?? null;
  const focusedAncestors = focusedDetailQuery.data?.ancestors ?? [];

  // Discover all reachable expanded IDs on every render using cached query data, so arbitrarily deep
  // branches progressively load level by level while stale IDs in localStorage never waste requests.
  const reachableExpandedIds: string[] = [];
  if (!isFiltering) {
    const seen = new Set<string>();
    const queue: string[] = focusedRootId ? [focusedRootId] : baseRoots.map((it) => it.id);
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const isFocusedRoot = id === focusedRootId;
      if (isFocusedRoot || expandedSet.has(id)) {
        reachableExpandedIds.push(id);
        const cached = queryClient.getQueryData<Awaited<ReturnType<typeof api.listItems>>>(
          queryKeys.outlineChildren(id),
        );
        if (cached?.items) {
          for (const child of cached.items) {
            queue.push(child.id);
          }
        }
      }
    }
  }

  const childQueries = useQueries({
    queries: reachableExpandedIds.map((parentId) => ({
      queryKey: queryKeys.outlineChildren(parentId),
      queryFn: () => api.listItems({ parentId, includeCompleted: true, limit: 200 }),
    })),
  });

  // Build merged children map, subtask counts, blocker counts, and loading set across all loaded branches.
  const childrenByParent = new Map<string, Item[]>(filteredChildrenByParent);
  const mergedSubtaskCounts: Record<string, SubtaskCount> = { ...view.subtaskCounts };
  const mergedBlockerCounts: Record<string, number> = { ...(view.activeBlockerCounts ?? {}) };
  const mergedBlockingCounts: Record<string, number> = { ...(view.activeBlockingCounts ?? {}) };
  const loadingParentIds = new Set<string>();

  if (!isFiltering) {
    for (let i = 0; i < reachableExpandedIds.length; i += 1) {
      const parentId = reachableExpandedIds[i] as string;
      const query = childQueries[i];
      if (!query) continue;
      if (query.isPending && !query.data) {
        loadingParentIds.add(parentId);
        continue;
      }
      if (query.data) {
        childrenByParent.set(parentId, query.data.items);
        Object.assign(mergedSubtaskCounts, query.data.subtaskCounts);
        if (query.data.activeBlockerCounts) {
          Object.assign(mergedBlockerCounts, query.data.activeBlockerCounts);
        }
        if (query.data.activeBlockingCounts) {
          Object.assign(mergedBlockingCounts, query.data.activeBlockingCounts);
        }
      }
    }
  }
  if (focusedDetailQuery.data?.subtaskCounts) {
    Object.assign(mergedSubtaskCounts, focusedDetailQuery.data.subtaskCounts);
  }

  const effectiveRoots = focusedRootId
    ? (childrenByParent.get(focusedRootId) ?? focusedDetailQuery.data?.subtasks ?? [])
    : baseRoots;

  const effectiveExpanded = isFiltering ? filteredExpandedIds : expandedSet;

  const flatNodes = flattenOutline(
    effectiveRoots,
    childrenByParent,
    effectiveExpanded,
    mergedSubtaskCounts,
    focusedRootId,
  );

  // Also index every loaded item by ID so outdent / breadcrumbs can resolve parents quickly.
  const itemById = new Map<string, Item>();
  for (const item of openItems) itemById.set(item.id, item);
  if (focusedItem) itemById.set(focusedItem.id, focusedItem);
  for (const list of childrenByParent.values()) {
    for (const item of list) itemById.set(item.id, item);
  }

  const isClosedSectionCollapsed = useCallback(
    (section: ItemSection) =>
      closedCollapsed[section.key] ?? (Boolean(section.startsCollapsed) && !isFiltering),
    [closedCollapsed, isFiltering],
  );

  const visibleItems = useMemo(() => {
    const items = flatNodes.map((n) => n.item);
    for (const entry of [doneSectionEntry, canceledSectionEntry]) {
      if (entry && !isClosedSectionCollapsed(entry.section)) {
        items.push(...entry.section.items);
      }
    }
    return items;
  }, [flatNodes, doneSectionEntry, canceledSectionEntry, isClosedSectionCollapsed]);

  const list = useSpaceList(view, visibleItems);
  const { selection } = list;

  const outlineItemIds = useMemo(() => flatNodes.map((n) => n.item.id), [flatNodes]);
  const rowFocus = useListRowFocus({
    itemIds: outlineItemIds,
    resetKey: `${space.id}:outline:${focusedRootId ?? "all"}`,
  });

  const outlineViewRef = useRef<HTMLDivElement | null>(null);

  const reorderMutation = useMutation({
    mutationFn: async (vars: {
      moves: OutlineReorderMove[];
      message?: string;
      expandParentId?: string | null;
      refocusItemId?: string;
    }) => {
      const batchId = createClientBatchId();
      await api.reorderItems({ spaceId: space.id, moves: vars.moves }, { batchId });
      return { batchId, ...vars };
    },
    onSuccess: (res) => {
      if (res.expandParentId) expandId(res.expandParentId);
      if (res.message) {
        offerUndo(res.message, res.batchId, { topic: `outline:${space.id}` });
      }
      if (res.refocusItemId) {
        requestAnimationFrame(() => {
          const el = outlineViewRef.current?.querySelector<HTMLElement>(
            `[data-item-trigger="${CSS.escape(res.refocusItemId as string)}"]`,
          );
          el?.focus({ preventScroll: true });
        });
      }
    },
    onSettled: () => {
      invalidateWorkspaceItemQueries(queryClient);
    },
  });

  const getSiblingsOf = useCallback(
    (parentId: string | null): readonly Item[] => {
      if (parentId === focusedRootId) return effectiveRoots;
      if (parentId === null) return baseRoots;
      return childrenByParent.get(parentId) ?? [];
    },
    [baseRoots, focusedRootId, effectiveRoots, childrenByParent],
  );

  const handleIndent = useCallback(
    (node: OutlineNode, viaKeyboard = false) => {
      const siblings = getSiblingsOf(node.parentId);
      const prevSibling = node.siblingIndex > 0 ? siblings[node.siblingIndex - 1] : undefined;
      if (!prevSibling) return;
      const targetChildren = childrenByParent.has(prevSibling.id)
        ? childrenByParent.get(prevSibling.id)
        : undefined;
      const computed = computeIndentMoves(node.item, siblings, targetChildren);
      if (!computed || computed.moves.length === 0) return;
      reorderMutation.mutate({
        moves: computed.moves,
        message: `Indented "${node.item.title}" under "${computed.newParent.title}"`,
        expandParentId: computed.newParent.id,
        refocusItemId: viaKeyboard ? node.item.id : undefined,
      });
    },
    [getSiblingsOf, childrenByParent, reorderMutation],
  );

  const handleOutdent = useCallback(
    (node: OutlineNode, viaKeyboard = false) => {
      const currentParentId = node.item.parentId;
      if (currentParentId === null) return;
      const parentItem = itemById.get(currentParentId);
      if (!parentItem) {
        // Fallback when focused deeply and parent wasn't in local map
        reorderMutation.mutate({
          moves: [{ id: node.item.id, parentId: null }],
          message: `Outdented "${node.item.title}"`,
          refocusItemId: viaKeyboard ? node.item.id : undefined,
        });
        return;
      }
      const parentSiblings = getSiblingsOf(parentItem.parentId);
      const computed = computeOutdentMoves(node.item, parentItem, parentSiblings);
      if (!computed || computed.moves.length === 0) return;
      const grandParent =
        computed.targetParentId !== null ? itemById.get(computed.targetParentId) : null;
      reorderMutation.mutate({
        moves: computed.moves,
        message: grandParent
          ? `Moved "${node.item.title}" under "${grandParent.title}"`
          : `Outdented "${node.item.title}" to top level`,
        expandParentId: computed.targetParentId,
        refocusItemId: viaKeyboard ? node.item.id : undefined,
      });
    },
    [itemById, getSiblingsOf, reorderMutation],
  );

  const handleMoveSibling = useCallback(
    (node: OutlineNode, delta: -1 | 1, viaKeyboard = false) => {
      const siblings = getSiblingsOf(node.parentId);
      const targetIndex = node.siblingIndex + delta;
      if (targetIndex < 0 || targetIndex >= siblings.length) return;
      const moves = computeSiblingReorderMoves(node.item, siblings, targetIndex);
      if (moves.length === 0) return;
      reorderMutation.mutate({
        moves,
        refocusItemId: viaKeyboard ? node.item.id : undefined,
      });
    },
    [getSiblingsOf, reorderMutation],
  );

  // Drag-and-drop sensors and projection
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const projectedDrop = useMemo(() => {
    if (!dragState) return null;
    return projectOutlineDrop(
      flatNodes,
      dragState.activeId,
      dragState.overId,
      dragState.deltaX,
      DRAG_INDENT_PX,
      childrenByParent,
      focusedRootId,
    );
  }, [dragState, flatNodes, childrenByParent, focusedRootId]);

  const activeDragNode = useMemo(
    () => (dragState ? (flatNodes.find((n) => n.item.id === dragState.activeId) ?? null) : null),
    [dragState, flatNodes],
  );

  function onDragStart(event: DragStartEvent): void {
    const id = String(event.active.id);
    setDragState({ activeId: id, overId: id, deltaX: 0 });
  }

  function onDragMove(event: DragMoveEvent): void {
    setDragState((prev) => (prev ? { ...prev, deltaX: event.delta.x } : prev));
  }

  function onDragOver(event: DragOverEvent): void {
    const nextOver = event.over ? String(event.over.id) : null;
    if (!nextOver) return;
    setDragState((prev) => (prev ? { ...prev, overId: nextOver } : prev));
  }

  function onDragEnd(event: DragEndEvent): void {
    const finalOver = event.over ? String(event.over.id) : dragState?.overId;
    const activeId = String(event.active.id);
    const deltaX = event.delta.x;
    setDragState(null);
    if (!finalOver) return;
    const projected = projectOutlineDrop(
      flatNodes,
      activeId,
      finalOver,
      deltaX,
      DRAG_INDENT_PX,
      childrenByParent,
      focusedRootId,
    );
    if (!projected || projected.moves.length === 0) return;
    const draggedItem = itemById.get(activeId);
    const parentChanged = draggedItem && draggedItem.parentId !== projected.targetParentId;
    const nextParent =
      projected.targetParentId !== null ? itemById.get(projected.targetParentId) : null;
    const message =
      parentChanged && draggedItem
        ? nextParent
          ? `Moved "${draggedItem.title}" under "${nextParent.title}"`
          : `Outdented "${draggedItem.title}" to top level`
        : undefined;
    reorderMutation.mutate({
      moves: projected.moves,
      message,
      expandParentId: projected.targetParentId,
    });
  }

  const expandableVisibleIds = useMemo(
    () => flatNodes.filter((n) => n.hasChildren && !n.isExpanded).map((n) => n.item.id),
    [flatNodes],
  );
  const hasAnyExpanded = !isFiltering && flatNodes.some((n) => n.isExpanded);

  const expandVisibleLevel = () => {
    if (expandableVisibleIds.length === 0) return;
    setExpanded((prev) => {
      for (const id of expandableVisibleIds) prev.add(id);
      return prev;
    });
  };

  const collapseAll = () => {
    setStoredExpanded([]);
  };

  // Descendants to exclude in Move under... picker (item itself + all loaded descendants)
  const movingExclusions = useMemo(() => {
    if (!movingItem) return [] as string[];
    const excluded = new Set<string>([movingItem.id]);
    const queue = [movingItem.id];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!cur) break;
      const children = childrenByParent.get(cur) ?? [];
      for (const child of children) {
        if (!excluded.has(child.id)) {
          excluded.add(child.id);
          queue.push(child.id);
        }
      }
    }
    return Array.from(excluded);
  }, [movingItem, childrenByParent]);

  const hiddenCount = view.hiddenCompletedCount ?? 0;

  return (
    <div ref={outlineViewRef} className={`space-y-3 ${selection.selectedCount > 0 ? "pb-20" : ""}`}>
      <ViewOptions slot={view.optionsSlot}>
        {groupingControl}
        {!isFiltering && expandableVisibleIds.length > 0 && (
          <button
            type="button"
            onClick={expandVisibleLevel}
            title="Expand one more level of nested items"
            className={QUIET_BUTTON}
          >
            <ChevronsUpDown className="h-3.5 w-3.5" />
            Expand
          </button>
        )}
        {hasAnyExpanded && (
          <button
            type="button"
            onClick={collapseAll}
            title="Collapse all nested items"
            className={QUIET_BUTTON}
          >
            <ChevronsDownUp className="h-3.5 w-3.5" />
            Collapse
          </button>
        )}
        <SelectToggle selection={selection} />
      </ViewOptions>

      {focusedRootId && (
        <nav
          aria-label="Focused branch"
          className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2 text-xs text-ink-secondary"
        >
          <button
            type="button"
            onClick={() => setFocusedRootId(null)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-ink-primary hover:bg-surface-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            All items
          </button>
          {focusedAncestors.map((anc) => (
            <span key={anc.id} className="inline-flex min-w-0 items-center gap-1">
              <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
              <button
                type="button"
                onClick={() => setFocusedRootId(anc.id)}
                className="b4-bidi max-w-48 truncate rounded px-1 py-0.5 hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
              >
                {anc.title}
              </button>
            </span>
          ))}
          {focusedItem && (
            <span className="inline-flex min-w-0 items-center gap-1">
              <ChevronRight className="h-3 w-3 shrink-0 text-ink-muted" aria-hidden="true" />
              <button
                type="button"
                onClick={() => view.onOpenItem(focusedItem.id)}
                className="b4-bidi max-w-64 truncate rounded px-1 py-0.5 font-semibold text-ink-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
              >
                {focusedItem.title}
              </button>
            </span>
          )}
        </nav>
      )}

      {isFiltering && view.items.length === 0 && hiddenCount === 0 ? (
        <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-center text-sm text-ink-secondary">
          <p>
            {view.filtering?.missingRefs.hasMissing
              ? "No items match because a filter in this view was deleted."
              : "No items match these filters."}
          </p>
          <button
            type="button"
            onClick={view.filtering?.showEverything}
            className={SECONDARY_BUTTON}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <section
          aria-label={focusedItem ? `Outline under ${focusedItem.title}` : "Outline"}
          className="rounded-lg border border-border-subtle bg-surface-elevated"
        >
          <header className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ink-primary">
              <span className="truncate">
                {focusedItem ? `Inside ${focusedItem.title}` : "Outline"}
              </span>
              <span className="font-normal text-ink-muted tabular-nums">
                {openSectionEntry
                  ? openSectionEntry.section.items.length < openSectionEntry.total && !focusedRootId
                    ? `${openSectionEntry.section.items.length} of ${openSectionEntry.total}`
                    : focusedRootId
                      ? effectiveRoots.length
                      : openSectionEntry.total
                  : effectiveRoots.length}
              </span>
            </div>
            <button
              type="button"
              aria-label={focusedItem ? `Add child to ${focusedItem.title}` : "Add item to outline"}
              title={
                focusedItem
                  ? `Add child to ${focusedItem.title}`
                  : "Add item (use ⌥→ / ⌥← to indent or outdent)"
              }
              aria-expanded={isAddingRoot}
              onClick={() => {
                setAddingChildForId(null);
                setIsAddingRoot((v) => !v);
              }}
              className="rounded p-1 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </header>

          {isAddingRoot && (
            <OutlineInlineAdd
              view={view}
              parentItem={focusedItem}
              spaceLabels={spaceLabels}
              depth={0}
              onAdded={() => {
                if (focusedRootId) expandId(focusedRootId);
              }}
              onClose={() => setIsAddingRoot(false)}
            />
          )}

          {flatNodes.length === 0 ? (
            <div className="border-t border-border-subtle px-4 py-6 text-center text-xs text-ink-secondary">
              {focusedItem
                ? "No nested items here yet. Click + above to add one."
                : "No open items yet. Add an item above, then drag right or press ⌥→ to indent."}
            </div>
          ) : (
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragStart={onDragStart}
              onDragMove={onDragMove}
              onDragOver={onDragOver}
              onDragEnd={onDragEnd}
              onDragCancel={() => setDragState(null)}
            >
              <SortableContext items={outlineItemIds} strategy={verticalListSortingStrategy}>
                <div
                  ref={rowFocus.containerRef}
                  onFocusCapture={rowFocus.onFocusCapture}
                  className="divide-y divide-border-subtle/70 border-t border-border-subtle"
                >
                  {flatNodes.map((node) => {
                    const isDraggedOrDescendant =
                      dragState !== null &&
                      (node.item.id === dragState.activeId ||
                        node.ancestorIds.includes(dragState.activeId));
                    const dropTargetDepth =
                      dragState &&
                      projectedDrop &&
                      dragState.overId === node.item.id &&
                      !isDraggedOrDescendant
                        ? projectedDrop.projectedDepth
                        : null;
                    return (
                      <div key={node.item.id}>
                        <OutlineRow
                          node={node}
                          view={view}
                          shared={list.shared}
                          statuses={statuses}
                          fullSubtaskStatuses={fullSubtaskStatuses}
                          lockedSingleProjectId={lockedSingleProjectId}
                          subtaskCount={mergedSubtaskCounts[node.item.id]}
                          blockerCount={mergedBlockerCounts[node.item.id]}
                          blockingCount={mergedBlockingCounts[node.item.id]}
                          isFocused={list.focusedId === node.item.id}
                          isSelected={selection.isSelected(node.item.id)}
                          isSelecting={selection.isSelecting}
                          isFiltered={isFiltering}
                          isInFocusedBranch={Boolean(focusedRootId)}
                          isDraggedOrDescendant={isDraggedOrDescendant}
                          dropTargetDepth={dropTargetDepth}
                          canIndent={!isFiltering && node.siblingIndex > 0}
                          canOutdent={!isFiltering && node.item.parentId !== null}
                          canMoveUp={!isFiltering && node.siblingIndex > 0}
                          canMoveDown={!isFiltering && node.siblingIndex < node.siblingCount - 1}
                          onToggleExpand={() => toggleExpand(node.item.id)}
                          onStartAddChild={() => {
                            setIsAddingRoot(false);
                            setAddingChildForId((cur) =>
                              cur === node.item.id ? null : node.item.id,
                            );
                          }}
                          onIndent={(viaKey) => handleIndent(node, viaKey)}
                          onOutdent={(viaKey) => handleOutdent(node, viaKey)}
                          onMoveSibling={(delta, viaKey) => handleMoveSibling(node, delta, viaKey)}
                          onMoveUnder={() => setMovingItem(node.item)}
                          onFocusBranch={() => setFocusedRootId(node.item.id)}
                          onFocusParentBranch={
                            node.item.parentId
                              ? () => setFocusedRootId(node.item.parentId)
                              : undefined
                          }
                        />
                        {addingChildForId === node.item.id && (
                          <OutlineInlineAdd
                            view={view}
                            parentItem={node.item}
                            spaceLabels={spaceLabels}
                            depth={node.depth + 1}
                            onAdded={() => expandId(node.item.id)}
                            onClose={() => setAddingChildForId(null)}
                          />
                        )}
                        {node.isExpanded && loadingParentIds.has(node.item.id) && (
                          <div
                            style={{
                              paddingInlineStart: `calc(0.5rem + ${Math.min(node.depth + 1, MAX_VISUAL_OUTLINE_DEPTH)} * 1.25rem + 1.5rem)`,
                            }}
                            className="border-t border-border-subtle/50 py-1.5 text-xs text-ink-muted"
                          >
                            Loading…
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </SortableContext>
              <DragOverlay dropAnimation={null}>
                {activeDragNode ? (
                  <div className="flex items-center gap-2 rounded-lg border border-accent/60 bg-surface-card px-3 py-1.5 text-xs font-medium text-ink-primary shadow-xl">
                    <GripVertical className="h-3.5 w-3.5 text-ink-muted" />
                    <span className="b4-bidi max-w-xs truncate">{activeDragNode.item.title}</span>
                    {Boolean(mergedSubtaskCounts[activeDragNode.item.id]?.total) && (
                      <span className="rounded bg-accent/15 px-1.5 py-0.5 text-2xs text-accent">
                        +{mergedSubtaskCounts[activeDragNode.item.id]?.total} nested
                      </span>
                    )}
                  </div>
                ) : null}
              </DragOverlay>
            </DndContext>
          )}

          {!focusedRootId &&
            openSectionEntry &&
            openSectionEntry.total > openSectionEntry.section.items.length &&
            view.onLoadGroupMore && (
              <div className="border-t border-border-subtle px-3 py-1.5">
                <button
                  type="button"
                  disabled={view.isLoadingMore}
                  onClick={() => view.onLoadGroupMore?.({ key: "outline:open" })}
                  className={QUIET_BUTTON}
                >
                  {view.isLoadingMore
                    ? "Loading..."
                    : `Load ${openSectionEntry.total - openSectionEntry.section.items.length} more`}
                </button>
              </div>
            )}
        </section>
      )}

      {!focusedRootId &&
        [doneSectionEntry, canceledSectionEntry].map((entry) => {
          if (!entry) return null;
          const { section, total, hidden } = entry;
          if (total + hidden === 0) return null;
          const isCollapsed = isClosedSectionCollapsed(section);
          const displayTotal = total + hidden;
          const missing = Math.max(0, total - section.items.length);
          const groupKey = `outline:${section.key}`;
          const statusGroup = section.key === "outline:done" ? "done" : "canceled";
          const isLoadingGroup = view.loadingGroupKeys?.has(groupKey) ?? false;
          return (
            <section
              key={section.key}
              aria-label={section.label}
              className="rounded-lg border border-border-subtle bg-surface-elevated"
            >
              <header className="flex items-center gap-1 pr-2">
                <h2 className="min-w-0 flex-1">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => {
                      const nextCollapsed = !isCollapsed;
                      setClosedCollapsed({ ...closedCollapsed, [section.key]: nextCollapsed });
                      if (!nextCollapsed && section.items.length === 0 && missing > 0) {
                        view.onLoadGroupMore?.({
                          key: groupKey,
                          filter: { statusGroup: [statusGroup] },
                        });
                      }
                    }}
                    className="flex w-full items-center gap-2 rounded-lg py-2 pl-3 text-left text-xs font-semibold text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
                  >
                    <ChevronRight
                      className={`h-4 w-4 shrink-0 text-ink-muted transition-transform ${
                        isCollapsed ? "" : "rotate-90"
                      }`}
                    />
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: section.color }}
                    />
                    <span className="truncate">{section.label}</span>
                    <span className="font-normal text-ink-muted tabular-nums">
                      {section.items.length < total
                        ? `${section.items.length} of ${displayTotal}`
                        : displayTotal}
                    </span>
                  </button>
                </h2>
              </header>
              {!isCollapsed && (section.items.length > 0 || missing > 0 || hidden > 0) && (
                <div className="divide-y divide-border-subtle border-t border-border-subtle">
                  {section.items.map((item) => (
                    <SpaceItemRow
                      key={item.id}
                      view={view}
                      shared={list.shared}
                      item={item}
                      rowIndex={list.places.get(item.id)}
                      isFocused={list.focusedId === item.id}
                      isSelected={selection.isSelected(item.id)}
                      isSelecting={selection.isSelecting}
                      showsStatus={true}
                      showsCycle={true}
                    />
                  ))}
                  {missing > 0 && view.onLoadGroupMore && (
                    <div className="px-3 py-1.5">
                      <button
                        type="button"
                        disabled={isLoadingGroup}
                        onClick={() =>
                          view.onLoadGroupMore?.({
                            key: groupKey,
                            filter: { statusGroup: [statusGroup] },
                          })
                        }
                        className={QUIET_BUTTON}
                      >
                        {isLoadingGroup ? "Loading..." : `Load ${missing} more`}
                      </button>
                    </div>
                  )}
                  {hidden > 0 && view.recentCompletedCutoff && (
                    <OlderDoneLine
                      count={hidden}
                      cutoffDateKey={view.recentCompletedCutoff}
                      todayKey={todayKey}
                      onShow={view.onShowOlderCompleted}
                      className="px-3 py-2"
                    />
                  )}
                </div>
              )}
            </section>
          );
        })}

      {movingItem && (
        <PickItemDialog
          title={`Move “${movingItem.title}” under…`}
          spaces={allSpaces}
          spaceId={space.id}
          pickedId={movingItem.parentId}
          sameSpaceOnly
          without={movingExclusions}
          actions={
            movingItem.parentId !== null ? (
              <button
                type="button"
                onClick={() => {
                  list.shared.actions.makeStandalone(movingItem);
                  setMovingItem(null);
                }}
                className={SECONDARY_BUTTON}
              >
                Make top-level
              </button>
            ) : undefined
          }
          onPick={(nextParent) => {
            list.shared.actions.setParent(movingItem, nextParent);
            expandId(nextParent.id);
          }}
          onClose={() => setMovingItem(null)}
        >
          <p>
            Pick an item in {space.name} to nest “{movingItem.title}” under.
          </p>
        </PickItemDialog>
      )}

      <BulkSelectionBar view={view} selection={selection} />
    </div>
  );
}

const OutlineRow = memo(function OutlineRow(props: {
  node: OutlineNode;
  view: SpaceViewProps;
  shared: SpaceListShared;
  statuses: readonly Status[];
  fullSubtaskStatuses: boolean;
  lockedSingleProjectId: string | null;
  subtaskCount?: SubtaskCount;
  blockerCount?: number;
  blockingCount?: number;
  isFocused: boolean;
  isSelected: boolean;
  isSelecting: boolean;
  isFiltered: boolean;
  isInFocusedBranch: boolean;
  isDraggedOrDescendant: boolean;
  dropTargetDepth: number | null;
  canIndent: boolean;
  canOutdent: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onToggleExpand: () => void;
  onStartAddChild: () => void;
  onIndent: (viaKey: boolean) => void;
  onOutdent: (viaKey: boolean) => void;
  onMoveSibling: (delta: -1 | 1, viaKey: boolean) => void;
  onMoveUnder: () => void;
  onFocusBranch: () => void;
  onFocusParentBranch?: () => void;
}) {
  const {
    node,
    view,
    shared,
    statuses,
    fullSubtaskStatuses,
    lockedSingleProjectId,
    subtaskCount,
    blockerCount,
    blockingCount,
    isFocused,
    isSelected,
    isSelecting,
    isFiltered,
    isInFocusedBranch,
    isDraggedOrDescendant,
    dropTargetDepth,
  } = props;
  const { item, depth, hasChildren, isExpanded } = node;
  const { actions } = shared;
  const visualDepth = Math.min(depth, MAX_VISUAL_OUTLINE_DEPTH);
  const isCanceled = shared.statusById.get(item.statusId ?? "")?.group === "canceled";
  const isClosed = Boolean(item.completedAt) || isCanceled;
  const statusChoices = itemStatusChoices(statuses, item, { fullSubtaskStatuses });
  const selectedStatusId = selectedItemStatusId(statuses, item, { fullSubtaskStatuses });
  const doneLabel = item.completedAt ? formatDoneDate(item.completedAt, shared.todayKey) : null;
  const doneTooltip = item.completedAt ? formatDoneTooltip(item.completedAt) : undefined;
  const cycleName = item.cycleId ? shared.cycleNameById.get(item.cycleId) : undefined;
  const projectBadge =
    item.projectId && item.projectId !== lockedSingleProjectId
      ? shared.projectById.get(item.projectId)
      : undefined;

  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } =
    useSortable({ id: item.id, disabled: isFiltered });

  function onRowKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      if (event.key === "ArrowRight" && props.canIndent) {
        event.preventDefault();
        event.stopPropagation();
        props.onIndent(true);
        return;
      }
      if (event.key === "ArrowLeft" && props.canOutdent) {
        event.preventDefault();
        event.stopPropagation();
        props.onOutdent(true);
        return;
      }
      if (event.key === "ArrowUp" && props.canMoveUp) {
        event.preventDefault();
        event.stopPropagation();
        props.onMoveSibling(-1, true);
        return;
      }
      if (event.key === "ArrowDown" && props.canMoveDown) {
        event.preventDefault();
        event.stopPropagation();
        props.onMoveSibling(1, true);
        return;
      }
    }
    if (!event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      if (event.key === "ArrowRight" && hasChildren && !isExpanded) {
        event.preventDefault();
        props.onToggleExpand();
      } else if (event.key === "ArrowLeft" && hasChildren && isExpanded) {
        event.preventDefault();
        props.onToggleExpand();
      }
    }
  }

  const extraMenuEntries: MenuEntry[] = [
    { label: "Add child", icon: Plus, onSelect: props.onStartAddChild },
    ...(props.canIndent
      ? [{ label: "Indent (⌥→)", icon: CornerDownRight, onSelect: () => props.onIndent(false) }]
      : []),
    ...(props.canOutdent
      ? [{ label: "Outdent (⌥←)", icon: CornerUpLeft, onSelect: () => props.onOutdent(false) }]
      : []),
    { label: "Move under…", icon: CornerDownRight, onSelect: props.onMoveUnder },
    ...(hasChildren || depth > 0
      ? [{ label: "Focus on this branch", icon: Focus, onSelect: props.onFocusBranch }]
      : []),
  ];

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: DndCSS.Transform.toString(transform),
        transition,
        paddingInlineStart: `calc(0.5rem + ${visualDepth} * 1.25rem)`,
      }}
      data-row-id={item.id}
      data-outline-depth={depth}
      data-kb-item-id={item.id}
      data-kb-focused={isFocused ? "true" : undefined}
      className={`group relative flex flex-wrap items-start gap-x-2 gap-y-1 py-1.5 pr-2 pointer-coarse:py-2 ${
        isDraggedOrDescendant
          ? "opacity-40"
          : isFocused
            ? "bg-accent/10 ring-1 ring-accent/70 ring-inset forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
            : isSelected
              ? "bg-accent/10 forced-colors:border-l-4 forced-colors:border-l-[Highlight]"
              : "hover:bg-surface-hover/40"
      }`}
    >
      {/* Subtle vertical guide lines for each visual ancestor level */}
      {visualDepth > 0 &&
        GUIDE_LEVELS.slice(0, visualDepth).map((lvl) => (
          <span
            key={`guide-${lvl}`}
            aria-hidden="true"
            style={{ insetInlineStart: `calc(0.5rem + ${lvl} * 1.25rem + 0.5625rem)` }}
            className="pointer-events-none absolute inset-y-0 w-px bg-border-subtle/75"
          />
        ))}

      {/* Projected drop-depth indicator during drag */}
      {dropTargetDepth !== null && (
        <span
          aria-hidden="true"
          style={{
            insetInlineStart: `calc(0.5rem + ${Math.min(dropTargetDepth, MAX_VISUAL_OUTLINE_DEPTH)} * 1.25rem)`,
          }}
          className="pointer-events-none absolute inset-x-2 bottom-0 z-20 h-0.5 rounded-full bg-accent"
        />
      )}

      {/* Leading controls: drag handle, expand chevron, select checkbox, complete button */}
      <div className={`${ROW_CONTROL} flex h-7.5 items-center gap-1`}>
        {!isFiltered && (
          <button
            ref={setActivatorNodeRef}
            type="button"
            {...attributes}
            {...listeners}
            onKeyDown={onRowKeyDown}
            aria-label={`Reorder or indent "${item.title}"`}
            title="Drag to reorder or indent/outdent; ⌥↑↓ reorder, ⌥→ indent, ⌥← outdent"
            className="cursor-grab rounded p-0.5 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:opacity-100"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        )}
        {hasChildren ? (
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "Collapse" : "Expand"} children of "${item.title}"`}
            onClick={props.onToggleExpand}
            className="flex h-5 w-5 items-center justify-center rounded text-ink-muted hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ChevronRight
              className={`h-3.5 w-3.5 transition-transform ${isExpanded ? "rotate-90" : ""}`}
            />
          </button>
        ) : (
          <span className="inline-block h-5 w-5 shrink-0" aria-hidden="true" />
        )}
        <SelectBox
          title={item.title}
          checked={isSelected}
          selecting={isSelecting}
          onToggle={(shiftKey) => shared.toggleItem(item.id, shiftKey)}
        />
        <CompleteButton
          title={item.title}
          done={Boolean(item.completedAt)}
          canceled={isCanceled}
          onToggle={() => actions.toggleDone(item)}
        />
      </div>

      {/* Title + badges */}
      <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-start gap-x-2.5">
        {depth > MAX_VISUAL_OUTLINE_DEPTH && props.onFocusParentBranch && (
          <button
            type="button"
            onClick={props.onFocusParentBranch}
            title={`Level ${depth + 1} — click to focus on this branch`}
            className={`${ROW_CONTROL} mt-1.5 inline-flex shrink-0 items-center rounded bg-accent/15 px-1.5 py-0.5 text-2xs font-medium text-accent hover:bg-accent/25 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent`}
          >
            L{depth + 1}
          </button>
        )}
        <button
          type="button"
          data-kb-item-trigger=""
          data-kb-row-title
          data-row-action="open"
          data-item-trigger={item.id}
          aria-label={
            item.parentTitle && depth === 0 && !isInFocusedBranch
              ? `${item.title}, part of ${item.parentTitle}`
              : undefined
          }
          onClick={() => view.onOpenItem(item.id)}
          onKeyDown={onRowKeyDown}
          className={`touch-manipulation max-w-full min-w-[min(100%,9rem)] flex-auto py-[0.3125rem] text-left text-sm focus-visible:outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-accent focus-visible:after:ring-inset ${
            isClosed ? "text-ink-muted line-through" : "text-ink-primary"
          }`}
        >
          <span className="b4-bidi line-clamp-3 break-words">{item.title}</span>
        </button>

        <div className="flex min-h-7.5 max-w-full flex-wrap items-center gap-1.5 py-1 empty:hidden">
          {Boolean(subtaskCount?.total) && (
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-label={`${isExpanded ? "Collapse" : "Expand"} subtasks for "${item.title}" (${subtaskCount?.completed} of ${subtaskCount?.total} complete)`}
              onClick={props.onToggleExpand}
              className={`${ROW_CONTROL} inline-flex shrink-0 items-center gap-1 rounded bg-ink-secondary/10 px-1.5 py-0.5 text-2xs text-ink-secondary hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent aria-expanded:bg-accent/15 aria-expanded:text-ink-primary`}
            >
              <ListChecks className="h-3 w-3" />
              {subtaskCount?.completed}/{subtaskCount?.total}
            </button>
          )}
          <ItemBadges
            item={item}
            closed={isClosed}
            todayKey={shared.todayKey}
            labelById={shared.labelById}
            project={
              projectBadge ? { name: projectBadge.name, color: projectBadge.color } : undefined
            }
            cycleName={cycleName}
            fullSubtaskStatuses={fullSubtaskStatuses}
            hideParent={depth > 0 || isInFocusedBranch}
            onOpenParent={view.onOpenItem}
            blockerCount={blockerCount}
            blockingCount={blockingCount}
            fields={
              view.customFieldsEnabled ? view.space.fieldDefinitions.slice(0, SHOWN_FIELDS) : []
            }
          />
        </div>
      </div>

      {/* Trailing controls: done date, status picker, inline add child, row menu */}
      <div
        className={`${ROW_CONTROL} ml-auto flex min-h-7.5 flex-wrap items-center justify-end gap-1.5`}
      >
        {doneLabel && (
          <span title={doneTooltip} className="shrink-0 text-2xs text-ink-muted">
            {doneLabel}
          </span>
        )}
        <select
          aria-label={`Status for "${item.title}"`}
          value={selectedStatusId}
          onChange={(e) => {
            const status = shared.statusById.get(e.target.value);
            if (status) actions.setStatus(item, status);
          }}
          className={`${QUIET_FIELD} hidden w-28 shrink-0 text-ink-secondary sm:block`}
        >
          {statusChoices.map((st) => (
            <option key={st.id} value={st.id}>
              {st.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label={`Add child to "${item.title}"`}
          title="Add child"
          onClick={props.onStartAddChild}
          className="rounded p-1 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div
        className={`${ROW_CONTROL} flex h-7.5 items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 has-aria-expanded:opacity-100 pointer-coarse:hidden`}
      >
        <ItemMenu
          item={item}
          actions={actions}
          canSchedule={shared.canSchedule}
          canFocus={shared.canFocus}
          statuses={statuses}
          fullSubtaskStatuses={fullSubtaskStatuses}
          extra={extraMenuEntries}
        />
      </div>
    </div>
  );
});

function OutlineInlineAdd(props: {
  view: SpaceViewProps;
  parentItem: Item | null;
  spaceLabels: readonly import("@b4work/contracts").Label[];
  depth: number;
  onAdded: () => void;
  onClose: () => void;
}) {
  const { view, parentItem, spaceLabels, depth } = props;
  const { space } = view.space;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const addRootItem = useAddItem(view.space, { filtering: view.filtering });
  const [text, setText] = useState("");
  const submittingRef = useRef(false);

  const typed = text.trim();
  const parsed = useMemo(
    () =>
      parseQuickCapture(typed, todayKey, [], spaceLabels, {
        allowAgent: view.agentsEnabled !== false,
        defaultSpaceId: space.id,
      }),
    [typed, todayKey, spaceLabels, view.agentsEnabled, space.id],
  );
  const titleLength = parsed.title.length;
  const isTooLong = titleLength > MAX_TITLE_LENGTH;

  const addChild = useMutation({
    mutationFn: (vars: {
      raw: string;
      fields: ReturnType<typeof capturedFields>;
      parentId: string;
    }) =>
      api.createItem({
        ...vars.fields,
        type: "task",
        spaceId: space.id,
        parentId: vars.parentId,
      }),
    onError: (_err, vars) => setText((cur) => cur || vars.raw),
    onSettled: () => {
      submittingRef.current = false;
      invalidateWorkspaceItemQueries(queryClient);
    },
  });

  const visualDepth = Math.min(depth, MAX_VISUAL_OUTLINE_DEPTH);

  return (
    <form
      style={{
        paddingInlineStart: `calc(0.5rem + ${visualDepth} * 1.25rem + 1.5rem)`,
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!typed || !parsed.title || isTooLong || submittingRef.current) return;
        submittingRef.current = true;
        setText("");
        props.onAdded();
        if (parentItem) {
          addChild.mutate({
            raw: typed,
            fields: capturedFields(parsed),
            parentId: parentItem.id,
          });
        } else {
          addRootItem.mutate(
            { title: typed },
            {
              onError: () => setText((cur) => cur || typed),
              onSettled: () => {
                submittingRef.current = false;
              },
            },
          );
        }
      }}
      className="space-y-1 border-t border-border-subtle/70 bg-surface-base/45 py-2 pr-3 text-xs"
    >
      <div className="flex items-center gap-1.5">
        <input
          // biome-ignore lint/a11y/noAutofocus: opened by clicking Add child / Add item
          autoFocus
          dir="auto"
          aria-label={parentItem ? `Add child to ${parentItem.title}` : "Add item to outline"}
          aria-invalid={isTooLong || undefined}
          value={text}
          onChange={(e) => {
            if (e.target.value !== text) submittingRef.current = false;
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              props.onClose();
            }
          }}
          placeholder={
            parentItem
              ? `Add child under "${parentItem.title}"…`
              : "New item… (try tomorrow, !high or due:fri)"
          }
          className={`${FIELD} min-w-0 flex-1`}
        />
        <button
          type="submit"
          disabled={
            !typed || !parsed.title || isTooLong || addChild.isPending || addRootItem.isPending
          }
          className={SECONDARY_BUTTON}
        >
          Add
        </button>
      </div>
      {(parsed.hasMetadata || parsed.warnings.length > 0) && (
        <div className="flex flex-wrap gap-1.5">
          <CaptureDetails parsed={parsed} />
        </div>
      )}
      <LengthNotice length={titleLength} max={MAX_TITLE_LENGTH} label="A title" />
    </form>
  );
}
