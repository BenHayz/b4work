import { getLocalDateKey, mondayOf, shiftDateKey } from "./date.ts";
import type {
  BlockedState,
  Item,
  ItemPriority,
  ItemSortBy,
  SortDir,
  SpaceSavedView,
  StatusGroup,
  TableSortKey,
  WaitingOnFilter,
} from "./index.ts";

export const PLANNED_WINDOW_VALUES = [
  "none",
  "today_or_before",
  "this_week",
  "after_this_week",
] as const;
export type PlannedWindow = (typeof PLANNED_WINDOW_VALUES)[number];

export const DUE_WINDOW_VALUES = [
  "overdue",
  "today",
  "next_7d",
  "next_30d",
  "has_due",
  "none",
] as const;
export type DueWindow = (typeof DUE_WINDOW_VALUES)[number];

/** Legacy single-value due window (including `"any"`). */
export type LegacyDueWindow = "any" | "overdue" | "today" | "next_7d";

export const ESTIMATE_FILTER_VALUES = ["up_to_15m", "up_to_60m", "none"] as const;
export type EstimateFilter = (typeof ESTIMATE_FILTER_VALUES)[number];

export const ACTIVITY_WINDOW_VALUES = ["any", "today", "last_7d", "last_30d"] as const;
export type ActivityWindow = (typeof ACTIVITY_WINDOW_VALUES)[number];

export const UPDATED_WINDOW_VALUES = ["any", "today", "last_7d", "last_30d", "not_30d"] as const;
export type UpdatedWindow = (typeof UPDATED_WINDOW_VALUES)[number];

export const PLANNED_WINDOWS: ReadonlyArray<{ value: PlannedWindow; label: string }> = [
  { value: "none", label: "No day" },
  { value: "today_or_before", label: "Today or before" },
  { value: "this_week", label: "This week" },
  { value: "after_this_week", label: "After this week" },
];

export const DUE_WINDOWS: ReadonlyArray<{ value: DueWindow; label: string }> = [
  { value: "overdue", label: "Overdue" },
  { value: "today", label: "Today" },
  { value: "next_7d", label: "In the next 7 days" },
  { value: "next_30d", label: "In the next 30 days" },
  { value: "has_due", label: "Has a due date" },
  { value: "none", label: "Has none" },
];

export const ESTIMATE_FILTERS: ReadonlyArray<{ value: EstimateFilter; label: string }> = [
  { value: "up_to_15m", label: "Up to 15 minutes" },
  { value: "up_to_60m", label: "Up to an hour" },
  { value: "none", label: "None" },
];

export const ACTIVITY_WINDOWS: ReadonlyArray<{
  value: Exclude<ActivityWindow, "any">;
  label: string;
}> = [
  { value: "today", label: "Today" },
  { value: "last_7d", label: "In the last 7 days" },
  { value: "last_30d", label: "In the last 30 days" },
];

export const UPDATED_WINDOWS: ReadonlyArray<{
  value: Exclude<UpdatedWindow, "any">;
  label: string;
}> = [
  { value: "today", label: "Today" },
  { value: "last_7d", label: "In the last 7 days" },
  { value: "last_30d", label: "In the last 30 days" },
  { value: "not_30d", label: "Not changed for 30 days" },
];

export const BLOCKED_STATES: ReadonlyArray<{
  value: Exclude<BlockedState, "all">;
  label: string;
}> = [
  { value: "blocked", label: "Only blocked" },
  { value: "unblocked", label: "Without blocked" },
];

export type WaitingOnQueryValue = WaitingOnFilter | "any";

/**
 * One unified item filter shape shared by Space filters, Space saved views, cross-Space Views,
 * Search, and the server query engine so every screen agrees on what each filter means.
 */
