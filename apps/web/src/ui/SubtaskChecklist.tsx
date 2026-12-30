import type { BootstrapPayload, Item, Status, SubtaskCount } from "@b4work/contracts";
import { generateOrderKeyBetween, generateOrderKeysBetween } from "@b4work/contracts/order";
import {
  computeIndentMoves,
  computeOutdentMoves,
  MAX_VISUAL_OUTLINE_DEPTH,
  type OutlineReorderMove,
} from "@b4work/contracts/outline";
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, GripVertical, ListChecks, Pencil, Plus, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { useTodayDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { capturedFields } from "../lib/quickCapture.ts";
import { parseQuickCapture } from "../lib/quickParse.ts";
import { useItemActions } from "../lib/useItemActions.ts";
import { invalidateWorkspaceItemQueries, useUpdateItem } from "../lib/useItemMutations.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { CaptureDetails } from "./CaptureDetails.tsx";
import { CompleteButton } from "./CompleteButton.tsx";
import { DueBadge } from "./DueBadge.tsx";
import { FIELD } from "./fieldStyles.ts";
import { WaitingBadge } from "./ItemBadges.tsx";
import { LengthNotice } from "./LengthNotice.tsx";
import { PriorityBadge } from "./PriorityBadge.tsx";

const MAX_TITLE_LENGTH = 240;

const UNSAFE_ATTR_SELECTOR_RE = /["\\\n\r\f]/;

function findSubtaskElement(
  root: HTMLElement | null,
  subtaskId: string,
  innerSelector: string,
): HTMLElement | null {
  if (!root) return null;
  if (!UNSAFE_ATTR_SELECTOR_RE.test(subtaskId)) {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(subtaskId)
        : subtaskId;
    try {
      return root.querySelector<HTMLElement>(`[data-subtask-id="${escaped}"] ${innerSelector}`);
    } catch {
      // Fall through to attribute scan if the DOM engine rejects the selector.
    }
  }
  for (const row of root.querySelectorAll<HTMLElement>("[data-subtask-id]")) {
    if (row.getAttribute("data-subtask-id") === subtaskId) {
      return row.querySelector<HTMLElement>(innerSelector);
    }
  }
  return null;
}

interface SubtaskMove {
  id: string;
  siblingPosition: string;
}

interface SubtaskOrderEntry {
  id: string;
  siblingPosition: Item["siblingPosition"];
}

function applySubtaskOrder(
  subtasks: readonly Item[],
  ordered: readonly SubtaskOrderEntry[],
): Item[] {
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const next: Item[] = [];
  for (const entry of ordered) {
    const current = byId.get(entry.id);
    if (current) {
      next.push(
        current.siblingPosition === entry.siblingPosition
          ? current
          : { ...current, siblingPosition: entry.siblingPosition },
      );
      byId.delete(entry.id);
    }
  }
  for (const remaining of byId.values()) next.push(remaining);
  return next;
}

function keyOf(item: Item): string {
  return item.siblingPosition ?? item.position;
}

/** Computes fractional `siblingPosition` move(s) to place `moved` at `targetIndex` among `others`. */
function placeSubtaskBetween(
  moved: Item,
  others: readonly Item[],
  targetIndex: number,
): SubtaskMove[] {
  const before = targetIndex > 0 ? keyOf(others[targetIndex - 1] as Item) : null;
  const after = targetIndex < others.length ? keyOf(others[targetIndex] as Item) : null;
  if (before !== null && after !== null && before >= after) {
    let start = targetIndex - 1;
    while (start > 0 && keyOf(others[start - 1] as Item) >= before) start -= 1;
    let end = targetIndex;
    while (end < others.length - 1 && keyOf(others[end + 1] as Item) <= after) end += 1;
    const leftKey = start > 0 ? keyOf(others[start - 1] as Item) : null;
    const rightKey = end < others.length - 1 ? keyOf(others[end + 1] as Item) : null;
    const run = [...others.slice(start, targetIndex), moved, ...others.slice(targetIndex, end + 1)];
    const positions = generateOrderKeysBetween(leftKey, rightKey, run.length);
    return run.map(({ id }, idx) => ({ id, siblingPosition: positions[idx] as string }));
  }
  const siblingPosition = generateOrderKeyBetween(before, after);
  if (moved.siblingPosition === siblingPosition) return [];
  return [{ id: moved.id, siblingPosition }];
}

/** The subtasks of an item, to tick off, open, rename, reorder, nest, add or delete. Loads them once it shows. */
export function SubtaskChecklist(props: {
  parentItem: Item;
  /** Optional statuses of the parent's Space (falls back to bootstrap cache). */
  statuses?: readonly Status[];
  /** It shows below the item's row in a list. */
  belowRow?: boolean;
  /** Nesting level when expanded recursively inside another SubtaskChecklist (0 = direct children). */
  depth?: number;
  /** Called when a child requests to outdent up into this checklist's parent level. */
  onOutdent?: (subtask: Item) => void;
  /** Someone has just asked for it, to add the first one. */
  autoFocus?: boolean;
  onOpenItem: (id: string) => void;
}) {
  const { parentItem, depth = 0 } = props;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const actions = useItemActions();
  const update = useUpdateItem();
  const offerUndo = useOfferUndo();
  const [newTitle, setNewTitle] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [autoFocusChildId, setAutoFocusChildId] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const pendingDeleteRef = useRef<{ id: string; index: number } | null>(null);
  const submittingAddRef = useRef(false);
  const pendingAddsRef = useRef(0);
  const pendingScopeByParentRef = useRef(new Map<string, number>());
  const pendingReordersByParentRef = useRef(new Map<string, number>());
  const baselineSubtasksByParentRef = useRef(new Map<string, SubtaskOrderEntry[]>());

  const bootstrapCache = useQuery<BootstrapPayload>({
    queryKey: queryKeys.bootstrap(todayKey),
    queryFn: () => api.getBootstrap(todayKey),
    enabled: false,
  });

  const spaceEntry = useMemo(
    () => bootstrapCache.data?.spaces.find(({ space }) => space.id === parentItem.spaceId),
    [bootstrapCache.data?.spaces, parentItem.spaceId],
  );
  const statuses = props.statuses ?? spaceEntry?.statuses ?? [];
  const canceledStatusIds = useMemo(
    () => new Set(statuses.filter((st) => st.group === "canceled").map((st) => st.id)),
    [statuses],
  );
  const spaceLabels = useMemo(
    () =>
      (bootstrapCache.data?.labels ?? []).filter(
        (label) => label.spaceId === null || label.spaceId === parentItem.spaceId,
      ),
    [bootstrapCache.data?.labels, parentItem.spaceId],
  );
  const agentsEnabled = useMemo(() => {
    const mods = spaceEntry?.modules ?? bootstrapCache.data?.modules ?? [];
    const agents = mods.find((m) => m.manifest.id === "agents");
    return spaceEntry ? Boolean(agents?.effectiveEnabled) : agents?.globalMode === "enabled";
  }, [spaceEntry, bootstrapCache.data?.modules]);

  const typed = newTitle.trim();
  const parsed = useMemo(
    () =>
      parseQuickCapture(typed, todayKey, [], spaceLabels, {
        allowAgent: agentsEnabled,
        defaultSpaceId: parentItem.spaceId ?? undefined,
      }),
    [typed, todayKey, spaceLabels, agentsEnabled, parentItem.spaceId],
  );
  const titleLength = parsed.title.length;
  const isTooLong = titleLength > MAX_TITLE_LENGTH;

  // The item panel and live updates use the same key
  const { data, isLoading, isError } = useQuery({
    queryKey: queryKeys.item(parentItem.id),
    queryFn: () => api.getItem(parentItem.id),
  });
  const subtasks = data?.subtasks;
  const nestedSubtaskCounts = data?.subtaskCounts;

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const pending = pendingDeleteRef.current;
      if (!pending) return;
      const target = event.target as HTMLElement | null;
      const rowId = target?.closest<HTMLElement>("[data-subtask-id]")?.dataset.subtaskId;
      if (rowId !== pending.id) pendingDeleteRef.current = null;
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, []);

  useLayoutEffect(() => {
    const pending = pendingDeleteRef.current;
    if (!pending || !subtasks) return;
    if (subtasks.some((subtask) => subtask.id === pending.id)) return;
    pendingDeleteRef.current = null;
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      !active.isConnected;
    if (!focusLost) return;

    if (subtasks.length > 0) {
      const next = subtasks[Math.min(Math.max(0, pending.index), subtasks.length - 1)];
      if (next && sectionRef.current) {
        const target =
          findSubtaskElement(sectionRef.current, next.id, "[data-subtask-title]") ??
          findSubtaskElement(sectionRef.current, next.id, "button:not(:disabled)");
        if (target) {
          target.focus();
          return;
        }
      }
    }
    addInputRef.current?.focus();
  }, [subtasks]);

  type ItemDetail = Awaited<ReturnType<typeof api.getItem>>;

  const add = useMutation({
    scope: { id: `subtasks:${parentItem.id}` }, // One after the other, so that they keep their order
    mutationFn: (vars: {
      raw: string;
      fields: ReturnType<typeof capturedFields>;
      parentId: string;
      spaceId: string | null;
    }) =>
      api.createItem({
        ...vars.fields,
        type: "task",
        spaceId: vars.spaceId,
        parentId: vars.parentId,
      }),
    onMutate: (vars) => {
      pendingAddsRef.current += 1;
      pendingScopeByParentRef.current.set(
        vars.parentId,
        (pendingScopeByParentRef.current.get(vars.parentId) ?? 0) + 1,
      );
    },
    onError: (_error, vars) => setNewTitle((cur) => cur || vars.raw),
    onSettled: (_data, _error, vars) => {
      pendingAddsRef.current = Math.max(0, pendingAddsRef.current - 1);
      if (pendingAddsRef.current === 0) {
        submittingAddRef.current = false;
      }
      const nextScope = Math.max(0, (pendingScopeByParentRef.current.get(vars.parentId) ?? 1) - 1);
      if (nextScope === 0) {
        pendingScopeByParentRef.current.delete(vars.parentId);
        invalidateWorkspaceItemQueries(queryClient);
      } else {
        pendingScopeByParentRef.current.set(vars.parentId, nextScope);
      }
    },
  });

  const reorder = useMutation({
    scope: { id: `subtasks:${parentItem.id}` },
    mutationFn: (vars: {
      moves: SubtaskMove[];
      orderedEntries: SubtaskOrderEntry[];
      batchId: string;
      parentId: string;
      spaceId: string | null;
    }) => api.reorderItems({ spaceId: vars.spaceId, moves: vars.moves }, { batchId: vars.batchId }),
    onMutate: async ({ orderedEntries, parentId }) => {
      pendingScopeByParentRef.current.set(
        parentId,
        (pendingScopeByParentRef.current.get(parentId) ?? 0) + 1,
      );
      pendingReordersByParentRef.current.set(
        parentId,
        (pendingReordersByParentRef.current.get(parentId) ?? 0) + 1,
      );
      const key = queryKeys.item(parentId);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<ItemDetail>(key);
      if (previous && !baselineSubtasksByParentRef.current.has(parentId)) {
        baselineSubtasksByParentRef.current.set(
          parentId,
          previous.subtasks.map((s) => ({ id: s.id, siblingPosition: s.siblingPosition })),
        );
      }
      if (previous) {
        queryClient.setQueryData<ItemDetail>(key, (current) =>
          current
            ? { ...current, subtasks: applySubtaskOrder(current.subtasks, orderedEntries) }
            : current,
        );
      }
      return { key, parentId };
    },
    onSuccess: (_data, vars) => {
      baselineSubtasksByParentRef.current.set(vars.parentId, vars.orderedEntries);
    },
    onError: (_err, _vars, ctx) => {
      if (ctx && (pendingReordersByParentRef.current.get(ctx.parentId) ?? 0) <= 1) {
        const baseline = baselineSubtasksByParentRef.current.get(ctx.parentId);
        if (baseline) {
          queryClient.setQueryData<ItemDetail>(ctx.key, (current) =>
            current
              ? { ...current, subtasks: applySubtaskOrder(current.subtasks, baseline) }
              : current,
          );
        }
      }
    },
    onSettled: (_data, _error, vars) => {
      const nextReorders = Math.max(
        0,
        (pendingReordersByParentRef.current.get(vars.parentId) ?? 1) - 1,
      );
      if (nextReorders === 0) {
        pendingReordersByParentRef.current.delete(vars.parentId);
        baselineSubtasksByParentRef.current.delete(vars.parentId);
      } else {
        pendingReordersByParentRef.current.set(vars.parentId, nextReorders);
      }
      const nextScope = Math.max(0, (pendingScopeByParentRef.current.get(vars.parentId) ?? 1) - 1);
      if (nextScope === 0) {
        pendingScopeByParentRef.current.delete(vars.parentId);
        invalidateWorkspaceItemQueries(queryClient);
      } else {
        pendingScopeByParentRef.current.set(vars.parentId, nextScope);
      }
    },
  });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function moveSubtaskToIndex(subtaskId: string, toIndex: number): void {
    if (!subtasks || subtasks.length < 2) return;
    const fromIndex = subtasks.findIndex((s) => s.id === subtaskId);
    if (fromIndex < 0) return;
    const clamped = Math.max(0, Math.min(subtasks.length - 1, toIndex));
    if (clamped === fromIndex) return;
    const moved = subtasks[fromIndex] as Item;
    const others = subtasks.filter((s) => s.id !== subtaskId);
    const moves = placeSubtaskBetween(moved, others, clamped);
    if (moves.length === 0) return;
    const moveById = new Map(moves.map((m) => [m.id, m.siblingPosition]));
    const orderedEntries: SubtaskOrderEntry[] = [
      ...others.slice(0, clamped),
      moved,
      ...others.slice(clamped),
    ].map((s) => ({
      id: s.id,
      siblingPosition: moveById.get(s.id) ?? s.siblingPosition,
    }));
    reorder.mutate({
      moves,
      orderedEntries,
      batchId: createClientBatchId(),
      parentId: parentItem.id,
      spaceId: parentItem.spaceId,
    });
  }

  function onDragEnd(event: DragEndEvent): void {
    if (!subtasks || !event.over || event.active.id === event.over.id) return;
    const targetIndex = subtasks.findIndex((s) => s.id === String(event.over?.id));
    if (targetIndex < 0) return;
    moveSubtaskToIndex(String(event.active.id), targetIndex);
  }

  const reparent = useMutation({
    mutationFn: async (vars: {
      moves: OutlineReorderMove[];
      message: string;
      expandId?: string;
    }) => {
      const batchId = createClientBatchId();
      await api.reorderItems({ spaceId: parentItem.spaceId, moves: vars.moves }, { batchId });
      return { batchId, ...vars };
    },
    onSuccess: (res) => {
      if (res.expandId) {
        setExpandedIds((prev) => {
          const next = new Set(prev);
          next.add(res.expandId as string);
          return next;
        });
      }
      offerUndo(res.message, res.batchId, { topic: `subtasks:${parentItem.id}` });
    },
    onSettled: () => {
      invalidateWorkspaceItemQueries(queryClient);
    },
  });

  function indentSubtask(subtask: Item): void {
    if (!subtasks) return;
    const computed = computeIndentMoves(subtask, subtasks);
    if (!computed || computed.moves.length === 0) return;
    reparent.mutate({
      moves: computed.moves,
      message: `Indented "${subtask.title}" under "${computed.newParent.title}"`,
      expandId: computed.newParent.id,
    });
  }

  function outdentDirectSubtask(subtask: Item): void {
    if (props.onOutdent) {
      props.onOutdent(subtask);
      return;
    }
    const targetParentId = parentItem.parentId;
    reparent.mutate({
      moves: [{ id: subtask.id, parentId: targetParentId }],
      message:
        targetParentId === null
          ? `"${subtask.title}" is an item of its own now.`
          : `Outdented "${subtask.title}"`,
    });
  }

  function outdentNestedChild(child: Item, childParent: Item): void {
    if (!subtasks) return;
    const computed = computeOutdentMoves(child, childParent, subtasks);
    if (!computed || computed.moves.length === 0) return;
    reparent.mutate({
      moves: computed.moves,
      message: `Outdented "${child.title}"`,
    });
  }

  function toggleExpandedSubtask(subtaskId: string, focusAdd = false): void {
    setAutoFocusChildId(focusAdd ? subtaskId : null);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (focusAdd) {
        next.add(subtaskId);
      } else if (next.has(subtaskId)) {
        next.delete(subtaskId);
      } else {
        next.add(subtaskId);
      }
      return next;
    });
  }

  const subtaskIds = useMemo(() => (subtasks ?? []).map((s) => s.id), [subtasks]);

  const announcements = useMemo(
    () => ({
      onDragStart: ({ active }: { active: { id: string | number } }) => {
        const sub = subtasks?.find((s) => s.id === String(active.id));
        const idx = subtasks?.findIndex((s) => s.id === String(active.id)) ?? -1;
        return sub ? `Picked up "${sub.title}", ${idx + 1} of ${subtasks?.length ?? 0}.` : "";
      },
      onDragOver: ({
        active,
        over,
      }: {
        active: { id: string | number };
        over: { id: string | number } | null;
      }) => {
        if (!over || !subtasks) return "";
        const sub = subtasks.find((s) => s.id === String(active.id));
        const idx = subtasks.findIndex((s) => s.id === String(over.id));
        return sub && idx >= 0
          ? `"${sub.title}" moved to position ${idx + 1} of ${subtasks.length}.`
          : "";
      },
      onDragEnd: ({
        active,
        over,
      }: {
        active: { id: string | number };
        over: { id: string | number } | null;
      }) => {
        const sub = subtasks?.find((s) => s.id === String(active.id));
        if (!sub) return "";
        if (!over || !subtasks) return `"${sub.title}" stayed in place.`;
        const idx = subtasks.findIndex((s) => s.id === String(over.id));
        return idx >= 0
          ? `Dropped "${sub.title}" at position ${idx + 1} of ${subtasks.length}.`
          : `"${sub.title}" stayed in place.`;
      },
      onDragCancel: ({ active }: { active: { id: string | number } }) => {
        const sub = subtasks?.find((s) => s.id === String(active.id));
        return sub ? `Cancelled moving "${sub.title}".` : "";
      },
    }),
    [subtasks],
  );

  const nestedVisualIndent =
    depth > 0
      ? depth <= MAX_VISUAL_OUTLINE_DEPTH
        ? "mt-1 ml-3 border-l border-border-subtle/70 pl-3"
        : "mt-1 border-l-2 border-accent/40 pl-2"
      : "";

  return (
    <section
      ref={sectionRef}
      aria-label={`Subtasks for ${parentItem.title}`}
      className={`text-xs ${
        props.belowRow && depth === 0
          ? "border-t border-border-subtle/60 bg-surface-base/45 px-4 py-2.5 pl-10"
          : nestedVisualIndent
      }`}
    >
      {isLoading ? (
        <p className="py-1 text-ink-secondary">Loading subtasks...</p>
      ) : isError ? (
        <p className="py-1 text-danger">Could not load subtasks.</p>
      ) : (
        <>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            accessibility={{ announcements }}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={subtaskIds} strategy={verticalListSortingStrategy}>
              {subtasks?.map((subtask, index) => {
                const isExpanded = expandedIds.has(subtask.id);
                return (
                  <div key={subtask.id}>
                    <SubtaskRow
                      subtask={subtask}
                      index={index}
                      total={subtasks.length}
                      depth={depth}
                      todayKey={todayKey}
                      isCanceled={canceledStatusIds.has(subtask.statusId ?? "")}
                      nestedCount={nestedSubtaskCounts?.[subtask.id]}
                      isExpanded={isExpanded}
                      isEditing={editingId === subtask.id}
                      onToggleExpand={() => toggleExpandedSubtask(subtask.id, false)}
                      onStartAddChild={() => toggleExpandedSubtask(subtask.id, true)}
                      onStartEdit={() => setEditingId(subtask.id)}
                      onFinishEdit={(nextTitle, reason) => {
                        setEditingId(null);
                        if (nextTitle && nextTitle !== subtask.title) {
                          update.mutate({ id: subtask.id, patch: { title: nextTitle } });
                        }
                        if (reason === "key") {
                          requestAnimationFrame(() => {
                            findSubtaskElement(
                              sectionRef.current,
                              subtask.id,
                              "[data-subtask-title]",
                            )?.focus();
                          });
                        }
                      }}
                      onToggleDone={() => {
                        const isDone = Boolean(subtask.completedAt);
                        update.mutate({
                          id: subtask.id,
                          patch: { completedAt: isDone ? null : new Date().toISOString() },
                        });
                      }}
                      onMoveBy={(delta) => moveSubtaskToIndex(subtask.id, index + delta)}
                      onIndent={index > 0 ? () => indentSubtask(subtask) : undefined}
                      onOutdent={() => outdentDirectSubtask(subtask)}
                      onOpen={() => props.onOpenItem(subtask.id)}
                      onDelete={() => {
                        pendingDeleteRef.current = { id: subtask.id, index };
                        actions.remove(subtask);
                      }}
                    />
                    {isExpanded && (
                      <SubtaskChecklist
                        parentItem={subtask}
                        statuses={statuses}
                        depth={depth + 1}
                        autoFocus={autoFocusChildId === subtask.id}
                        onOutdent={(grandchild) => outdentNestedChild(grandchild, subtask)}
                        onOpenItem={props.onOpenItem}
                      />
                    )}
                  </div>
                );
              })}
            </SortableContext>
          </DndContext>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!typed || !parsed.title || isTooLong || submittingAddRef.current) return;
              submittingAddRef.current = true;
              setNewTitle("");
              add.mutate({
                raw: typed,
                fields: capturedFields(parsed),
                parentId: parentItem.id,
                spaceId: parentItem.spaceId,
              });
            }}
            className="space-y-1 pt-1.5"
          >
            <div className="flex items-center gap-1.5">
              <input
                ref={addInputRef}
                dir="auto"
                // biome-ignore lint/a11y/noAutofocus: only when someone asks for it
                autoFocus={props.autoFocus}
                aria-label={`Add subtask to ${parentItem.title}`}
                aria-invalid={isTooLong || undefined}
                value={newTitle}
                onChange={(event) => {
                  if (event.target.value !== newTitle) submittingAddRef.current = false;
                  setNewTitle(event.target.value);
                }}
                placeholder="Add a subtask… (try tomorrow, !high or due:fri)"
                className={`${FIELD} min-w-0 flex-1`}
              />
              <button
                type="submit"
                disabled={!typed || !parsed.title || isTooLong || add.isPending}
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
        </>
      )}
    </section>
  );
}

