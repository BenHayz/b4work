import type {
  BootstrapPayload,
  Item,
  ItemGroupCounts,
  ItemPriority,
  Label,
  Status,
  SubtaskCount,
  WaitingOnFilter,
} from "@b4work/contracts";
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
import { usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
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
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  GripVertical,
  Plus,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type ListItemsParams } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import type { ItemSection } from "../../lib/itemSections.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { useStoredState } from "../../lib/useStoredState.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { Menu } from "../../ui/Menu.tsx";
import { PickItemDialog } from "../../ui/PickItemDialog.tsx";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import type { SpaceViewProps } from "../types.ts";
import { BulkSelectionBar } from "./BulkSelectionBar.tsx";
import { ListChildInlineAdd, ListTreeRow } from "./ListTreeRow.tsx";
import { groupItems, LIST_GROUPINGS, type ListGrouping } from "./listGroups.ts";
import { OlderDoneLine } from "./OlderDoneLine.tsx";
import { useAddItem } from "./useAddItem.ts";
import { type SpaceList, useSpaceList } from "./useSpaceList.ts";
import { ViewOptions } from "./ViewOptions.tsx";

/** Horizontal pixels per indent level while dragging (matches ~1.25rem at default root size). */
const DRAG_INDENT_PX = 24;
const MAX_STORED_EXPANDED = 300;

function readGrouping(stored: unknown): ListGrouping {
  // Older versions called waitingOn "court" and ungrouped tree "outline"
  const raw = stored === "court" ? "waitingOn" : stored === "outline" ? "none" : String(stored);
  return raw in LIST_GROUPINGS ? (raw as ListGrouping) : "none";
}

function readCollapsed(stored: unknown): Record<string, boolean> {
  return stored && typeof stored === "object" && !Array.isArray(stored)
    ? (stored as Record<string, boolean>)
    : {};
}

function readExpandedIds(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  return stored
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    .slice(0, MAX_STORED_EXPANDED);
}

function sectionTotal(
  section: ItemSection,
  grouping: ListGrouping,
  statuses: readonly Status[],
  groupCounts?: ItemGroupCounts,
): number {
  const loaded = section.items.length;
  if (!groupCounts) return loaded;
  let serverCount: number | undefined;
  if (grouping === "none") {
    const doneIds = new Set(statuses.filter((s) => s.group === "done").map((s) => s.id));
    const canceledIds = new Set(statuses.filter((s) => s.group === "canceled").map((s) => s.id));
    let sum = 0;
    for (const [statusId, count] of Object.entries(groupCounts.status)) {
      const isDone = doneIds.has(statusId);
      const isCanceled = canceledIds.has(statusId);
      if (section.key === "none:open" && !isDone && !isCanceled) sum += count;
      else if (section.key === "none:done" && isDone) sum += count;
      else if (section.key === "none:canceled" && isCanceled) sum += count;
    }
    serverCount = sum;
  } else if (grouping === "status") {
    serverCount = groupCounts.status[section.key] ?? 0;
  } else if (grouping === "priority") {
    serverCount = groupCounts.priority[section.key.slice("priority:".length)] ?? 0;
  } else if (grouping === "waitingOn") {
    serverCount = groupCounts.waitingOn[section.key.slice("waiting:".length)] ?? 0;
  } else if (grouping === "schedule") {
    serverCount = groupCounts.schedule[section.key.slice("schedule:".length)] ?? 0;
  } else if (grouping === "cycle") {
    serverCount = groupCounts.cycle?.[section.key.slice("cycle:".length)] ?? 0;
  }
  return serverCount !== undefined ? Math.max(loaded, serverCount) : loaded;
}

function sectionFilter(
  section: ItemSection,
  grouping: ListGrouping,
  statuses: readonly Status[],
): Partial<ListItemsParams> | undefined {
  if (grouping === "none") {
    if (section.key === "none:done") {
      const doneIds = statuses.filter((s) => s.group === "done").map((s) => s.id);
      return doneIds.length > 0 ? { statusId: doneIds } : { statusGroup: ["done"] };
    }
    if (section.key === "none:canceled") {
      const canceledIds = statuses.filter((s) => s.group === "canceled").map((s) => s.id);
      return canceledIds.length > 0 ? { statusId: canceledIds } : { statusGroup: ["canceled"] };
    }
    return undefined;
  }
  if (grouping === "status") {
    return section.key === "no-status" ? undefined : { statusId: [section.key] };
  }
  if (grouping === "priority") {
    const key = section.key.slice("priority:".length);
    if (key === "done" || key === "canceled") return { statusGroup: [key] };
    return { priority: [key as ItemPriority], includeCompleted: false };
  }
  if (grouping === "waitingOn") {
    const key = section.key.slice("waiting:".length);
    if (key === "done" || key === "canceled") return { statusGroup: [key] };
    return { waitingOn: [key as WaitingOnFilter], includeCompleted: false };
  }
  if (grouping === "cycle") {
    const key = section.key.slice("cycle:".length);
    if (key === "done" || key === "canceled") return { statusGroup: [key] };
    return { cycleId: key === "none" ? null : key, includeCompleted: false };
  }
  return undefined;
}

