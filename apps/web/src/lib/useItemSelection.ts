import type { Item } from "@b4work/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isItemPanelOpen } from "./itemPanel.ts";
import { isFindBarOpen, isModalOrDialogOpen, isTextEditableElement } from "./shortcutState.ts";
import { useToast } from "./toast.tsx";

/** What the server changes in one go. */
const MAX_SELECTED = 200;

/**
 * Several items of a list, picked to do something with all of them. Takes the items in the order they
 * show in, so that Shift picks everything in between. Call it before `useListKeyboardNav`: the first
 * Escape ends the selection, the second one takes the keyboard out of the list.
 */
export function useItemSelection(visibleItems: readonly Item[]) {
  const toast = useToast();
  const [chosenIds, setChosenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [isSelectMode, setIsSelectMode] = useState(false);
  const lastToggledId = useRef<string | null>(null);

  // Nothing is ever done with an item that is out of sight, such as one that a filter now hides
  const selectedItems = useMemo(
    () => visibleItems.filter((item) => chosenIds.has(item.id)),
    [visibleItems, chosenIds],
  );
  const selectedIds = useMemo(() => selectedItems.map((item) => item.id), [selectedItems]);
  const selectedCount = selectedIds.length;
  const selectableCount = Math.min(visibleItems.length, MAX_SELECTED);
  const isSelecting = isSelectMode || selectedCount > 0;
  const allVisibleSelected = selectableCount > 0 && selectedCount >= selectableCount;

  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const clearSelection = useCallback(() => {
    lastToggledId.current = null;
    selectedIdsRef.current = [];
    setChosenIds(new Set());
    setIsSelectMode(false);
  }, []);

  const select = useCallback(
    (ids: readonly string[]) => {
      if (ids.length > MAX_SELECTED) {
        toast.push({
          tone: "info",
          message: `Selected ${MAX_SELECTED} items. That is the most at one time.`,
        });
      }
      const next = ids.slice(0, MAX_SELECTED);
      selectedIdsRef.current = next;
      setChosenIds(new Set(next));
    },
    [toast],
  );

  /** With Shift, everything from the last item that was toggled up to this one. */
  const toggleItem = useCallback(
    (id: string, shiftKey = false) => {
      const ids = visibleItemsRef.current.map((item) => item.id);
      const to = ids.indexOf(id);
      if (to === -1) return;
      const from = shiftKey ? ids.indexOf(lastToggledId.current ?? "") : -1;
      const range = from === -1 ? [id] : ids.slice(Math.min(from, to), Math.max(from, to) + 1);
      lastToggledId.current = id;
      const currentSelectedIds = selectedIdsRef.current;
      select(
        currentSelectedIds.includes(id)
          ? currentSelectedIds.filter((other) => !range.includes(other))
          : [...new Set([...currentSelectedIds, ...range])],
      );
    },
    [select],
  );

  function toggleAllVisible(): void {
    if (allVisibleSelected) clearSelection();
    else select(visibleItems.map((item) => item.id));
  }

  // Prune hidden items so collapsing a section or changing filters never resurrects stale selections later
  useEffect(() => {
    setChosenIds((prev) => {
      if (prev.size === 0) return prev;
      const visibleSet = new Set(visibleItems.map((item) => item.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleSet.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleItems]);

  const isSelectingRef = useRef(isSelecting);
  isSelectingRef.current = isSelecting;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isSelectingRef.current) return;
      if (e.key !== "Escape" || e.defaultPrevented || isTextEditableElement(e.target)) return;
      if (isModalOrDialogOpen() || isFindBarOpen() || isItemPanelOpen()) return;
      e.preventDefault();
      clearSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clearSelection]);

  return {
    selectedItems,
    selectedIds,
    selectedCount,
    selectableCount,
    isSelected: (id: string) => chosenIds.has(id),
    /** Items are being selected, so every item shows its box. */
    isSelecting,
    toggleSelecting: () => (isSelecting ? clearSelection() : setIsSelectMode(true)),
    allVisibleSelected,
    someVisibleSelected: selectedCount > 0 && !allVisibleSelected,
    toggleItem,
    toggleAllVisible,
    clearSelection,
  };
}

export type ItemSelection = ReturnType<typeof useItemSelection>;
