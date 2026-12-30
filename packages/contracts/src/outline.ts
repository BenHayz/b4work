import type { Item, SubtaskCount } from "./index.ts";
import { generateOrderKeyBetween, generateOrderKeysBetween } from "./order.ts";

/** Visual indentation caps after this many levels while data depth stays unlimited. */
export const MAX_VISUAL_OUTLINE_DEPTH = 8;

export interface OutlineNode {
  item: Item;
  depth: number;
  parentId: string | null;
  siblingIndex: number;
  siblingCount: number;
  ancestorIds: readonly string[];
  hasChildren: boolean;
  isExpanded: boolean;
}

export interface OutlineReorderMove {
  id: string;
  parentId?: string | null;
  position?: string;
  siblingPosition?: string;
}

export interface ProjectedOutlineDrop {
  targetParentId: string | null;
  projectedDepth: number;
  moves: OutlineReorderMove[];
}

export function outlineOrderKeyOf(item: Item, isTopLevel: boolean): string {
  return isTopLevel ? item.position : (item.siblingPosition ?? item.position);
}

/**
 * Flattens a forest of root items and lazy-loaded children into visible rows in tree order.
 * Supports arbitrary nesting depth and guards against accidental cycles.
 */
export function flattenOutline(
  roots: readonly Item[],
  childrenByParent: ReadonlyMap<string, readonly Item[]>,
  expandedIds: ReadonlySet<string>,
  subtaskCounts: Readonly<Record<string, SubtaskCount | undefined>> = {},
  rootParentId: string | null = null,
): OutlineNode[] {
  const result: OutlineNode[] = [];
  const visited = new Set<string>();

  function visit(
    siblings: readonly Item[],
    parentId: string | null,
    depth: number,
    ancestorIds: readonly string[],
  ): void {
    const valid = siblings.filter((item) => !visited.has(item.id));
    for (let i = 0; i < valid.length; i += 1) {
      const item = valid[i] as Item;
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      const loadedChildren = childrenByParent.get(item.id);
      const countTotal = subtaskCounts[item.id]?.total ?? 0;
      const hasChildren = loadedChildren !== undefined ? loadedChildren.length > 0 : countTotal > 0;
      const isExpanded = expandedIds.has(item.id);
      result.push({
        item,
        depth,
        parentId,
        siblingIndex: i,
        siblingCount: valid.length,
        ancestorIds,
        hasChildren,
        isExpanded,
      });
      if (isExpanded && loadedChildren && loadedChildren.length > 0) {
        visit(loadedChildren, item.id, depth + 1, [...ancestorIds, item.id]);
      }
    }
  }

  visit(roots, rootParentId, 0, []);
  return result;
}

/**
 * Computes fractional `position` (top-level) or `siblingPosition` (nested) move(s) to place
 * `moved` at `targetIndex` among `others` (which must not contain `moved`).
 * When `nextParentId` is provided and differs from `moved.parentId`, includes `parentId` on the
 * moved entry so reparenting + positioning executes in one atomic batch.
 */
export function placeOutlineItemBetween(
  moved: Item,
  others: readonly Item[],
  targetIndex: number,
  targetParentId: string | null,
): OutlineReorderMove[] {
  const isTopLevel = targetParentId === null;
  const clamped = Math.max(0, Math.min(others.length, targetIndex));
  const parentChanged = moved.parentId !== targetParentId;
  const keyOf = (item: Item) => outlineOrderKeyOf(item, isTopLevel);
  const before = clamped > 0 ? keyOf(others[clamped - 1] as Item) : null;
  const after = clamped < others.length ? keyOf(others[clamped] as Item) : null;

  const makeMove = (id: string, key: string, includeParent: boolean): OutlineReorderMove => ({
    id,
    ...(includeParent ? { parentId: targetParentId } : {}),
    ...(isTopLevel ? { position: key } : { siblingPosition: key }),
  });

  if (before !== null && after !== null && before >= after) {
    let start = clamped - 1;
    while (start > 0 && keyOf(others[start - 1] as Item) >= before) start -= 1;
    let end = clamped;
    while (end < others.length - 1 && keyOf(others[end + 1] as Item) <= after) end += 1;
    const leftKey = start > 0 ? keyOf(others[start - 1] as Item) : null;
    const rightKey = end < others.length - 1 ? keyOf(others[end + 1] as Item) : null;
    const run = [...others.slice(start, clamped), moved, ...others.slice(clamped, end + 1)];
    const keys = generateOrderKeysBetween(leftKey, rightKey, run.length);
    return run.map((item, idx) =>
      makeMove(item.id, keys[idx] as string, item.id === moved.id && parentChanged),
    );
  }

  const nextKey = generateOrderKeyBetween(before, after);
  const currentKey = isTopLevel ? moved.position : moved.siblingPosition;
  if (!parentChanged && currentKey === nextKey) return [];
  return [makeMove(moved.id, nextKey, parentChanged)];
}

