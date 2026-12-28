import type {
  CreateItemInput,
  Item,
  Label,
  SpaceSavedView,
  Status,
  StatusGroup,
  TableSortKey,
} from "@b4work/contracts";
import {
  ACTIVITY_WINDOWS,
  BLOCKED_STATES,
  DUE_WINDOWS,
  ESTIMATE_FILTERS,
  matchesItemFilter,
  PLANNED_WINDOWS,
  resolveItemFilterToListQuery,
  type UnifiedItemFilter,
  UPDATED_WINDOWS,
} from "@b4work/contracts/itemFilters";
import { STATUS_KINDS } from "@b4work/contracts/statuses";
import type { ListItemsParams } from "../../lib/api.ts";
import { PRIORITIES } from "../../lib/priority.ts";
import { waitingOnChoices } from "../../lib/waitingOn.ts";

/** What narrows down the items of a Space. An empty list filters nothing. */
export type SpaceFilters = Omit<SpaceSavedView, "id" | "name" | "sortKey" | "sortAsc">;

export interface SpaceSort {
  key: TableSortKey;
  ascending: boolean;
}

export const NO_FILTERS: SpaceFilters = {
  filterText: "",
  statusIds: [],
  statusGroups: [],
  priorities: [],
  waitingOn: [],
  labelIds: [],
  noLabel: false,
  planned: [],
  dueWindows: [],
  estimates: [],
  createdWindow: "any",
  updatedWindow: "any",
  completedWindow: "any",
  blockedState: "all",
  showCompleted: true,
};

export const DEFAULT_SORT: SpaceSort = { key: "status", ascending: true };

/** Leaves out statuses and labels that were deleted since, which would hide every item. */
export function withoutDeleted(
  filters: SpaceFilters,
  statuses: readonly Status[],
  labels: readonly Label[],
): SpaceFilters {
  return {
    ...filters,
    statusIds: filters.statusIds.filter((id) => statuses.some((st) => st.id === id)),
    labelIds: filters.labelIds.filter((id) => labels.some((label) => label.id === id)),
  };
}

function sameChoice(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  return a.length === b.length && a.every((value) => b.includes(value));
}

export function sameFilters(a: SpaceFilters, b: SpaceFilters): boolean {
  return (Object.keys(NO_FILTERS) as Array<keyof SpaceFilters>).every((key) =>
    key === "filterText" ? a.filterText.trim() === b.filterText.trim() : sameChoice(a[key], b[key]),
  );
}

/** Whether any of the secondary filters inside "More filters" are active. */
export function hasMoreFilters(filters: SpaceFilters): boolean {
  return (
    filters.planned.length > 0 ||
    filters.estimates.length > 0 ||
    filters.createdWindow !== "any" ||
    filters.updatedWindow !== "any" ||
    filters.completedWindow !== "any"
  );
}

function toUnifiedFilter(filters: SpaceFilters): UnifiedItemFilter {
  return {
    filterText: filters.filterText,
    statusIds: filters.statusIds,
    statusGroups: filters.statusGroups,
    priorities: filters.priorities,
    waitingOn: filters.waitingOn,
    labelIds: filters.labelIds,
    noLabel: filters.noLabel,
    planned: filters.planned,
    dueWindows: filters.dueWindows,
    estimates: filters.estimates,
    createdWindow: filters.createdWindow,
    updatedWindow: filters.updatedWindow,
    completedWindow: filters.completedWindow,
    blockedState: filters.blockedState,
    includeCompleted: filters.showCompleted,
  };
}

/**
 * Whether Space filters should also include matching subtasks (in List and Table views).
 * Non-status filters and text search bring in matching subtasks — unless a Space workflow
 * stage status filter is active (subtasks don't use Space stages).
 */
export function includesSubtasks(filters: SpaceFilters): boolean {
  if (filters.statusIds.length > 0) return false;
  return (
    filters.filterText.trim() !== "" ||
    filters.statusGroups.length > 0 ||
    filters.labelIds.length > 0 ||
    filters.noLabel ||
    filters.priorities.length > 0 ||
    filters.waitingOn.length > 0 ||
    filters.planned.length > 0 ||
    filters.dueWindows.length > 0 ||
    filters.estimates.length > 0 ||
    filters.createdWindow !== "any" ||
    filters.updatedWindow !== "any" ||
    filters.completedWindow !== "any" ||
    filters.blockedState !== "all"
  );
}