export interface UnifiedItemFilter {
  filterText?: string;
  spaceIds?: ReadonlyArray<string | null>;
  projectIds?: readonly string[];
  statusIds?: readonly string[];
  statusGroups?: readonly StatusGroup[];
  priorities?: readonly ItemPriority[];
  waitingOn?: readonly WaitingOnQueryValue[];
  labelIds?: readonly string[];
  noLabel?: boolean;
  planned?: readonly PlannedWindow[];
  dueWindows?: readonly DueWindow[];
  dueBefore?: string;
  dueAfter?: string;
  estimates?: readonly EstimateFilter[];
  createdWindow?: ActivityWindow;
  updatedWindow?: UpdatedWindow;
  completedWindow?: ActivityWindow;
  untouchedDays?: number;
  unscheduled?: boolean;
  hasAgentRef?: boolean;
  blockedState?: BlockedState;
  includeCompleted?: boolean;
}

export interface ResolvedItemListQuery {
  spaceId?: string | null | Array<string | null>;
  projectId?: string | null | string[];
  statusId?: string[];
  statusGroup?: StatusGroup[];
  titleContains?: string;
  priority?: ItemPriority[];
  waitingOn?: WaitingOnQueryValue[];
  labelId?: string[];
  noLabel?: boolean;
  planned?: PlannedWindow[];
  dueWindow?: DueWindow[];
  dueBefore?: string;
  dueAfter?: string;
  estimate?: EstimateFilter[];
  createdFrom?: string;
  createdTo?: string;
  updatedFrom?: string;
  updatedTo?: string;
  updatedBefore?: string;
  completedFrom?: string;
  completedTo?: string;
  unscheduled?: boolean;
  blockedOnly?: boolean;
  unblockedOnly?: boolean;
  hasAgentRef?: boolean;
  topLevelOnly?: boolean;
  includeCompleted?: boolean;
  archivedOnly?: boolean;
  date?: string;
  sortBy?: ItemSortBy;
  sortDir?: SortDir;
}

/**
 * Inclusive calendar date bounds for a due-date window.
 * "In the next 7 days" is 7 calendar days including today (`today .. today + 6`),
 * and "In the next 30 days" is 30 calendar days including today (`today .. today + 29`).
 */
export function dueDatesOf(
  window: DueWindow | "any",
  todayKey: string,
): { dueAfter?: string; dueBefore?: string } {
  switch (window) {
    case "overdue":
      return { dueBefore: shiftDateKey(todayKey, -1) };
    case "today":
      return { dueAfter: todayKey, dueBefore: todayKey };
    case "next_7d":
      return { dueAfter: todayKey, dueBefore: shiftDateKey(todayKey, 6) };
    case "next_30d":
      return { dueAfter: todayKey, dueBefore: shiftDateKey(todayKey, 29) };
    default:
      return {};
  }
}

/** Monday–Sunday week bounds for `planned` filters. */
export function plannedBoundsOf(todayKey: string): {
  todayKey: string;
  weekStart: string;
  weekEnd: string;
} {
  const weekStart = mondayOf(todayKey);
  return { todayKey, weekStart, weekEnd: shiftDateKey(weekStart, 6) };
}

/** Inclusive local date bounds for "today", "in the last 7 days", or "in the last 30 days". */
export function activityDatesOf(
  window: ActivityWindow,
  todayKey: string,
): { from?: string; to?: string } {
  switch (window) {
    case "today":
      return { from: todayKey, to: todayKey };
    case "last_7d":
      return { from: shiftDateKey(todayKey, -6), to: todayKey };
    case "last_30d":
      return { from: shiftDateKey(todayKey, -29), to: todayKey };
    default:
      return {};
  }
}

/** Date bounds for the Changed / Not changed filter. */
export function updatedDatesOf(
  window: UpdatedWindow | undefined,
  todayKey: string,
  untouchedDays?: number,
): { updatedFrom?: string; updatedTo?: string; updatedBefore?: string } {
  if (untouchedDays !== undefined) {
    return { updatedBefore: shiftDateKey(todayKey, -untouchedDays) };
  }
  if (!window || window === "any") return {};
  if (window === "not_30d") {
    return { updatedBefore: shiftDateKey(todayKey, -30) };
  }
  const { from, to } = activityDatesOf(window, todayKey);
  return {
    ...(from ? { updatedFrom: from } : {}),
    ...(to ? { updatedTo: to } : {}),
  };
}

