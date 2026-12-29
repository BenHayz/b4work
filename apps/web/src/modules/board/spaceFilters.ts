import type {
  CreateItemInput,
  CycleWithProgress,
  Item,
  Label,
  SpaceSavedView,
  Status,
  TableSortKey,
  WaitingOnFilter,
} from "@b4work/contracts";
import { ACTIVE_CYCLE_FILTER, NO_CYCLE_FILTER } from "@b4work/contracts/cycles";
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
  cycleIds: [],
  dueWindow: "any",
  blockedState: "all",
  showCompleted: true,
};

export const DEFAULT_SORT: SpaceSort = { key: "status", ascending: true };

/**
 * Zod-free reader for `Space.settings.savedViews` in the browser bundle (the server already
 * validates and upgrades saved views via `readSavedViews`).
 */
export function readSavedViewsFromSettings(settings: Record<string, unknown>): SpaceSavedView[] {
  const raw = settings.savedViews;
  if (!Array.isArray(raw)) return [];
  const views: SpaceSavedView[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id.trim()) continue;
    if (typeof obj.name !== "string" || !obj.name.trim()) continue;
    views.push({
      ...NO_FILTERS,
      sortKey: DEFAULT_SORT.key,
      sortAsc: DEFAULT_SORT.ascending,
      ...(obj as Partial<SpaceSavedView>),
      id: obj.id,
      name: obj.name,
      statusIds: Array.isArray(obj.statusIds) ? (obj.statusIds as string[]) : [],
      labelIds: Array.isArray(obj.labelIds) ? (obj.labelIds as string[]) : [],
      cycleIds: Array.isArray(obj.cycleIds) ? (obj.cycleIds as string[]) : [],
    });
  }
  return views;
}

/** Leaves out statuses and labels that were deleted since. Kept for callers that need clean IDs. */
export function withoutDeleted(
  filters: SpaceFilters,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
): SpaceFilters {
  return {
    ...filters,
    statusIds: filters.statusIds.filter((id) => statuses.some((st) => st.id === id)),
    labelIds: filters.labelIds.filter((id) => labels.some((label) => label.id === id)),
    cycleIds: cyclesLoaded
      ? filters.cycleIds.filter(
          (id) =>
            id === ACTIVE_CYCLE_FILTER ||
            id === NO_CYCLE_FILTER ||
            cycles.some(({ cycle }) => cycle.id === id),
        )
      : filters.cycleIds,
  };
}

export interface MissingFilterRefs {
  statusIds: string[];
  labelIds: string[];
  cycleIds: string[];
  hasMissing: boolean;
  /** True when every selected ID of at least one filtered dimension was deleted, so nothing can match. */
  matchesNothing: boolean;
}

/** Finds status, label, or cycle IDs referenced by filters that have since been deleted. */
export function findMissingFilterRefs(
  filters: Pick<SpaceFilters, "statusIds" | "labelIds" | "cycleIds">,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
): MissingFilterRefs {
  const statusIds = filters.statusIds.filter((id) => !statuses.some((st) => st.id === id));
  const labelIds = filters.labelIds.filter((id) => !labels.some((label) => label.id === id));
  const cycleIds = cyclesLoaded
    ? filters.cycleIds.filter(
        (id) =>
          id !== ACTIVE_CYCLE_FILTER &&
          id !== NO_CYCLE_FILTER &&
          !cycles.some(({ cycle }) => cycle.id === id),
      )
    : [];
  const hasMissing = statusIds.length > 0 || labelIds.length > 0 || cycleIds.length > 0;
  const matchesNothing =
    (filters.statusIds.length > 0 && statusIds.length === filters.statusIds.length) ||
    (filters.labelIds.length > 0 && labelIds.length === filters.labelIds.length) ||
    (cyclesLoaded && filters.cycleIds.length > 0 && cycleIds.length === filters.cycleIds.length);
  return { statusIds, labelIds, cycleIds, hasMissing, matchesNothing };
}

export function viewHasMissingRefs(
  view: Pick<SpaceSavedView, "statusIds" | "labelIds" | "cycleIds">,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
): boolean {
  return findMissingFilterRefs(view, statuses, labels, cycles, cyclesLoaded).hasMissing;
}

const AND_FORMAT = new Intl.ListFormat("en", { type: "conjunction" });

