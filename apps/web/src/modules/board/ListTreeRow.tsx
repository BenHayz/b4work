import type { Item, Label, Status, SubtaskCount } from "@b4work/contracts";
import { MAX_VISUAL_OUTLINE_DEPTH, type OutlineNode } from "@b4work/contracts/outline";
import { itemStatusChoices, selectedItemStatusId } from "@b4work/contracts/statuses";
import { useSortable } from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  CornerDownRight,
  CornerUpLeft,
  Focus,
  GripVertical,
  ListChecks,
  Plus,
} from "lucide-react";
import { type KeyboardEvent, memo, useCallback, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { formatDoneDate, formatDoneTooltip, useTodayDateKey } from "../../lib/date.ts";
import { capturedFields } from "../../lib/quickCapture.ts";
import { parseQuickCapture } from "../../lib/quickParse.ts";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { useNearScreen } from "../../lib/useNearScreen.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { CaptureDetails } from "../../ui/CaptureDetails.tsx";
import { CompleteButton } from "../../ui/CompleteButton.tsx";
import { FIELD, QUIET_FIELD } from "../../ui/fieldStyles.ts";
import { ItemBadges } from "../../ui/ItemBadges.tsx";
import { ItemMenu } from "../../ui/ItemMenu.tsx";
import { ROW_CONTROL } from "../../ui/ItemRow.tsx";
import { LengthNotice } from "../../ui/LengthNotice.tsx";
import type { MenuEntry } from "../../ui/Menu.tsx";
import { SelectBox } from "../../ui/SelectBox.tsx";
import type { SpaceViewProps } from "../types.ts";
import { useAddItem } from "./useAddItem.ts";
import type { SpaceListShared } from "./useSpaceList.ts";

const MAX_TITLE_LENGTH = 240;
const SHOWN_FIELDS = 2;
const GUIDE_LEVELS = Array.from({ length: MAX_VISUAL_OUTLINE_DEPTH }, (_, i) => i);

/**
 * Unified List tree row used across both ungrouped (None) and grouped (Status, Priority,
 * Waiting on, Schedule, Cycle) List views. Renders inline indented children to unlimited depth,
 * preserves long-list `useNearScreen` virtualization, and supports keyboard/drag indent & reorder.
 */
export const ListTreeRow = memo(function ListTreeRow(props: {
  node: OutlineNode;
  view: SpaceViewProps;
  shared: SpaceListShared;
  statuses: readonly Status[];
  fullSubtaskStatuses: boolean;
  lockedSingleListId: string | null;
  rowIndex?: number;
  subtaskCount?: SubtaskCount;
  blockerCount?: number;
  blockingCount?: number;
  isFocused: boolean;
  isSelected: boolean;
  isSelecting: boolean;
  isInFocusedBranch: boolean;
  draggable: boolean;
  showsStatus: boolean;
  showsCycle: boolean;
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
    lockedSingleListId,
    rowIndex,
    subtaskCount,
    blockerCount,
    blockingCount,
    isFocused,
    isSelected,
    isSelecting,
    isInFocusedBranch,
    draggable,
    showsStatus,
    showsCycle,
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
  const cycleName = showsCycle && item.cycleId ? shared.cycleNameById.get(item.cycleId) : undefined;
  const listBadge =
    shared.listById.size > 1 && item.listId && item.listId !== lockedSingleListId
      ? shared.listById.get(item.listId)
      : undefined;

  const near = useNearScreen(rowIndex);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition } =
    useSortable({ id: item.id, disabled: !draggable || !near.isNear });

  const rowRef = useCallback(
    (element: HTMLDivElement | null) => {
      setNodeRef(element);
      const cleanupNear = near.ref(element);
      return () => {
        setNodeRef(null);
        cleanupNear?.();
      };
    },
    [setNodeRef, near.ref],
  );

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
      if (event.key === "Enter" && isSelecting) {
        event.preventDefault();
        view.onOpenItem(item.id);
        return;
      }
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

  // Nested children can hold a different status from their parent even when grouped by Status
  const renderStatusSelect = showsStatus || depth > 0;

  return (
    <div
      ref={rowRef}
      style={{
        ...near.style,
        ...(draggable ? { transform: DndCSS.Transform.toString(transform), transition } : {}),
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
      {near.isNear &&
        visualDepth > 0 &&
        GUIDE_LEVELS.slice(0, visualDepth).map((lvl) => (
          <span
            key={`guide-${lvl}`}
            aria-hidden="true"
            style={{ insetInlineStart: `calc(0.5rem + ${lvl} * 1.25rem + 0.5625rem)` }}
            className="pointer-events-none absolute inset-y-0 w-px bg-border-subtle/75"
          />
        ))}

      {/* Projected drop-depth indicator during drag */}
      {near.isNear && dropTargetDepth !== null && (
        <span
          aria-hidden="true"
          style={{
            insetInlineStart: `calc(0.5rem + ${Math.min(dropTargetDepth, MAX_VISUAL_OUTLINE_DEPTH)} * 1.25rem)`,
          }}
          className="pointer-events-none absolute inset-x-2 bottom-0 z-20 h-0.5 rounded-full bg-accent"
        />
      )}

      {/* Leading controls: optional drag handle, expand chevron, select checkbox, complete button */}
      {near.isNear && (
        <div className={`${ROW_CONTROL} flex h-7.5 items-center gap-1`}>
          {draggable && (
            <button
              ref={setActivatorNodeRef}
              type="button"
              {...attributes}
              {...listeners}
              onKeyDown={onRowKeyDown}
              aria-label={`Reorder or indent "${item.title}"`}
              title="Drag to reorder or indent/outdent; ⌥↑↓ reorder, ⌥→ indent, ⌥← outdent"
              className="cursor-grab rounded p-0.5 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing pointer-coarse:hidden"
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
      )}

      {/* Title + badges — title button stays at a fixed tree slot across near/far transitions */}
      <div className="flex min-w-0 flex-1 basis-56 flex-wrap items-start gap-x-2.5">
        {near.isNear && depth > MAX_VISUAL_OUTLINE_DEPTH && props.onFocusParentBranch && (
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
          onClick={(e) => {
            if (isSelecting) shared.toggleItem(item.id, e.shiftKey);
            else view.onOpenItem(item.id);
          }}
          onKeyDown={onRowKeyDown}
          className={`touch-manipulation max-w-full min-w-[min(100%,9rem)] flex-auto py-[0.3125rem] text-left text-sm focus-visible:outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-accent focus-visible:after:ring-inset ${
            isClosed ? "text-ink-muted line-through" : "text-ink-primary"
          }`}
        >
          <span className="b4-bidi line-clamp-3 break-words">{item.title}</span>
        </button>

        {near.isNear && (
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
              list={listBadge ? { name: listBadge.name, color: listBadge.color } : undefined}
              cycleName={cycleName}
              hideCycle={!showsCycle}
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
        )}
      </div>

      {/* Trailing controls: done date, status picker, inline add child */}
      {near.isNear && (
        <div
          className={`${ROW_CONTROL} ml-auto flex min-h-7.5 flex-wrap items-center justify-end gap-1.5`}
        >
          {isSelecting && (
            <button
              type="button"
              aria-label={`Open "${item.title}"`}
              onClick={() => view.onOpenItem(item.id)}
              className="rounded px-1.5 py-0.5 text-2xs font-medium text-ink-secondary hover:bg-surface-hover hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
            >
              Open
            </button>
          )}
          {doneLabel && (
            <span title={doneTooltip} className="shrink-0 text-2xs text-ink-muted">
              {doneLabel}
            </span>
          )}
          {renderStatusSelect && (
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
          )}
          <button
            type="button"
            aria-label={`Add child to "${item.title}"`}
            title="Add child"
            onClick={props.onStartAddChild}
            className="rounded p-1 text-ink-muted opacity-0 focus-visible:outline-hidden group-hover:opacity-100 hover:bg-surface-hover hover:text-ink-primary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:hidden"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Row overflow menu */}
      {near.isNear && (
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
      )}
    </div>
  );
});

/** Inline form for adding a nested child under an item (with full quick-capture parsing). */
export function ListChildInlineAdd(props: {
  view: SpaceViewProps;
  parentItem: Item | null;
  spaceLabels: readonly Label[];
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
      listId?: string | null;
    }) =>
      api.createItem({
        ...vars.fields,
        type: "task",
        spaceId: space.id,
        ...(vars.listId ? { listId: vars.listId } : {}),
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
            listId: parentItem.listId,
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
          // biome-ignore lint/a11y/noAutofocus: opened by clicking Add child
          autoFocus
          dir="auto"
          aria-label={parentItem ? `Add child to ${parentItem.title}` : "Add item"}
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
