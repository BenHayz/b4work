import {
  agentRefName,
  type EventLogEntry,
  type FieldChange,
  formatDuration,
  type HistoryEntry,
  type RepeatRule,
  readItemLinks,
  readItemStartTime,
  type StatusGroup,
} from "@b4work/contracts";
import { COLORS } from "@b4work/contracts/labels";
import { formatRepeatRuleDescription } from "@b4work/contracts/recurrence";
import {
  STATUS_KINDS,
  subtaskStatusName,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import {
  computeLineDiff,
  extractPureAppend,
  formatLineDiffSummary,
} from "@b4work/contracts/textDiff";
import { countOf } from "@b4work/contracts/words";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { deepEqual, isStashedFieldKey, makeStashedFieldKey } from "./mappers.ts";
import { listAllFieldDefinitions } from "./spaces.ts";
import { diffText, excerpts, isTextEdit } from "./textEdit.ts";

// Changes in words, for the History page and for the proposals waiting to be approved

export const FIELD_LABELS: Record<string, string> = {
  title: "Title",
  description: "Notes",
  spaceId: "Space",
  statusId: "Status",
  priority: "Priority",
  scheduledFor: "Scheduled",
  startTime: "Time",
  dueAt: "Due date",
  estimatedMinutes: "Estimate",
  daySlot: "Time of day",
  waitingOn: "Waiting on",
  waitingNote: "What for",
  agentRef: "Agent",
  projectId: "List",
  cycleId: "Cycle",
  parentId: "Part of",
  labelIds: "Labels",
  completedAt: "Completed",
  archivedAt: "Archived",
  contentMd: "Content",
  pinned: "Pinned",
  dateKey: "Date",
  name: "Name",
  repoPath: "Project folder",
  color: "Color",
  group: "Kind",
  defaultStatusId: "New items start with",
  settings: "Settings",
  agentInstructions: "Instructions for agents",
  itemTemplates: "Templates",
  savedViews: "Views",
  requests: "Dates of requests",
  subtaskStatuses: "Nested item statuses",
  targetDate: "Target date",
  startDate: "Start",
  endDate: "End",
  status: "Status",
  blockedByIds: "Blocked by",
  repeatRule: "Repeat",
  fields: "Custom fields",
  question: "Question",
  summary: "Summary",
  mode: "Mode",
  type: "Type",
  kind: "Kind",
  body: "Comment",
  cadence: "Cadence",
  targetPerWeek: "Days per week",
  targetHistory: "Days per week",
  breaks: "Breaks",
  dailyTarget: "Daily goal",
  unit: "Unit",
  value: "Amount",
  externalRef: "External ref",
  meta: "Metadata",
  linkedItemId: "Linked item",
  itemId: "Item",
  note: "Note",
  addLabelIds: "Add labels",
  removeLabelIds: "Remove labels",
  addLinks: "Link",
  removeLinkUrls: "Remove link",
  clearLinks: "Links",
  takeover: "Take over from another agent",
  allowBlocked: "Start while blocked",
  key: "Key",
  label: "Name",
  options: "Options",
  template: "Template",
  statuses: "Statuses",
  labels: "Labels",
  templates: "Templates",
  instructions: "Instructions for agents",
  subtasks: "Subtasks",
  isDefault: "New items start with",
  plannedMinutes: "Planned length",
  actualMinutes: "Focus time",
  pausedAt: "Paused",
  pausedMs: "Break time",
  checkedInAt: "Check-in",
};

export const GONE = "(deleted)";

const LONG_TEXTS = new Set(["description", "contentMd", "agentInstructions"]);
export const LONG_TEXT_CLIP = 120;

export function clipText(raw: string, maxLen = 72): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

/** Shows a link with its full address (never clipped), alongside its title if it has one. */
export function formatItemLinkDisplay(link: { url: string; title?: string }): string {
  const url = link.url.trim();
  const title = link.title?.trim();
  return title ? `${title} (${url})` : url;
}

const NAME_QUERIES = {
  space: "SELECT name, id AS space_id FROM spaces WHERE id = ? AND deleted_at IS NULL",
  project: "SELECT name, space_id FROM projects WHERE id = ? AND deleted_at IS NULL",
  status: "SELECT name, space_id FROM statuses WHERE id = ?",
  label: "SELECT name, space_id FROM labels WHERE id = ? AND deleted_at IS NULL",
  cycle: "SELECT name, space_id FROM cycles WHERE id = ? AND deleted_at IS NULL",
  item: "SELECT title AS name, space_id FROM items WHERE id = ? AND deleted_at IS NULL",
} as const;

const HIDDEN_ENTITY_NAMES: Record<keyof typeof NAME_QUERIES, string> = {
  space: "Another Space",
  project: "Another project",
  status: "Another status",
  label: "Another label",
  cycle: "Another cycle",
  item: "Another item",
};

function isSpaceVisible(spaceId: string | null, scope: AgentSpaceScope): boolean {
  return spaceId === null ? scope.allowsGlobal : scope.allowedSpaceIds.includes(spaceId);
}

/** Gives the name that belongs to an id. */
export type NameOf = (kind: keyof typeof NAME_QUERIES, id: string) => string;

export function nameLookup(ctx: CoreContext, agentSpaceScope?: AgentSpaceScope): NameOf {
  const cache = new Map<string, string>();
  return (kind, id) => {
    const cacheKey = `${kind}:${id}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;
    const row = ctx.conn.db.prepare(NAME_QUERIES[kind]).get(id) as
      | { name: string; space_id: string | null }
      | undefined;
    let resolved: string;
    if (!row) {
      resolved = GONE;
    } else if (
      agentSpaceScope &&
      !(kind === "label" && row.space_id === null) &&
      !isSpaceVisible(row.space_id, agentSpaceScope)
    ) {
      resolved = HIDDEN_ENTITY_NAMES[kind];
    } else {
      resolved = row.name;
    }
    cache.set(cacheKey, resolved);
    return resolved;
  };
}

/** Formats statuses by their plain subtask kind ("To do", "In progress", "Done", "Canceled"). */
export function subtaskStatusLookup(
  ctx: CoreContext,
  base: NameOf,
  agentSpaceScope?: AgentSpaceScope,
): NameOf {
  const cache = new Map<string, string>();
  return (kind, id) => {
    if (kind !== "status") return base(kind, id);
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    const row = ctx.conn.db
      .prepare('SELECT name, "group", space_id FROM statuses WHERE id = ?')
      .get(id) as { name: string; group: StatusGroup; space_id: string } | undefined;
    const resolved = !row
      ? GONE
      : agentSpaceScope && !isSpaceVisible(row.space_id, agentSpaceScope)
        ? HIDDEN_ENTITY_NAMES.status
        : usesSpaceStatusesForSubtasks(ctx.getSpace(row.space_id))
          ? row.name
          : subtaskStatusName(row.group);
    cache.set(id, resolved);
    return resolved;
  };
}

function formatDueAt(raw: string): string {
  return raw.trim().slice(0, 10);
}

export function formatFieldValue(key: string, val: unknown, nameOf: NameOf): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? "Yes" : "No";
  if (typeof val === "number") {
    if (key === "estimatedMinutes") return `~${formatDuration(val)}`;
    if (key === "plannedMinutes" || key === "actualMinutes") return formatDuration(val);
    if (key === "pausedMs") return formatDuration(Math.round(val / 60_000));
    return String(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (key === "daySlot") {
      if (trimmed === "morning") return "Morning";
      if (trimmed === "afternoon") return "Afternoon";
      if (trimmed === "evening") return "Evening";
    }
    if (key === "template") {
      if (trimmed === "project") return "Project";
      if (trimmed === "life_area") return "Life area";
      if (trimmed === "habits") return "Routines and habits";
      if (trimmed === "blank") return "Blank";
    }
    if (key === "subtaskStatuses") {
      if (trimmed === "space") return "Space statuses";
      if (trimmed === "plain") return "Simple steps";
    }
    if (key === "spaceId") return nameOf("space", trimmed);
    if (key === "statusId" || key === "defaultStatusId") return nameOf("status", trimmed);
    if (key === "group") return STATUS_KINDS.find((kind) => kind.group === trimmed)?.name ?? null;
    if (key === "color") {
      return COLORS.find(({ value }) => value === trimmed.toLowerCase())?.name ?? "Another color";
    }
    if (key === "projectId") return nameOf("project", trimmed);
    if (key === "cycleId") return nameOf("cycle", trimmed);
    if (key === "kind") {
      if (trimmed === "list") return "List";
      if (trimmed === "project") return "Project";
    }
    if (key === "status") {
      if (trimmed === "planned") return "Planned";
      if (trimmed === "active") return "Active";
      if (trimmed === "paused") return "Paused";
      if (trimmed === "done") return "Done";
      if (trimmed === "canceled") return "Canceled";
    }
    if (key === "parentId" || key === "linkedItemId" || key === "itemId") {
      return nameOf("item", trimmed);
    }
    if (key === "completedAt") return "Done";
    if (key === "archivedAt") return "Archived";
    if (key === "dueAt") return formatDueAt(trimmed);
    if (key === "agentRef") return clipText(agentRefName(trimmed));
    if (key === "waitingOn") {
      if (trimmed === "me") return "Me";
      if (trimmed === "agent") return "Agent";
      if (trimmed === "other") return "Someone else";
      if (trimmed === "date") return "A later date";
    }
    if (LONG_TEXTS.has(key)) return clipText(trimmed, LONG_TEXT_CLIP);
    return clipText(trimmed);
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return "None";
    if (key === "options") return clipText(val.join(", "));
    if (key === "breaks") {
      const parts = val
        .filter((v): v is { from?: unknown; to?: unknown } => Boolean(v && typeof v === "object"))
        .map((b) => {
          const from = typeof b.from === "string" ? b.from : "";
          const to = typeof b.to === "string" ? b.to : null;
          if (!from) return "";
          return to ? `${from} – ${to}` : `from ${from}`;
        })
        .filter(Boolean);
      return parts.length > 0 ? clipText(parts.join(", ")) : "None";
    }
    if (key === "itemTemplates" || key === "savedViews") {
      return clipText(val.map((each) => String(asRecord(each).name)).join(", "));
    }
    if (key === "labelIds" || key === "addLabelIds" || key === "removeLabelIds") {
      const names = val
        .filter((v): v is string => typeof v === "string")
        .map((id) => nameOf("label", id));
      if (names.length === 0) return "None";
      const shown = names.slice(0, 4).join(", ");
      return names.length > 4 ? `${shown} +${names.length - 4}` : shown;
    }
    if (key === "blockedByIds") {
      const names = val
        .filter((v): v is string => typeof v === "string")
        .map((id) => clipText(nameOf("item", id), 24));
      if (names.length === 0) return "None";
      const shown = names.slice(0, 3).join(", ");
      return names.length > 3 ? `${shown} +${names.length - 3}` : shown;
    }
    return countOf(val.length, "item");
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    if (key === "repeatRule") {
      const rule = val as RepeatRule;
      return formatRepeatRuleDescription({ ...rule, interval: rule.interval ?? 1 });
    }
    if (key === "requests") return "Chosen";
    if (key === "meta" && Array.isArray(rec.links)) {
      const parsedLinks = readItemLinks(rec);
      return parsedLinks.length > 0 ? parsedLinks.map(formatItemLinkDisplay).join(", ") : "None";
    }
    const keys = Object.keys(rec);
    if (keys.length === 0) return null;
    return `{${keys.slice(0, 3).join(", ")}${keys.length > 3 ? ", …" : ""}}`;
  }
  return clipText(String(val));
}

/** Both sides of a long text, or a plain-language multi-place summary when an excerpt would hide changes. */
function describeTextChange(
  was: unknown,
  is: unknown,
): { before: string | null; after: string | null; labelOverride?: string } {
  const beforeText = isTextEdit(was) ? was.text : String(was ?? "");
  const afterText = isTextEdit(is) ? is.text : String(is ?? "");

  if (beforeText.trim().length > 0) {
    const appended = extractPureAppend(beforeText, afterText);
    if (appended !== null) {
      return {
        labelOverride: "Adds",
        before: null,
        after: clipText(appended, LONG_TEXT_CLIP) || null,
      };
    }

    const lineDiff = computeLineDiff(beforeText, afterText);
    const summary = formatLineDiffSummary(lineDiff);
    const edit =
      isTextEdit(was) && isTextEdit(is)
        ? { before: was, after: is }
        : diffText(beforeText, afterText);
    const [rawBefore, rawAfter] = excerpts(edit.before, edit.after);
    const singleBefore = rawBefore.replace(/\s+/g, " ").trim();
    const singleAfter = rawAfter.replace(/\s+/g, " ").trim();
    const excerptClipped =
      singleBefore.length > LONG_TEXT_CLIP || singleAfter.length > LONG_TEXT_CLIP;
    const isMultiLine = beforeText.includes("\n") || afterText.includes("\n");

    if (
      summary !== null &&
      (lineDiff.places > 1 ||
        lineDiff.removed > 1 ||
        lineDiff.added > 1 ||
        excerptClipped ||
        (isMultiLine && (lineDiff.removed === 0 || lineDiff.added === 0)))
    ) {
      return { before: null, after: summary };
    }
    return {
      before: clipText(rawBefore, LONG_TEXT_CLIP) || null,
      after: clipText(rawAfter, LONG_TEXT_CLIP) || null,
    };
  }

  const edit =
    isTextEdit(was) && isTextEdit(is)
      ? { before: was, after: is }
      : diffText(beforeText, afterText);
  const [before, after] = excerpts(edit.before, edit.after);
  return {
    before: clipText(before, LONG_TEXT_CLIP) || null,
    after: clipText(after, LONG_TEXT_CLIP) || null,
  };
}

const MAX_INLINE_COMMENT = 400;

/** Full before/after for ordinary comments, or an excerpt around the edit for very long ones. */
function describeCommentChange(
  was: unknown,
  is: unknown,
): { before: string | null; after: string | null } {
  const beforeText = (isTextEdit(was) ? was.text : String(was ?? "")).trim();
  const afterText = (isTextEdit(is) ? is.text : String(is ?? "")).trim();
  if (beforeText.length <= MAX_INLINE_COMMENT && afterText.length <= MAX_INLINE_COMMENT) {
    return { before: beforeText || null, after: afterText || null };
  }
  const edit =
    isTextEdit(was) && isTextEdit(is)
      ? { before: was, after: is }
      : diffText(beforeText, afterText);
  const [rawBefore, rawAfter] = excerpts(edit.before, edit.after);
  return {
    before: clipText(rawBefore, MAX_INLINE_COMMENT) || null,
    after: clipText(rawAfter, MAX_INLINE_COMMENT) || null,
  };
}

export function pushChangedField(
  fields: FieldChange[],
  key: string,
  beforeRaw: unknown,
  afterRaw: unknown,
  nameOf: NameOf,
): void {
  const normBefore = beforeRaw === undefined ? null : beforeRaw;
  const normAfter = afterRaw === undefined ? null : afterRaw;
  if (deepEqual(normBefore, normAfter)) return;

  let labelOverride: string | undefined;
  let before: string | null;
  let after: string | null;
  if (key === "body") {
    const desc = describeCommentChange(normBefore, normAfter);
    before = desc.before;
    after = desc.after;
  } else if (LONG_TEXTS.has(key)) {
    const desc = describeTextChange(normBefore, normAfter);
    before = desc.before;
    after = desc.after;
    labelOverride = desc.labelOverride;
  } else {
    before = formatFieldValue(key, normBefore, nameOf);
    after = formatFieldValue(key, normAfter, nameOf);
  }
  if (key === "dueAt" && before === after) return;
  if (before === after) {
    after = after ? `${after} (changed)` : "(changed)";
  }
  fields.push({
    field: key,
    label: labelOverride ?? FIELD_LABELS[key] ?? key,
    before,
    after,
  });
}

/** Resolves custom field labels for a Space, including soft-deleted fields as historical fallback. */
function resolveFieldLabels(
  ctx: CoreContext,
  spaceId: string | null,
  at?: string,
  agentSpaceScope?: AgentSpaceScope,
): Map<string, string> {
  if (!spaceId) return new Map();
  if (agentSpaceScope && !isSpaceVisible(spaceId, agentSpaceScope)) return new Map();
  const byKey = new Map<
    string,
    Array<{ label: string; createdAt: string; deletedAt: string | null }>
  >();
  for (const def of listAllFieldDefinitions(ctx, spaceId)) {
    const list = byKey.get(def.key);
    const entry = { label: def.label, createdAt: def.createdAt, deletedAt: def.deletedAt };
    if (list) list.push(entry);
    else byKey.set(def.key, [entry]);
  }
  const labels = new Map<string, string>();
  for (const [key, defs] of byKey) {
    if (defs.length === 1) {
      const only = defs[0];
      if (only) labels.set(key, only.label);
      continue;
    }
    const aliveAt = at
      ? defs.find((d) => d.createdAt <= at && (d.deletedAt === null || d.deletedAt > at))
      : undefined;
    const active = defs.find((d) => d.deletedAt === null);
    const chosen = aliveAt ?? active ?? defs[0];
    if (chosen) labels.set(key, chosen.label);
  }
  return labels;
}

/** Finds the Space an item lived in before and after an event, so History keeps historical field names. */
export function resolveItemSpaceAtEvent(
  ctx: CoreContext,
  event: EventLogEntry,
): { spaceBefore: string | null; spaceAfter: string | null } {
  if (event.patchAfter && "spaceId" in event.patchAfter) {
    const spaceAfter = (event.patchAfter.spaceId as string | null) ?? null;
    const spaceBefore =
      event.patchBefore && "spaceId" in event.patchBefore
        ? ((event.patchBefore.spaceId as string | null) ?? null)
        : spaceAfter;
    return { spaceBefore, spaceAfter };
  }
  if (event.entityType === "item") {
    const historical = ctx.conn.db
      .prepare(
        `SELECT json_extract(patch_after_json, '$.spaceId') AS space_id
         FROM event_log
         WHERE entity_type = 'item'
           AND entity_id = ?
           AND seq <= ?
           AND patch_after_json IS NOT NULL
           AND json_type(patch_after_json, '$.spaceId') IS NOT NULL
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(event.entityId, event.seq) as { space_id: string | null } | undefined;
    if (historical) {
      const sid = historical.space_id ?? null;
      return { spaceBefore: sid, spaceAfter: sid };
    }
  }
  const item = ctx.conn.db.prepare("SELECT space_id FROM items WHERE id = ?").get(event.entityId) as
    | { space_id: string | null }
    | undefined;
  const sid = item?.space_id ?? null;
  return { spaceBefore: sid, spaceAfter: sid };
}

/** Finds whether an item was a subtask before and after an event, so History uses plain status kinds. */
function resolveItemSubtaskAtEvent(
  ctx: CoreContext,
  event: EventLogEntry,
): { isSubtaskBefore: boolean; isSubtaskAfter: boolean } {
  const hasBefore = Boolean(event.patchBefore && "parentId" in event.patchBefore);
  const hasAfter = Boolean(event.patchAfter && "parentId" in event.patchAfter);
  if (hasBefore && hasAfter) {
    return {
      isSubtaskBefore: event.patchBefore?.parentId != null,
      isSubtaskAfter: event.patchAfter?.parentId != null,
    };
  }

  let historicalParent: string | null | undefined;
  if (event.entityType === "item") {
    const row = ctx.conn.db
      .prepare(
        `SELECT json_extract(patch_after_json, '$.parentId') AS parent_id
         FROM event_log
         WHERE entity_type = 'item'
           AND entity_id = ?
           AND seq < ?
           AND patch_after_json IS NOT NULL
           AND json_type(patch_after_json, '$.parentId') IS NOT NULL
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(event.entityId, event.seq) as { parent_id: string | null } | undefined;
    if (row !== undefined) {
      historicalParent = row.parent_id ?? null;
    }
  }
  if (historicalParent === undefined) {
    const item = ctx.conn.db
      .prepare("SELECT parent_id FROM items WHERE id = ?")
      .get(event.entityId) as { parent_id: string | null } | undefined;
    historicalParent = item?.parent_id ?? null;
  }

  const isSubtaskBefore = hasBefore
    ? event.patchBefore?.parentId != null
    : historicalParent !== null;
  const isSubtaskAfter = hasAfter ? event.patchAfter?.parentId != null : isSubtaskBefore;
  return { isSubtaskBefore, isSubtaskAfter };
}

/** One line per custom field, named by its label rather than its key. */
export function pushCustomFieldChanges(
  ctx: CoreContext,
  fields: FieldChange[],
  spaceId: string | null,
  current: Record<string, unknown>,
  values: unknown,
  nameOf: NameOf,
  opts?: { at?: string; spaceBefore?: string | null; agentSpaceScope?: AgentSpaceScope },
): void {
  if (!values || typeof values !== "object") return;
  const nextRecord = values as Record<string, unknown>;
  const spaceBefore = opts?.spaceBefore;

  if (spaceBefore !== undefined && spaceBefore !== spaceId) {
    // Item moved Spaces: ignore internal stashed/remapped keys and only report real value edits
    const labelsBefore = resolveFieldLabels(ctx, spaceBefore, opts?.at, opts?.agentSpaceScope);
    const labelsAfter = resolveFieldLabels(ctx, spaceId, opts?.at, opts?.agentSpaceScope);

    const beforeByLower = new Map<string, { key: string; label: string; value: unknown }>();
    for (const [key, prev] of Object.entries(current)) {
      if (isStashedFieldKey(key) || prev === null || prev === undefined) continue;
      if (
        spaceBefore !== null &&
        deepEqual(nextRecord[makeStashedFieldKey(spaceBefore, key)], prev)
      ) {
        continue;
      }
      const label = labelsBefore.get(key) ?? key;
      beforeByLower.set(label.trim().toLowerCase(), { key, label, value: prev });
    }

    const afterByLower = new Map<string, { key: string; label: string; value: unknown }>();
    for (const [key, next] of Object.entries(nextRecord)) {
      if (isStashedFieldKey(key) || next === null || next === undefined) continue;
      if (spaceId !== null && deepEqual(current[makeStashedFieldKey(spaceId, key)], next)) {
        continue;
      }
      const label = labelsAfter.get(key) ?? key;
      afterByLower.set(label.trim().toLowerCase(), { key, label, value: next });
    }

    for (const lower of new Set([...beforeByLower.keys(), ...afterByLower.keys()])) {
      const b = beforeByLower.get(lower);
      const a = afterByLower.get(lower);
      const prev = b?.value ?? null;
      const next = a?.value ?? null;
      if (deepEqual(prev, next)) continue;
      fields.push({
        field: `fields.${a?.key ?? b?.key ?? lower}`,
        label: a?.label ?? b?.label ?? lower,
        before: formatFieldValue("", prev, nameOf),
        after: formatFieldValue("", next, nameOf),
      });
    }
    return;
  }

  const labels = resolveFieldLabels(ctx, spaceId, opts?.at, opts?.agentSpaceScope);
  for (const [key, next] of Object.entries(nextRecord)) {
    if (isStashedFieldKey(key)) continue;
    const previous = current[key] ?? null;
    if (deepEqual(previous, next)) continue;
    fields.push({
      field: `fields.${key}`,
      label: labels.get(key) ?? key,
      before: formatFieldValue("", previous, nameOf),
      after: formatFieldValue("", next, nameOf),
    });
  }
}

/** Fields with a name that people never see or change themselves. */
export const NOT_IN_HISTORY = new Set([
  "key",
  "kind",
  "externalRef",
  "targetHistory",
  "finishedSummary",
  "pausedAt",
  "checkedInAt",
]);

/**
 * What a change did to each field. Only fields with a name count: the rest are for B4Work itself,
 * such as the position in a list.
 */
export function describeEventChanges(
  ctx: CoreContext,
  event: EventLogEntry,
  nameOf: NameOf,
  subtaskNameOf: NameOf,
  agentSpaceScope?: AgentSpaceScope,
): FieldChange[] {
  const { patchBefore, patchAfter } = event;
  if (!patchBefore || !patchAfter) return [];
  const changes: FieldChange[] = [];

  for (const key of new Set([...Object.keys(patchBefore), ...Object.keys(patchAfter)])) {
    const label = FIELD_LABELS[key];
    const was = patchBefore[key] ?? null;
    const is = patchAfter[key] ?? null;
    if (!label || NOT_IN_HISTORY.has(key) || deepEqual(was, is)) continue;

    const add = (before: string | null, after: string | null, name = label) => {
      if (before !== after) changes.push({ field: key, label: name, before, after });
    };
    if (key === "statusId" && event.entityType === "item") {
      const { isSubtaskBefore, isSubtaskAfter } = resolveItemSubtaskAtEvent(ctx, event);
      if (isSubtaskBefore || isSubtaskAfter) {
        add(
          formatFieldValue("statusId", was, isSubtaskBefore ? subtaskNameOf : nameOf),
          formatFieldValue("statusId", is, isSubtaskAfter ? subtaskNameOf : nameOf),
        );
      } else {
        pushChangedField(changes, key, was, is, nameOf);
      }
    } else if (key === "fields") {
      const { spaceBefore, spaceAfter } = resolveItemSpaceAtEvent(ctx, event);
      const current = asRecord(was);
      const next = { ...asRecord(is) };
      for (const field of Object.keys(current)) next[field] ??= null;
      pushCustomFieldChanges(ctx, changes, spaceAfter, current, next, nameOf, {
        at: event.createdAt,
        spaceBefore,
        agentSpaceScope,
      });
    } else if (key === "meta") {
      // Links and clock time are the parts of it that people see and change
      const links = (meta: unknown) =>
        formatFieldValue("meta", { links: asRecord(meta).links ?? [] }, nameOf);
      add(links(was), links(is), "Links");
      const prevTime = readItemStartTime(asRecord(was));
      const nextTime = readItemStartTime(asRecord(is));
      if (prevTime !== nextTime) {
        changes.push({ field: "startTime", label: "Time", before: prevTime, after: nextTime });
      }
    } else if (key === "settings") {
      const [before, after] = [asRecord(was), asRecord(is)];
      for (const part of Object.keys({ ...before, ...after })) {
        if (part in FIELD_LABELS)
          pushChangedField(changes, part, before[part], after[part], nameOf);
      }
    } else if (key === "completedAt") {
      // Moving to a finished status says it already
      if (!("statusId" in patchAfter)) add(was ? "Done" : "Open", is ? "Done" : "Open", "State");
    } else if (key === "archivedAt") {
      add(was ? "Archived" : "Active", is ? "Archived" : "Active", "State");
    } else if (key === "spaceId" && event.entityType === "label") {
      add(
        typeof was === "string" ? formatFieldValue("spaceId", was, nameOf) : "All Spaces",
        typeof is === "string" ? formatFieldValue("spaceId", is, nameOf) : "All Spaces",
      );
    } else {
      pushChangedField(changes, key, was, is, nameOf);
    }
  }
  return changes;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

/** Batch-loads parent titles for item and comment history entries without N+1 queries. */
export function loadHistoryParentTitles(
  ctx: CoreContext,
  events: readonly EventLogEntry[],
  agentSpaceScope?: AgentSpaceScope,
): Map<string, string> {
  const itemIds = new Set<string>();
  const commentIds = new Set<string>();
  const explicitParentIds = new Set<string>();

  for (const event of events) {
    if (event.redacted) continue;
    if (event.entityType === "item") {
      if (event.patchAfter && "parentId" in event.patchAfter) {
        if (typeof event.patchAfter.parentId === "string" && event.patchAfter.parentId) {
          explicitParentIds.add(event.patchAfter.parentId);
        }
      } else {
        itemIds.add(event.entityId);
      }
    } else if (event.entityType === "comment") {
      commentIds.add(event.entityId);
    }
  }

  const canExposeParent = (spaceId: string | null, deletedAt: string | null): boolean =>
    !agentSpaceScope || (deletedAt === null && isSpaceVisible(spaceId, agentSpaceScope));

  const currentParentByItemId = new Map<string, string>();
  if (itemIds.size > 0) {
    const rows = ctx.conn.db
      .prepare(
        `SELECT i.id, p.title AS parent_title, p.space_id AS parent_space_id, p.deleted_at AS parent_deleted_at
         FROM items i
         JOIN items p ON p.id = i.parent_id
         WHERE i.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(Array.from(itemIds))) as Array<{
      id: string;
      parent_title: string;
      parent_space_id: string | null;
      parent_deleted_at: string | null;
    }>;
    for (const row of rows) {
      if (canExposeParent(row.parent_space_id, row.parent_deleted_at)) {
        currentParentByItemId.set(row.id, row.parent_title);
      }
    }
  }

  const parentByCommentId = new Map<string, string>();
  if (commentIds.size > 0) {
    const rows = ctx.conn.db
      .prepare(
        `SELECT c.id, p.title AS parent_title, p.space_id AS parent_space_id, p.deleted_at AS parent_deleted_at
         FROM item_comments c
         JOIN items i ON i.id = c.item_id
         JOIN items p ON p.id = i.parent_id
         WHERE c.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(Array.from(commentIds))) as Array<{
      id: string;
      parent_title: string;
      parent_space_id: string | null;
      parent_deleted_at: string | null;
    }>;
    for (const row of rows) {
      if (canExposeParent(row.parent_space_id, row.parent_deleted_at)) {
        parentByCommentId.set(row.id, row.parent_title);
      }
    }
  }

  const titleByParentId = new Map<string, string>();
  if (explicitParentIds.size > 0) {
    const rows = ctx.conn.db
      .prepare(
        "SELECT id, title, space_id, deleted_at FROM items WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(Array.from(explicitParentIds))) as Array<{
      id: string;
      title: string;
      space_id: string | null;
      deleted_at: string | null;
    }>;
    for (const row of rows) {
      if (canExposeParent(row.space_id, row.deleted_at)) {
        titleByParentId.set(row.id, row.title);
      }
    }
  }

  const parentTitleByEventId = new Map<string, string>();
  for (const event of events) {
    if (event.redacted) continue;
    let title: string | undefined;
    if (event.entityType === "item") {
      if (event.patchAfter && "parentId" in event.patchAfter) {
        if (typeof event.patchAfter.parentId === "string" && event.patchAfter.parentId) {
          title = titleByParentId.get(event.patchAfter.parentId);
        }
      } else {
        title = currentParentByItemId.get(event.entityId);
      }
    } else if (event.entityType === "comment") {
      title = parentByCommentId.get(event.entityId);
    }
    if (title) parentTitleByEventId.set(event.id, title);
  }
  return parentTitleByEventId;
}

export function toHistoryEntries(
  ctx: CoreContext,
  events: EventLogEntry[],
  options?: { agentSpaceScope?: AgentSpaceScope },
): HistoryEntry[] {
  const scope = options?.agentSpaceScope;
  const nameOf = nameLookup(ctx, scope);
  const subtaskNameOf = subtaskStatusLookup(ctx, nameOf, scope);
  const parentTitles = loadHistoryParentTitles(ctx, events, scope);
  return events.map((event) => {
    const { patchBefore, patchAfter, ...entry } = event;
    const hasDetails = !event.redacted && (patchBefore !== null || patchAfter !== null);
    const parentTitle = parentTitles.get(event.id);
    return {
      ...entry,
      changes: describeEventChanges(ctx, event, nameOf, subtaskNameOf, scope),
      ...(parentTitle ? { parentTitle } : {}),
      hasDetails,
    };
  });
}
