import type { BootstrapPayload, Item, Status, SubtaskCount } from "@b4work/contracts";
import { generateOrderKeyBetween, generateOrderKeysBetween } from "@b4work/contracts/order";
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
import { GripVertical, ListChecks, Pencil, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { useTodayDateKey } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { capturedFields } from "../lib/quickCapture.ts";
import { parseQuickCapture } from "../lib/quickParse.ts";
import { useItemActions } from "../lib/useItemActions.ts";
import { invalidateWorkspaceItemQueries, useUpdateItem } from "../lib/useItemMutations.ts";
import { SECONDARY_BUTTON } from "./buttonStyles.ts";
import { CaptureDetails } from "./CaptureDetails.tsx";
import { CompleteButton } from "./CompleteButton.tsx";
import { DueBadge } from "./DueBadge.tsx";
import { FIELD } from "./fieldStyles.ts";
import { Badge, WaitingBadge } from "./ItemBadges.tsx";
import { LengthNotice } from "./LengthNotice.tsx";
import { PriorityBadge } from "./PriorityBadge.tsx";

const MAX_TITLE_LENGTH = 240;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

interface SubtaskMove {
  id: string;
  siblingPosition: string;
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

/** The subtasks of an item, to tick off, open, rename, reorder, add or delete. Loads them once it shows. */
export function SubtaskChecklist(props: {
  parentItem: Item;
  /** Optional statuses of the parent's Space (falls back to bootstrap cache). */
  statuses?: readonly Status[];
  /** It shows below the item's row in a list. */
  belowRow?: boolean;
  /** Someone has just asked for it, to add the first one. */
  autoFocus?: boolean;
  onOpenItem: (id: string) => void;
}) {
  const { parentItem } = props;
  const todayKey = useTodayDateKey();
  const queryClient = useQueryClient();
  const actions = useItemActions();
  const update = useUpdateItem();
  const [newTitle, setNewTitle] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const pendingDeleteRef = useRef<{ id: string; index: number } | null>(null);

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
          sectionRef.current.querySelector<HTMLElement>(
            `[data-subtask-id="${escapeAttrValue(next.id)}"] [data-subtask-title]`,
          ) ??
          sectionRef.current.querySelector<HTMLElement>(
            `[data-subtask-id="${escapeAttrValue(next.id)}"] button:not(:disabled)`,
          );
        if (target) {
          target.focus();
          return;
        }
      }
    }
    addInputRef.current?.focus();
  }, [subtasks]);

  const add = useMutation({
    scope: { id: `subtasks:${parentItem.id}` }, // One after the other, so that they keep their order
    mutationFn: (vars: { raw: string; fields: ReturnType<typeof capturedFields> }) =>
      api.createItem({
        ...vars.fields,
        type: "task",
        spaceId: parentItem.spaceId,
        parentId: parentItem.id,
      }),
    onError: (_error, vars) => setNewTitle((cur) => cur || vars.raw),
    onSettled: () => invalidateWorkspaceItemQueries(queryClient),
  });

  const reorder = useMutation({
    scope: { id: `subtasks:${parentItem.id}` },
    mutationFn: (vars: { moves: SubtaskMove[]; nextOrder: Item[]; batchId: string }) =>
      api.reorderItems(
        { spaceId: parentItem.spaceId, moves: vars.moves },
        { batchId: vars.batchId },
      ),
    onMutate: async ({ nextOrder }) => {
      const key = queryKeys.item(parentItem.id);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<Awaited<ReturnType<typeof api.getItem>>>(key);
      if (previous) {
        queryClient.setQueryData(key, { ...previous, subtasks: nextOrder });
      }
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) {
        queryClient.setQueryData(queryKeys.item(parentItem.id), ctx.previous);
      }
    },
    onSettled: () => invalidateWorkspaceItemQueries(queryClient),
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
    const nextOrder = [...others.slice(0, clamped), moved, ...others.slice(clamped)].map((s) => {
      const nextPos = moveById.get(s.id);
      return nextPos ? { ...s, siblingPosition: nextPos } : s;
    });
    reorder.mutate({ moves, nextOrder, batchId: createClientBatchId() });
  }

  function onDragEnd(event: DragEndEvent): void {
    if (!subtasks || !event.over || event.active.id === event.over.id) return;
    const targetIndex = subtasks.findIndex((s) => s.id === String(event.over?.id));
    if (targetIndex < 0) return;
    moveSubtaskToIndex(String(event.active.id), targetIndex);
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

  return (
    <section
      ref={sectionRef}
      aria-label={`Subtasks for ${parentItem.title}`}
      className={`text-xs ${
        props.belowRow
          ? "border-t border-border-subtle/60 bg-surface-base/45 px-4 py-2.5 pl-10"
          : ""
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
              {subtasks?.map((subtask, index) => (
                <SubtaskRow
                  key={subtask.id}
                  subtask={subtask}
                  index={index}
                  total={subtasks.length}
                  todayKey={todayKey}
                  isCanceled={canceledStatusIds.has(subtask.statusId ?? "")}
                  nestedCount={nestedSubtaskCounts?.[subtask.id]}
                  isEditing={editingId === subtask.id}
                  onStartEdit={() => setEditingId(subtask.id)}
                  onFinishEdit={(nextTitle) => {
                    setEditingId(null);
                    if (nextTitle && nextTitle !== subtask.title) {
                      update.mutate({ id: subtask.id, patch: { title: nextTitle } });
                    }
                    requestAnimationFrame(() => {
                      sectionRef.current
                        ?.querySelector<HTMLElement>(
                          `[data-subtask-id="${escapeAttrValue(subtask.id)}"] [data-subtask-title]`,
                        )
                        ?.focus();
                    });
                  }}
                  onToggleDone={() => {
                    const isDone = Boolean(subtask.completedAt);
                    update.mutate({
                      id: subtask.id,
                      patch: { completedAt: isDone ? null : new Date().toISOString() },
                    });
                  }}
                  onMoveBy={(delta) => moveSubtaskToIndex(subtask.id, index + delta)}
                  onOpen={() => props.onOpenItem(subtask.id)}
                  onDelete={() => {
                    pendingDeleteRef.current = { id: subtask.id, index };
                    actions.remove(subtask);
                  }}
                />
              ))}
            </SortableContext>
          </DndContext>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!typed || !parsed.title || isTooLong) return;
              setNewTitle("");
              add.mutate({ raw: typed, fields: capturedFields(parsed) });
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
                onChange={(event) => setNewTitle(event.target.value)}
                placeholder="Add a subtask… (try tomorrow, !high or due:fri)"
                className={`${FIELD} min-w-0 flex-1`}
              />
              <button
                type="submit"
                disabled={!typed || !parsed.title || isTooLong}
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
  todayKey: string;
  isCanceled: boolean;
  nestedCount?: SubtaskCount;
  isEditing: boolean;
  onStartEdit: () => void;
  onFinishEdit: (nextTitle: string | null) => void;
  onToggleDone: () => void;
  onMoveBy: (delta: -1 | 1) => void;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const { subtask, index, total, todayKey, isCanceled, nestedCount, isEditing } = props;
  const isDone = Boolean(subtask.completedAt);
  const isClosed = isDone || isCanceled;
  const [draftTitle, setDraftTitle] = useState(subtask.title);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: subtask.id, disabled: isEditing || total < 2 });

  useEffect(() => {
    if (isEditing) setDraftTitle(subtask.title);
  }, [isEditing, subtask.title]);

  const draftTrimmed = draftTitle.trim();
  const isDraftTooLong = draftTrimmed.length > MAX_TITLE_LENGTH;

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
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  props.onFinishEdit(null);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!draftTrimmed || isDraftTooLong) return;
                  props.onFinishEdit(draftTrimmed);
                }
              }}
              onBlur={() => {
                if (draftTrimmed && !isDraftTooLong) props.onFinishEdit(draftTrimmed);
                else props.onFinishEdit(null);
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
            {Boolean(nestedCount?.total) && (
              <Badge icon={ListChecks} title="Subtasks done">
                {nestedCount?.completed}/{nestedCount?.total}
              </Badge>
            )}
          </div>
        )}
      </div>
      {!isEditing && (
        <div className="flex shrink-0 items-center gap-0.5">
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
