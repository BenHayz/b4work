import type { ItemPriority, WaitingOn } from "./index.ts";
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

export interface SearchFilterChip {
  key: "space" | "entityType" | "status" | "priority" | "waitingOn" | "label";
  /** What it means, in plain words. */
  label: string;
  rawToken: string;
  rawTokens?: string[];
}

export interface ParsedSearchQuery {
  textQuery: string;
  spaceId?: string | null;
  entityType?: "item" | "page" | "habit";
  status?: "open" | "done";
  priority?: ItemPriority;
  waitingOn?: SearchWaitingFilter;
  labelId?: string;
  labelIds?: string[];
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
  any: "any",
  none: "none",
};

const WAITING_LABELS: Record<SearchWaitingFilter, string> = {
  me: "Needs me",
  agent: "With an agent",
  other: "Waiting on someone else",
  date: "Put off until later",
  any: "Waiting on anyone",
  none: "Waiting on nobody",
};

const priorityLabel = (priority: ItemPriority): string =>
  priority === "none" ? "No priority" : `${capitalize(priority)} priority`;

function normalizeKey(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * Pure, zero-Zod inline search operator parser shared across `Cmd+K`, CLI `b4work search`,
 * and Core/MCP callers.
 *
 * Supported operators (case-insensitive):
 * - `in:<slug|name|none>` / `space:<slug|name|none>`
 * - `type:item|items|page|pages|habit|habits`
 * - `is:open|done|completed`
 * - `p:urgent|high|medium|low|none` / `priority:...` / `p1..p4`
 * - `waiting:me|agent|other|date|any|none` (ignores `agent` when `allowAgent === false`)
 * - `#<label>`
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

  let spaceId: string | null | undefined;
  let entityType: "item" | "page" | "habit" | undefined;
  let status: "open" | "done" | undefined;
  let priority: ItemPriority | undefined;
  let waitingOn: SearchWaitingFilter | undefined;
  const pendingLabelTokens: Array<{ raw: string; name: string }> = [];

  const chips: SearchFilterChip[] = [];
  const remaining: string[] = [];

  for (const tok of tokens) {
    const lower = tok.toLowerCase();

    // Bare priority shorthands `p1`..`p4`
    if (/^p[1-4]$/.test(lower)) {
      const mapped = PRIORITY_ALIASES[lower];
      if (mapped) {
        priority = mapped;
        chips.push({ key: "priority", label: priorityLabel(mapped), rawToken: tok });
        continue;
      }
    }

    // `#label` token (resolved after spaceId is known so Space-scoped labels narrow cleanly; supports hyphenated multi-word labels)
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
          spaceId = matched.id;
          chips.push({ key: "space", label: `In ${matched.name}`, rawToken: tok });
          continue;
        }
        if (val === "none" || val === "intake" || val === "personal") {
          spaceId = null;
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
        if (val === "done" || val === "completed" || val === "closed") {
          status = "done";
          chips.push({ key: "status", label: "Done", rawToken: tok });
          continue;
        }
      }

      if (key === "p" || key === "priority") {
        const mapped = PRIORITY_ALIASES[val];
        if (mapped) {
          priority = mapped;
          chips.push({ key: "priority", label: priorityLabel(mapped), rawToken: tok });
          continue;
        }
      }

      if (key === "waiting" || key === "court") {
        const mapped = WAITING_ALIASES[val];
        if (mapped && (allowAgent || mapped !== "agent")) {
          waitingOn = mapped;
          chips.push({ key: "waitingOn", label: WAITING_LABELS[mapped], rawToken: tok });
          continue;
        }
      }
    }

    remaining.push(tok);
  }

  let labelId: string | undefined;
  let labelIds: string[] | undefined;
  const matchesLabelName = (l: SearchLabelOption, candidate: string): boolean => {
    const norm = normalizeLabelName(l.name);
    return norm === candidate || norm.replace(/\s+/g, "-") === candidate;
  };
  for (const pendingLabelToken of pendingLabelTokens) {
    const allMatches = labels.filter((l) => matchesLabelName(l, pendingLabelToken.name));
    const scopedMatches =
      spaceId !== undefined
        ? allMatches.filter((l) => l.spaceId === spaceId || l.spaceId === null)
        : allMatches;
    const matched = scopedMatches.length > 0 ? scopedMatches : allMatches;
    if (matched.length > 0) {
      const exactInSpace =
        spaceId !== undefined ? matched.find((l) => l.spaceId === spaceId) : undefined;
      const globalMatch = matched.find((l) => l.spaceId === null);
      const preferred = exactInSpace ?? globalMatch ?? (matched[0] as SearchLabelOption);
      const resolvedIds = Array.from(new Set(matched.map((l) => l.id)));
      labelId = preferred.id;
      labelIds = resolvedIds;
      chips.push({ key: "label", label: `#${preferred.name}`, rawToken: pendingLabelToken.raw });
    } else {
      remaining.push(pendingLabelToken.raw);
    }
  }

  // Deduplicate chips by key (keep last value per key, preserving all matched raw tokens for clean removal)
  const dedupedByKey = new Map<SearchFilterChip["key"], SearchFilterChip>();
  for (const ch of chips) {
    const prev = dedupedByKey.get(ch.key);
    const prevTokens = prev?.rawTokens ?? (prev ? [prev.rawToken] : []);
    dedupedByKey.set(ch.key, {
      ...ch,
      rawTokens: [...prevTokens, ch.rawToken],
    });
  }
  const finalChips = Array.from(dedupedByKey.values());

  return {
    textQuery: remaining.join(" ").trim(),
    ...(spaceId !== undefined ? { spaceId } : {}),
    ...(entityType !== undefined ? { entityType } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    ...(labelId !== undefined ? { labelId } : {}),
    ...(labelIds !== undefined ? { labelIds } : {}),
    chips: finalChips,
    hasFilters: finalChips.length > 0,
  };
}