interface OutlineDragState {
  activeId: string;
  overId: string;
  deltaX: number;
}

interface TreeHelpers {
  fullSubtaskStatuses: boolean;
  lockedSingleListId: string | null;
  spaceLabels: readonly Label[];
  mergedSubtaskCounts: Record<string, SubtaskCount>;
  mergedBlockerCounts: Record<string, number>;
  mergedBlockingCounts: Record<string, number>;
  loadingParentIds: ReadonlySet<string>;
  addingChildForId: string | null;
  setAddingChildForId: (next: string | null | ((cur: string | null) => string | null)) => void;
  toggleExpand: (id: string) => void;
  expandId: (id: string) => void;
  onIndent: (node: OutlineNode, sectionRoots: readonly Item[], viaKey: boolean) => void;
  onOutdent: (node: OutlineNode, sectionRoots: readonly Item[], viaKey: boolean) => void;
  onMoveSibling: (
    node: OutlineNode,
    sectionRoots: readonly Item[],
    delta: -1 | 1,
    viaKey: boolean,
  ) => void;
  onMoveUnder: (item: Item) => void;
  onFocusBranch: (id: string) => void;
}

function linkFilteredItems(items: readonly Item[]): {
  roots: Item[];
  childrenByParent: Map<string, Item[]>;
  autoExpanded: Set<string>;
} {
  const byId = new Map(items.map((it) => [it.id, it]));
  const roots: Item[] = [];
  const childrenByParent = new Map<string, Item[]>();
  const autoExpanded = new Set<string>();
  for (const item of items) {
    if (item.parentId && byId.has(item.parentId)) {
      const list = childrenByParent.get(item.parentId) ?? [];
      list.push(item);
      childrenByParent.set(item.parentId, list);
      autoExpanded.add(item.parentId);
    } else {
      roots.push(item);
    }
  }
  return { roots, childrenByParent, autoExpanded };
}

