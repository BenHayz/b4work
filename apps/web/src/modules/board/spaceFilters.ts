import type {
  BootstrapSpaceProject,
  CreateItemInput,
  CycleWithProgress,
  Item,
  Label,
  SpaceSavedView,
  Status,
  StatusGroup,
  TableSortKey,
} from "@b4work/contracts";
import { ACTIVE_CYCLE_FILTER, NO_CYCLE_FILTER } from "@b4work/contracts/cycles";
import {
  ACTIVITY_WINDOWS,
  BLOCKED_STATES,
  DUE_WINDOWS,
  ESTIMATE_FILTERS,
  filterIncludesClosed,
  matchesItemFilter,
  PLANNED_WINDOWS,
  readSpaceSavedViews,
  resolveItemFilterToListQuery,
  type UnifiedItemFilter,
  UPDATED_WINDOWS,
} from "@b4work/contracts/itemFilters";
import { NO_PROJECT_FILTER } from "@b4work/contracts/projects";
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
  projectIds: [],
  cycleIds: [],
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

/**
 * Zod-free reader for `Space.settings.savedViews` in the browser bundle (the server already
 * validates and upgrades saved views via `readSavedViews`).
 */
export function readSavedViewsFromSettings(settings: Record<string, unknown>): SpaceSavedView[] {
  return readSpaceSavedViews(settings);
}