/** Plain-language explanation of which deleted filter(s) affect a view. */
export function describeMissingFilterRefs(missing: MissingFilterRefs): string {
  const kinds: string[] = [];
  if (missing.statusIds.length > 0) {
    kinds.push(missing.statusIds.length === 1 ? "status" : "statuses");
  }
  if (missing.labelIds.length > 0) {
    kinds.push(missing.labelIds.length === 1 ? "label" : "labels");
  }
  if (missing.cycleIds.length > 0) {
    kinds.push(missing.cycleIds.length === 1 ? "cycle" : "cycles");
  }
  if (kinds.length === 0) return "";
  const totalMissing = missing.statusIds.length + missing.labelIds.length + missing.cycleIds.length;
  const noun = totalMissing === 1 ? `a deleted ${kinds[0]}` : `deleted ${AND_FORMAT.format(kinds)}`;
  return missing.matchesNothing
    ? `This view filters by ${noun}, so nothing matches right now.`
    : `This view includes ${noun}.`;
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
 * Text search, labels, priority, waiting-on, blocked, due-date, and cycle filters bring in matching
 * subtasks — unless a Space workflow stage status filter is active (subtasks don't use stages).
 * A status filter alone, hiding completed items alone, or no filters stay top-level only.
 */
export function includesSubtasks(filters: SpaceFilters): boolean {
  if (filters.statusIds.length > 0) return false;
  return (
    filters.filterText.trim() !== "" ||
    filters.labelIds.length > 0 ||
    filters.cycleIds.length > 0 ||
    filters.priorities.length > 0 ||
    filters.waitingOn.length > 0 ||
    filters.blockedState !== "all" ||
    filters.dueWindow !== "any"
  );
}

function matchesCycleFilter(
  item: Item,
  cycleIds: readonly string[],
  known: {
    activeCycleIds?: ReadonlySet<string>;
    validCycleIds?: ReadonlySet<string>;
  },
): boolean {
  if (cycleIds.length === 0) return true;
  return cycleIds.some((choice) => {
    if (choice === NO_CYCLE_FILTER) {
      return (
        item.cycleId === null ||
        (known.validCycleIds !== undefined && !known.validCycleIds.has(item.cycleId))
      );
    }
    if (choice === ACTIVE_CYCLE_FILTER) {
      return item.cycleId !== null && Boolean(known.activeCycleIds?.has(item.cycleId));
    }
    return item.cycleId === choice;
  });
}

/** Whether filters let an item through, as far as the app can tell without asking the server. */
export function matchesFilters(
  item: Item,
  filters: SpaceFilters,
  known: {
    todayKey: string;
    closedStatusIds?: ReadonlySet<string>;
    activeBlockerCounts?: Record<string, number>;
    activeCycleIds?: ReadonlySet<string>;
    validCycleIds?: ReadonlySet<string>;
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
    matchesCycleFilter(item, filters.cycleIds, known) &&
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
    ...(filters.cycleIds.length > 0 ? { cycleId: filters.cycleIds } : {}),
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
  labels?: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
): Partial<CreateItemInput> {
  const chosen = statuses.filter((st) => filters.statusIds.includes(st.id));
  const status = chosen.some((st) => st.isDefault) ? undefined : chosen[0];
  // With several priorities or labels to choose from, a guess would mostly be wrong
  const priority = filters.priorities.length === 1 ? filters.priorities[0] : undefined;
  const waitingOn = filters.waitingOn.length === 1 ? filters.waitingOn[0] : undefined;
  const validLabelIds = labels
    ? filters.labelIds.filter((id) => labels.some((label) => label.id === id))
    : filters.labelIds;
  let cycleId: string | undefined;
  if (filters.cycleIds.length === 1) {
    const choice = filters.cycleIds[0];
    if (choice === ACTIVE_CYCLE_FILTER) {
      const running = cycles.find(({ cycle }) => cycle.status === "active");
      if (running) cycleId = running.cycle.id;
    } else if (choice && choice !== NO_CYCLE_FILTER) {
      const matched = cycles.find(({ cycle }) => cycle.id === choice);
      if (matched && (matched.cycle.status === "active" || matched.cycle.status === "upcoming")) {
        cycleId = matched.cycle.id;
      }
    }
  }
  return {
    ...(status ? { statusId: status.id } : {}),
    ...(priority ? { priority } : {}),
    ...(waitingOn && waitingOn !== "none" ? { waitingOn } : {}),
    ...(validLabelIds.length === 1 ? { labelIds: validLabelIds } : {}),
    ...(cycleId ? { cycleId } : {}),
  };
}

export interface ActiveFilter {
  key: string;
  field: string;
  /** Such as "High or Urgent". Without it, the field says it all. */
  value?: string;
  /** True when this chip represents a deleted status, label, or cycle. */
  missing?: boolean;
  /** What switches this filter off. */
  off: Partial<SpaceFilters>;
}

const EITHER = new Intl.ListFormat("en", { type: "disjunction" });

/** The filters that are on, in words. The text isn't one of them: it is in the search box. */
export function describeFilters(
  filters: SpaceFilters,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
): ActiveFilter[] {
  const active: ActiveFilter[] = [];
  const add = (key: string, field: string, names: string[], off: Partial<SpaceFilters>) => {
    if (names.length > 0) active.push({ key, field, value: EITHER.format(names), off });
  };
  const namesOf = (choices: ReadonlyArray<{ value: string; label: string }>, chosen: string[]) =>
    choices.filter((choice) => chosen.includes(choice.value)).map((choice) => choice.label);

  const liveStatusIds = filters.statusIds.filter((id) => statuses.some((st) => st.id === id));
  const missingStatusIds = filters.statusIds.filter((id) => !statuses.some((st) => st.id === id));
  add(
    "status",
    "Status",
    statuses.filter((st) => liveStatusIds.includes(st.id)).map((st) => st.name),
    { statusIds: missingStatusIds },
  );
  if (missingStatusIds.length > 0) {
    active.push({
      key: "status:missing",
      field: "Status",
      value: "deleted",
      missing: true,
      off: { statusIds: liveStatusIds },
    });
  }

  add("priority", "Priority", namesOf(PRIORITIES, filters.priorities), { priorities: [] });
  add("waitingOn", "Waiting on", namesOf(waitingOnChoices(true), filters.waitingOn), {
    waitingOn: [],
  });

  const liveLabelIds = filters.labelIds.filter((id) => labels.some((label) => label.id === id));
  const missingLabelIds = filters.labelIds.filter((id) => !labels.some((label) => label.id === id));
  add(
    "label",
    "Label",
    labels.filter((label) => liveLabelIds.includes(label.id)).map((label) => label.name),
    { labelIds: missingLabelIds },
  );
  if (missingLabelIds.length > 0) {
    active.push({
      key: "label:missing",
      field: "Label",
      value: "deleted",
      missing: true,
      off: { labelIds: liveLabelIds },
    });
  }

  const cycleById = new Map(cycles.map(({ cycle }) => [cycle.id, cycle]));
  const liveCycleIds: string[] = [];
  const liveCycleNames: string[] = [];
  const missingCycleIds: string[] = [];
  for (const choice of filters.cycleIds) {
    if (choice === ACTIVE_CYCLE_FILTER) {
      liveCycleIds.push(choice);
      liveCycleNames.push("The one that is running");
    } else if (choice === NO_CYCLE_FILTER) {
      liveCycleIds.push(choice);
      liveCycleNames.push("No cycle");
    } else {
      const found = cycleById.get(choice);
      if (found) {
        liveCycleIds.push(choice);
        liveCycleNames.push(found.name);
      } else if (cyclesLoaded) {
        missingCycleIds.push(choice);
      }
    }
  }
  add("cycle", "Cycle", liveCycleNames, { cycleIds: missingCycleIds });
  if (missingCycleIds.length > 0) {
    active.push({
      key: "cycle:missing",
      field: "Cycle",
      value: "deleted",
      missing: true,
      off: { cycleIds: liveCycleIds },
    });
  }

  add("due", "Due", namesOf(DUE_WINDOWS, [filters.dueWindow]), { dueWindow: "any" });
  const blocked = BLOCKED_STATES.find(({ value }) => value === filters.blockedState);
  if (blocked) active.push({ key: "blocked", field: blocked.label, off: { blockedState: "all" } });
  if (!filters.showCompleted) {
    active.push({
      key: "completed",
      field: "Without completed",
      off: { showCompleted: true },
    });
  }
  return active;
}
