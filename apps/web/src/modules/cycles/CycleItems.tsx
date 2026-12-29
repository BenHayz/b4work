import type { Cycle } from "@b4work/contracts";
import { CircleMinus, Columns3, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemPages } from "../../lib/useItemPages.ts";
import { useListRowFocus } from "../../lib/useListRowFocus.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ItemPicker } from "../../ui/ItemPicker.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { LIST_CARD } from "../../ui/listStyles.ts";
import { SelectToggle } from "../../ui/SelectToggle.tsx";
import { AddItemForm } from "../board/AddItemForm.tsx";
import { BulkSelectionBar } from "../board/BulkSelectionBar.tsx";
import { SpaceItemRow } from "../board/SpaceItemRow.tsx";
import { useSpaceList } from "../board/useSpaceList.ts";
import type { SpaceViewProps } from "../types.ts";

/** What is in a cycle, with the open items first, and ways to put more in. */
export function CycleItems(props: { view: SpaceViewProps; cycle: Cycle }) {
  const { cycle } = props;
  const [isPicking, setIsPicking] = useState(false);
  const found = useItemPages({
    queryKey: queryKeys.cycleItems(cycle.id),
    params: { spaceId: cycle.spaceId, cycleId: cycle.id, openFirst: true },
    enabled: true,
  });
  const items = useMemo(
    // One that was just taken out is still in the list, until it is loaded again
    () => found.items.filter((item) => item.cycleId === cycle.id),
    [found.items, cycle.id],
  );
  const view = { ...props.view, ...found, items };
  const list = useSpaceList(view, items);
  const itemIds = useMemo(() => items.map((item) => item.id), [items]);
  const rowFocus = useListRowFocus({ itemIds, resetKey: cycle.id });
  const isOver = cycle.status === "completed" || cycle.status === "overdue";
  const hasBoard = view.space.modules.some((m) => m.manifest.id === "board" && m.effectiveEnabled);

  return (
    <div className="space-y-3">
      {cycle.description && (
        <p className="text-sm break-words whitespace-pre-line text-ink-secondary">
          {cycle.description}
        </p>
      )}
      {!isOver && (
        <AddItemForm
          entry={view.space}
          cycle={cycle}
          labels={view.labels ?? []}
          agentsEnabled={view.agentsEnabled ?? false}
        />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {hasBoard && view.onOpenCycleInView && (
          <button
            type="button"
            onClick={() => view.onOpenCycleInView?.(cycle.id, "kanban")}
            className={SECONDARY_BUTTON}
          >
            <Columns3 className="h-3.5 w-3.5" />
            Open as board
          </button>
        )}
        {!isOver && (
          <button
            type="button"
            aria-expanded={isPicking}
            onClick={() => setIsPicking(!isPicking)}
            className={SECONDARY_BUTTON}
          >
            Add existing items
          </button>
        )}
        {items.length > 0 && <SelectToggle selection={list.selection} />}
      </div>
      {isPicking && !isOver && (
        <ItemPicker
          label={`Items to add to ${cycle.name}`}
          searchLabel="Search items without a cycle"
          params={{ spaceId: cycle.spaceId, cycleId: null, topLevelOnly: true }}
          canAdd={(item) => item.cycleId !== cycle.id}
          emptyText="There are no other open items in this Space."
          noMatchText="No items without a cycle match this."
          actions={list.actions}
          labelById={list.labelById}
          onOpenItem={view.onOpenItem}
          onClose={() => setIsPicking(false)}
          addButtons={(item) => (
            <button
              type="button"
              data-row-action="add"
              aria-label={`Add "${item.title}" to ${cycle.name}`}
              onClick={() =>
                list.actions.change(
                  item,
                  { cycleId: cycle.id },
                  `Added "${item.title}" to ${cycle.name}`,
                  "cycle",
                )
              }
              className={SECONDARY_BUTTON}
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </button>
          )}
        />
      )}

      {items.length > 0 ? (
        <div
          ref={rowFocus.containerRef}
          onFocusCapture={rowFocus.onFocusCapture}
          className={LIST_CARD}
        >
          {items.map((item) => (
            <SpaceItemRow
              key={item.id}
              view={view}
              shared={list.shared}
              item={item}
              rowIndex={list.places.get(item.id)}
              isFocused={list.focusedId === item.id}
              isSelected={list.selection.isSelected(item.id)}
              isSelecting={list.selection.isSelecting}
              showsStatus
              showsCycle={false}
              extra={[
                {
                  label: "Remove from cycle",
                  icon: CircleMinus,
                  onSelect: () =>
                    list.actions.change(
                      item,
                      { cycleId: null },
                      `Removed "${item.title}" from ${cycle.name}`,
                    ),
                },
              ]}
            />
          ))}
        </div>
      ) : (
        !found.retry && (
          <p className="text-sm text-ink-secondary">
            {!found.isLoaded
              ? "Loading..."
              : isOver
                ? "Nothing is in this cycle."
                : "Nothing is in this cycle yet. Add something new, or items that you have already."}
          </p>
        )
      )}
      {found.retry ? (
        <LoadError
          message="Could not load the items of this cycle."
          onRetry={() => void found.retry?.()}
        />
      ) : (
        found.remaining > 0 && (
          <div className="flex justify-center">
            <button
              type="button"
              disabled={found.isLoadingMore}
              onClick={found.loadMore}
              className={QUIET_BUTTON}
            >
              Load more ({found.remaining} remaining)
            </button>
          </div>
        )
      )}
      <BulkSelectionBar view={view} selection={list.selection} />
    </div>
  );
}