const DEADLINE_ONLY_DUE_WINDOWS = new Set<DueWindow>(["overdue", "today", "next_7d", "next_30d"]);

/**
 * Whether a filter explicitly asks for finished or closed items (via Finished, How far: Done/Canceled,
 * or a closed Space status), so those items still appear even when Show completed is off.
 */
export function filterExplicitlyAsksForClosed(
  filter: UnifiedItemFilter,
  closedStatusIds?: ReadonlySet<string>,
): boolean {
  if (filter.completedWindow && filter.completedWindow !== "any") return true;
  if (filter.statusGroups?.some((g) => g === "done" || g === "canceled")) return true;
  if (closedStatusIds && filter.statusIds?.some((id) => closedStatusIds.has(id))) return true;
  return false;
}

/**
 * Whether closed (done/canceled) items are allowed through this filter.
 * - Finished and How far: Done/Canceled (or closed Space statuses) always include closed items.
 * - Active deadline windows (overdue/today/next 7d/next 30d alone) and Only blocked exclude closed items.
 * - Otherwise `includeCompleted` decides.
 */
export function filterIncludesClosed(
  filter: UnifiedItemFilter,
  closedStatusIds?: ReadonlySet<string>,
): boolean {
  if (filterExplicitlyAsksForClosed(filter, closedStatusIds)) return true;
  if (!filter.includeCompleted) return false;
  if (filter.blockedState === "blocked") return false;
  const due = filter.dueWindows ?? [];
  if (due.length > 0 && due.every((w) => DEADLINE_ONLY_DUE_WINDOWS.has(w))) return false;
  return true;
}

function isRangeDueWindow(w: DueWindow): boolean {
  return w === "overdue" || w === "today" || w === "next_7d" || w === "next_30d";
}

/**
 * Translates any unified item filter into `listItems` query parameters.
 * Used by Views, Space lists/tables/boards, Calendar, and MCP so all agree on every rule.
 */
