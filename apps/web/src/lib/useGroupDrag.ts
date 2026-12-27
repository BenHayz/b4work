import {
  type Collision,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type DroppableContainer,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCorners,
  pointerWithin,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useCallback, useRef, useState } from "react";

const GROUP_PREFIX = "group:";

/** What dnd-kit calls a whole group. */
export const groupDropId = (key: string) => `${GROUP_PREFIX}${key}`;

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
  groups: ReadonlyMap<string, readonly { id: string }[]>;
  /** Groups that don't show their items: whatever is dropped there goes to the end. */
  collapsed?: readonly string[];
  /** `index` is the new place among the other items of the group. */
  onDrop: (itemId: string, group: string, index: number) => void;
}) {
  const { groups, collapsed } = options;
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const lastPointerY = useRef<number | null>(null);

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

  function onDragStart({ active }: DragStartEvent): void {
    lastPointerY.current = null;
    setDraggedId(String(active.id));
  }

  function onDragEnd({ active, over }: DragEndEvent): void {
    setDraggedId(null);
    if (!over || over.id === active.id) return;
    const id = String(active.id);
    const overId = String(over.id);
    for (const [key, items] of groups) {
      const ids = items.map((item) => item.id);
      if (overId !== groupDropId(key) && !ids.includes(overId)) continue;
      const others = ids.filter((other) => other !== id);
      const from = ids.indexOf(id);
      let to = others.length;
      if (ids.includes(overId)) {
        const pointerY = lastPointerY.current;
        const isBelow =
          from === -1
            ? pointerY !== null && pointerY > over.rect.top + over.rect.height / 2
            : // Within a group, the items make room in the direction of the drag
              from < ids.indexOf(overId);
        to = others.indexOf(overId) + (isBelow ? 1 : 0);
      }
      if (to !== from) options.onDrop(id, key, to);
      return;
    }
  }

  return {
    draggedId,
    /** For the `DndContext` around the groups. */
    dndProps: {
      sensors,
      collisionDetection,
      onDragStart,
      onDragEnd,
      onDragCancel: () => setDraggedId(null),
    },
  };
}
