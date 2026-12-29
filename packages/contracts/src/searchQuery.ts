import type { BlockedState, ItemPriority, StatusGroup, WaitingOn } from "./index.ts";
import type {
  ActivityWindow,
  DueWindow,
  EstimateFilter,
  PlannedWindow,
  UpdatedWindow,
} from "./itemFilters.ts";
import { normalizeLabelName } from "./labels.ts";
import { capitalize } from "./words.ts";

export type SearchEntityFilter = "all" | "item" | "page" | "habit";
export type SearchStatusFilter = "all" | "open" | "done";
export type SearchWaitingFilter = WaitingOn | "any" | "none";

export interface SearchSpaceOption {
  id: string;
  slug: string;
  name: string;
}

export interface SearchLabelOption {
  id: string;
  name: string;
  spaceId: string | null;
}

export type SearchFilterChipKey =
  | "space"
  | "entityType"
  | "status"
  | "statusGroup"
  | "priority"
  | "waitingOn"
  | "label"
  | "planned"
  | "due"
  | "estimate"
  | "created"
  | "updated"
  | "completed"
  | "blocked";

export interface SearchFilterChip {
  key: SearchFilterChipKey;
  /** What it means, in plain words. */
  label: string;
  rawToken: string;
  rawTokens?: string[];
}

export interface ParsedSearchQuery {
  textQuery: string;
  spaceId?: string | null;
  spaceIds?: Array<string | null>;
  entityType?: "item" | "page" | "habit";
  status?: "open" | "done";
  statusGroups?: StatusGroup[];
  priority?: ItemPriority;
  priorities?: ItemPriority[];
  waitingOn?: SearchWaitingFilter;
  waitingOnList?: SearchWaitingFilter[];
  labelId?: string;
  labelIds?: string[];
  noLabel?: boolean;
  planned?: PlannedWindow[];
  dueWindows?: DueWindow[];
  estimates?: EstimateFilter[];
  createdWindow?: Exclude<ActivityWindow, "any">;
  updatedWindow?: Exclude<UpdatedWindow, "any">;
  completedWindow?: Exclude<ActivityWindow, "any">;
  blockedState?: Exclude<BlockedState, "all">;
  chips: SearchFilterChip[];
  hasFilters: boolean;
}

const PRIORITY_ALIASES: Record<string, ItemPriority> = {
  p1: "urgent",
  urgent: "urgent",
  p2: "high",
  high: "high",
  p3: "medium",
  medium: "medium",
  med: "medium",
  p4: "low",
  low: "low",
  none: "none",
};

const WAITING_ALIASES: Record<string, SearchWaitingFilter> = {
  me: "me",
  agent: "agent",
  other: "other",
  date: "date",
  later: "date",
  any: "any",
  none: "none",
  nobody: "none",
};

const WAITING_LABELS: Record<SearchWaitingFilter, string> = {
  me: "Needs me",
  agent: "With an agent",
  other: "Waiting on someone else",
  date: "Put off until later",
  any: "Waiting on anyone",
  none: "Waiting on nobody",
};

const STATUS_GROUP_ALIASES: Record<string, StatusGroup> = {
  backlog: "backlog",
  "for-later": "backlog",
  for_later: "backlog",
  todo: "todo",
  "to-do": "todo",
  to_do: "todo",
  started: "in_progress",
  "in-progress": "in_progress",
  in_progress: "in_progress",
  inprogress: "in_progress",
  wip: "in_progress",
  done: "done",
  completed: "done",
  canceled: "canceled",
  cancelled: "canceled",
};

const STATUS_GROUP_LABELS: Record<StatusGroup, string> = {
  backlog: "For later",
  todo: "To do",
  in_progress: "In progress",
  done: "Done",
  canceled: "Canceled",
};

const PLANNED_ALIASES: Record<string, PlannedWindow> = {
  none: "none",
  unscheduled: "none",
  "no-day": "none",
  today: "today_or_before",
  before: "today_or_before",
  past: "today_or_before",
  "today-or-before": "today_or_before",
  week: "this_week",
  "this-week": "this_week",
  this_week: "this_week",
  after: "after_this_week",
  "after-week": "after_this_week",
  "after-this-week": "after_this_week",
  after_this_week: "after_this_week",
  upcoming: "after_this_week",
};

const PLANNED_LABELS: Record<PlannedWindow, string> = {
  none: "Planned: No day",
  today_or_before: "Planned: Today or before",
  this_week: "Planned: This week",
  after_this_week: "Planned: After this week",
};

