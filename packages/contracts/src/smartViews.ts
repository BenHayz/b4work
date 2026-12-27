import { shiftDateKey } from "./date.ts";
import type {
  ItemPriority,
  ItemSortBy,
  SmartViewDueWindow,
  SmartViewFilter,
  SortDir,
  StatusGroup,
  WaitingOn,
} from "./index.ts";

export interface SmartViewListQueryParams {
  spaceId?: string | null;
  statusGroup?: StatusGroup[];
  priority?: ItemPriority[];
  waitingOn?: WaitingOn | "any" | "none";
  labelId?: string;
  blockedOnly?: boolean;
  unblockedOnly?: boolean;
  dueBefore?: string;
  dueAfter?: string;
  updatedBefore?: string;
  unscheduled?: boolean;
  hasAgentRef?: boolean;
  includeCompleted?: boolean;
  archivedOnly?: boolean;
  sortBy?: ItemSortBy;
  sortDir?: SortDir;
}

/** The first and the last due date of items that are due then. */
export function dueDatesOf(
  window: SmartViewDueWindow,
  todayKey: string,
): { dueAfter?: string; dueBefore?: string } {
  switch (window) {
    case "overdue":
      return { dueBefore: shiftDateKey(todayKey, -1) };
    case "today":
      return { dueAfter: todayKey, dueBefore: todayKey };
    case "next_7d":
      return { dueAfter: todayKey, dueBefore: shiftDateKey(todayKey, 7) };
    default:
      return {};
  }
}

/** What to ask `listItems` for a view. The page and agents both use it, so they agree. */
export function resolveSmartViewFilterToListQuery(
  filter: SmartViewFilter,
  todayKey: string,
  archivedOnly = false,
): SmartViewListQueryParams {
  const out: SmartViewListQueryParams = {};
  if (archivedOnly) {
    out.archivedOnly = true;
    out.includeCompleted = true;
    return out;
  }
  if (filter.spaceId !== undefined) out.spaceId = filter.spaceId;
  if (filter.statusGroups && filter.statusGroups.length > 0) {
    out.statusGroup = [...filter.statusGroups];
  }
  if (filter.priorities && filter.priorities.length > 0) out.priority = [...filter.priorities];
  if (filter.waitingOn) out.waitingOn = filter.waitingOn;
  if (filter.labelId) out.labelId = filter.labelId;
  if (filter.blockedState === "blocked") out.blockedOnly = true;
  if (filter.blockedState === "unblocked") out.unblockedOnly = true;
  if (filter.unscheduled !== undefined) out.unscheduled = filter.unscheduled;
  // Only the API can set dueBefore/dueAfter directly. A window such as "in the next 7 days" wins over them.
  const { dueAfter, dueBefore } =
    filter.dueWindow === "any" ? filter : dueDatesOf(filter.dueWindow, todayKey);
  if (dueAfter) out.dueAfter = dueAfter;
  if (dueBefore) out.dueBefore = dueBefore;
  if (filter.untouchedDays !== undefined) {
    out.updatedBefore = shiftDateKey(todayKey, -filter.untouchedDays);
    out.sortBy = "updatedAt";
    out.sortDir = "asc";
  }
  if (filter.hasAgentRef === true) out.hasAgentRef = true;
  out.includeCompleted = Boolean(filter.includeCompleted);
  return out;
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

const OPEN: SmartViewFilter = { blockedState: "all", dueWindow: "any", includeCompleted: false };

/** The views everyone has. The overview of a Space uses the same names for the same items. */
export const BUILTIN_SMART_VIEWS: readonly BuiltinSmartViewDef[] = [
  {
    id: "builtin:high_priority",
    name: "High priority",
    description: "Open items with the priority Urgent or High",
    icon: "flame",
    requiresAgents: false,
    filter: { ...OPEN, priorities: ["urgent", "high"] },
  },
  {
    id: "builtin:overdue",
    name: "Overdue",
    description: "Open items whose due date has passed",
    icon: "calendar",
    requiresAgents: false,
    filter: { ...OPEN, dueWindow: "overdue" },
  },
  {
    id: "builtin:due_soon",
    name: "Due in the next 7 days",
    description: "Open items that are due today or in the week after",
    icon: "calendar",
    requiresAgents: false,
    filter: { ...OPEN, dueWindow: "next_7d" },
  },
  {
    id: "builtin:blocked",
    name: "Blocked",
    description: "Open items that can't start before another one is done",
    icon: "lock",
    requiresAgents: false,
    filter: { ...OPEN, blockedState: "blocked" },
  },
  {
    id: "builtin:with_agents",
    name: "With agents",
    description: "Open items that agents have to work on",
    icon: "bot",
    requiresAgents: true,
    filter: { ...OPEN, waitingOn: "agent" },
  },
  {
    id: "builtin:waiting_other",
    name: "Waiting on someone else",
    description: "Open items where the next step is up to another person",
    icon: "clock",
    requiresAgents: false,
    filter: { ...OPEN, waitingOn: "other" },
  },
  {
    id: "builtin:untouched",
    name: "Untouched for a long time",
    description: "Open items in Backlog or Todo that haven't changed for three months",
    icon: "hourglass",
    requiresAgents: false,
    filter: {
      ...OPEN,
      statusGroups: ["backlog", "todo"],
      waitingOn: "none",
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
    filter: { ...OPEN, includeCompleted: true },
  },
];

export const BUILTIN_SMART_VIEW_BY_ID: ReadonlyMap<string, BuiltinSmartViewDef> = new Map(
  BUILTIN_SMART_VIEWS.map((view) => [view.id, view]),
);