/** Reorders a sibling up or down within its current parent. */
export function computeSiblingReorderMoves(
  moved: Item,
  siblings: readonly Item[],
  targetIndex: number,
): OutlineReorderMove[] {
  const fromIndex = siblings.findIndex((s) => s.id === moved.id);
  if (fromIndex < 0) return [];
  const clamped = Math.max(0, Math.min(siblings.length - 1, targetIndex));
  if (clamped === fromIndex) return [];
  const others = siblings.filter((s) => s.id !== moved.id);
  return placeOutlineItemBetween(moved, others, clamped, moved.parentId);
}

/**
 * Indents `item` under the sibling immediately preceding it.
 * If `newParentChildren` is already loaded, places `item` at the end with an explicit
 * `siblingPosition`; otherwise omits `siblingPosition` so core appends cleanly after all children.
 */
export function computeIndentMoves(
  item: Item,
  siblings: readonly Item[],
  newParentChildren?: readonly Item[],
): { newParent: Item; moves: OutlineReorderMove[] } | null {
  const index = siblings.findIndex((s) => s.id === item.id);
  if (index <= 0) return null;
  const newParent = siblings[index - 1] as Item;
  if (newParent.id === item.id) return null;
  if (newParentChildren !== undefined) {
    const others = newParentChildren.filter((c) => c.id !== item.id);
    const moves = placeOutlineItemBetween(item, others, others.length, newParent.id);
    return { newParent, moves };
  }
  return {
    newParent,
    moves: [{ id: item.id, parentId: newParent.id }],
  };
}

/**
 * Outdents `item` out of `parentItem`, placing it immediately after `parentItem` among
 * `parentSiblings` (which live under `parentItem.parentId`).
 */
export function computeOutdentMoves(
  item: Item,
  parentItem: Item,
  parentSiblings: readonly Item[],
): { targetParentId: string | null; moves: OutlineReorderMove[] } | null {
  if (item.parentId !== parentItem.id) return null;
  const targetParentId = parentItem.parentId;
  const others = parentSiblings.filter((s) => s.id !== item.id);
  const parentIndex = others.findIndex((s) => s.id === parentItem.id);
  if (parentIndex < 0) {
    return {
      targetParentId,
      moves: [{ id: item.id, parentId: targetParentId }],
    };
  }
  const moves = placeOutlineItemBetween(item, others, parentIndex + 1, targetParentId);
  return { targetParentId, moves };
}

/**
 * Projects a sortable-tree drag operation (`activeId` dragged onto `overId` with horizontal
 * pointer offset `deltaX`) into a valid target parent, visual depth, and atomic reorder moves.
 */
