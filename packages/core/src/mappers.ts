import { randomBytes } from "node:crypto";
import {
  type Actor,
  type Cycle,
  type CycleFinishedSummary,
  type CycleStatus,
  type DaySlot,
  type EventLogEntry,
  type FieldDefinition,
  type FieldType,
  type GlobalModuleMode,
  type Habit,
  type HabitBreak,
  type HabitTargetHistoryEntry,
  type Item,
  type ItemComment,
  type ItemCommentKind,
  type ItemPriority,
  type ItemSource,
  type ItemType,
  type Label,
  type ModuleConfigRecord,
  type ModuleId,
  type Page,
  type PageKind,
  type PageRevision,
  type Proposal,
  type ProposalStatus,
  type RepeatRule,
  readSavedViews,
  type Space,
  type SpaceList,
  type SpaceTemplate,
  type StandingOrder,
  type StandingOrderCommandId,
  type Status,
  type StatusGroup,
  type WaitingOn,
} from "@b4work/contracts";
import { normalizeHabitBreaks, normalizeHabitTargetHistory } from "@b4work/contracts/habits";
import { B4WorkError } from "./errors.ts";
import { isTextEdit } from "./textEdit.ts";

// ---------------------------------------------------------------------------
// Raw SQLite row shapes
// ---------------------------------------------------------------------------

export interface SpaceRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  template: string;
  repo_path: string | null;
  position: number;
  settings_json: string;
  version: number;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StatusRow {
  id: string;
  space_id: string;
  group: string;
  name: string;
  color: string;
  position: number;
  is_default: number;
}