export function resolveItemFilterToListQuery(
  filter: UnifiedItemFilter,
  todayKey: string,
  options: {
    archivedOnly?: boolean;
    closedStatusIds?: ReadonlySet<string>;
    sortBy?: ItemSortBy | null;
    sortDir?: SortDir;
  } = {},
): ResolvedItemListQuery {
  const out: ResolvedItemListQuery = {};
  if (options.archivedOnly) {
    out.archivedOnly = true;
    out.includeCompleted = true;
    if (options.sortBy) {
      out.sortBy = options.sortBy;
      out.sortDir = options.sortDir ?? "asc";
    }
    return out;
  }

  const trimmedText = filter.filterText?.trim();
  if (trimmedText) out.titleContains = trimmedText;

  if (filter.spaceIds && filter.spaceIds.length > 0) {
    out.spaceId = filter.spaceIds.length === 1 ? filter.spaceIds[0] : [...filter.spaceIds];
  }
  if (filter.projectIds && filter.projectIds.length > 0) {
    out.projectId = [...filter.projectIds];
  }
  if (filter.statusIds && filter.statusIds.length > 0) {
    out.statusId = [...filter.statusIds];
    out.topLevelOnly = true;
  }
  if (filter.statusGroups && filter.statusGroups.length > 0) {
    out.statusGroup = [...filter.statusGroups];
  }
  if (filter.priorities && filter.priorities.length > 0) {
    out.priority = [...filter.priorities];
  }
  if (filter.waitingOn && filter.waitingOn.length > 0) {
    out.waitingOn = [...filter.waitingOn];
  }
  if (filter.labelIds && filter.labelIds.length > 0) {
    out.labelId = [...filter.labelIds];
  }
  if (filter.noLabel) {
    out.noLabel = true;
  }
  if (filter.planned && filter.planned.length > 0) {
    out.planned = [...filter.planned];
    out.date = todayKey;
  } else if (filter.unscheduled !== undefined) {
    out.unscheduled = filter.unscheduled;
  }

  const dueWindows = filter.dueWindows ?? [];
  if (dueWindows.length === 1 && dueWindows[0] && isRangeDueWindow(dueWindows[0])) {
    const { dueAfter, dueBefore } = dueDatesOf(dueWindows[0], todayKey);
    if (dueAfter) out.dueAfter = dueAfter;
    if (dueBefore) out.dueBefore = dueBefore;
  } else if (dueWindows.length > 0) {
    out.dueWindow = [...dueWindows];
    out.date = todayKey;
  } else {
    if (filter.dueAfter) out.dueAfter = filter.dueAfter;
    if (filter.dueBefore) out.dueBefore = filter.dueBefore;
  }

  if (filter.estimates && filter.estimates.length > 0) {
    out.estimate = [...filter.estimates];
  }

  if (filter.createdWindow && filter.createdWindow !== "any") {
    const { from, to } = activityDatesOf(filter.createdWindow, todayKey);
    if (from) out.createdFrom = from;
    if (to) out.createdTo = to;
  }

  const updatedBounds = updatedDatesOf(filter.updatedWindow, todayKey, filter.untouchedDays);
  if (updatedBounds.updatedFrom) out.updatedFrom = updatedBounds.updatedFrom;
  if (updatedBounds.updatedTo) out.updatedTo = updatedBounds.updatedTo;
  if (updatedBounds.updatedBefore) out.updatedBefore = updatedBounds.updatedBefore;

  if (filter.completedWindow && filter.completedWindow !== "any") {
    const { from, to } = activityDatesOf(filter.completedWindow, todayKey);
    if (from) out.completedFrom = from;
    if (to) out.completedTo = to;
  }

  if (filter.blockedState === "blocked") out.blockedOnly = true;
  if (filter.blockedState === "unblocked") out.unblockedOnly = true;
  if (filter.hasAgentRef === true) out.hasAgentRef = true;

  out.includeCompleted = filterIncludesClosed(filter, options.closedStatusIds);

  if (options.sortBy) {
    out.sortBy = options.sortBy;
    out.sortDir = options.sortDir ?? "asc";
  } else if (filter.untouchedDays !== undefined || filter.updatedWindow === "not_30d") {
    out.sortBy = "updatedAt";
    out.sortDir = "asc";
  }

  return out;
}

/** Local YYYY-MM-DD date key for an ISO timestamp (matching SQLite `startOfDay` comparisons). */
function isoToLocalDateKey(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return getLocalDateKey(dt);
}

/** Whether a single `DueWindow` matches an item's `dueAt` calendar day. */
export function matchesDueWindow(
  dueKey: string | null,
  window: DueWindow,
  todayKey: string,
): boolean {
  switch (window) {
    case "overdue":
      return dueKey !== null && dueKey < todayKey;
    case "today":
      return dueKey === todayKey;
    case "next_7d":
      return dueKey !== null && dueKey >= todayKey && dueKey <= shiftDateKey(todayKey, 6);
    case "next_30d":
      return dueKey !== null && dueKey >= todayKey && dueKey <= shiftDateKey(todayKey, 29);
    case "has_due":
      return dueKey !== null;
    case "none":
      return dueKey === null;
  }
}

/** Whether a single `PlannedWindow` matches an item's `scheduledFor` date key. */
export function matchesPlannedWindow(
  scheduledFor: string | null,
  window: PlannedWindow,
  todayKey: string,
): boolean {
  const { weekStart, weekEnd } = plannedBoundsOf(todayKey);
  switch (window) {
    case "none":
      return scheduledFor === null;
    case "today_or_before":
      return scheduledFor !== null && scheduledFor <= todayKey;
    case "this_week":
      return scheduledFor !== null && scheduledFor >= weekStart && scheduledFor <= weekEnd;
    case "after_this_week":
      return scheduledFor !== null && scheduledFor > weekEnd;
  }
}

