import type {
  CreateItemInput,
  Item,
  Label,
  SpaceSavedView,
  Status,
  TableSortKey,
  WaitingOnFilter,
} from "@b4work/contracts";
import { dueDatesOf } from "@b4work/contracts/smartViews";
import type { ListItemsParams } from "../../lib/api.ts";
import { BLOCKED_STATES, DUE_WINDOWS } from "../../lib/filterChoices.ts";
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
  priorities: [],
  waitingOn: [],
  labelIds: [],
  dueWindow: "any",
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

/** Nothing that is completed is still due or blocked, so these filters are about open items only. */
const showsClosed = ({ showCompleted, dueWindow, blockedState }: SpaceFilters) =>
  showCompleted && dueWindow === "any" && blockedState !== "blocked";

/**
 * Whether Space filters should also include matching subtasks (in List and Table views).
 * Text search, labels, priority, waiting-on, blocked, and due-date filters bring in matching
 * subtasks — unless a Space workflow stage status filter is active (subtasks don't use stages).
 * A status filter alone, hiding completed items alone, or no filters stay top-level only.
 */
export function includesSubtasks(filters: SpaceFilters): boolean {
  if (filters.statusIds.length > 0) return false;
  return (
    filters.filterText.trim() !== "" ||
    filters.labelIds.length > 0 ||
    filters.priorities.length > 0 ||
    filters.waitingOn.length > 0 ||
    filters.blockedState !== "all" ||
    filters.dueWindow !== "any"
  );
}

/** Whether filters let an item through, as far as the app can tell without asking the server. */
export function matchesFilters(
  item: Item,
  filters: SpaceFilters,
  known: {
    todayKey: string;
    closedStatusIds?: ReadonlySet<string>;
    activeBlockerCounts?: Record<string, number>;
  },
): boolean {
  const isAnyOf = <T>(chosen: readonly T[], value: T) =>
    chosen.length === 0 || chosen.includes(value);
  const isClosed =
    item.completedAt !== null || Boolean(known.closedStatusIds?.has(item.statusId ?? ""));
  const isBlocked = !isClosed && (known.activeBlockerCounts?.[item.id] ?? 0) > 0;
  const { dueAfter, dueBefore } = dueDatesOf(filters.dueWindow, known.todayKey);
  const dueKey = item.dueAt?.slice(0, 10);
  return (
    item.title.toLowerCase().includes(filters.filterText.trim().toLowerCase()) &&
    (filters.statusIds.length === 0 ||
      (item.parentId === null && filters.statusIds.includes(item.statusId ?? ""))) &&
    isAnyOf(filters.priorities, item.priority) &&
    isAnyOf<WaitingOnFilter>(filters.waitingOn, item.waitingOn ?? "none") &&
    (filters.labelIds.length === 0 || item.labelIds.some((id) => filters.labelIds.includes(id))) &&
    (showsClosed(filters) || !isClosed) &&
    (!dueAfter || (dueKey !== undefined && dueKey >= dueAfter)) &&
    (!dueBefore || (dueKey !== undefined && dueKey <= dueBefore)) &&
    (filters.blockedState === "all" || isBlocked === (filters.blockedState === "blocked"))
  );
}

export function toListParams(filters: SpaceFilters, todayKey: string): ListItemsParams {
  return {
    titleContains: filters.filterText.trim(),
    statusId: filters.statusIds,
    ...(filters.statusIds.length > 0 ? { topLevelOnly: true } : {}),
    priority: filters.priorities,
    waitingOn: filters.waitingOn,
    labelId: filters.labelIds,
    ...dueDatesOf(filters.dueWindow, todayKey),
    includeCompleted: showsClosed(filters),
    blockedOnly: filters.blockedState === "blocked",
    unblockedOnly: filters.blockedState === "unblocked",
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
    ...(filters.labelIds.length === 1 ? { labelIds: filters.labelIds } : {}),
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
  add("Priority", namesOf(PRIORITIES, filters.priorities), { priorities: [] });
  add("Waiting on", namesOf(waitingOnChoices(true), filters.waitingOn), { waitingOn: [] });
  add(
    "Label",
    labels.filter((label) => filters.labelIds.includes(label.id)).map((label) => label.name),
    { labelIds: [] },
  );
  add("Due", namesOf(DUE_WINDOWS, [filters.dueWindow]), { dueWindow: "any" });
  const blocked = BLOCKED_STATES.find(({ value }) => value === filters.blockedState);
  if (blocked) active.push({ field: blocked.label, off: { blockedState: "all" } });
  if (!filters.showCompleted)
    active.push({ field: "Without completed", off: { showCompleted: true } });
  return active;
}