/** Leaves out statuses, labels, projects, and cycles that were deleted since. */
export function withoutDeleted(
  filters: SpaceFilters,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
  projects: readonly BootstrapSpaceProject[] = [],
): SpaceFilters {
  return {
    ...filters,
    statusIds: filters.statusIds.filter((id) => statuses.some((st) => st.id === id)),
    labelIds: filters.labelIds.filter((id) => labels.some((label) => label.id === id)),
    projectIds: filters.projectIds.filter(
      (id) => id === NO_PROJECT_FILTER || projects.some((project) => project.id === id),
    ),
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
  projectIds: string[];
  cycleIds: string[];
  hasMissing: boolean;
  /** True when every selected ID of at least one filtered dimension was deleted, so nothing can match. */
  matchesNothing: boolean;
}

/** Finds status, label, project, or cycle IDs referenced by filters that have since been deleted. */
export function findMissingFilterRefs(
  filters: Pick<SpaceFilters, "statusIds" | "labelIds" | "cycleIds"> &
    Partial<Pick<SpaceFilters, "noLabel" | "projectIds">>,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
  projects: readonly BootstrapSpaceProject[] = [],
): MissingFilterRefs {
  const statusIds = filters.statusIds.filter((id) => !statuses.some((st) => st.id === id));
  const labelIds = filters.labelIds.filter((id) => !labels.some((label) => label.id === id));
  const selectedProjects = filters.projectIds ?? [];
  const projectIds = selectedProjects.filter(
    (id) => id !== NO_PROJECT_FILTER && !projects.some((project) => project.id === id),
  );
  const cycleIds = cyclesLoaded
    ? filters.cycleIds.filter(
        (id) =>
          id !== ACTIVE_CYCLE_FILTER &&
          id !== NO_CYCLE_FILTER &&
          !cycles.some(({ cycle }) => cycle.id === id),
      )
    : [];
  const hasMissing =
    statusIds.length > 0 || labelIds.length > 0 || projectIds.length > 0 || cycleIds.length > 0;
  const matchesNothing =
    (filters.statusIds.length > 0 && statusIds.length === filters.statusIds.length) ||
    (!filters.noLabel &&
      filters.labelIds.length > 0 &&
      labelIds.length === filters.labelIds.length) ||
    (selectedProjects.length > 0 && projectIds.length === selectedProjects.length) ||
    (cyclesLoaded && filters.cycleIds.length > 0 && cycleIds.length === filters.cycleIds.length);
  return { statusIds, labelIds, projectIds, cycleIds, hasMissing, matchesNothing };
}

export function viewHasMissingRefs(
  view: Pick<SpaceSavedView, "statusIds" | "labelIds" | "cycleIds"> &
    Partial<Pick<SpaceSavedView, "projectIds">>,
  statuses: readonly Status[],
  labels: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  cyclesLoaded = false,
  projects: readonly BootstrapSpaceProject[] = [],
): boolean {
  return findMissingFilterRefs(view, statuses, labels, cycles, cyclesLoaded, projects).hasMissing;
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
  if (missing.projectIds.length > 0) {
    kinds.push(missing.projectIds.length === 1 ? "project" : "projects");
  }
  if (missing.cycleIds.length > 0) {
    kinds.push(missing.cycleIds.length === 1 ? "cycle" : "cycles");
  }
  if (kinds.length === 0) return "";
  const totalMissing =
    missing.statusIds.length +
    missing.labelIds.length +
    missing.projectIds.length +
    missing.cycleIds.length;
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
    projectIds: filters.projectIds,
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

/** Whether finished/closed items are allowed through the active Space filters. */
export function showsClosed(filters: SpaceFilters, closedStatusIds?: ReadonlySet<string>): boolean {
  return filterIncludesClosed(toUnifiedFilter(filters), closedStatusIds);
}

/**
 * Whether Space filters should also include matching subtasks (in List and Table views).
 * Non-status filters (including cycles) and text search bring in matching subtasks — unless a
 * Space workflow stage status filter is active (subtasks don't use Space stages).
 * A status filter alone, hiding completed items alone, or no filters stay top-level only.
 */
export function includesSubtasks(filters: SpaceFilters): boolean {
  if (filters.statusIds.length > 0) return false;
  return (
    filters.filterText.trim() !== "" ||
    filters.statusGroups.length > 0 ||
    filters.labelIds.length > 0 ||
    filters.noLabel ||
    filters.projectIds.length > 0 ||
    filters.cycleIds.length > 0 ||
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

/** Whether filters let an item through, using the shared filter rules. */
export function matchesFilters(
  item: Item,
  filters: SpaceFilters,
  known: {
    todayKey: string;
    statusGroupById?: ReadonlyMap<string, StatusGroup>;
    closedStatusIds?: ReadonlySet<string>;
    activeBlockerCounts?: Record<string, number>;
    activeCycleIds?: ReadonlySet<string>;
    validCycleIds?: ReadonlySet<string>;
  },
): boolean {
  return (
    matchesItemFilter(item, toUnifiedFilter(filters), known) &&
    matchesCycleFilter(item, filters.cycleIds, known)
  );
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
    ...(filters.cycleIds.length > 0 ? { cycleId: filters.cycleIds } : {}),
    ...(filters.cycleIds.includes(ACTIVE_CYCLE_FILTER) ? { date: todayKey } : {}),
    blockedOnly: filters.blockedState === "blocked",
    unblockedOnly: filters.blockedState === "unblocked",
    ...resolved,
  };
}

/** What a new item gets, so that the filters don't hide it as soon as it is added. */
export function newItemDefaults(
  filters: SpaceFilters,
  statuses: readonly Status[],
  labels?: readonly Label[],
  cycles: readonly CycleWithProgress[] = [],
  projects: readonly BootstrapSpaceProject[] = [],
): Partial<CreateItemInput> {
  const chosen = statuses.filter((st) => filters.statusIds.includes(st.id));
  const status = chosen.some((st) => st.isDefault) ? undefined : chosen[0];
  // With several priorities or labels to choose from, a guess would mostly be wrong
  const priority = filters.priorities.length === 1 ? filters.priorities[0] : undefined;
  const waitingOn = filters.waitingOn.length === 1 ? filters.waitingOn[0] : undefined;
  const validLabelIds = labels
    ? filters.labelIds.filter((id) => labels.some((label) => label.id === id))
    : filters.labelIds;
  let projectId: string | undefined;
  if (filters.projectIds.length === 1) {
    const choice = filters.projectIds[0];
    if (choice && choice !== NO_PROJECT_FILTER) {
      const matched = projects.find((p) => p.id === choice);
      if (!matched || matched.archivedAt === null) {
        projectId = choice;
      }
    }
  }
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
    ...(!filters.noLabel && validLabelIds.length === 1 ? { labelIds: validLabelIds } : {}),
    ...(projectId ? { projectId } : {}),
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
  projects: readonly BootstrapSpaceProject[] = [],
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

  add(
    "statusGroups",
    "How far",
    STATUS_KINDS.filter((kind) => filters.statusGroups.includes(kind.group)).map(
      (kind) => kind.name,
    ),
    { statusGroups: [] },
  );
  add("priority", "Priority", namesOf(PRIORITIES, filters.priorities), { priorities: [] });
  add("waitingOn", "Waiting on", namesOf(waitingOnChoices(true), filters.waitingOn), {
    waitingOn: [],
  });

  const liveLabelIds = filters.labelIds.filter((id) => labels.some((label) => label.id === id));
  const missingLabelIds = filters.labelIds.filter((id) => !labels.some((label) => label.id === id));
  const liveLabelNames = labels
    .filter((label) => liveLabelIds.includes(label.id))
    .map((label) => label.name);
  if (filters.noLabel) liveLabelNames.push("No label");
  add("label", "Label", liveLabelNames, { labelIds: missingLabelIds, noLabel: false });
  if (missingLabelIds.length > 0) {
    active.push({
      key: "label:missing",
      field: "Label",
      value: "deleted",
      missing: true,
      off: { labelIds: liveLabelIds },
    });
  }

  const projectById = new Map(projects.map((project) => [project.id, project]));
  const liveProjectIds: string[] = [];
  const liveProjectNames: string[] = [];
  const missingProjectIds: string[] = [];
  for (const choice of filters.projectIds) {
    if (choice === NO_PROJECT_FILTER) {
      liveProjectIds.push(choice);
      liveProjectNames.push("No project");
    } else {
      const found = projectById.get(choice);
      if (found) {
        liveProjectIds.push(choice);
        liveProjectNames.push(found.name);
      } else {
        missingProjectIds.push(choice);
      }
    }
  }
  add("project", "Project", liveProjectNames, { projectIds: missingProjectIds });
  if (missingProjectIds.length > 0) {
    active.push({
      key: "project:missing",
      field: "Project",
      value: "deleted",
      missing: true,
      off: { projectIds: liveProjectIds },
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

  add("due", "Due", namesOf(DUE_WINDOWS, filters.dueWindows), { dueWindows: [] });
  add("planned", "Planned", namesOf(PLANNED_WINDOWS, filters.planned), { planned: [] });
  add("estimate", "Estimate", namesOf(ESTIMATE_FILTERS, filters.estimates), { estimates: [] });
  add("created", "Added", namesOf(ACTIVITY_WINDOWS, [filters.createdWindow]), {
    createdWindow: "any",
  });
  add("updated", "Changed", namesOf(UPDATED_WINDOWS, [filters.updatedWindow]), {
    updatedWindow: "any",
  });
  add("finished", "Finished", namesOf(ACTIVITY_WINDOWS, [filters.completedWindow]), {
    completedWindow: "any",
  });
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