/** Whether a single `EstimateFilter` matches an item's `estimatedMinutes`. */
export function matchesEstimateFilter(
  estimatedMinutes: number | null,
  choice: EstimateFilter,
): boolean {
  switch (choice) {
    case "up_to_15m":
      return estimatedMinutes !== null && estimatedMinutes <= 15;
    case "up_to_60m":
      return estimatedMinutes !== null && estimatedMinutes <= 60;
    case "none":
      return estimatedMinutes === null;
  }
}

/**
 * Browser-side predicate matching the exact semantics of `resolveItemFilterToListQuery` + SQL
 * `listItems`. Parity-tested directly against SQLite in `itemFilters.test.ts`.
 */
export function matchesItemFilter(
  item: Item,
  filter: UnifiedItemFilter,
  known: {
    todayKey: string;
    statusGroupById?: ReadonlyMap<string, StatusGroup>;
    closedStatusIds?: ReadonlySet<string>;
    activeBlockerCounts?: Record<string, number>;
  },
): boolean {
  const { todayKey } = known;

  const text = filter.filterText?.trim().toLowerCase() ?? "";
  if (text && !item.title.toLowerCase().includes(text)) return false;

  if (filter.spaceIds && filter.spaceIds.length > 0) {
    if (!filter.spaceIds.includes(item.spaceId)) return false;
  }

  if (filter.projectIds && filter.projectIds.length > 0) {
    const matchesProject = filter.projectIds.some((id) =>
      id === "none" ? (item.projectId ?? null) === null : item.projectId === id,
    );
    if (!matchesProject) return false;
  }

  if (filter.statusIds && filter.statusIds.length > 0) {
    if (item.parentId !== null || !filter.statusIds.includes(item.statusId ?? "")) return false;
  }

  const effectiveStatusGroup: StatusGroup | null =
    (item.statusId ? known.statusGroupById?.get(item.statusId) : undefined) ??
    (item.statusId === null ? (item.completedAt !== null ? "done" : "todo") : null);

  if (filter.statusGroups && filter.statusGroups.length > 0) {
    if (!effectiveStatusGroup || !filter.statusGroups.includes(effectiveStatusGroup)) return false;
  }

  if (filter.priorities && filter.priorities.length > 0) {
    if (!filter.priorities.includes(item.priority)) return false;
  }

  if (filter.waitingOn && filter.waitingOn.length > 0) {
    const matchesWaiting = filter.waitingOn.some((who) => {
      if (who === "any") return item.waitingOn !== null;
      if (who === "none") return item.waitingOn === null;
      return item.waitingOn === who;
    });
    if (!matchesWaiting) return false;
  }

  const labelIds = filter.labelIds ?? [];
  const noLabel = Boolean(filter.noLabel);
  if (labelIds.length > 0 || noLabel) {
    const matchesLabel =
      (noLabel && item.labelIds.length === 0) ||
      (labelIds.length > 0 && item.labelIds.some((id) => labelIds.includes(id)));
    if (!matchesLabel) return false;
  }

  if (filter.planned && filter.planned.length > 0) {
    if (!filter.planned.some((w) => matchesPlannedWindow(item.scheduledFor, w, todayKey))) {
      return false;
    }
  } else if (filter.unscheduled !== undefined) {
    if (filter.unscheduled !== (item.scheduledFor === null)) return false;
  }

  const dueKey = item.dueAt ? item.dueAt.slice(0, 10) : null;
  if (filter.dueWindows && filter.dueWindows.length > 0) {
    if (!filter.dueWindows.some((w) => matchesDueWindow(dueKey, w, todayKey))) return false;
  } else {
    if (filter.dueAfter && (dueKey === null || dueKey < filter.dueAfter)) return false;
    if (filter.dueBefore && (dueKey === null || dueKey > filter.dueBefore)) return false;
  }

  if (filter.estimates && filter.estimates.length > 0) {
    if (!filter.estimates.some((choice) => matchesEstimateFilter(item.estimatedMinutes, choice))) {
      return false;
    }
  }

  if (filter.createdWindow && filter.createdWindow !== "any") {
    const { from, to } = activityDatesOf(filter.createdWindow, todayKey);
    const createdDay = isoToLocalDateKey(item.createdAt);
    if (from && createdDay < from) return false;
    if (to && createdDay > to) return false;
  }

  const updatedBounds = updatedDatesOf(filter.updatedWindow, todayKey, filter.untouchedDays);
  if (updatedBounds.updatedFrom || updatedBounds.updatedTo || updatedBounds.updatedBefore) {
    const updatedDay = isoToLocalDateKey(item.updatedAt);
    if (updatedBounds.updatedFrom && updatedDay < updatedBounds.updatedFrom) return false;
    if (updatedBounds.updatedTo && updatedDay > updatedBounds.updatedTo) return false;
    if (updatedBounds.updatedBefore && updatedDay > updatedBounds.updatedBefore) return false;
  }

  if (filter.completedWindow && filter.completedWindow !== "any") {
    if (item.completedAt === null) return false;
    const { from, to } = activityDatesOf(filter.completedWindow, todayKey);
    const completedDay = isoToLocalDateKey(item.completedAt);
    if (from && completedDay < from) return false;
    if (to && completedDay > to) return false;
  }

  const isClosed =
    item.completedAt !== null ||
    effectiveStatusGroup === "done" ||
    effectiveStatusGroup === "canceled" ||
    Boolean(known.closedStatusIds?.has(item.statusId ?? ""));

  if (!filterIncludesClosed(filter, known.closedStatusIds) && isClosed) {
    return false;
  }

  const isBlocked = !isClosed && (known.activeBlockerCounts?.[item.id] ?? 0) > 0;
  if (filter.blockedState === "blocked" && !isBlocked) return false;
  if (filter.blockedState === "unblocked" && isBlocked) return false;

  if (filter.hasAgentRef === true && !(item.agentRef && item.agentRef.trim() !== "")) {
    return false;
  }

  return true;
}