/** Whether filters let an item through, using the shared filter rules. */
export function matchesFilters(
  item: Item,
  filters: SpaceFilters,
  known: {
    todayKey: string;
    statusGroupById?: ReadonlyMap<string, StatusGroup>;
    closedStatusIds?: ReadonlySet<string>;
    activeBlockerCounts?: Record<string, number>;
  },
): boolean {
  return matchesItemFilter(item, toUnifiedFilter(filters), known);
}

export function toListParams(
  filters: SpaceFilters,
  todayKey: string,
  closedStatusIds?: ReadonlySet<string>,
): ListItemsParams {
  const resolved = resolveItemFilterToListQuery(toUnifiedFilter(filters), todayKey, {
    closedStatusIds,
  });
  return {
    titleContains: filters.filterText.trim(),
    statusId: filters.statusIds,
    priority: filters.priorities,
    waitingOn: filters.waitingOn,
    labelId: filters.labelIds,
    blockedOnly: filters.blockedState === "blocked",
    unblockedOnly: filters.blockedState === "unblocked",
    ...resolved,
  };
}

/** What a new item gets, so that the filters don't hide it as soon as it is added. */
export function newItemDefaults(
  filters: SpaceFilters,
  statuses: readonly Status[],
): Partial<CreateItemInput> {
  const chosen = statuses.filter((st) => filters.statusIds.includes(st.id));
  const status = chosen.some((st) => st.isDefault) ? undefined : chosen[0];
  // With several priorities or labels to choose from, a guess would mostly be wrong
  const priority = filters.priorities.length === 1 ? filters.priorities[0] : undefined;
  const waitingOn = filters.waitingOn.length === 1 ? filters.waitingOn[0] : undefined;
  return {
    ...(status ? { statusId: status.id } : {}),
    ...(priority ? { priority } : {}),
    ...(waitingOn && waitingOn !== "none" ? { waitingOn } : {}),
    ...(!filters.noLabel && filters.labelIds.length === 1 ? { labelIds: filters.labelIds } : {}),
  };
}

export interface ActiveFilter {
  field: string;
  /** Such as "High or Urgent". Without it, the field says it all. */
  value?: string;
  /** What switches this filter off. */
  off: Partial<SpaceFilters>;
}

const EITHER = new Intl.ListFormat("en", { type: "disjunction" });

/** The filters that are on, in words. The text isn't one of them: it is in the search box. */
export function describeFilters(
  filters: SpaceFilters,
  statuses: readonly Status[],
  labels: readonly Label[],
): ActiveFilter[] {
  const active: ActiveFilter[] = [];
  const add = (field: string, names: string[], off: Partial<SpaceFilters>) => {
    if (names.length > 0) active.push({ field, value: EITHER.format(names), off });
  };
  const namesOf = (choices: ReadonlyArray<{ value: string; label: string }>, chosen: string[]) =>
    choices.filter((choice) => chosen.includes(choice.value)).map((choice) => choice.label);
  add(
    "Status",
    statuses.filter((st) => filters.statusIds.includes(st.id)).map((st) => st.name),
    { statusIds: [] },
  );
  add(
    "How far",
    STATUS_KINDS.filter((kind) => filters.statusGroups.includes(kind.group)).map(
      (kind) => kind.name,
    ),
    { statusGroups: [] },
  );
  add("Priority", namesOf(PRIORITIES, filters.priorities), { priorities: [] });
  add("Waiting on", namesOf(waitingOnChoices(true), filters.waitingOn), { waitingOn: [] });
  const labelNames = labels
    .filter((label) => filters.labelIds.includes(label.id))
    .map((label) => label.name);
  if (filters.noLabel) labelNames.push("No label");
  add("Label", labelNames, { labelIds: [], noLabel: false });
  add("Due", namesOf(DUE_WINDOWS, filters.dueWindows), { dueWindows: [] });
  add("Planned", namesOf(PLANNED_WINDOWS, filters.planned), { planned: [] });
  add("Estimate", namesOf(ESTIMATE_FILTERS, filters.estimates), { estimates: [] });
  add("Added", namesOf(ACTIVITY_WINDOWS, [filters.createdWindow]), { createdWindow: "any" });
  add("Changed", namesOf(UPDATED_WINDOWS, [filters.updatedWindow]), { updatedWindow: "any" });
  add("Finished", namesOf(ACTIVITY_WINDOWS, [filters.completedWindow]), { completedWindow: "any" });
  const blocked = BLOCKED_STATES.find(({ value }) => value === filters.blockedState);
  if (blocked) active.push({ field: blocked.label, off: { blockedState: "all" } });
  if (!filters.showCompleted) {
    active.push({ field: "Without completed", off: { showCompleted: true } });
  }
  return active;
}