export interface FieldDefinitionRow {
  id: string;
  space_id: string;
  key: string;
  label: string;
  type: string;
  options_json: string;
  position: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface HabitRow {
  id: string;
  space_id: string;
  title: string;
  description: string;
  target_per_week: number;
  target_history_json?: string;
  position?: string;
  breaks_json?: string;
  daily_target?: number | null;
  unit?: string;
  color: string;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface HabitEntryRow {
  id: string;
  habit_id: string;
  date_key: string;
  completed: number;
  value?: number | null;
  note: string;
  created_at: string;
  updated_at: string;
}

export interface PageRevisionRow {
  id: string;
  page_id: string;
  version: number;
  title: string;
  content_md: string;
  actor_type: string;
  actor_id: string;
  created_at: string;
}

export interface ListRow {
  id: string;
  space_id: string;
  slug: string;
  name: string;
  description: string;
  color: string;
  position: string;
  settings_json: string;
  version: number;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CycleRow {
  id: string;
  space_id: string;
  name: string;
  description: string;
  start_date: string;
  end_date: string;
  status: string;
  finished_summary_json?: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProposalRow {
  id: string;
  space_id: string | null;
  thread_id: string | null;
  kind: string;
  command_id: string;
  title: string;
  payload_json: string;
  status: string;
  requested_by: string;
  resolved_by: string | null;
  idempotency_key: string | null;
  tainted: number;
  based_on_item_id?: string | null;
  result_json: string | null;
  error: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface StandingOrderRow {
  id: string;
  name: string;
  enabled: number;
  command_id: string;
  space_id: string | null;
  actor_id: string | null;
  max_per_hour: number;
  created_at: string;
  updated_at: string;
}

export interface LabelRow {
  id: string;
  space_id: string | null;
  name: string;
  color: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ItemRow {
  id: string;
  space_id: string;
  type: string;
  title: string;
  description: string;
  status_id: string | null;
  priority: string;
  waiting_on: string | null;
  waiting_note: string | null;
  agent_ref: string | null;
  repeat_rule_json: string | null;
  list_id: string;
  cycle_id: string | null;
  label_ids_json: string;
  blocked_by_ids_json: string;
  scheduled_for: string | null;
  due_at: string | null;
  estimated_minutes: number | null;
  day_slot: string | null;
  parent_id: string | null;
  parent_title?: string | null;
  position: string;
  sibling_position?: string | null;
  fields_json: string;
  meta_json: string;
  source: string;
  external_ref: string | null;
  version: number;
  completed_at: string | null;
  archived_at: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PageRow {
  id: string;
  space_id: string;
  list_id?: string | null;
  kind: string;
  date_key: string | null;
  title: string;
  content_md: string;
  linked_item_id: string | null;
  version: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ModuleConfigRow {
  id: string;
  module_id: string;
  space_id: string | null;
  global_mode: string | null;
  space_enabled: number | null;
  settings_json: string;
  updated_at: string;
}

export interface EventRow {
  seq: number;
  id: string;
  batch_id: string | null;
  actor_type: string;
  actor_id: string;
  thread_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  summary: string;
  patch_before_json: string | null;
  patch_after_json: string | null;
  undoes_seq: number | null;
  redacted_at: string | null;
  schema_version: number;
  created_at: string;
}

export interface ItemCommentRow {
  id: string;
  item_id: string;
  actor_type: string;
  actor_id: string;
  kind: string;
  body: string;
  thread_id: string | null;
  deleted_at: string | null;
  edited_at: string | null;
  created_at: string;
  updated_at: string;
}

export const REVERSIBLE_ACTIONS = new Set([
  "item.created",
  "item.updated",
  "item.deleted",
  "item.restored",
  "comment.created",
  "comment.updated",
  "comment.deleted",
  "page.created",
  "page.updated",
  "page.deleted",
  "page.restored",
  "space.created",
  "space.updated",
  "space.deleted",
  "space.restored",
  "list.created",
  "list.updated",
  "list.deleted",
  "list.restored",
  "lists.reordered",
  "project.created",
  "project.updated",
  "project.deleted",
  "project.restored",
  "projects.reordered",
  "status.created",
  "status.updated",
  "status.deleted",
  "field_def.created",
  "field_def.updated",
  "field_def.deleted",
  "habit.created",
  "habit.updated",
  "habit.deleted",
  "habit.restored",
  "habit.reordered",
  "habit.logged",
  "habit_entries.imported",
  "cycle.created",
  "cycle.updated",
  "cycle.deleted",
  "cycle.restored",
  "label.created",
  "label.updated",
  "label.deleted",
  "focus.started",
  "focus.paused",
  "focus.resumed",
  "focus.checked_in",
  "focus.extended",
  "focus.completed",
  "focus.canceled",
  "focus.updated",
  "focus.deleted",
  "focus.logged_manual",
  "focus.imported",
  "smart_view.created",
  "smart_view.updated",
  "smart_view.deleted",
  "page_template.created",
  "page_template.updated",
  "page_template.deleted",
  "module.updated",
  "preset.applied",
  "today.reordered",
  "spaces.reordered",
  "pin.added",
  "pin.removed",
  "pins.reordered",
  "event.undone",
]);

/** Actions whose older events had `patchBefore: null` and therefore cannot be reversed. */
const REQUIRES_BEFORE_PATCH_FOR_UNDO = new Set([
  "today.reordered",
  "spaces.reordered",
  "lists.reordered",
  "projects.reordered",
  "pin.added",
  "pin.removed",
  "pins.reordered",
]);

export function isReversibleEvent(
  action: string,
  patchBeforeJson: string | null,
  redactedAt?: string | null,
): boolean {
  if (redactedAt !== null && redactedAt !== undefined) return false;
  if (!REVERSIBLE_ACTIONS.has(action)) return false;
  if (REQUIRES_BEFORE_PATCH_FOR_UNDO.has(action) && !patchBeforeJson) return false;
  return true;
}

export interface NonUndoableActionMeta {
  label: string;
  linkPath: string;
  linkLabel: string;
}

/**
 * Every non-reversible event action emitted in B4Work, with a human label and the page where
 * it can be reviewed or changed instead of pressing ⌘Z.
 */
export const NON_UNDOABLE_USER_ACTIONS: Readonly<Record<string, NonUndoableActionMeta>> = {
  "proposal.created": {
    label: "Request",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "proposal.executed": {
    label: "Approval",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "proposal.failed": {
    label: "Failed approval",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "proposal.rejected": {
    label: "Rejected request",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "standing_order.created": {
    label: "Auto-approval rule",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "standing_order.updated": {
    label: "Auto-approval rule",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "standing_order.deleted": {
    label: "Auto-approval rule",
    linkPath: "/agents",
    linkLabel: "Open Agents",
  },
  "routine.updated": {
    label: "Routine setting",
    linkPath: "/settings/general",
    linkLabel: "Open Settings",
  },
  "routine.ran": {
    label: "Routine run",
    linkPath: "/settings/general",
    linkLabel: "Open Settings",
  },
  "backup.restored": {
    label: "Restored backup",
    linkPath: "/settings/backups",
    linkLabel: "Open Backups",
  },
};

// ---------------------------------------------------------------------------
// Safe Helpers & Row Mappers
// ---------------------------------------------------------------------------

/** The IDs that start like this: from the first text on, and before the second. */
export function toIdRange(idPrefix: string): [from: string, before: string] {
  const from = idPrefix.trim().toLowerCase();
  if (!/^[0-9a-f-]{6,36}$/.test(from)) {
    throw new B4WorkError("VALIDATION", "Give at least the first 6 characters of the ID.");
  }
  return [from, from.slice(0, -1) + String.fromCharCode(from.charCodeAt(from.length - 1) + 1)];
}

export function buildSafeFtsQuery(rawQuery: string): string {
  const sanitized = rawQuery.replaceAll("\0", " ").trim();
  if (!sanitized) return "";

  const tokens = sanitized
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, ""))
    .filter(Boolean);

  if (tokens.length === 0) {
    return `"${sanitized.replaceAll('"', '""')}"`;
  }

  return tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(" ");
}

export function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((val, idx) => deepEqual(val, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.hasOwn(objB, k) && deepEqual(objA[k], objB[k]));
  }
  return false;
}

export function omitLargeStrings(
  patch: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!patch) return null;
  const slim: Record<string, unknown> = {};
  const shorten = (text: string) => (text.length > 256 ? `[${text.length} chars]` : text);
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v === "string") slim[k] = shorten(v);
    else if (isTextEdit(v)) slim[k] = { ...v, text: shorten(v.text) };
    else slim[k] = v;
  }
  return slim;
}

export const STASHED_FIELD_PREFIX = "~";

export function makeStashedFieldKey(spaceId: string, fieldKey: string): string {
  return `${STASHED_FIELD_PREFIX}${spaceId}:${fieldKey}`;
}

export function isStashedFieldKey(key: string): boolean {
  return key.startsWith(STASHED_FIELD_PREFIX);
}

export function parseStashedFieldKey(key: string): { spaceId: string; fieldKey: string } | null {
  if (!key.startsWith(STASHED_FIELD_PREFIX)) return null;
  const rest = key.slice(STASHED_FIELD_PREFIX.length);
  const colon = rest.lastIndexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return null;
  return { spaceId: rest.slice(0, colon), fieldKey: rest.slice(colon + 1) };
}

export function randomFieldKey(): string {
  return `f_${randomBytes(4).toString("hex")}`;
}

export function deriveFieldKey(label: string): string {
  const cleaned = label
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 36);
  if (!cleaned) return randomFieldKey();
  return /^[a-z]/.test(cleaned) ? cleaned : `f_${cleaned}`;
}

export function mapSpaceRow(row: SpaceRow): Space {
  const settings = safeJsonParse<Record<string, unknown>>(row.settings_json, {});
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    icon: row.icon,
    color: row.color,
    template: row.template as SpaceTemplate,
    repoPath: row.repo_path,
    position: row.position ?? 0,
    // Views saved by an older version are upgraded here, so nothing else has to know about them
    settings: Object.hasOwn(settings, "savedViews")
      ? { ...settings, savedViews: readSavedViews(settings) }
      : settings,
    version: row.version,
    archivedAt: row.archived_at ?? null,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapStatusRow(row: StatusRow): Status {
  return {
    id: row.id,
    spaceId: row.space_id,
    group: row.group as StatusGroup,
    name: row.name,
    color: row.color,
    position: row.position,
    isDefault: Boolean(row.is_default),
  };
}

export function mapFieldDefinitionRow(row: FieldDefinitionRow): FieldDefinition {
  return {
    id: row.id,
    spaceId: row.space_id,
    key: row.key,
    label: row.label,
    type: row.type as FieldType,
    options: safeJsonParse<string[]>(row.options_json, []),
    position: row.position,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapLabelRow(row: LabelRow): Label {
  return {
    id: row.id,
    spaceId: row.space_id,
    name: row.name,
    color: row.color,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapItemRow(row: ItemRow): Item {
  return {
    id: row.id,
    spaceId: row.space_id,
    type: row.type as ItemType,
    title: row.title,
    description: row.description,
    statusId: row.status_id,
    priority: row.priority as ItemPriority,
    waitingOn: (row.waiting_on as WaitingOn | null) ?? null,
    waitingNote: row.waiting_note ?? null,
    agentRef: row.agent_ref ?? null,
    repeatRule: row.repeat_rule_json
      ? safeJsonParse<RepeatRule | null>(row.repeat_rule_json, null)
      : null,
    listId: row.list_id,
    cycleId: row.cycle_id ?? null,
    labelIds: row.label_ids_json ? safeJsonParse<string[]>(row.label_ids_json, []) : [],
    blockedByIds: row.blocked_by_ids_json
      ? safeJsonParse<string[]>(row.blocked_by_ids_json, [])
      : [],
    scheduledFor: row.scheduled_for,
    dueAt: row.due_at,
    estimatedMinutes: row.estimated_minutes ?? null,
    daySlot: (row.day_slot as DaySlot | null) ?? null,
    parentId: row.parent_id,
    parentTitle: row.parent_title ?? null,
    position: row.position,
    siblingPosition: row.sibling_position ?? null,
    fields: safeJsonParse(row.fields_json, {}),
    meta: safeJsonParse(row.meta_json, {}),
    source: row.source as ItemSource,
    externalRef: row.external_ref,
    version: row.version,
    completedAt: row.completed_at,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapPageRow(row: PageRow): Page {
  return {
    id: row.id,
    spaceId: row.space_id,
    listId: row.list_id ?? null,
    kind: row.kind as PageKind,
    dateKey: row.date_key,
    title: row.title,
    contentMd: row.content_md,
    linkedItemId: row.linked_item_id,
    version: row.version,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapPageRevisionRow(row: PageRevisionRow): PageRevision {
  return {
    id: row.id,
    pageId: row.page_id,
    version: row.version,
    title: row.title,
    contentMd: row.content_md,
    actorType: row.actor_type as Actor["type"],
    actorId: row.actor_id,
    createdAt: row.created_at,
  };
}

export function mapListRow(row: ListRow): SpaceList {
  return {
    id: row.id,
    spaceId: row.space_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    color: row.color,
    position: row.position ?? "aV",
    settings: safeJsonParse<Record<string, unknown>>(row.settings_json, {}),
    version: row.version,
    archivedAt: row.archived_at ?? null,
    deletedAt: row.deleted_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapCycleRow(row: CycleRow): Cycle {
  return {
    id: row.id,
    spaceId: row.space_id,
    name: row.name,
    description: row.description,
    startDate: row.start_date,
    endDate: row.end_date,
    status: row.status as CycleStatus,
    finishedSummary: row.finished_summary_json
      ? safeJsonParse<CycleFinishedSummary | null>(row.finished_summary_json, null)
      : null,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapProposalRow(row: ProposalRow): Proposal {
  return {
    id: row.id,
    spaceId: row.space_id,
    threadId: row.thread_id,
    kind: row.kind,
    commandId: row.command_id,
    title: row.title,
    payload: safeJsonParse(row.payload_json, {}),
    status: row.status as ProposalStatus,
    requestedBy: row.requested_by,
    resolvedBy: row.resolved_by,
    idempotencyKey: row.idempotency_key,
    tainted: Boolean(row.tainted),
    basedOnItemId: row.based_on_item_id ?? null,
    result: row.result_json ? safeJsonParse(row.result_json, null) : null,
    error: row.error,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export function mapStandingOrderRow(row: StandingOrderRow): StandingOrder {
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    commandId: row.command_id as StandingOrderCommandId,
    spaceId: row.space_id,
    actorId: row.actor_id,
    maxPerHour: row.max_per_hour,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapHabitRow(row: HabitRow): Habit {
  const dailyTarget =
    typeof row.daily_target === "number" &&
    Number.isFinite(row.daily_target) &&
    row.daily_target > 0
      ? row.daily_target
      : null;
  return {
    id: row.id,
    spaceId: row.space_id,
    title: row.title,
    description: row.description,
    targetPerWeek: row.target_per_week,
    targetHistory: normalizeHabitTargetHistory(
      row.target_history_json
        ? safeJsonParse<HabitTargetHistoryEntry[]>(row.target_history_json, [])
        : [],
      row.target_per_week,
    ),
    position: row.position ?? "",
    breaks: normalizeHabitBreaks(
      row.breaks_json ? safeJsonParse<HabitBreak[]>(row.breaks_json, []) : [],
    ),
    dailyTarget,
    unit: dailyTarget !== null ? (row.unit ?? "").trim() : "",
    color: row.color,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapModuleConfigRow(row: ModuleConfigRow): ModuleConfigRecord {
  return {
    moduleId: row.module_id as ModuleId,
    spaceId: row.space_id,
    globalMode: row.global_mode as GlobalModuleMode | null,
    spaceEnabled: row.space_enabled === null ? null : Boolean(row.space_enabled),
    settings: safeJsonParse(row.settings_json, {}),
    updatedAt: row.updated_at,
  };
}

export function mapItemCommentRow(row: ItemCommentRow): ItemComment {
  return {
    id: row.id,
    itemId: row.item_id,
    actorType: row.actor_type as Actor["type"],
    actorId: row.actor_id,
    kind: row.kind as ItemCommentKind,
    body: row.body,
    threadId: row.thread_id,
    deletedAt: row.deleted_at,
    editedAt: row.edited_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Normalizes older stored History wording so legacy rows read the same as new ones. */
export function normalizeEventSummary(summary: string, entityType: string, action: string): string {
  if (entityType === "item" && action === "item.created") {
    return summary.replace(/^Created (?:task|intake|goal|habit) "/, 'Added "');
  }
  if (entityType === "space" && action === "space.created") {
    return summary.replace(/^Created the Space "/, 'Added Space "');
  }
  if (action === "event.undone") {
    return summary
      .replace(/^(Undid|Redid): Created (?:task|intake|goal|habit) "/, '$1: Added "')
      .replace(/^(Undid|Redid): Created the Space "/, '$1: Added Space "');
  }
  return summary;
}

export function mapEventRow(row: EventRow, undoneSeqs: ReadonlySet<number>): EventLogEntry {
  const isUndone = undoneSeqs.has(row.seq);
  const redacted = row.redacted_at !== null && row.redacted_at !== undefined;
  return {
    id: row.id,
    seq: row.seq,
    batchId: row.batch_id,
    actorType: row.actor_type as Actor["type"],
    actorId: row.actor_id,
    threadId: row.thread_id,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    summary: normalizeEventSummary(row.summary, row.entity_type, row.action),
    patchBefore: row.patch_before_json ? safeJsonParse(row.patch_before_json, null) : null,
    patchAfter: row.patch_after_json ? safeJsonParse(row.patch_after_json, null) : null,
    undoesSeq: row.undoes_seq,
    isUndone,
    undoable: !redacted && isReversibleEvent(row.action, row.patch_before_json) && !isUndone,
    ...(redacted ? { redacted: true } : {}),
    schemaVersion: row.schema_version,
    createdAt: row.created_at,
  };
}