const DUE_ALIASES: Record<string, DueWindow> = {
  overdue: "overdue",
  late: "overdue",
  today: "today",
  week: "next_7d",
  "7d": "next_7d",
  next7d: "next_7d",
  next_7d: "next_7d",
  "next-7d": "next_7d",
  month: "next_30d",
  "30d": "next_30d",
  next30d: "next_30d",
  next_30d: "next_30d",
  "next-30d": "next_30d",
  any: "has_due",
  yes: "has_due",
  has: "has_due",
  has_due: "has_due",
  none: "none",
};

const DUE_LABELS: Record<DueWindow, string> = {
  overdue: "Due: Overdue",
  today: "Due: Today",
  next_7d: "Due: In the next 7 days",
  next_30d: "Due: In the next 30 days",
  has_due: "Due: Has a due date",
  none: "Due: Has none",
};

const ESTIMATE_ALIASES: Record<string, EstimateFilter> = {
  "15m": "up_to_15m",
  "15": "up_to_15m",
  quick: "up_to_15m",
  short: "up_to_15m",
  up_to_15m: "up_to_15m",
  "1h": "up_to_60m",
  "60m": "up_to_60m",
  "60": "up_to_60m",
  hour: "up_to_60m",
  up_to_60m: "up_to_60m",
  none: "none",
};

const ESTIMATE_LABELS: Record<EstimateFilter, string> = {
  up_to_15m: "Estimate: Up to 15 minutes",
  up_to_60m: "Estimate: Up to an hour",
  none: "Estimate: None",
};

const ACTIVITY_ALIASES: Record<string, Exclude<ActivityWindow, "any">> = {
  today: "today",
  week: "last_7d",
  "7d": "last_7d",
  last_7d: "last_7d",
  "last-7d": "last_7d",
  month: "last_30d",
  "30d": "last_30d",
  last_30d: "last_30d",
  "last-30d": "last_30d",
};

const ACTIVITY_LABELS: Record<Exclude<ActivityWindow, "any">, string> = {
  today: "Today",
  last_7d: "In the last 7 days",
  last_30d: "In the last 30 days",
};

const UPDATED_ALIASES: Record<string, Exclude<UpdatedWindow, "any">> = {
  ...ACTIVITY_ALIASES,
  stale: "not_30d",
  old: "not_30d",
  not_30d: "not_30d",
  "not-30d": "not_30d",
  untouched: "not_30d",
};

const UPDATED_LABELS: Record<Exclude<UpdatedWindow, "any">, string> = {
  today: "Changed: Today",
  last_7d: "Changed: In the last 7 days",
  last_30d: "Changed: In the last 30 days",
  not_30d: "Not changed for 30 days",
};

const priorityLabel = (priority: ItemPriority): string =>
  priority === "none" ? "No priority" : `${capitalize(priority)} priority`;

function normalizeKey(s: string): string {
  return s.trim().toLowerCase();
}

function pushUnique<T>(list: T[], value: T): void {
  if (!list.includes(value)) list.push(value);
}

/**
 * Pure, zero-Zod inline search operator parser shared across `Cmd+K`, CLI `b4work search`,
 * and Core/MCP callers.
 *
 * Supported operators (case-insensitive):
 * - `in:<slug|name|none>` / `space:<slug|name|none>` (repeatable)
 * - `type:item|items|page|pages|habit|habits`
 * - `is:open|done|completed|closed|started|in-progress|todo|backlog|canceled|blocked|unblocked|unscheduled|quick`
 * - `status:backlog|for-later|todo|in-progress|started|done|canceled`
 * - `p:urgent|high|medium|low|none` / `priority:...` / `p1..p4` (repeatable)
 * - `waiting:me|agent|other|date|any|none` (repeatable; ignores `agent` when `allowAgent === false`)
 * - `planned:none|today|before|week|after-week` / `scheduled:...` (repeatable)
 * - `due:overdue|late|today|week|month|any|none` (repeatable)
 * - `estimate:15m|quick|1h|60m|none` / `est:...` (repeatable)
 * - `added:today|week|month` / `created:...`
 * - `changed:today|week|month|stale|not-30d` / `updated:...` / `untouched:30d`
 * - `finished:today|week|month` / `completed:...`
 * - `#<label>` (repeatable) and `label:none` / `no:label`
 */
