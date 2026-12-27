import type { Item, Label } from "@b4work/contracts";
import { useMemo } from "react";
import { itemActionKeys, useItemActions } from "../../lib/useItemActions.ts";
import { useItemSelection } from "../../lib/useItemSelection.ts";
import { useListKeyboardNav } from "../../lib/useListKeyboardNav.ts";
import { placesInLongList } from "../../lib/useNearScreen.ts";
import type { SpaceViewProps } from "../types.ts";

/**
 * What the lists in a Space share: going through the items with the keyboard, and picking several.
 * Takes the items in the order they show in.
 */
export function useSpaceList(view: SpaceViewProps, items: readonly Item[]) {
  const actions = useItemActions();
  const canSchedule = view.todayEnabled !== false;
  const canFocus = canSchedule && !view.hasActiveFocus;
  const selection = useItemSelection(items);
  const { focusedId } = useListKeyboardNav({
    items,
    onOpen: (item) => view.onOpenItem(item.id),
    onToggleSelect: (item, shiftKey) => selection.toggleItem(item.id, shiftKey),
    ...itemActionKeys(actions),
    ...(canSchedule ? {} : { onScheduleToday: undefined, onScheduleTomorrow: undefined }),
    ...(canFocus ? {} : { onStartFocus: undefined }),
  });
  const labelById = useMemo(
    () => new Map<string, Label>((view.labels ?? []).map((label) => [label.id, label])),
    [view.labels],
  );
  const places = useMemo(() => placesInLongList(items), [items]);
  return { actions, canSchedule, canFocus, selection, focusedId, labelById, places };
}

export type SpaceList = ReturnType<typeof useSpaceList>;
