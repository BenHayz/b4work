import {
  type Announcements,
  type Collision,
  type CollisionDetection,
  closestCorners,
  type DragEndEvent,
  type DragStartEvent,
  type DroppableContainer,
  KeyboardSensor,
  MouseSensor,
  type Over,
  pointerWithin,
  type ScreenReaderInstructions,
  TouchSensor,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useCallback, useMemo, useRef, useState } from "react";

const GROUP_PREFIX = "group:";

/** What dnd-kit calls a whole group. */
export const groupDropId = (key: string) => `${GROUP_PREFIX}${key}`;

/** Plain-language instructions read once when a drag handle gets focus. */
export const GROUP_DRAG_INSTRUCTIONS: ScreenReaderInstructions = {
  draggable:
    "To pick up an item, press the space bar. While dragging, use the arrow keys to move the item. Press space again to drop the item in its new position, or press escape to cancel.",
};

export type GroupDragItem = { id: string; title?: string };
export type GroupDragGroups = ReadonlyMap<string, readonly GroupDragItem[]>;

interface LocatedItem {
  groupKey: string;
  index: number;
  count: number;
  title?: string;
}

interface DropTarget {
  groupKey: string;
  index: number;
  count: number;
  from: number;
}

function findItemInGroups(groups: GroupDragGroups, itemId: string): LocatedItem | null {
  for (const [groupKey, items] of groups) {
    const index = items.findIndex((item) => item.id === itemId);
    if (index !== -1) {
      return { groupKey, index, count: items.length, title: items[index]?.title };
    }
  }
  return null;
}

function resolveDropTarget(
  activeId: string,
  over: Pick<Over, "id" | "rect"> | null,
  groups: GroupDragGroups,
  pointerY: number | null,
): DropTarget | null {
  if (!over) return null;
  const overId = String(over.id);
  if (overId === activeId) {
    const located = findItemInGroups(groups, activeId);
    return located
      ? {
          groupKey: located.groupKey,
          index: located.index,
          count: located.count,
          from: located.index,
        }
      : null;
  }
  for (const [groupKey, items] of groups) {
    const ids = items.map((item) => item.id);
    if (overId !== groupDropId(groupKey) && !ids.includes(overId)) continue;
    const others = ids.filter((other) => other !== activeId);
    const from = ids.indexOf(activeId);
    let to = others.length;
    if (ids.includes(overId)) {
      const isBelow =
        from === -1
          ? pointerY !== null && pointerY > over.rect.top + over.rect.height / 2
          : // Within a group, the items make room in the direction of the drag
            from < ids.indexOf(overId);
      to = others.indexOf(overId) + (isBelow ? 1 : 0);
    }
    return { groupKey, index: to, count: others.length + 1, from };
  }
  return null;
}

function itemLabel(title: string | undefined): string {
  const trimmed = title?.trim();
  return trimmed ? `"${trimmed}"` : "item";
}

function formatPlace(
  groupKey: string,
  index: number,
  count: number,
  groupNames?: ReadonlyMap<string, string>,
): string {
  const pos = index + 1;
  const groupName = groupNames?.get(groupKey)?.trim();
  return groupName ? `${groupName}, ${pos} of ${count}` : `${pos} of ${count}`;
}

/**
 * Plain-language screen reader announcements for dragging items within or across groups.
 * Never exposes internal item or group IDs.
 */