export default function BoardListView(props: SpaceViewProps) {
  const { space, statuses } = props.space;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const isFiltering = props.filtering?.isFiltering ?? false;
  const fullSubtaskStatuses = usesSpaceStatusesForSubtasks(space);
  const lockedSingleListId =
    props.filtering?.filters.listIds.length === 1
      ? (props.filtering.filters.listIds[0] ?? null)
      : null;

  const bootstrapCache = useQuery<BootstrapPayload>({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
    enabled: false,
  });
  const allSpaces = props.allSpaces ?? bootstrapCache.data?.spaces ?? [props.space];
  const spaceLabels = useMemo(
    () =>
      (props.labels ?? bootstrapCache.data?.labels ?? []).filter(
        (label) => label.spaceId === null || label.spaceId === space.id,
      ),
    [props.labels, bootstrapCache.data?.labels, space.id],
  );

  const [storedGrouping, setGrouping] = useStoredState(
    `b4work-list-groupby:${space.id}`,
    readGrouping,
  );
  const grouping: ListGrouping =
    storedGrouping === "cycle" && !props.cyclesEnabled ? "none" : storedGrouping;

  const [collapsed, setCollapsed] = useStoredState(
    `b4work-list-collapsed:${space.id}`,
    readCollapsed,
  );
  const [storedExpanded, setStoredExpanded] = useStoredState(
    `b4work-outline-expanded:${space.id}`,
    readExpandedIds,
  );
  const [focusedRootId, setFocusedRootId] = useState<string | null>(null);
  const [addingChildForId, setAddingChildForId] = useState<string | null>(null);
  const [isAddingBranchChild, setIsAddingBranchChild] = useState(false);
  const [movingItem, setMovingItem] = useState<Item | null>(null);
  const [dragState, setDragState] = useState<OutlineDragState | null>(null);

  // Reset branch focus when navigating to a different Space
  const prevSpaceIdRef = useRef(space.id);
  if (prevSpaceIdRef.current !== space.id) {
    prevSpaceIdRef.current = space.id;
    if (focusedRootId !== null) setFocusedRootId(null);
    if (addingChildForId !== null) setAddingChildForId(null);
  }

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

  const isCollapsed = useCallback(
    (section: ItemSection) =>
      collapsed[section.key] ?? (Boolean(section.startsCollapsed) && !isFiltering),
    [collapsed, isFiltering],
  );

  const statusById = useMemo(() => new Map(statuses.map((st) => [st.id, st])), [statuses]);
  const defaultDoneStatus = useMemo(() => statuses.find((st) => st.group === "done"), [statuses]);
  const hiddenCount = props.hiddenCompletedCount ?? 0;

  const allSections = useMemo(
    () => groupItems(props.items, grouping, statuses, todayKey, props.cycles ?? []),
    [props.items, grouping, statuses, todayKey, props.cycles],
  );
  const sections = useMemo(() => {
    const hiddenForSection = (section: ItemSection): number => {
      if (grouping === "status") return props.hiddenCompletedByStatus?.[section.key] ?? 0;
      if (
        section.key === "none:done" ||
        section.key === "schedule:done" ||
        section.key === "priority:done" ||
        section.key === "waiting:done" ||
        section.key === "cycle:done"
      ) {
        return hiddenCount;
      }
      return 0;
    };
    return allSections
      .map((section) => ({
        section,
        total: sectionTotal(section, grouping, statuses, props.groupCounts),
        hidden: hiddenForSection(section),
      }))
      .filter(
        ({ section, total, hidden }) => total + hidden > 0 || (section.showsEmpty && !isFiltering),
      );
  }, [
    allSections,
    grouping,
    statuses,
    props.groupCounts,
    props.hiddenCompletedByStatus,
    hiddenCount,
    isFiltering,
  ]);

  // If zoomed into a branch, fetch its item detail (for breadcrumbs + direct children).
  const focusedDetailQuery = useQuery({
    queryKey: focusedRootId ? queryKeys.item(focusedRootId) : ["items", "detail", "none"],
    queryFn: () => api.getItem(focusedRootId as string),
    enabled: Boolean(focusedRootId),
  });
  const focusedItem = focusedDetailQuery.data?.item ?? null;
  const focusedAncestors = focusedDetailQuery.data?.ancestors ?? [];

  // Discover all reachable expanded IDs across visible sections (or focused branch) so nested
  // subtasks lazy-load progressively to arbitrary depth in every grouping mode.
  const reachableExpandedIds: string[] = [];
  if (!isFiltering) {
    const seen = new Set<string>();
    const queue: string[] = focusedRootId
      ? [focusedRootId]
      : sections.flatMap(({ section }) =>
          isCollapsed(section) ? [] : section.items.map((it) => it.id),
        );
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

  // Build merged children map, counts, and loading state across all loaded branches.
  const loadedChildrenByParent = new Map<string, Item[]>();
  const mergedSubtaskCounts: Record<string, SubtaskCount> = { ...props.subtaskCounts };
  const mergedBlockerCounts: Record<string, number> = { ...(props.activeBlockerCounts ?? {}) };
  const mergedBlockingCounts: Record<string, number> = { ...(props.activeBlockingCounts ?? {}) };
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
        loadedChildrenByParent.set(parentId, query.data.items);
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

  // Flatten each visible section (or the focused branch) into tree nodes.
  const focusedRoots = focusedRootId
    ? (loadedChildrenByParent.get(focusedRootId) ?? focusedDetailQuery.data?.subtasks ?? [])
    : [];
  const focusedNodes = focusedRootId
    ? flattenOutline(
        focusedRoots,
        loadedChildrenByParent,
        expandedSet,
        mergedSubtaskCounts,
        focusedRootId,
      )
    : [];

  const sectionTrees = sections.map((entry) => {
    const collapsedSection = isCollapsed(entry.section);
    if (collapsedSection || focusedRootId) {
      return { ...entry, collapsedSection, roots: entry.section.items, nodes: [] as OutlineNode[] };
    }
    if (isFiltering) {
      const linked = linkFilteredItems(entry.section.items);
      const nodes = flattenOutline(
        linked.roots,
        linked.childrenByParent,
        linked.autoExpanded,
        mergedSubtaskCounts,
        null,
      );
      return { ...entry, collapsedSection, roots: linked.roots, nodes };
    }
    const nodes = flattenOutline(
      entry.section.items,
      loadedChildrenByParent,
      expandedSet,
      mergedSubtaskCounts,
      null,
    );
    return { ...entry, collapsedSection, roots: entry.section.items, nodes };
  });

  // Index every loaded item by ID so outdent / drag / Move under... can resolve parents immediately.
  const itemById = new Map<string, Item>();
  for (const item of props.items) itemById.set(item.id, item);
  if (focusedItem) itemById.set(focusedItem.id, focusedItem);
  for (const list of loadedChildrenByParent.values()) {
    for (const item of list) itemById.set(item.id, item);
  }

  const allVisibleNodes = focusedRootId
    ? focusedNodes
    : sectionTrees.flatMap((entry) => entry.nodes);
  const visibleItems = allVisibleNodes.map((n) => n.item);

  const list = useSpaceList(props, visibleItems);
  const { selection } = list;

  const listViewRef = useRef<HTMLDivElement | null>(null);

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
          const el = listViewRef.current?.querySelector<HTMLElement>(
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

  const getSiblingsOf = (
    parentId: string | null,
    sectionRoots: readonly Item[],
  ): readonly Item[] => {
    if (parentId === focusedRootId) return focusedRootId ? focusedRoots : sectionRoots;
    if (parentId === null) return sectionRoots;
    return loadedChildrenByParent.get(parentId) ?? [];
  };

  const handleIndent = (node: OutlineNode, sectionRoots: readonly Item[], viaKeyboard = false) => {
    const siblings = getSiblingsOf(node.parentId, sectionRoots);
    const prevSibling = node.siblingIndex > 0 ? siblings[node.siblingIndex - 1] : undefined;
    if (!prevSibling) return;
    const targetChildren = loadedChildrenByParent.has(prevSibling.id)
      ? loadedChildrenByParent.get(prevSibling.id)
      : undefined;
    const computed = computeIndentMoves(node.item, siblings, targetChildren);
    if (!computed || computed.moves.length === 0) return;
    reorderMutation.mutate({
      moves: computed.moves,
      message: `Indented "${node.item.title}" under "${computed.newParent.title}"`,
      expandParentId: computed.newParent.id,
      refocusItemId: viaKeyboard ? node.item.id : undefined,
    });
  };

  const handleOutdent = (node: OutlineNode, sectionRoots: readonly Item[], viaKeyboard = false) => {
    const currentParentId = node.item.parentId;
    if (currentParentId === null) return;
    const parentItem = itemById.get(currentParentId);
    if (!parentItem) {
      reorderMutation.mutate({
        moves: [{ id: node.item.id, parentId: null }],
        message: `Outdented "${node.item.title}"`,
        refocusItemId: viaKeyboard ? node.item.id : undefined,
      });
      return;
    }
    const parentSiblings = getSiblingsOf(parentItem.parentId, sectionRoots);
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
  };

  const handleMoveSibling = (
    node: OutlineNode,
    sectionRoots: readonly Item[],
    delta: -1 | 1,
    viaKeyboard = false,
  ) => {
    const siblings = getSiblingsOf(node.parentId, sectionRoots);
    const targetIndex = node.siblingIndex + delta;
    if (targetIndex < 0 || targetIndex >= siblings.length) return;
    const moves = computeSiblingReorderMoves(node.item, siblings, targetIndex);
    if (moves.length === 0) return;
    reorderMutation.mutate({
      moves,
      refocusItemId: viaKeyboard ? node.item.id : undefined,
    });
  };

  // Drag-and-drop applies to the active draggable tree (focused branch or ungrouped Open tree)
  const openNoneTree = sectionTrees.find((t) => t.section.key === "none:open");
  const draggableNodes = focusedRootId
    ? focusedNodes
    : grouping === "none" && !isFiltering
      ? (openNoneTree?.nodes ?? [])
      : [];

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const projectedDrop = useMemo(() => {
    if (!dragState || draggableNodes.length === 0) return null;
    return projectOutlineDrop(
      draggableNodes,
      dragState.activeId,
      dragState.overId,
      dragState.deltaX,
      DRAG_INDENT_PX,
      loadedChildrenByParent,
      focusedRootId,
    );
  }, [dragState, draggableNodes, loadedChildrenByParent, focusedRootId]);

  const activeDragNode = useMemo(
    () =>
      dragState ? (draggableNodes.find((n) => n.item.id === dragState.activeId) ?? null) : null,
    [dragState, draggableNodes],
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
    if (!finalOver || draggableNodes.length === 0) return;
    const projected = projectOutlineDrop(
      draggableNodes,
      activeId,
      finalOver,
      deltaX,
      DRAG_INDENT_PX,
      loadedChildrenByParent,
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

  const expandableVisibleIds = allVisibleNodes
    .filter((n) => n.hasChildren && !n.isExpanded)
    .map((n) => n.item.id);
  const hasAnyExpanded = !isFiltering && allVisibleNodes.some((n) => n.isExpanded);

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
      const children = loadedChildrenByParent.get(cur) ?? [];
      for (const child of children) {
        if (!excluded.has(child.id)) {
          excluded.add(child.id);
          queue.push(child.id);
        }
      }
    }
    return Array.from(excluded);
  }, [movingItem, loadedChildrenByParent]);

  const groupingOptions = useMemo(
    () =>
      Object.entries(LIST_GROUPINGS).filter(
        ([value]) => value !== "cycle" || Boolean(props.cyclesEnabled),
      ),
    [props.cyclesEnabled],
  );

  const groupingControl = (
    <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
      Group by
      <select
        value={grouping}
        onChange={(e) => {
          setFocusedRootId(null);
          setGrouping(e.target.value as ListGrouping);
        }}
        className="rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
      >
        {groupingOptions.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );

  const treeHelpers: TreeHelpers = {
    fullSubtaskStatuses,
    lockedSingleListId,
    spaceLabels,
    mergedSubtaskCounts,
    mergedBlockerCounts,
    mergedBlockingCounts,
    loadingParentIds,
    addingChildForId,
    setAddingChildForId,
    toggleExpand,
    expandId,
    onIndent: handleIndent,
    onOutdent: handleOutdent,
    onMoveSibling: handleMoveSibling,
    onMoveUnder: setMovingItem,
    onFocusBranch: setFocusedRootId,
  };

  const focusedItemIds = useMemo(() => focusedNodes.map((n) => n.item.id), [focusedNodes]);
  const focusedRowFocus = useListRowFocus({
    itemIds: focusedItemIds,
    resetKey: `${space.id}:focus:${focusedRootId ?? "none"}`,
  });

  return (
    <div ref={listViewRef} className={`space-y-3 ${selection.selectedCount > 0 ? "pb-20" : ""}`}>
      <ViewOptions slot={props.optionsSlot}>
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
                onClick={() => props.onOpenItem(focusedItem.id)}
                className="b4-bidi max-w-64 truncate rounded px-1 py-0.5 font-semibold text-ink-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
              >
                {focusedItem.title}
              </button>
            </span>
          )}
        </nav>
      )}

      {isFiltering && props.items.length === 0 && hiddenCount === 0 && !focusedRootId && (
        <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-elevated p-6 text-center text-sm text-ink-secondary">
          <p>
            {props.filtering?.missingRefs.hasMissing
              ? "No items match because a filter in this view was deleted."
              : "No items match these filters."}
          </p>
          <button
            type="button"
            onClick={props.filtering?.showEverything}
            className={SECONDARY_BUTTON}
          >
            Clear filters
          </button>
        </div>
      )}

      {focusedRootId ? (
        <section
          aria-label={focusedItem ? `Inside ${focusedItem.title}` : "Focused branch"}
          className="rounded-lg border border-border-subtle bg-surface-elevated"
        >
          <header className="flex items-center justify-between gap-2 px-3 py-2">
            <h2 className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ink-primary">
              <span className="b4-bidi truncate">
                {focusedItem ? `Inside ${focusedItem.title}` : "Branch"}
              </span>
              <span className="font-normal text-ink-muted tabular-nums">{focusedRoots.length}</span>
            </h2>
            <button
              type="button"
              aria-label={focusedItem ? `Add child to ${focusedItem.title}` : "Add item"}
              title={focusedItem ? `Add child to ${focusedItem.title}` : "Add item"}
              aria-expanded={isAddingBranchChild}
              onClick={() => {
                setAddingChildForId(null);
                setIsAddingBranchChild((v) => !v);
              }}
              className="rounded p-1.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </header>
          {isAddingBranchChild && (
            <ListChildInlineAdd
              view={props}
              parentItem={focusedItem}
              spaceLabels={spaceLabels}
              depth={0}
              onAdded={() => {
                if (focusedRootId) expandId(focusedRootId);
              }}
              onClose={() => setIsAddingBranchChild(false)}
            />
          )}
          {focusedNodes.length === 0 ? (
            <div className="border-t border-border-subtle px-4 py-6 text-center text-xs text-ink-secondary">
              No nested items here yet. Click + above to add one.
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
              <SortableContext items={focusedItemIds} strategy={verticalListSortingStrategy}>
                <div
                  ref={focusedRowFocus.containerRef}
                  onFocusCapture={focusedRowFocus.onFocusCapture}
                  className="divide-y divide-border-subtle/70 border-t border-border-subtle"
                >
                  <TreeNodeList
                    nodes={focusedNodes}
                    sectionRoots={focusedRoots}
                    view={props}
                    list={list}
                    tree={treeHelpers}
                    isFiltering={isFiltering}
                    isInFocusedBranch={true}
                    draggable={!isFiltering}
                    showsStatus={true}
                    showsCycle={true}
                    dragState={dragState}
                    projectedDrop={projectedDrop}
                  />
                </div>
              </SortableContext>
              <DragOverlay dropAnimation={null}>
                {activeDragNode ? (
                  <DragPreview
                    title={activeDragNode.item.title}
                    nestedCount={mergedSubtaskCounts[activeDragNode.item.id]?.total}
                  />
                ) : null}
              </DragOverlay>
            </DndContext>
          )}
        </section>
      ) : (
        sectionTrees.map(({ section, total, hidden, collapsedSection, roots, nodes }) => {
          const groupKey = `${grouping}:${section.key}`;
          const filter = sectionFilter(section, grouping, statuses);
          const missing = Math.max(0, total - section.items.length);
          const sectionStatus = grouping === "status" ? statusById.get(section.key) : undefined;
          const doneStatus =
            sectionStatus?.group === "done"
              ? sectionStatus
              : grouping === "none" && section.key === "none:done"
                ? defaultDoneStatus
                : undefined;
          const isDraggableSection =
            grouping === "none" && section.key === "none:open" && !isFiltering;
          return (
            <Section
              key={section.key}
              view={props}
              section={section}
              roots={roots}
              nodes={nodes}
              total={total}
              hidden={hidden}
              doneStatus={doneStatus}
              todayKey={todayKey}
              groupKey={groupKey}
              groupFilter={filter}
              collapsed={collapsedSection}
              isFiltering={isFiltering}
              draggable={isDraggableSection}
              sensors={sensors}
              dragState={isDraggableSection ? dragState : null}
              projectedDrop={isDraggableSection ? projectedDrop : null}
              activeDragNode={isDraggableSection ? activeDragNode : null}
              onDragStart={onDragStart}
              onDragMove={onDragMove}
              onDragOver={onDragOver}
              onDragEnd={onDragEnd}
              onDragCancel={() => setDragState(null)}
              onExpand={() => {
                if (collapsedSection) {
                  setCollapsed({ ...collapsed, [section.key]: false });
                }
              }}
              onToggleCollapsed={() => {
                const nextCollapsed = !collapsedSection;
                setCollapsed({ ...collapsed, [section.key]: nextCollapsed });
                if (!nextCollapsed && section.items.length === 0 && missing > 0 && filter) {
                  props.onLoadGroupMore?.({ key: groupKey, filter });
                }
              }}
              showsStatus={grouping !== "status"}
              showsCycle={grouping !== "cycle"}
              list={list}
              tree={treeHelpers}
            />
          );
        })
      )}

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

      <BulkSelectionBar view={props} selection={selection} />
    </div>
  );
}

