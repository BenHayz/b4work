import type {
  ItemPriority,
  Label,
  SpaceSavedView,
  SpaceWithMeta,
  TableSortKey,
  WaitingOnFilter,
} from "@b4work/contracts";
import { useEffect, useMemo, useState } from "react";
import { createClientBatchId } from "../../lib/batchId.ts";
import { BLOCKED_STATES, DUE_WINDOWS } from "../../lib/filterChoices.ts";
import { PRIORITIES } from "../../lib/priority.ts";
import { useSaveSpace } from "../../lib/useSaveSpace.ts";
import { readStored, writeStored } from "../../lib/useStoredState.ts";
import { waitingOnChoices } from "../../lib/waitingOn.ts";
import {
  DEFAULT_SORT,
  NO_FILTERS,
  type SpaceFilters,
  type SpaceSort,
  sameFilters,
  withoutDeleted,
} from "./spaceFilters.ts";

interface ShownState {
  filters: SpaceFilters;
  sort: SpaceSort;
  /** The saved view this started from. */
  viewId: string | null;
}

const EVERYTHING: ShownState = { filters: NO_FILTERS, sort: DEFAULT_SORT, viewId: null };

const storageKey = (spaceId: string) => `b4work-space-filters:${spaceId}`;

const VALID_PRIORITIES = new Set<string>(PRIORITIES.map((p) => p.value));
const VALID_WAITING_ON = new Set<string>(waitingOnChoices(true).map((w) => w.value));
const readChoice = <Value extends string>(
  choices: ReadonlyArray<{ value: Value }>,
  stored: unknown,
): Value | undefined => choices.find(({ value }) => value === stored)?.value;
const VALID_SORT_KEYS = new Set<TableSortKey>([
  "title",
  "status",
  "priority",
  "waitingOn",
  "scheduledFor",
  "dueAt",
]);

function readStringArray(value: unknown, allowed?: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.length > 0 && (!allowed || allowed.has(entry)),
  );
}

/** A Space opens the way it was left, except for an unsaved search. */
function readShown(spaceId: string): ShownState {
  const stored = readStored(storageKey(spaceId));
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return EVERYTHING;
  const obj = stored as Record<string, unknown>;
  const rawFilters =
    obj.filters && typeof obj.filters === "object" && !Array.isArray(obj.filters)
      ? (obj.filters as Record<string, unknown>)
      : {};
  const rawSort =
    obj.sort && typeof obj.sort === "object" && !Array.isArray(obj.sort)
      ? (obj.sort as Record<string, unknown>)
      : {};
  const viewId = typeof obj.viewId === "string" && obj.viewId.length > 0 ? obj.viewId : null;
  const sortKey =
    typeof rawSort.key === "string" && VALID_SORT_KEYS.has(rawSort.key as TableSortKey)
      ? (rawSort.key as TableSortKey)
      : DEFAULT_SORT.key;
  return {
    filters: {
      filterText: viewId && typeof rawFilters.filterText === "string" ? rawFilters.filterText : "",
      statusIds: readStringArray(rawFilters.statusIds),
      priorities: readStringArray(rawFilters.priorities, VALID_PRIORITIES) as ItemPriority[],
      waitingOn: readStringArray(rawFilters.waitingOn, VALID_WAITING_ON) as WaitingOnFilter[],
      labelIds: readStringArray(rawFilters.labelIds),
      dueWindow: readChoice(DUE_WINDOWS, rawFilters.dueWindow) ?? "any",
      // Older versions could only hide them
      blockedState:
        readChoice(BLOCKED_STATES, rawFilters.blockedState) ??
        (rawFilters.hideBlocked === true ? "unblocked" : "all"),
      showCompleted:
        typeof rawFilters.showCompleted === "boolean"
          ? rawFilters.showCompleted
          : NO_FILTERS.showCompleted,
    },
    sort: {
      key: sortKey,
      ascending:
        typeof rawSort.ascending === "boolean" ? rawSort.ascending : DEFAULT_SORT.ascending,
    },
    viewId,
  };
}

function toShown({ id, name, sortKey, sortAsc, ...filters }: SpaceSavedView): ShownState {
  return { filters, sort: { key: sortKey, ascending: sortAsc }, viewId: id };
}

/** Which items of a Space show, in which order, and the views that were saved of that. */
export function useSpaceFilters({ space, statuses }: SpaceWithMeta, labels: readonly Label[]) {
  const { save, isPending: isSaving } = useSaveSpace(space);
  const [shown, setShown] = useState<ShownState>(() => readShown(space.id));

  useEffect(() => {
    writeStored(storageKey(space.id), shown === EVERYTHING ? null : shown);
  }, [space.id, shown]);

  const { sort } = shown;
  const filters = useMemo(
    () => withoutDeleted(shown.filters, statuses, labels),
    [shown.filters, statuses, labels],
  );
  // The server has checked these
  const savedViews = (space.settings.savedViews ?? []) as SpaceSavedView[];
  const activeView = savedViews.find((view) => view.id === shown.viewId) ?? null;
  const starting = activeView ? toShown(activeView) : EVERYTHING;
  const isChanged =
    !sameFilters(filters, withoutDeleted(starting.filters, statuses, labels)) ||
    sort.key !== starting.sort.key ||
    sort.ascending !== starting.sort.ascending;

  function saveViews(views: SpaceSavedView[], message: string, show: ShownState): Promise<boolean> {
    return save({ settings: { savedViews: views } }, message).then(
      () => {
        setShown(show);
        return true;
      },
      // Every failed change already shows a message
      () => false,
    );
  }

  const asView = (id: string, name: string): SpaceSavedView => ({
    id,
    name,
    ...filters,
    filterText: filters.filterText.trim(),
    sortKey: sort.key,
    sortAsc: sort.ascending,
  });

  return {
    filters,
    setFilters: (change: Partial<SpaceFilters>) =>
      setShown((prev) => ({ ...prev, filters: { ...prev.filters, ...change } })),
    isFiltering: !sameFilters(filters, NO_FILTERS),
    sort,
    setSort: (next: SpaceSort) => setShown((prev) => ({ ...prev, sort: next })),
    showEverything: () => setShown(EVERYTHING),
    showOnly: (only: Partial<SpaceFilters>) =>
      setShown({ ...EVERYTHING, filters: { ...NO_FILTERS, ...only } }),

    savedViews,
    activeView,
    /** There is something to save: a view that isn't saved yet, or changes to the active one. */
    isChanged,
    showView: (view: SpaceSavedView) => setShown(toShown(view)),
    isSaving,
    addView: (name: string): Promise<boolean> => {
      const view = asView(createClientBatchId(), name.trim().slice(0, 60));
      return saveViews([...savedViews, view], `Saved view "${view.name}"`, toShown(view));
    },
    updateActiveView: () => {
      if (!activeView) return;
      const view = asView(activeView.id, activeView.name);
      saveViews(
        savedViews.map((other) => (other.id === view.id ? view : other)),
        `Updated view "${view.name}"`,
        toShown(view),
      );
    },
    deleteView: (view: SpaceSavedView) =>
      saveViews(
        savedViews.filter((other) => other.id !== view.id),
        `Deleted view "${view.name}"`,
        view.id === shown.viewId ? EVERYTHING : shown,
      ),
  };
}

export type SpaceFiltersController = ReturnType<typeof useSpaceFilters>;