export function createGroupDragAnnouncements(options: {
  getGroups: () => GroupDragGroups;
  getGroupNames?: () => ReadonlyMap<string, string> | undefined;
  getLastPointerY?: () => number | null;
  getDraggedTitle?: () => string | undefined;
}): Announcements {
  const titleFor = (activeId: string) =>
    findItemInGroups(options.getGroups(), activeId)?.title ?? options.getDraggedTitle?.();

  return {
    onDragStart({ active }) {
      const groups = options.getGroups();
      const located = findItemInGroups(groups, String(active.id));
      if (!located) return `Picked up ${itemLabel(options.getDraggedTitle?.())}.`;
      const place = formatPlace(
        located.groupKey,
        located.index,
        located.count,
        options.getGroupNames?.(),
      );
      return `Picked up ${itemLabel(located.title)}. ${place}.`;
    },
    onDragOver({ active, over }) {
      const target = resolveDropTarget(
        String(active.id),
        over,
        options.getGroups(),
        options.getLastPointerY?.() ?? null,
      );
      if (!target) return undefined;
      return `${formatPlace(target.groupKey, target.index, target.count, options.getGroupNames?.())}.`;
    },
    onDragEnd({ active, over }) {
      const id = String(active.id);
      const label = itemLabel(titleFor(id));
      const target = resolveDropTarget(
        id,
        over,
        options.getGroups(),
        options.getLastPointerY?.() ?? null,
      );
      if (!target) return `Dropped ${label}. Not moved.`;
      const groupName = options.getGroupNames?.()?.get(target.groupKey)?.trim();
      const pos = target.index + 1;
      return groupName
        ? `Dropped ${label} in ${groupName}, ${pos} of ${target.count}.`
        : `Dropped ${label}, ${pos} of ${target.count}.`;
    },
    onDragCancel({ active }) {
      return `Cancelled moving ${itemLabel(titleFor(String(active.id)))}.`;
    },
  };
}

function distToRange(point: number, min: number, max: number): number {
  if (point < min) return min - point;
  if (point > max) return point - max;
  return 0;
}

/**
 * Picks the group above or below the pointer (matching its X range first, then Y). On a board,
 * columns have disjoint X ranges so a drop anywhere below a short column stays in that column.
 * In a vertical list of groups (same X range), Y picks the closest section.
 */
function closestGroupByPointer(
  pointer: { x: number; y: number },
  containers: readonly DroppableContainer[],
  rects: Map<
    string | number,
    { left: number; right: number; top: number; bottom: number; width: number; height: number }
  >,
): Collision | null {
  let best: {
    container: DroppableContainer;
    dx: number;
    dy: number;
    center: number;
  } | null = null;
  for (const container of containers) {
    if (!String(container.id).startsWith(GROUP_PREFIX)) continue;
    const rect = rects.get(container.id);
    if (!rect) continue;
    const dx = distToRange(pointer.x, rect.left, rect.right);
    const dy = distToRange(pointer.y, rect.top, rect.bottom);
    const center =
      Math.abs(pointer.x - (rect.left + rect.width / 2)) +
      Math.abs(pointer.y - (rect.top + rect.height / 2));
    if (
      !best ||
      dx < best.dx ||
      (dx === best.dx && (dy < best.dy || (dy === best.dy && center < best.center)))
    ) {
      best = { container, dx, dy, center };
    }
  }
  return best
    ? {
        id: best.container.id,
        data: { droppableContainer: best.container, value: best.dx + best.dy },
      }
    : null;
}

/**
 * Pointer-driven collision detection for grouped lists and board columns. The pointer decides, not
 * the corners of the dragged card: when the pointer is outside every group rect, the group above or
 * below it takes the drop. Keyboard drags have no pointer and keep `closestCorners`.
 */
export function detectGroupCollision(
  args: Parameters<CollisionDetection>[0],
  groups: ReadonlyMap<string, readonly { id: string }[]>,
  collapsed?: readonly string[],
): Collision[] {
  const pointer = args.pointerCoordinates;
  if (!pointer) return closestCorners(args);
  const hits = pointerWithin(args);
  const item = hits.find((hit) => !String(hit.id).startsWith(GROUP_PREFIX));
  if (item) return [item];
  const group =
    hits.find((hit) => String(hit.id).startsWith(GROUP_PREFIX)) ??
    closestGroupByPointer(pointer, args.droppableContainers, args.droppableRects);
  if (!group) return closestCorners(args);
  const key = String(group.id).slice(GROUP_PREFIX.length);
  if (collapsed?.includes(key)) return [group];
  const itemIds = new Set(groups.get(key)?.map(({ id }) => id));
  const itemEntries = args.droppableContainers
    .filter(({ id }) => itemIds.has(String(id)))
    .map((container) => ({ container, rect: args.droppableRects.get(container.id) }))
    .filter(
      (entry): entry is { container: DroppableContainer; rect: NonNullable<typeof entry.rect> } =>
        entry.rect !== undefined,
    );
  const [first, ...rest] = itemEntries;
  if (!first) return [group];
  const bottom = Math.max(...itemEntries.map(({ rect }) => rect.bottom));
  // Below the last item means at the end
  if (pointer.y > bottom) return [group];
  let best = first;
  let bestDy = distToRange(pointer.y, first.rect.top, first.rect.bottom);
  let bestCenter = Math.abs(pointer.y - (first.rect.top + first.rect.height / 2));
  for (const entry of rest) {
    const dy = distToRange(pointer.y, entry.rect.top, entry.rect.bottom);
    const center = Math.abs(pointer.y - (entry.rect.top + entry.rect.height / 2));
    if (dy < bestDy || (dy === bestDy && center < bestCenter)) {
      best = entry;
      bestDy = dy;
      bestCenter = center;
    }
  }
  return [{ id: best.container.id, data: { droppableContainer: best.container, value: bestDy } }];
}