function SubtaskRow(props: {
  subtask: Item;
  index: number;
  total: number;
  depth: number;
  todayKey: string;
  isCanceled: boolean;
  nestedCount?: SubtaskCount;
  isExpanded: boolean;
  isEditing: boolean;
  onToggleExpand: () => void;
  onStartAddChild: () => void;
  onStartEdit: () => void;
  onFinishEdit: (nextTitle: string | null, reason: "key" | "blur") => void;
  onToggleDone: () => void;
  onMoveBy: (delta: -1 | 1) => void;
  onIndent?: () => void;
  onOutdent: () => void;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { subtask, index, total, depth, todayKey, isCanceled, nestedCount, isExpanded, isEditing } =
    props;
  const isDone = Boolean(subtask.completedAt);
  const isClosed = isDone || isCanceled;
  const [draftTitle, setDraftTitle] = useState(subtask.title);
  const finishedEditRef = useRef(false);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: subtask.id, disabled: isEditing || total < 2 });

  useLayoutEffect(() => {
    if (isEditing) finishedEditRef.current = false;
  }, [isEditing]);

  useEffect(() => {
    if (isEditing) setDraftTitle(subtask.title);
  }, [isEditing, subtask.title]);

  const draftTrimmed = draftTitle.trim();
  const isDraftTooLong = draftTrimmed.length > MAX_TITLE_LENGTH;

  function finishEdit(nextTitle: string | null, reason: "key" | "blur") {
    if (finishedEditRef.current) return;
    finishedEditRef.current = true;
    props.onFinishEdit(nextTitle, reason);
  }

  function onRowKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (isEditing) return;
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      if (event.key === "ArrowUp" && index > 0) {
        event.preventDefault();
        props.onMoveBy(-1);
        return;
      }
      if (event.key === "ArrowDown" && index < total - 1) {
        event.preventDefault();
        props.onMoveBy(1);
        return;
      }
      if (event.key === "ArrowRight" && props.onIndent) {
        event.preventDefault();
        props.onIndent();
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        props.onOutdent();
        return;
      }
    }
    if (event.key === "F2" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      props.onStartEdit();
    }
  }

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: DndCSS.Transform.toString(transform),
        transition,
      }}
      data-subtask-id={subtask.id}
      className={`group flex items-start gap-1.5 rounded py-1 ${isDragging ? "bg-surface-card opacity-60" : ""}`}
    >
      {total > 1 && (
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          onKeyDown={(event) => {
            onRowKeyDown(event);
            if (!event.defaultPrevented) listeners?.onKeyDown?.(event);
          }}
          aria-roledescription={undefined}
          aria-label={`Reorder "${subtask.title}"`}
          title="Drag to reorder, or press ⌥↑ / ⌥↓"
          className="-ml-1 mt-0.5 shrink-0 cursor-grab rounded p-0.5 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:opacity-100"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </button>
      )}
      <span className="flex h-4 items-center">
        <CompleteButton
          small
          title={subtask.title}
          done={isDone}
          canceled={isCanceled}
          onToggle={props.onToggleDone}
        />
      </span>
      <div className="min-w-0 flex-1">
        {isEditing ? (
          <div className="space-y-1">
            <input
              // biome-ignore lint/a11y/noAutofocus: opened by clicking Rename
              autoFocus
              dir="auto"
              aria-label={`Edit title for "${subtask.title}"`}
              aria-invalid={isDraftTooLong || undefined}
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  finishEdit(null, "key");
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!draftTrimmed || isDraftTooLong) return;
                  finishEdit(draftTrimmed, "key");
                }
              }}
              onBlur={() => {
                if (draftTrimmed && !isDraftTooLong) finishEdit(draftTrimmed, "blur");
                else finishEdit(null, "blur");
              }}
              className={`${FIELD} w-full py-0.5 text-xs`}
            />
            <LengthNotice length={draftTrimmed.length} max={MAX_TITLE_LENGTH} label="A title" />
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <button
              type="button"
              data-subtask-title=""
              data-item-trigger={subtask.id}
              onClick={props.onOpen}
              onKeyDown={onRowKeyDown}
              className={`b4-bidi max-w-full rounded text-left break-words focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent ${
                isClosed ? "text-ink-muted line-through" : "text-ink-primary"
              }`}
            >
              {subtask.title}
            </button>
            <PriorityBadge priority={subtask.priority} />
            {!isClosed && <WaitingBadge waitingOn={subtask.waitingOn} note={subtask.waitingNote} />}
            {!isClosed && <DueBadge dueAt={subtask.dueAt} todayKey={todayKey} />}
            {depth >= MAX_VISUAL_OUTLINE_DEPTH && (
              <span className="rounded bg-accent/15 px-1 py-0.5 text-2xs font-medium text-accent">
                L{depth + 2}
              </span>
            )}
            {Boolean(nestedCount?.total) && (
              <button
                type="button"
                title="Subtasks done"
                aria-expanded={isExpanded}
                aria-label={`${isExpanded ? "Collapse" : "Expand"} subtasks for "${subtask.title}" (${nestedCount?.completed} of ${nestedCount?.total} complete)`}
                onClick={props.onToggleExpand}
                className="inline-flex shrink-0 items-center gap-0.5 rounded bg-ink-secondary/10 px-1.5 py-0.5 text-2xs text-ink-secondary hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent aria-expanded:bg-accent/15 aria-expanded:text-ink-primary"
              >
                <ChevronRight
                  className={`h-2.5 w-2.5 transition-transform ${isExpanded ? "rotate-90" : ""}`}
                />
                <ListChecks className="h-3 w-3" />
                {nestedCount?.completed}/{nestedCount?.total}
              </button>
            )}
          </div>
        )}
      </div>
      {!isEditing && (
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label={`Add child to "${subtask.title}"`}
            title="Add child"
            onClick={props.onStartAddChild}
            className="-my-1 shrink-0 rounded p-1.25 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
          >
            <Plus className="h-3 w-3" />
          </button>
          <button
            type="button"
            aria-label={`Rename "${subtask.title}"`}
            title="Rename"
            onClick={props.onStartEdit}
            className="-my-1 shrink-0 rounded p-1.25 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            aria-label={`Delete "${subtask.title}"`}
            title="Delete"
            onClick={props.onDelete}
            className="-my-1 shrink-0 rounded p-1.25 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
