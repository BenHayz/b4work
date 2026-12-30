import type { BootstrapSpaceProject, Item, Label, Status } from "@b4work/contracts";
import { useMemo, useRef } from "react";
import { type ItemActions, itemActionKeys, useItemActions } from "../../lib/useItemActions.ts";
import { useItemSelection } from "../../lib/useItemSelection.ts";
import { useListKeyboardNav } from "../../lib/useListKeyboardNav.ts";
import { placesInLongList } from "../../lib/useNearScreen.ts";
import type { SpaceViewProps } from "../types.ts";

/**
 * Stable, memoized list metadata shared across rows so focus or selection changes only re-render
 * the rows whose own state changed.
 */
export interface SpaceListShared {
  actions: ItemActions;
  toggleItem: (id: string, shiftKey?: boolean) => void;
  todayKey: string;
  canSchedule: boolean;
  canFocus: boolean;
  labelById: ReadonlyMap<string, Label>;
  statusById: ReadonlyMap<string, Status>;
  cycleNameById: ReadonlyMap<string, string>;
  projectById: ReadonlyMap<string, BootstrapSpaceProject>;
}

/**
 * What the lists in a Space share: going through the items with the keyboard, and picking several.
 * Takes the items in the order they show in.
 */
export function useSpaceList(view: SpaceViewProps, items: readonly Item[]) {
  const actions = useItemActions();
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const stableActions = useMemo<ItemActions>(
    () => ({
      get todayKey() {
        return actionsRef.current.todayKey;
      },
      change: (...args) => actionsRef.current.change(...args),
      toggleDone: (...args) => actionsRef.current.toggleDone(...args),
      acceptWork: (...args) => actionsRef.current.acceptWork(...args),
      schedule: (...args) => actionsRef.current.schedule(...args),
      scheduleToday: (...args) => actionsRef.current.scheduleToday(...args),
      scheduleTomorrow: (...args) => actionsRef.current.scheduleTomorrow(...args),
      unschedule: (...args) => actionsRef.current.unschedule(...args),
      moveToLater: (...args) => actionsRef.current.moveToLater(...args),
      moveToSpace: (...args) => actionsRef.current.moveToSpace(...args),
      makeStandalone: (...args) => actionsRef.current.makeStandalone(...args),
      setParent: (...args) => actionsRef.current.setParent(...args),
      setStatus: (...args) => actionsRef.current.setStatus(...args),
      archive: (...args) => actionsRef.current.archive(...args),
      restore: (...args) => actionsRef.current.restore(...args),
      skip: (...args) => actionsRef.current.skip(...args),
      remove: (...args) => actionsRef.current.remove(...args),
      setPriority: (...args) => actionsRef.current.setPriority(...args),
      startFocus: (...args) => actionsRef.current.startFocus(...args),
    }),
    [],
  );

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
  const statusById = useMemo(
    () => new Map<string, Status>(view.space.statuses.map((st) => [st.id, st])),
    [view.space.statuses],
  );
  const cycleNameById = useMemo(
    () => new Map<string, string>((view.cycles ?? []).map(({ cycle }) => [cycle.id, cycle.name])),
    [view.cycles],
  );
  const projectById = useMemo(
    () =>
      new Map<string, BootstrapSpaceProject>(
        (view.space.projects ?? []).map((project) => [project.id, project]),
      ),
    [view.space.projects],
  );
  const places = useMemo(() => placesInLongList(items), [items]);
  const shared = useMemo<SpaceListShared>(
    () => ({
      actions: stableActions,
      toggleItem: selection.toggleItem,
      todayKey: actions.todayKey,
      canSchedule,
      canFocus,
      labelById,
      statusById,
      cycleNameById,
      projectById,
    }),
    [
      stableActions,
      selection.toggleItem,
      actions.todayKey,
      canSchedule,
      canFocus,
      labelById,
      statusById,
      cycleNameById,
      projectById,
    ],
  );
  return {
    actions,
    canSchedule,
    canFocus,
    selection,
    focusedId,
    labelById,
    statusById,
    cycleNameById,
    projectById,
    places,
    shared,
  };
}

export type SpaceList = ReturnType<typeof useSpaceList>;