/** Makes an element take whatever is dropped on a group. */
export function useDropGroup(key: string, items: readonly { id: string }[]) {
  const id = groupDropId(key);
  const { setNodeRef, active, over } = useDroppable({ id });
  const has = (itemId: unknown) => items.some((item) => item.id === itemId);
  return {
    setNodeRef,
    /** The dragged item would come here from another group. In its own, the others make room. */
    isTarget: active !== null && !has(active.id) && (over?.id === id || has(over?.id)),
  };
}

/**
 * Drags items within a group and from one group to another, such as the columns of a board. Works
 * with the mouse, with a finger, and with the keyboard where an item has a handle for it.
 */
export function useGroupDrag(options: {
  /** Each group with its items, in the order they show in. */
  groups: GroupDragGroups;
  /** Human-readable name for each group key (such as a board column or time-of-day label). */
  groupNames?: ReadonlyMap<string, string>;
  /** Groups that don't show their items: whatever is dropped there goes to the end. */
  collapsed?: readonly string[];
  /** `index` is the new place among the other items of the group. */
  onDrop: (itemId: string, group: string, index: number) => void;
}) {
  const { groups, groupNames, collapsed } = options;
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const lastPointerY = useRef<number | null>(null);
  const draggedTitleRef = useRef<string | undefined>(undefined);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const groupNamesRef = useRef(groupNames);
  groupNamesRef.current = groupNames;

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // A finger that moves right away scrolls. One that waits picks up the item.
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // The pointer decides, not the middle of the item: groups differ a lot in size. Within a group, the
  // closest item to the pointer counts, so that a gap, the header, or space below a column works too.
  const collisionDetection = useCallback<CollisionDetection>(
    (args) => {
      if (args.pointerCoordinates) lastPointerY.current = args.pointerCoordinates.y;
      return detectGroupCollision(args, groups, collapsed);
    },
    [groups, collapsed],
  );

  const accessibility = useMemo(
    () => ({
      announcements: createGroupDragAnnouncements({
        getGroups: () => groupsRef.current,
        getGroupNames: () => groupNamesRef.current,
        getLastPointerY: () => lastPointerY.current,
        getDraggedTitle: () => draggedTitleRef.current,
      }),
      screenReaderInstructions: GROUP_DRAG_INSTRUCTIONS,
    }),
    [],
  );

  function onDragStart({ active }: DragStartEvent): void {
    const id = String(active.id);
    lastPointerY.current = null;
    draggedTitleRef.current = findItemInGroups(groupsRef.current, id)?.title;
    setDraggedId(id);
  }

  function onDragEnd({ active, over }: DragEndEvent): void {
    setDraggedId(null);
    if (!over || over.id === active.id) return;
    const id = String(active.id);
    const target = resolveDropTarget(id, over, groups, lastPointerY.current);
    if (target && target.index !== target.from) {
      options.onDrop(id, target.groupKey, target.index);
    }
  }

  return {
    draggedId,
    /** For the `DndContext` around the groups. */
    dndProps: {
      sensors,
      collisionDetection,
      accessibility,
      onDragStart,
      onDragEnd,
      onDragCancel: () => setDraggedId(null),
    },
  };
}