const VALID_SAVED_STATUS_GROUPS = new Set<string>([
  "backlog",
  "todo",
  "in_progress",
  "done",
  "canceled",
]);
const VALID_SAVED_PRIORITIES = new Set<string>(["urgent", "high", "medium", "low", "none"]);
const VALID_SAVED_WAITING = new Set<string>(["me", "agent", "other", "date", "none"]);
const VALID_SAVED_PLANNED = new Set<string>(PLANNED_WINDOW_VALUES);
const VALID_SAVED_DUE = new Set<string>(DUE_WINDOW_VALUES);
const VALID_SAVED_ESTIMATES = new Set<string>(ESTIMATE_FILTER_VALUES);
const VALID_SAVED_ACTIVITY = new Set<string>(ACTIVITY_WINDOW_VALUES);
const VALID_SAVED_UPDATED = new Set<string>(UPDATED_WINDOW_VALUES);
const VALID_SAVED_BLOCKED = new Set<string>(["all", "blocked", "unblocked"]);
const VALID_SAVED_SORT_KEYS = new Set<string>([
  "title",
  "status",
  "priority",
  "waitingOn",
  "scheduledFor",
  "dueAt",
]);

function readValidArray<T extends string>(raw: unknown, allowed?: ReadonlySet<string>): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.length > 0 && (!allowed || allowed.has(entry))) {
      out.push(entry as T);
    }
  }
  return out;
}

function legacySingleToList<T extends string>(raw: unknown, allowed?: ReadonlySet<string>): T[] {
  if (typeof raw !== "string" || raw.length === 0 || raw === "all") return [];
  return !allowed || allowed.has(raw) ? [raw as T] : [];
}

