import type {
  BootstrapSpaceList,
  CycleWithProgress,
  DueWindow,
  EstimateFilter,
  ItemPriority,
  Label,
  PlannedWindow,
  SpaceSavedView,
  SpaceWithMeta,
  StatusGroup,
  TableSortKey,
  WaitingOnFilter,
} from "@b4work/contracts";
import { readSpaceSavedViews } from "@b4work/contracts/itemFilters";
import { STATUS_KINDS } from "@b4work/contracts/statuses";
import { useEffect, useMemo, useRef, useState } from "react";
import { createClientBatchId } from "../../lib/batchId.ts";
import {
  ACTIVITY_WINDOWS,
  BLOCKED_STATES,
  DUE_WINDOWS,
  ESTIMATE_FILTERS,
  PLANNED_WINDOWS,
  UPDATED_WINDOWS,
} from "../../lib/filterChoices.ts";
import { PRIORITIES } from "../../lib/priority.ts";
import { useSaveSpace } from "../../lib/useSaveSpace.ts";
import { readStored, writeStored } from "../../lib/useStoredState.ts";
import { waitingOnChoices } from "../../lib/waitingOn.ts";
import {
  DEFAULT_SORT,
  findMissingFilterRefs,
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

const VALID_STATUS_GROUPS = new Set<string>(STATUS_KINDS.map((k) => k.group));
const VALID_PRIORITIES = new Set<string>(PRIORITIES.map((p) => p.value));
const VALID_WAITING_ON = new Set<string>(waitingOnChoices(true).map((w) => w.value));
const VALID_PLANNED = new Set<string>(PLANNED_WINDOWS.map((w) => w.value));
const VALID_DUE_WINDOWS = new Set<string>(DUE_WINDOWS.map((w) => w.value));
const VALID_ESTIMATES = new Set<string>(ESTIMATE_FILTERS.map((w) => w.value));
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

/** A Space opens the way it was left, except for an unsaved search. Upgrades older saved filters. */
function readShown(key: string): ShownState {
  const stored = readStored(key);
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

  // Upgrade older single-value `dueWindow` stored in localStorage into `dueWindows`
  const dueWindowsFromArray = readStringArray(
    rawFilters.dueWindows,
    VALID_DUE_WINDOWS,
  ) as DueWindow[];
  const legacyDue = readChoice(DUE_WINDOWS, rawFilters.dueWindow);
  const dueWindows =
    dueWindowsFromArray.length > 0 ? dueWindowsFromArray : legacyDue ? [legacyDue] : [];

  return {
    filters: {
      filterText: viewId && typeof rawFilters.filterText === "string" ? rawFilters.filterText : "",
      statusIds: readStringArray(rawFilters.statusIds),
      statusGroups: readStringArray(rawFilters.statusGroups, VALID_STATUS_GROUPS) as StatusGroup[],
      priorities: readStringArray(rawFilters.priorities, VALID_PRIORITIES) as ItemPriority[],
      waitingOn: readStringArray(rawFilters.waitingOn, VALID_WAITING_ON) as WaitingOnFilter[],
      labelIds: readStringArray(rawFilters.labelIds),
      noLabel: rawFilters.noLabel === true,
      listIds: readStringArray(rawFilters.listIds ?? rawFilters.projectIds),
      cycleIds: readStringArray(rawFilters.cycleIds),
      planned: readStringArray(rawFilters.planned, VALID_PLANNED) as PlannedWindow[],
      dueWindows,
      estimates: readStringArray(rawFilters.estimates, VALID_ESTIMATES) as EstimateFilter[],
      createdWindow: readChoice(ACTIVITY_WINDOWS, rawFilters.createdWindow) ?? "any",
      updatedWindow: readChoice(UPDATED_WINDOWS, rawFilters.updatedWindow) ?? "any",
      completedWindow: readChoice(ACTIVITY_WINDOWS, rawFilters.completedWindow) ?? "any",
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

export type SaveViewNameResult = { ok: true } | { ok: false; error?: string };

/** Which items of a Space show, in which order, and the views that were saved of that. */
export function useSpaceFilters(
  { space, statuses, lists: spaceLists }: SpaceWithMeta,
  labels: readonly Label[],
  options: {
    cycles?: readonly CycleWithProgress[];
    cyclesLoaded?: boolean;
    lists?: readonly BootstrapSpaceList[];
    storageKeyOverride?: string;
    initialFilterText?: string;
    onFilterTextChange?: (text: string) => unknown;
  } = {},
) {
  const cycles = options.cycles ?? [];
  const cyclesLoaded = options.cyclesLoaded ?? false;
  const lists = options.lists ?? spaceLists ?? [];
  const resolvedStorageKey = options.storageKeyOverride ?? storageKey(space.id);
  const { save, isPending: isSaving } = useSaveSpace(space);
  const [shown, setShown] = useState<ShownState>(() => {
    const base = readShown(resolvedStorageKey);
    if (options.initialFilterText !== undefined) {
      return {
        ...base,
        filters: { ...base.filters, filterText: options.initialFilterText },
      };
    }
    return base;
  });

  const onFilterTextChangeRef = useRef(options.onFilterTextChange);
  onFilterTextChangeRef.current = options.onFilterTextChange;
  const pendingSearchSyncRef = useRef(0);
  const lastEmittedSearchRef = useRef<string | undefined>(options.initialFilterText);
  const [prevUrlSearch, setPrevUrlSearch] = useState(options.initialFilterText);

  if (options.initialFilterText !== prevUrlSearch) {
    setPrevUrlSearch(options.initialFilterText);
    if (
      pendingSearchSyncRef.current === 0 &&
      options.initialFilterText !== lastEmittedSearchRef.current
    ) {
      lastEmittedSearchRef.current = options.initialFilterText;
      const nextText = options.initialFilterText ?? "";
      if (shown.filters.filterText !== nextText) {
        setShown((prev) => ({ ...prev, filters: { ...prev.filters, filterText: nextText } }));
      }
    }
  }

  function syncSearchToUrl(nextText: string): void {
    const onChange = onFilterTextChangeRef.current;
    if (!onChange) return;
    const normalized = nextText.length > 0 ? nextText : undefined;
    if (normalized === lastEmittedSearchRef.current) return;
    lastEmittedSearchRef.current = normalized;
    pendingSearchSyncRef.current += 1;
    void Promise.resolve(onChange(nextText)).finally(() => {
      pendingSearchSyncRef.current = Math.max(0, pendingSearchSyncRef.current - 1);
    });
  }

  useEffect(() => {
    writeStored(resolvedStorageKey, shown === EVERYTHING ? null : shown);
  }, [resolvedStorageKey, shown]);

  const { filters, sort } = shown;
  const missingRefs = useMemo(
    () => findMissingFilterRefs(filters, statuses, labels, cycles, cyclesLoaded, lists),
    [filters, statuses, labels, cycles, cyclesLoaded, lists],
  );
  // Upgrades any pre-#98 saved views on read too (Zod-free for strict web CSP)
  const savedViews = useMemo(() => readSpaceSavedViews(space.settings), [space.settings]);
  const activeView = savedViews.find((view) => view.id === shown.viewId) ?? null;
  const starting = activeView ? toShown(activeView) : EVERYTHING;
  const isChanged =
    !sameFilters(filters, starting.filters) ||
    sort.key !== starting.sort.key ||
    sort.ascending !== starting.sort.ascending;

  function saveViews(views: SpaceSavedView[], message: string, show: ShownState): Promise<boolean> {
    return save({ settings: { savedViews: views } }, message).then(
      () => {
        setShown(show);
        syncSearchToUrl(show.filters.filterText);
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

  function findDuplicateName(name: string, excludeId?: string): SpaceSavedView | undefined {
    const wanted = name.trim().toLowerCase();
    return savedViews.find(
      (other) => other.id !== excludeId && other.name.trim().toLowerCase() === wanted,
    );
  }

  return {
    filters,
    missingRefs,
    cycles,
    cyclesLoaded,
    lists,
    labels,
    setFilters: (change: Partial<SpaceFilters>) => {
      setShown((prev) => ({ ...prev, filters: { ...prev.filters, ...change } }));
      if (change.filterText !== undefined) syncSearchToUrl(change.filterText);
    },
    removeMissingFilters: () =>
      setShown((prev) => ({
        ...prev,
        filters: withoutDeleted(prev.filters, statuses, labels, cycles, cyclesLoaded, lists),
      })),
    isFiltering: !sameFilters(filters, NO_FILTERS),
    sort,
    setSort: (next: SpaceSort) => setShown((prev) => ({ ...prev, sort: next })),
    showEverything: () => {
      setShown(EVERYTHING);
      syncSearchToUrl("");
    },
    showOnly: (only: Partial<SpaceFilters>) => {
      setShown({ ...EVERYTHING, filters: { ...NO_FILTERS, ...only } });
      syncSearchToUrl(only.filterText ?? "");
    },

    savedViews,
    activeView,
    /** There is something to save: a view that isn't saved yet, or changes to the active one. */
    isChanged,
    showView: (view: SpaceSavedView) => {
      setShown(toShown(view));
      syncSearchToUrl(view.filterText);
    },
    isSaving,
    addView: async (rawName: string): Promise<SaveViewNameResult> => {
      const trimmed = rawName.trim().slice(0, 60);
      if (!trimmed) return { ok: false };
      const duplicate = findDuplicateName(trimmed);
      if (duplicate) {
        return { ok: false, error: `There is already a view “${duplicate.name}”` };
      }
      const view = asView(createClientBatchId(), trimmed);
      const saved = await saveViews(
        [...savedViews, view],
        `Saved view "${view.name}"`,
        toShown(view),
      );
      return saved ? { ok: true } : { ok: false };
    },
    renameView: async (view: SpaceSavedView, rawName: string): Promise<SaveViewNameResult> => {
      const trimmed = rawName.trim().slice(0, 60);
      if (!trimmed) return { ok: false };
      if (trimmed === view.name) return { ok: true };
      const duplicate = findDuplicateName(trimmed, view.id);
      if (duplicate) {
        return { ok: false, error: `There is already a view “${duplicate.name}”` };
      }
      const saved = await saveViews(
        savedViews.map((other) => (other.id === view.id ? { ...other, name: trimmed } : other)),
        `Renamed view to "${trimmed}"`,
        shown,
      );
      return saved ? { ok: true } : { ok: false };
    },
    moveView: (view: SpaceSavedView, direction: -1 | 1): Promise<boolean> => {
      const index = savedViews.findIndex((other) => other.id === view.id);
      const targetIndex = index + direction;
      if (index < 0 || targetIndex < 0 || targetIndex >= savedViews.length) {
        return Promise.resolve(false);
      }
      const next = [...savedViews];
      const [moved] = next.splice(index, 1);
      if (!moved) return Promise.resolve(false);
      next.splice(targetIndex, 0, moved);
      return saveViews(next, `Moved view "${view.name}"`, shown);
    },
    updateActiveView: () => {
      if (!activeView) return;
      const view = asView(activeView.id, activeView.name);
      void saveViews(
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