export function parseSearchQuery(
  raw: string,
  spaces: readonly SearchSpaceOption[] = [],
  labels: readonly SearchLabelOption[] = [],
  options: { allowAgent?: boolean; allowPages?: boolean; allowHabits?: boolean } = {},
): ParsedSearchQuery {
  const allowAgent = options.allowAgent !== false;
  const allowPages = options.allowPages !== false;
  const allowHabits = options.allowHabits !== false;
  const tokens = raw.trim().split(/\s+/).filter(Boolean);

  const spaceIds: Array<string | null> = [];
  let entityType: "item" | "page" | "habit" | undefined;
  let status: "open" | "done" | undefined;
  const statusGroups: StatusGroup[] = [];
  const priorities: ItemPriority[] = [];
  const waitingOnList: SearchWaitingFilter[] = [];
  const planned: PlannedWindow[] = [];
  const dueWindows: DueWindow[] = [];
  const estimates: EstimateFilter[] = [];
  let createdWindow: Exclude<ActivityWindow, "any"> | undefined;
  let updatedWindow: Exclude<UpdatedWindow, "any"> | undefined;
  let completedWindow: Exclude<ActivityWindow, "any"> | undefined;
  let blockedState: Exclude<BlockedState, "all"> | undefined;
  let noLabel = false;
  const pendingLabelTokens: Array<{ raw: string; name: string }> = [];

  const chips: SearchFilterChip[] = [];
  const remaining: string[] = [];

  for (const tok of tokens) {
    const lower = tok.toLowerCase();

    // Bare priority shorthands `p1`..`p4`
    if (/^p[1-4]$/.test(lower)) {
      const mapped = PRIORITY_ALIASES[lower];
      if (mapped) {
        pushUnique(priorities, mapped);
        chips.push({ key: "priority", label: priorityLabel(mapped), rawToken: tok });
        continue;
      }
    }

    // `#label` token (resolved after spaceIds are known so Space-scoped labels narrow cleanly)
    if (tok.startsWith("#") && tok.length > 1 && !tok.includes(":")) {
      const candidate = normalizeLabelName(tok.slice(1));
      const matchesLabel = (l: SearchLabelOption): boolean => {
        const norm = normalizeLabelName(l.name);
        return norm === candidate || norm.replace(/\s+/g, "-") === candidate;
      };
      if (labels.some(matchesLabel)) {
        pendingLabelTokens.push({ raw: tok, name: candidate });
        continue;
      }
    }

    const colonIdx = tok.indexOf(":");
    if (colonIdx > 0 && colonIdx < tok.length - 1) {
      const key = lower.slice(0, colonIdx);
      const val = lower.slice(colonIdx + 1);

      if (key === "in" || key === "space") {
        const matched = spaces.find(
          (s) =>
            normalizeKey(s.slug) === val ||
            normalizeKey(s.name).replace(/\s+/g, "-") === val ||
            normalizeKey(s.name) === val,
        );
        if (matched) {
          pushUnique(spaceIds, matched.id);
          chips.push({ key: "space", label: `In ${matched.name}`, rawToken: tok });
          continue;
        }
        if (val === "none" || val === "intake" || val === "personal") {
          pushUnique(spaceIds, null);
          chips.push({ key: "space", label: "In no Space", rawToken: tok });
          continue;
        }
      }

      if (key === "type") {
        if (val === "item" || val === "items" || val === "task" || val === "tasks") {
          entityType = "item";
          chips.push({ key: "entityType", label: "Items", rawToken: tok });
          continue;
        }
        if ((val === "page" || val === "pages" || val === "doc" || val === "docs") && allowPages) {
          entityType = "page";
          chips.push({ key: "entityType", label: "Pages", rawToken: tok });
          continue;
        }
        if ((val === "habit" || val === "habits") && allowHabits) {
          entityType = "habit";
          chips.push({ key: "entityType", label: "Habits", rawToken: tok });
          continue;
        }
      }

      if (key === "is") {
        if (val === "open") {
          status = "open";
          chips.push({ key: "status", label: "Open", rawToken: tok });
          continue;
        }
        if (val === "done" || val === "completed") {
          status = "done";
          chips.push({ key: "status", label: "Done", rawToken: tok });
          continue;
        }
        if (val === "closed") {
          pushUnique(statusGroups, "done");
          pushUnique(statusGroups, "canceled");
          chips.push({ key: "statusGroup", label: "Done or Canceled", rawToken: tok });
          continue;
        }
        if (val === "blocked") {
          blockedState = "blocked";
          chips.push({ key: "blocked", label: "Only blocked", rawToken: tok });
          continue;
        }
        if (val === "unblocked") {
          blockedState = "unblocked";
          chips.push({ key: "blocked", label: "Without blocked", rawToken: tok });
          continue;
        }
        if (val === "unscheduled") {
          pushUnique(planned, "none");
          chips.push({ key: "planned", label: PLANNED_LABELS.none, rawToken: tok });
          continue;
        }
        if (val === "quick") {
          pushUnique(estimates, "up_to_15m");
          chips.push({ key: "estimate", label: ESTIMATE_LABELS.up_to_15m, rawToken: tok });
          continue;
        }
        const group = STATUS_GROUP_ALIASES[val];
        if (group) {
          pushUnique(statusGroups, group);
          chips.push({ key: "statusGroup", label: STATUS_GROUP_LABELS[group], rawToken: tok });
          continue;
        }
      }

      if (key === "status") {
        const group = STATUS_GROUP_ALIASES[val];
        if (group) {
          pushUnique(statusGroups, group);
          chips.push({ key: "statusGroup", label: STATUS_GROUP_LABELS[group], rawToken: tok });
          continue;
        }
      }

      if (key === "p" || key === "priority") {
        const mapped = PRIORITY_ALIASES[val];
        if (mapped) {
          pushUnique(priorities, mapped);
          chips.push({ key: "priority", label: priorityLabel(mapped), rawToken: tok });
          continue;
        }
      }

      if (key === "waiting" || key === "court") {
        const mapped = WAITING_ALIASES[val];
        if (mapped && (allowAgent || mapped !== "agent")) {
          pushUnique(waitingOnList, mapped);
          chips.push({ key: "waitingOn", label: WAITING_LABELS[mapped], rawToken: tok });
          continue;
        }
      }

      if (key === "planned" || key === "scheduled") {
        const mapped = PLANNED_ALIASES[val];
        if (mapped) {
          pushUnique(planned, mapped);
          chips.push({ key: "planned", label: PLANNED_LABELS[mapped], rawToken: tok });
          continue;
        }
      }

      if (key === "due") {
        const mapped = DUE_ALIASES[val];
        if (mapped) {
          pushUnique(dueWindows, mapped);
          chips.push({ key: "due", label: DUE_LABELS[mapped], rawToken: tok });
          continue;
        }
      }

      if (key === "estimate" || key === "est" || key === "time") {
        const mapped = ESTIMATE_ALIASES[val];
        if (mapped) {
          pushUnique(estimates, mapped);
          chips.push({ key: "estimate", label: ESTIMATE_LABELS[mapped], rawToken: tok });
          continue;
        }
      }

      if (key === "added" || key === "created") {
        const mapped = ACTIVITY_ALIASES[val];
        if (mapped) {
          createdWindow = mapped;
          chips.push({ key: "created", label: `Added: ${ACTIVITY_LABELS[mapped]}`, rawToken: tok });
          continue;
        }
      }

      if (key === "changed" || key === "updated") {
        const mapped = UPDATED_ALIASES[val];
        if (mapped) {
          updatedWindow = mapped;
          chips.push({ key: "updated", label: UPDATED_LABELS[mapped], rawToken: tok });
          continue;
        }
      }

      if (key === "untouched" && (val === "30" || val === "30d" || val === "month")) {
        updatedWindow = "not_30d";
        chips.push({ key: "updated", label: UPDATED_LABELS.not_30d, rawToken: tok });
        continue;
      }

      if (key === "finished" || key === "completed") {
        const mapped = ACTIVITY_ALIASES[val];
        if (mapped) {
          completedWindow = mapped;
          chips.push({
            key: "completed",
            label: `Finished: ${ACTIVITY_LABELS[mapped]}`,
            rawToken: tok,
          });
          continue;
        }
      }

      if ((key === "label" && val === "none") || (key === "no" && val === "label")) {
        noLabel = true;
        chips.push({ key: "label", label: "No label", rawToken: tok });
        continue;
      }
      if (key === "no" && val === "due") {
        pushUnique(dueWindows, "none");
        chips.push({ key: "due", label: DUE_LABELS.none, rawToken: tok });
        continue;
      }
      if (key === "no" && (val === "day" || val === "plan")) {
        pushUnique(planned, "none");
        chips.push({ key: "planned", label: PLANNED_LABELS.none, rawToken: tok });
        continue;
      }
      if (key === "no" && (val === "estimate" || val === "est")) {
        pushUnique(estimates, "none");
        chips.push({ key: "estimate", label: ESTIMATE_LABELS.none, rawToken: tok });
        continue;
      }
    }

    remaining.push(tok);
  }

  let labelId: string | undefined;
  const resolvedLabelIds: string[] = [];
  const matchesLabelName = (l: SearchLabelOption, candidate: string): boolean => {
    const norm = normalizeLabelName(l.name);
    return norm === candidate || norm.replace(/\s+/g, "-") === candidate;
  };
  for (const pendingLabelToken of pendingLabelTokens) {
    const allMatches = labels.filter((l) => matchesLabelName(l, pendingLabelToken.name));
    const scopedMatches =
      spaceIds.length > 0
        ? allMatches.filter((l) => l.spaceId === null || spaceIds.includes(l.spaceId))
        : allMatches;
    const matched = scopedMatches.length > 0 ? scopedMatches : allMatches;
    if (matched.length > 0) {
      const exactInSpace =
        spaceIds.length > 0
          ? matched.find((l) => l.spaceId !== null && spaceIds.includes(l.spaceId))
          : undefined;
      const globalMatch = matched.find((l) => l.spaceId === null);
      const preferred = exactInSpace ?? globalMatch ?? (matched[0] as SearchLabelOption);
      for (const m of matched) pushUnique(resolvedLabelIds, m.id);
      labelId = preferred.id;
      chips.push({ key: "label", label: `#${preferred.name}`, rawToken: pendingLabelToken.raw });
    } else {
      remaining.push(pendingLabelToken.raw);
    }
  }

  // Combine repeated multi-value chips into one clean chip per key (preserving all raw tokens for removal)
  const MULTI_KEYS = new Set<SearchFilterChipKey>([
    "space",
    "statusGroup",
    "priority",
    "waitingOn",
    "label",
    "planned",
    "due",
    "estimate",
  ]);
  const dedupedByKey = new Map<SearchFilterChipKey, SearchFilterChip>();
  for (const ch of chips) {
    const prev = dedupedByKey.get(ch.key);
    const prevTokens = prev?.rawTokens ?? (prev ? [prev.rawToken] : []);
    if (prev && MULTI_KEYS.has(ch.key) && !prev.label.includes(ch.label)) {
      dedupedByKey.set(ch.key, {
        ...ch,
        label: `${prev.label}, ${ch.label}`,
        rawTokens: [...prevTokens, ch.rawToken],
      });
    } else {
      dedupedByKey.set(ch.key, {
        ...ch,
        rawTokens: [...prevTokens, ch.rawToken],
      });
    }
  }
  const finalChips = Array.from(dedupedByKey.values());

  const singleSpaceId = spaceIds.length === 1 ? spaceIds[0] : undefined;
  const singlePriority = priorities.length === 1 ? priorities[0] : undefined;
  const singleWaitingOn = waitingOnList.length === 1 ? waitingOnList[0] : undefined;

  return {
    textQuery: remaining.join(" ").trim(),
    ...(singleSpaceId !== undefined ? { spaceId: singleSpaceId } : {}),
    ...(spaceIds.length > 0 ? { spaceIds } : {}),
    ...(entityType !== undefined ? { entityType } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(statusGroups.length > 0 ? { statusGroups } : {}),
    ...(singlePriority !== undefined ? { priority: singlePriority } : {}),
    ...(priorities.length > 0 ? { priorities } : {}),
    ...(singleWaitingOn !== undefined ? { waitingOn: singleWaitingOn } : {}),
    ...(waitingOnList.length > 0 ? { waitingOnList } : {}),
    ...(labelId !== undefined ? { labelId } : {}),
    ...(resolvedLabelIds.length > 0 ? { labelIds: resolvedLabelIds } : {}),
    ...(noLabel ? { noLabel: true } : {}),
    ...(planned.length > 0 ? { planned } : {}),
    ...(dueWindows.length > 0 ? { dueWindows } : {}),
    ...(estimates.length > 0 ? { estimates } : {}),
    ...(createdWindow !== undefined ? { createdWindow } : {}),
    ...(updatedWindow !== undefined ? { updatedWindow } : {}),
    ...(completedWindow !== undefined ? { completedWindow } : {}),
    ...(blockedState !== undefined ? { blockedState } : {}),
    chips: finalChips,
    hasFilters: finalChips.length > 0,
  };
}