function DragPreview(props: { title: string; nestedCount?: number }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-accent/60 bg-surface-card px-3 py-1.5 text-xs font-medium text-ink-primary shadow-xl">
      <GripVertical className="h-3.5 w-3.5 text-ink-muted" />
      <span className="b4-bidi max-w-xs truncate">{props.title}</span>
      {Boolean(props.nestedCount) && (
        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-2xs text-accent">
          +{props.nestedCount} nested
        </span>
      )}
    </div>
  );
}

function TreeNodeList(props: {
  nodes: readonly OutlineNode[];
  sectionRoots: readonly Item[];
  view: SpaceViewProps;
  list: SpaceList;
  tree: TreeHelpers;
  isFiltering: boolean;
  isInFocusedBranch: boolean;
  draggable: boolean;
  showsStatus: boolean;
  showsCycle: boolean;
  dragState: OutlineDragState | null;
  projectedDrop: ReturnType<typeof projectOutlineDrop>;
}) {
  const {
    nodes,
    sectionRoots,
    view,
    list,
    tree,
    isFiltering,
    isInFocusedBranch,
    draggable,
    showsStatus,
    showsCycle,
    dragState,
    projectedDrop,
  } = props;
  const { statuses } = view.space;
  return (
    <>
      {nodes.map((node) => {
        const isDraggedOrDescendant =
          dragState !== null &&
          (node.item.id === dragState.activeId || node.ancestorIds.includes(dragState.activeId));
        const dropTargetDepth =
          dragState && projectedDrop && dragState.overId === node.item.id && !isDraggedOrDescendant
            ? projectedDrop.projectedDepth
            : null;
        return (
          <div key={node.item.id}>
            <ListTreeRow
              node={node}
              view={view}
              shared={list.shared}
              statuses={statuses}
              fullSubtaskStatuses={tree.fullSubtaskStatuses}
              lockedSingleListId={tree.lockedSingleListId}
              rowIndex={list.places.get(node.item.id)}
              subtaskCount={tree.mergedSubtaskCounts[node.item.id]}
              blockerCount={tree.mergedBlockerCounts[node.item.id]}
              blockingCount={tree.mergedBlockingCounts[node.item.id]}
              isFocused={list.focusedId === node.item.id}
              isSelected={list.selection.isSelected(node.item.id)}
              isSelecting={list.selection.isSelecting}
              isInFocusedBranch={isInFocusedBranch}
              draggable={draggable}
              showsStatus={showsStatus}
              showsCycle={showsCycle}
              isDraggedOrDescendant={isDraggedOrDescendant}
              dropTargetDepth={dropTargetDepth}
              canIndent={!isFiltering && node.siblingIndex > 0}
              canOutdent={!isFiltering && node.item.parentId !== null}
              canMoveUp={!isFiltering && node.siblingIndex > 0}
              canMoveDown={!isFiltering && node.siblingIndex < node.siblingCount - 1}
              onToggleExpand={() => tree.toggleExpand(node.item.id)}
              onStartAddChild={() => {
                tree.setAddingChildForId((cur) => (cur === node.item.id ? null : node.item.id));
              }}
              onIndent={(viaKey) => tree.onIndent(node, sectionRoots, viaKey)}
              onOutdent={(viaKey) => tree.onOutdent(node, sectionRoots, viaKey)}
              onMoveSibling={(delta, viaKey) =>
                tree.onMoveSibling(node, sectionRoots, delta, viaKey)
              }
              onMoveUnder={() => tree.onMoveUnder(node.item)}
              onFocusBranch={() => tree.onFocusBranch(node.item.id)}
              onFocusParentBranch={
                node.item.parentId
                  ? () => tree.onFocusBranch(node.item.parentId as string)
                  : undefined
              }
            />
            {tree.addingChildForId === node.item.id && (
              <ListChildInlineAdd
                view={view}
                parentItem={node.item}
                spaceLabels={tree.spaceLabels}
                depth={node.depth + 1}
                onAdded={() => tree.expandId(node.item.id)}
                onClose={() => tree.setAddingChildForId(null)}
              />
            )}
            {node.isExpanded && tree.loadingParentIds.has(node.item.id) && (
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
    </>
  );
}

function Section(props: {
  view: SpaceViewProps;
  section: ItemSection;
  roots: readonly Item[];
  nodes: readonly OutlineNode[];
  total: number;
  hidden: number;
  doneStatus?: Status;
  todayKey: string;
  groupKey: string;
  groupFilter?: Partial<ListItemsParams>;
  collapsed: boolean;
  isFiltering: boolean;
  draggable: boolean;
  sensors: ReturnType<typeof useSensors>;
  dragState: OutlineDragState | null;
  projectedDrop: ReturnType<typeof projectOutlineDrop>;
  activeDragNode: OutlineNode | null;
  onDragStart: (event: DragStartEvent) => void;
  onDragMove: (event: DragMoveEvent) => void;
  onDragOver: (event: DragOverEvent) => void;
  onDragEnd: (event: DragEndEvent) => void;
  onDragCancel: () => void;
  onExpand: () => void;
  onToggleCollapsed: () => void;
  /** Grouped by status, the section says it already. */
  showsStatus: boolean;
  /** Grouped by cycle, the section says it already. */
  showsCycle: boolean;
  list: SpaceList;
  tree: TreeHelpers;
}) {
  const {
    view,
    section,
    roots,
    nodes,
    total,
    hidden,
    doneStatus,
    todayKey,
    groupKey,
    groupFilter,
    collapsed,
    isFiltering,
    draggable,
  } = props;
  const [isAdding, setIsAdding] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const itemIds = useMemo(() => nodes.map((node) => node.item.id), [nodes]);
  const rowFocus = useListRowFocus({
    itemIds,
    emptyFallbackRef: toggleRef,
    resetKey: `${groupKey}:${collapsed}`,
  });
  const loaded = section.items.length;
  const missing = Math.max(0, total - loaded);
  const displayTotal = total + hidden;
  const isLoadingGroup = groupFilter
    ? (view.loadingGroupKeys?.has(groupKey) ?? false)
    : (view.isLoadingMore ?? false);

  useEffect(() => {
    if (
      view.showOlderCompleted &&
      !collapsed &&
      loaded === 0 &&
      missing > 0 &&
      groupFilter &&
      !isLoadingGroup &&
      !view.hasLoadError
    ) {
      view.onLoadGroupMore?.({ key: groupKey, filter: groupFilter });
    }
  }, [
    view.showOlderCompleted,
    collapsed,
    loaded,
    missing,
    groupFilter,
    isLoadingGroup,
    view.hasLoadError,
    view.onLoadGroupMore,
    groupKey,
  ]);

  const rowsBody = (
    <div
      ref={rowFocus.containerRef}
      onFocusCapture={rowFocus.onFocusCapture}
      className="divide-y divide-border-subtle/70 border-t border-border-subtle"
    >
      <TreeNodeList
        nodes={nodes}
        sectionRoots={roots}
        view={view}
        list={props.list}
        tree={props.tree}
        isFiltering={isFiltering}
        isInFocusedBranch={false}
        draggable={draggable}
        showsStatus={props.showsStatus}
        showsCycle={props.showsCycle}
        dragState={props.dragState}
        projectedDrop={props.projectedDrop}
      />
      {missing > 0 && view.onLoadGroupMore && (
        <div className="px-3 py-1.5">
          <button
            type="button"
            disabled={isLoadingGroup}
            onClick={() => view.onLoadGroupMore?.({ key: groupKey, filter: groupFilter })}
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
  );

  return (
    <section
      aria-label={section.label}
      className="rounded-lg border border-border-subtle bg-surface-elevated"
    >
      <header className="flex items-center gap-1 pr-2">
        <h2 className="min-w-0 flex-1">
          <button
            ref={toggleRef}
            type="button"
            aria-expanded={!collapsed}
            onClick={props.onToggleCollapsed}
            className="flex w-full items-center gap-2 rounded-lg py-2 pl-3 text-left text-xs font-semibold text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
          >
            <ChevronRight
              className={`h-4 w-4 shrink-0 text-ink-muted transition-transform ${
                collapsed ? "" : "rotate-90"
              }`}
            />
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: section.color }}
            />
            <span className="b4-bidi truncate">{section.label}</span>
            <span className="font-normal text-ink-muted tabular-nums">
              {loaded < total ? `${loaded} of ${displayTotal}` : displayTotal}
            </span>
          </button>
        </h2>
        {doneStatus && view.onArchiveDone && (
          <Menu
            label={`Actions for ${section.label}`}
            groups={[
              {
                entries: [
                  {
                    label: "Archive what is done…",
                    icon: Archive,
                    onSelect: () => view.onArchiveDone?.(doneStatus),
                  },
                ],
              },
            ]}
          />
        )}
        {section.newItem && (
          <button
            type="button"
            aria-label={`Add item to ${section.label}`}
            title={`Add item to ${section.label}`}
            aria-expanded={isAdding}
            onClick={() => setIsAdding((v) => !v)}
            className="rounded p-1.5 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </header>

      {isAdding && (
        <InlineAdd
          view={view}
          section={section}
          onAdded={props.onExpand}
          onClose={() => setIsAdding(false)}
        />
      )}

      {!collapsed &&
        (loaded > 0 || missing > 0 || hidden > 0) &&
        (draggable ? (
          <DndContext
            sensors={props.sensors}
            collisionDetection={closestCenter}
            onDragStart={props.onDragStart}
            onDragMove={props.onDragMove}
            onDragOver={props.onDragOver}
            onDragEnd={props.onDragEnd}
            onDragCancel={props.onDragCancel}
          >
            <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
              {rowsBody}
            </SortableContext>
            <DragOverlay dropAnimation={null}>
              {props.activeDragNode ? (
                <DragPreview
                  title={props.activeDragNode.item.title}
                  nestedCount={props.tree.mergedSubtaskCounts[props.activeDragNode.item.id]?.total}
                />
              ) : null}
            </DragOverlay>
          </DndContext>
        ) : (
          rowsBody
        ))}
    </section>
  );
}

function InlineAdd(props: {
  view: SpaceViewProps;
  section: ItemSection;
  onAdded: () => void;
  onClose: () => void;
}) {
  const { section } = props;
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
        props.onAdded();
        addItem.mutate(
          { title: typed, ...section.newItem },
          {
            onError: () => setTitle((now) => now || typed),
            onSettled: () => {
              submittingRef.current = false;
            },
          },
        );
      }}
      className="flex gap-2 border-t border-border-subtle px-3 py-2"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
        autoFocus
        dir="auto"
        aria-label={`New item in ${section.label}`}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            props.onClose();
          }
        }}
        placeholder={`New item in ${section.label}...`}
        className="min-w-0 flex-1 rounded border border-border-subtle bg-surface-card px-2.5 py-1.5 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/40"
      />
      <button
        type="submit"
        disabled={!title.trim() || addItem.isPending}
        className={SECONDARY_BUTTON}
      >
        Add
      </button>
    </form>
  );
}
