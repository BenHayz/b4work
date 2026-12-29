import type { ItemSortBy, SmartViewFilter, SmartViewFilterInput, SortDir } from "./index.ts";
import {
  type DueWindow,
  dueDatesOf,
  type PlannedWindow,
  type ResolvedItemListQuery,
  resolveItemFilterToListQuery,
  type UnifiedItemFilter,
  type WaitingOnQueryValue,
} from "./itemFilters.ts";

export { dueDatesOf };

export type SmartViewListQueryParams = ResolvedItemListQuery;

/** Normalizes both canonical and pre-#98 legacy SmartView filter inputs without needing Zod. */
export function normalizeSmartViewFilter(filter: SmartViewFilterInput): SmartViewFilter {
  const spaceIds =
    filter.spaceIds !== undefined
      ? [...filter.spaceIds]
      : filter.spaceId !== undefined
        ? [filter.spaceId]
        : [];
  const labelIds =
    filter.labelIds !== undefined ? [...filter.labelIds] : filter.labelId ? [filter.labelId] : [];
  const waitingOn: WaitingOnQueryValue[] = Array.isArray(filter.waitingOn)
    ? [...filter.waitingOn]
    : typeof filter.waitingOn === "string"
      ? [filter.waitingOn]
      : [];
  const dueWindows: DueWindow[] =
    filter.dueWindows !== undefined
      ? [...filter.dueWindows]
      : filter.dueWindow && filter.dueWindow !== "any"
        ? [filter.dueWindow]
        : [];
  const planned: PlannedWindow[] =
    filter.planned !== undefined
      ? [...filter.planned]
      : filter.unscheduled === true
        ? ["none"]
        : [];
  return {
    spaceIds,
    ...(filter.projectIds && filter.projectIds.length > 0
      ? { projectIds: [...filter.projectIds] }
      : {}),
    statusGroups: filter.statusGroups ? [...filter.statusGroups] : [],
    priorities: filter.priorities ? [...filter.priorities] : [],
    waitingOn,
    labelIds,
    noLabel: Boolean(filter.noLabel),
    planned,
    dueWindows,
    ...(filter.dueBefore !== undefined ? { dueBefore: filter.dueBefore } : {}),
    ...(filter.dueAfter !== undefined ? { dueAfter: filter.dueAfter } : {}),
    estimates: filter.estimates ? [...filter.estimates] : [],
    createdWindow: filter.createdWindow ?? "any",
    updatedWindow: filter.updatedWindow ?? "any",
    completedWindow: filter.completedWindow ?? "any",
    ...(filter.untouchedDays !== undefined ? { untouchedDays: filter.untouchedDays } : {}),
    ...(filter.unscheduled === false ? { unscheduled: false } : {}),
    ...(filter.hasAgentRef !== undefined ? { hasAgentRef: filter.hasAgentRef } : {}),
    blockedState: filter.blockedState ?? "all",
    includeCompleted: Boolean(filter.includeCompleted),
  };
}

/** What to ask `listItems` for a view. The page and agents both use it, so they agree. */
export function resolveSmartViewFilterToListQuery(
  filter: SmartViewFilterInput,
  todayKey: string,
  archivedOnly = false,
  options: { sortBy?: ItemSortBy | null; sortDir?: SortDir } = {},
): SmartViewListQueryParams {
  const normalized: UnifiedItemFilter = normalizeSmartViewFilter(filter);
  return resolveItemFilterToListQuery(normalized, todayKey, {
    archivedOnly,
    sortBy: options.sortBy,
    sortDir: options.sortDir,
  });
}

export interface BuiltinSmartViewDef {
  id: string;
  name: string;
  description: string;
  icon: string;
  requiresAgents: boolean;
  archivedOnly?: boolean;
  filter: SmartViewFilter;
}

export const EMPTY_SMART_VIEW_FILTER: SmartViewFilter = {
  spaceIds: [],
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
  includeCompleted: false,
};

/** The views everyone has. The overview of a Space uses the same names for the same items. */
export const BUILTIN_SMART_VIEWS: readonly BuiltinSmartViewDef[] = [
  {
    id: "builtin:high_priority",
    name: "High priority",
    description: "Open items with the priority Urgent or High",
    icon: "flame",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, priorities: ["urgent", "high"] },
  },
  {
    id: "builtin:started",
    name: "Started",
    description: "Open items that are in progress",
    icon: "play",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, statusGroups: ["in_progress"] },
  },
  {
    id: "builtin:no_day",
    name: "No day yet",
    description: "Open items without a planned day",
    icon: "calendar-off",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, planned: ["none"] },
  },
  {
    id: "builtin:overdue",
    name: "Overdue",
    description: "Open items whose due date has passed",
    icon: "calendar",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, dueWindows: ["overdue"] },
  },
  {
    id: "builtin:due_soon",
    name: "Due in the next 7 days",
    description: "Open items due within the next 7 days",
    icon: "calendar",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, dueWindows: ["next_7d"] },
  },
  {
    id: "builtin:blocked",
    name: "Blocked",
    description: "Open items that can't start before another one is done",
    icon: "lock",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, blockedState: "blocked" },
  },
  {
    id: "builtin:with_agents",
    name: "With agents",
    description: "Open items that agents have to work on",
    icon: "bot",
    requiresAgents: true,
    filter: { ...EMPTY_SMART_VIEW_FILTER, waitingOn: ["agent"] },
  },
  {
    id: "builtin:waiting_other",
    name: "Waiting on someone else",
    description: "Open items where the next step is up to another person",
    icon: "clock",
    requiresAgents: false,
    filter: { ...EMPTY_SMART_VIEW_FILTER, waitingOn: ["other"] },
  },
  {
    id: "builtin:untouched",
    name: "Untouched for a long time",
    description: "Open items in Backlog or Todo that haven't changed for three months",
    icon: "hourglass",
    requiresAgents: false,
    filter: {
      ...EMPTY_SMART_VIEW_FILTER,
      statusGroups: ["backlog", "todo"],
      waitingOn: ["none"],
      untouchedDays: 90,
    },
  },
  {
    id: "builtin:archived",
    name: "Archived",
    description: "Items you put away, open or done. You can restore them",
    icon: "archive",
    requiresAgents: false,
    archivedOnly: true,
    filter: { ...EMPTY_SMART_VIEW_FILTER, includeCompleted: true },
  },
];

export const BUILTIN_SMART_VIEW_BY_ID: ReadonlyMap<string, BuiltinSmartViewDef> = new Map(
  BUILTIN_SMART_VIEWS.map((view) => [view.id, view]),
);