/**
 * Pure Zod-free reader for `Space.settings.savedViews` (safe for browser bundles under strict CSP).
 * Upgrades legacy pre-#98 saved views (`dueWindow`, `hideBlocked`, single-value `*Filter` keys)
 * to the canonical `SpaceSavedView` shape.
 */
export function readSpaceSavedViews(settings: Record<string, unknown>): SpaceSavedView[] {
  if (!Array.isArray(settings.savedViews)) return [];
  const seenIds = new Set<string>();
  const views: SpaceSavedView[] = [];
  for (const entry of settings.savedViews) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!id || id.length > 64 || !name || name.length > 60 || seenIds.has(id)) continue;
    seenIds.add(id);

    const statusIds =
      raw.statusIds !== undefined
        ? readValidArray<string>(raw.statusIds)
        : legacySingleToList<string>(raw.statusFilter);
    const priorities =
      raw.priorities !== undefined
        ? readValidArray<ItemPriority>(raw.priorities, VALID_SAVED_PRIORITIES)
        : legacySingleToList<ItemPriority>(raw.priorityFilter, VALID_SAVED_PRIORITIES);
    const waitingOn =
      raw.waitingOn !== undefined
        ? readValidArray<WaitingOnFilter>(raw.waitingOn, VALID_SAVED_WAITING)
        : legacySingleToList<WaitingOnFilter>(raw.waitingFilter, VALID_SAVED_WAITING);
    const labelIds =
      raw.labelIds !== undefined
        ? readValidArray<string>(raw.labelIds)
        : legacySingleToList<string>(raw.labelFilter);
    const dueWindows =
      raw.dueWindows !== undefined
        ? readValidArray<DueWindow>(raw.dueWindows, VALID_SAVED_DUE)
        : typeof raw.dueWindow === "string" &&
            raw.dueWindow !== "any" &&
            VALID_SAVED_DUE.has(raw.dueWindow)
          ? [raw.dueWindow as DueWindow]
          : [];
    const blockedState: BlockedState =
      typeof raw.blockedState === "string" && VALID_SAVED_BLOCKED.has(raw.blockedState)
        ? (raw.blockedState as BlockedState)
        : raw.hideBlocked === true
          ? "unblocked"
          : "all";
    const sortKey: TableSortKey =
      typeof raw.sortKey === "string" && VALID_SAVED_SORT_KEYS.has(raw.sortKey)
        ? (raw.sortKey as TableSortKey)
        : "status";

    views.push({
      id,
      name,
      filterText: typeof raw.filterText === "string" ? raw.filterText.slice(0, 200) : "",
      statusIds,
      statusGroups: readValidArray<StatusGroup>(raw.statusGroups, VALID_SAVED_STATUS_GROUPS),
      priorities,
      waitingOn,
      labelIds,
      noLabel: raw.noLabel === true,
      projectIds: readValidArray<string>(raw.projectIds),
      cycleIds: readValidArray<string>(raw.cycleIds),
      planned: readValidArray<PlannedWindow>(raw.planned, VALID_SAVED_PLANNED),
      dueWindows,
      estimates: readValidArray<EstimateFilter>(raw.estimates, VALID_SAVED_ESTIMATES),
      createdWindow:
        typeof raw.createdWindow === "string" && VALID_SAVED_ACTIVITY.has(raw.createdWindow)
          ? (raw.createdWindow as ActivityWindow)
          : "any",
      updatedWindow:
        typeof raw.updatedWindow === "string" && VALID_SAVED_UPDATED.has(raw.updatedWindow)
          ? (raw.updatedWindow as UpdatedWindow)
          : "any",
      completedWindow:
        typeof raw.completedWindow === "string" && VALID_SAVED_ACTIVITY.has(raw.completedWindow)
          ? (raw.completedWindow as ActivityWindow)
          : "any",
      blockedState,
      showCompleted: typeof raw.showCompleted === "boolean" ? raw.showCompleted : true,
      sortKey,
      sortAsc: typeof raw.sortAsc === "boolean" ? raw.sortAsc : true,
    });
    if (views.length >= 20) break;
  }
  return views;
}