export function projectOutlineDrop(
  nodes: readonly OutlineNode[],
  activeId: string,
  overId: string,
  deltaX: number,
  indentWidthPx: number,
  childrenByParent: ReadonlyMap<string, readonly Item[]> = new Map(),
  rootParentId: string | null = null,
): ProjectedOutlineDrop | null {
  const activeIndex = nodes.findIndex((n) => n.item.id === activeId);
  const overIndex = nodes.findIndex((n) => n.item.id === overId);
  if (activeIndex < 0 || overIndex < 0) return null;

  const activeNode = nodes[activeIndex] as OutlineNode;
  const overNode = nodes[overIndex] as OutlineNode;
  // Never drop an item into its own descendant
  if (overNode.ancestorIds.includes(activeId)) return null;

  const remaining = nodes.filter(
    (n) => n.item.id !== activeId && !n.ancestorIds.includes(activeId),
  );
  const overInRemaining = remaining.findIndex((n) => n.item.id === overId);
  if (overInRemaining < 0) {
    // Dropped on itself (e.g. horizontal-only drag in place to indent/outdent)
    if (activeId !== overId) return null;
  }

  let insertIndex: number;
  if (activeId === overId) {
    // Count how many nodes before activeIndex survive in remaining (all of them do, since descendants follow active)
    insertIndex = activeIndex;
  } else if (overIndex > activeIndex) {
    insertIndex = overInRemaining + 1;
  } else {
    insertIndex = overInRemaining;
  }

  const prev = insertIndex > 0 ? (remaining[insertIndex - 1] as OutlineNode) : undefined;
  const next = insertIndex < remaining.length ? (remaining[insertIndex] as OutlineNode) : undefined;

  const maxDepth = prev ? prev.depth + 1 : 0;
  const minDepth = next ? next.depth : 0;
  const safeIndent = Math.max(1, indentWidthPx);
  const dragDepth = activeNode.depth + Math.round(deltaX / safeIndent);
  const projectedDepth = Math.max(minDepth, Math.min(maxDepth, dragDepth));

  let targetParentId: string | null = rootParentId;
  let siblingBeforeId: string | null = null;

  if (projectedDepth === 0) {
    targetParentId = rootParentId;
    for (let i = insertIndex - 1; i >= 0; i -= 1) {
      const candidate = remaining[i] as OutlineNode;
      if (candidate.depth === 0) {
        siblingBeforeId = candidate.item.id;
        break;
      }
    }
  } else if (prev && projectedDepth === prev.depth + 1) {
    targetParentId = prev.item.id;
    siblingBeforeId = null;
  } else {
    for (let i = insertIndex - 1; i >= 0; i -= 1) {
      const candidate = remaining[i] as OutlineNode;
      if (candidate.depth === projectedDepth && siblingBeforeId === null) {
        siblingBeforeId = candidate.item.id;
      }
      if (candidate.depth === projectedDepth - 1) {
        targetParentId = candidate.item.id;
        break;
      }
    }
  }

  // Dropping under a collapsed parent whose children haven't been loaded yet: let core append cleanly
  if (
    targetParentId !== null &&
    prev?.item.id === targetParentId &&
    !prev.isExpanded &&
    !childrenByParent.has(targetParentId)
  ) {
    if (activeNode.parentId === targetParentId) return null;
    return {
      targetParentId,
      projectedDepth,
      moves: [{ id: activeId, parentId: targetParentId }],
    };
  }

  // Gather the target parent's siblings (excluding activeId)
  let targetSiblings: Item[];
  if (targetParentId === rootParentId) {
    targetSiblings = remaining.filter((n) => n.parentId === rootParentId).map((n) => n.item);
  } else if (targetParentId !== null && childrenByParent.has(targetParentId)) {
    targetSiblings = (childrenByParent.get(targetParentId) ?? []).filter(
      (item) => item.id !== activeId,
    );
  } else {
    targetSiblings = remaining.filter((n) => n.parentId === targetParentId).map((n) => n.item);
  }

  let targetIndex: number;
  if (targetParentId !== null && prev?.item.id === targetParentId && !prev.isExpanded) {
    // Collapsed parent with cached children: append at end
    targetIndex = targetSiblings.length;
  } else if (siblingBeforeId === null) {
    targetIndex = 0;
  } else {
    const beforeIdx = targetSiblings.findIndex((s) => s.id === siblingBeforeId);
    targetIndex = beforeIdx >= 0 ? beforeIdx + 1 : targetSiblings.length;
  }

  // Check for true no-op (same parent AND same index)
  if (activeNode.parentId === targetParentId) {
    const currentSiblings =
      targetParentId === rootParentId
        ? nodes.filter((n) => n.parentId === rootParentId).map((n) => n.item)
        : ((targetParentId !== null ? childrenByParent.get(targetParentId) : undefined) ??
          nodes.filter((n) => n.parentId === targetParentId).map((n) => n.item));
    const currentIndex = currentSiblings.findIndex((s) => s.id === activeId);
    if (currentIndex === targetIndex) {
      return { targetParentId, projectedDepth, moves: [] };
    }
  }

  const moves = placeOutlineItemBetween(
    activeNode.item,
    targetSiblings,
    targetIndex,
    targetParentId,
  );
  return { targetParentId, projectedDepth, moves };
}
