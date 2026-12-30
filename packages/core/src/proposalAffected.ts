import {
  type Item,
  type Proposal,
  type ProposalAffected,
  type ProposalAffectedItem,
  type ProposalDiffAction,
  reconcileScheduleAndWaiting,
  type SpaceTemplate,
  type StatusGroup,
  type WaitingOn,
} from "@b4work/contracts";
import {
  isOpenGroup,
  subtaskStatusName,
  usesSpaceStatusesForSubtasks,
} from "@b4work/contracts/statuses";
import { capitalize, countOf } from "@b4work/contracts/words";
import { resolveEffectiveModules, SPACE_TEMPLATES } from "@b4work/modules";
import { compareNames } from "./collation.ts";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { getCycle, listOpenItemIds } from "./cycles.ts";
import { hasLiveRepeat } from "./items.ts";
import { findMatchingLabelForSpace, getLabel } from "./labels.ts";
import { listRawModuleConfigs } from "./modules.ts";
import { getFieldDefinition } from "./spaces.ts";
import { getStatus, listStatuses } from "./statuses.ts";
import { getTodaySummary } from "./today.ts";

/** Whether `spaceId` (`null` for No Space) is readable within `scope`. */
export function isSpaceInAgentScope(spaceId: string | null, scope?: AgentSpaceScope): boolean {
  if (!scope) return true;
  if (spaceId === null) return scope.allowsGlobal;
  return scope.allowedSpaceIds.includes(spaceId);
}

function buildSpaceScopeSql(
  column: string,
  scope?: AgentSpaceScope,
): { clause: string; params: string[] } {
  if (!scope) return { clause: "1 = 1", params: [] };
  const { allowsGlobal, allowedSpaceIds } = scope;
  if (!allowsGlobal && allowedSpaceIds.length === 0) {
    return { clause: "1 = 0", params: [] };
  }
  if (allowsGlobal && allowedSpaceIds.length === 0) {
    return { clause: `${column} IS NULL`, params: [] };
  }
  const ph = allowedSpaceIds.map(() => "?").join(", ");
  if (!allowsGlobal) {
    return { clause: `${column} IN (${ph})`, params: [...allowedSpaceIds] };
  }
  return {
    clause: `(${column} IS NULL OR ${column} IN (${ph}))`,
    params: [...allowedSpaceIds],
  };
}

/** The most IDs one bulk command accepts, so every item a proposal names gets listed. */
const MAX_LISTED_ITEMS = 200;

/** A query for `affected(id, picked)`: picked is 1 for a direct target, 0 for a subtask it takes along. */
interface AffectedQuery {
  sql: string;
  params: Array<string | null>;
}

interface AffectedRow {
  id: string;
  title: string;
  type: string;
  space_name: string | null;
  space_settings_json: string | null;
  status_name: string | null;
  status_group: StatusGroup | null;
  parent_id: string | null;
  parent_title: string | null;
  scheduled_for: string | null;
  due_at: string | null;
  completed_at: string | null;
  archived_at: string | null;
  picked: 0 | 1;
  total: number;
  picked_total: number;
  picked_open_total: number;
}

const OPEN_ITEM_SQL =
  "(i.archived_at IS NULL AND i.completed_at IS NULL AND (st.\"group\" IS NULL OR st.\"group\" NOT IN ('done', 'canceled')))";

export function getStatusGroupById(ctx: CoreContext, statusId: string | null): string | null {
  if (!statusId) return null;
  const row = ctx.conn.db.prepare('SELECT "group" FROM statuses WHERE id = ?').get(statusId) as
    | { group: string }
    | undefined;
  return row?.group ?? null;
}

function isClosedItem(ctx: CoreContext, item: Pick<Item, "completedAt" | "statusId">): boolean {
  if (item.completedAt !== null) return true;
  const group = getStatusGroupById(ctx, item.statusId);
  return group === "done" || group === "canceled";
}

function extractScheduleWaitingPatch(patch: Record<string, unknown>): {
  scheduledFor?: string | null;
  waitingOn?: WaitingOn | null;
} {
  const out: { scheduledFor?: string | null; waitingOn?: WaitingOn | null } = {};
  if (patch.scheduledFor !== undefined) {
    out.scheduledFor = typeof patch.scheduledFor === "string" ? patch.scheduledFor : null;
  }
  if (patch.waitingOn !== undefined) {
    out.waitingOn =
      patch.waitingOn === "me" ||
      patch.waitingOn === "agent" ||
      patch.waitingOn === "other" ||
      patch.waitingOn === "date"
        ? patch.waitingOn
        : null;
  }
  return out;
}

/**
 * Single shared action classifier for item updates (both single-item and multi-item).
 * When a patch changes several things at once, the strongest transition wins the headline and
 * every other change stays visible as a field row.
 */
export function classifyItemUpdateAction(
  ctx: CoreContext,
  patch: Record<string, unknown>,
  targets: readonly Item[],
  mode: "single" | "bulk",
): ProposalDiffAction {
  const statusGroup =
    typeof patch.statusId === "string" && patch.statusId.length > 0
      ? getStatusGroupById(ctx, patch.statusId)
      : null;

  if (mode === "single") {
    const existing = targets[0] ?? null;
    const prevStatusGroup = existing ? getStatusGroupById(ctx, existing.statusId) : null;

    if (patch.archivedAt !== undefined && patch.archivedAt !== null && !existing?.archivedAt) {
      return "archive";
    }
    if (patch.archivedAt === null && existing?.archivedAt) {
      return "restore";
    }
    if (statusGroup === "canceled" && prevStatusGroup !== "canceled") {
      return "cancel";
    }
    if (
      (patch.completedAt !== undefined && patch.completedAt !== null && !existing?.completedAt) ||
      (statusGroup === "done" &&
        !existing?.completedAt &&
        prevStatusGroup !== "done" &&
        patch.completedAt !== null)
    ) {
      return "complete";
    }
    if (
      (patch.completedAt === null && Boolean(existing?.completedAt)) ||
      (statusGroup !== null &&
        statusGroup !== "done" &&
        statusGroup !== "canceled" &&
        (Boolean(existing?.completedAt) ||
          prevStatusGroup === "done" ||
          prevStatusGroup === "canceled"))
    ) {
      return "reopen";
    }
    const reconciled = reconcileScheduleAndWaiting(
      {
        scheduledFor: existing?.scheduledFor ?? null,
        waitingOn: existing?.waitingOn ?? null,
      },
      extractScheduleWaitingPatch(patch),
    );
    if (
      reconciled.waitingOn === "date" &&
      reconciled.scheduledFor === null &&
      !(existing?.waitingOn === "date" && !existing?.scheduledFor)
    ) {
      return "later";
    }
    return "update";
  }

  // Bulk update classification
  if (patch.archivedAt !== undefined && patch.archivedAt !== null) {
    return "archive";
  }
  if (patch.archivedAt === null) {
    return "restore";
  }
  if (statusGroup === "canceled") {
    return "cancel";
  }
  if (
    (patch.completedAt !== undefined && patch.completedAt !== null) ||
    (statusGroup === "done" && patch.completedAt !== null)
  ) {
    return "complete";
  }
  if (
    patch.completedAt === null ||
    (statusGroup !== null &&
      statusGroup !== "done" &&
      statusGroup !== "canceled" &&
      targets.length > 0 &&
      targets.every((t) => isClosedItem(ctx, t)))
  ) {
    return "reopen";
  }
  const bulkPatch = extractScheduleWaitingPatch(patch);
  const bulkReconciled = reconcileScheduleAndWaiting(
    { scheduledFor: null, waitingOn: null },
    bulkPatch,
  );
  if (
    bulkPatch.waitingOn === "date" &&
    bulkReconciled.waitingOn === "date" &&
    bulkReconciled.scheduledFor === null
  ) {
    return "later";
  }
  return "bulk";
}

/** Direct targets, using the same visibility rule as `getItem`. */
function liveItems(
  condition: string,
  params: Array<string | null> = [],
  agentSpaceScope?: AgentSpaceScope,
): AffectedQuery {
  const scope = buildSpaceScopeSql("i.space_id", agentSpaceScope);
  return {
    sql: `SELECT i.id, 1
          FROM items i
          LEFT JOIN spaces s ON s.id = i.space_id
          WHERE i.deleted_at IS NULL
            AND (i.space_id IS NULL OR s.deleted_at IS NULL)
            AND ${scope.clause}
            AND ${condition}`,
    params: [...scope.params, ...params],
  };
}

function itemsById(ids: readonly string[], agentSpaceScope?: AgentSpaceScope): AffectedQuery {
  return liveItems(
    "i.id IN (SELECT value FROM json_each(?))",
    [JSON.stringify(ids)],
    agentSpaceScope,
  );
}

/** Deleting an item also deletes every subtask under it, at any depth. */
function withSubtasks(query: AffectedQuery, agentSpaceScope?: AgentSpaceScope): AffectedQuery {
  const childScope = buildSpaceScopeSql("child.space_id", agentSpaceScope);
  return {
    sql: `${query.sql}
          UNION
          SELECT child.id, 0
          FROM items child
          JOIN affected a ON child.parent_id = a.id
          WHERE child.deleted_at IS NULL
            AND ${childScope.clause}`,
    params: [...query.params, ...childScope.params],
  };
}

function sortAffectedRows(rows: AffectedRow[]): AffectedRow[] {
  return rows.sort(
    (a, b) =>
      b.picked - a.picked ||
      Number(Boolean(a.completed_at || a.archived_at)) -
        Number(Boolean(b.completed_at || b.archived_at)) ||
      Number(a.scheduled_for === null) - Number(b.scheduled_for === null) ||
      ((a.scheduled_for ?? "") < (b.scheduled_for ?? "")
        ? -1
        : (a.scheduled_for ?? "") > (b.scheduled_for ?? "")
          ? 1
          : 0) ||
      compareNames(a.title, b.title) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * Finds items and cascading subtasks matching `childFilter` for archive, cancel, or Space move.
 * Mirrors `updateItemInternal` in `items.ts`: traverses all non-deleted descendants of targets
 * that actually transition (`cascadesExpr`), then keeps only descendants matching `childFilter`.
 */
function findAffectedWithCascade(
  ctx: CoreContext,
  ids: readonly string[],
  opts: {
    cascadesExpr: string;
    cascadesParams?: Array<string | null>;
    childFilter: string;
    childParams?: Array<string | null>;
    agentSpaceScope?: AgentSpaceScope;
  },
): AffectedRow[] {
  const cascadesParams = opts.cascadesParams ?? [];
  const childParams = opts.childParams ?? [];
  const rootScope = buildSpaceScopeSql("i.space_id", opts.agentSpaceScope);
  const childScope = buildSpaceScopeSql("child.space_id", opts.agentSpaceScope);
  const parentScope = buildSpaceScopeSql("parent.space_id", opts.agentSpaceScope);
  const rows = ctx.conn.db
    .prepare(
      `WITH RECURSIVE tree(id, picked, cascades) AS (
         SELECT i.id, 1, (${opts.cascadesExpr})
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND ${rootScope.clause}
           AND i.id IN (SELECT value FROM json_each(?))
         UNION
         SELECT child.id, 0, 1
         FROM items child
         LEFT JOIN spaces cs ON cs.id = child.space_id
         JOIN tree t ON child.parent_id = t.id
         WHERE t.cascades = 1
           AND child.deleted_at IS NULL
           AND (child.space_id IS NULL OR cs.deleted_at IS NULL)
           AND ${childScope.clause}
       ),
       dedup AS (
         SELECT id, MAX(picked) AS picked FROM tree GROUP BY id
       ),
       kept AS (
         SELECT d.id, d.picked
         FROM dedup d
         JOIN items i ON i.id = d.id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE d.picked = 1 OR (${opts.childFilter})
       )
       SELECT i.id, i.title, i.type, i.scheduled_for, i.due_at, i.completed_at, i.archived_at,
              sp.name AS space_name, sp.settings_json AS space_settings_json,
              st.name AS status_name, st."group" AS status_group,
              i.parent_id, parent.title AS parent_title,
              k.picked,
              COUNT(*) OVER () AS total,
              SUM(k.picked) OVER () AS picked_total,
              SUM(CASE WHEN k.picked = 1 AND ${OPEN_ITEM_SQL} THEN 1 ELSE 0 END) OVER () AS picked_open_total
       FROM kept k
       JOIN items i ON i.id = k.id
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL AND ${parentScope.clause}
       ORDER BY k.picked DESC,
                (i.completed_at IS NOT NULL OR i.archived_at IS NOT NULL),
                i.scheduled_for IS NULL,
                i.scheduled_for,
                fold_search(i.title),
                i.title,
                i.id
       LIMIT ${MAX_LISTED_ITEMS}`,
    )
    .all(
      ...cascadesParams,
      ...rootScope.params,
      JSON.stringify(ids),
      ...childScope.params,
      ...childParams,
      ...parentScope.params,
    ) as unknown as AffectedRow[];
  return sortAffectedRows(rows);
}

/**
 * Finds archived subtasks that auto-restore with an archived parent (mirrors `unarchiveSubtasks`
 * in `items.ts`: `archivedWithParentId === parentId || archivedAt === parent.archivedAt`).
 */
function findAffectedForRestore(
  ctx: CoreContext,
  ids: readonly string[],
  agentSpaceScope?: AgentSpaceScope,
): AffectedRow[] {
  const rootScope = buildSpaceScopeSql("i.space_id", agentSpaceScope);
  const childScope = buildSpaceScopeSql("child.space_id", agentSpaceScope);
  const parentScope = buildSpaceScopeSql("parent.space_id", agentSpaceScope);
  const rows = ctx.conn.db
    .prepare(
      `WITH RECURSIVE tree(id, picked, root_id, root_archived_at) AS (
         SELECT i.id, 1, i.id, i.archived_at
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND ${rootScope.clause}
           AND i.id IN (SELECT value FROM json_each(?))
         UNION
         SELECT child.id, 0, t.root_id, t.root_archived_at
         FROM items child
         LEFT JOIN spaces cs ON cs.id = child.space_id
         JOIN tree t ON child.parent_id = t.id
         WHERE t.root_archived_at IS NOT NULL
           AND child.deleted_at IS NULL
           AND (child.space_id IS NULL OR cs.deleted_at IS NULL)
           AND ${childScope.clause}
       ),
       matched AS (
         SELECT t.id, t.picked
         FROM tree t
         JOIN items i ON i.id = t.id
         WHERE t.picked = 1
            OR (
              i.archived_at IS NOT NULL
              AND (
                json_extract(i.meta_json, '$.archivedWithParentId') = t.root_id
                OR i.archived_at = t.root_archived_at
              )
            )
       ),
       kept AS (
         SELECT id, MAX(picked) AS picked FROM matched GROUP BY id
       )
       SELECT i.id, i.title, i.type, i.scheduled_for, i.due_at, i.completed_at, i.archived_at,
              sp.name AS space_name, sp.settings_json AS space_settings_json,
              st.name AS status_name, st."group" AS status_group,
              i.parent_id, parent.title AS parent_title,
              k.picked,
              COUNT(*) OVER () AS total,
              SUM(k.picked) OVER () AS picked_total,
              SUM(CASE WHEN k.picked = 1 AND ${OPEN_ITEM_SQL} THEN 1 ELSE 0 END) OVER () AS picked_open_total
       FROM kept k
       JOIN items i ON i.id = k.id
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL AND ${parentScope.clause}
       ORDER BY k.picked DESC,
                (i.completed_at IS NOT NULL OR i.archived_at IS NOT NULL),
                i.scheduled_for IS NULL,
                i.scheduled_for,
                fold_search(i.title),
                i.title,
                i.id
       LIMIT ${MAX_LISTED_ITEMS}`,
    )
    .all(
      ...rootScope.params,
      JSON.stringify(ids),
      ...childScope.params,
      ...parentScope.params,
    ) as unknown as AffectedRow[];
  return sortAffectedRows(rows);
}

/** Direct targets first, then open before closed, then soonest scheduled. */
function findAffected(
  ctx: CoreContext,
  query: AffectedQuery,
  agentSpaceScope?: AgentSpaceScope,
): AffectedRow[] {
  const itemScope = buildSpaceScopeSql("i.space_id", agentSpaceScope);
  const parentScope = buildSpaceScopeSql("parent.space_id", agentSpaceScope);
  const rows = ctx.conn.db
    .prepare(
      `WITH RECURSIVE affected(id, picked) AS (${query.sql})
       SELECT i.id, i.title, i.type, i.scheduled_for, i.due_at, i.completed_at, i.archived_at,
              sp.name AS space_name, sp.settings_json AS space_settings_json,
              st.name AS status_name, st."group" AS status_group,
              i.parent_id, parent.title AS parent_title,
              a.picked,
              COUNT(*) OVER () AS total,
              SUM(a.picked) OVER () AS picked_total,
              SUM(CASE WHEN a.picked = 1 AND ${OPEN_ITEM_SQL} THEN 1 ELSE 0 END) OVER () AS picked_open_total
       FROM (SELECT id, MAX(picked) AS picked FROM affected GROUP BY id) a
       JOIN items i ON i.id = a.id
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL AND ${parentScope.clause}
       WHERE ${itemScope.clause}
       ORDER BY a.picked DESC,
                (i.completed_at IS NOT NULL OR i.archived_at IS NOT NULL),
                i.scheduled_for IS NULL,
                i.scheduled_for,
                fold_search(i.title),
                i.title,
                i.id
       LIMIT ${MAX_LISTED_ITEMS}`,
    )
    .all(...query.params, ...parentScope.params, ...itemScope.params) as unknown as AffectedRow[];
  return sortAffectedRows(rows);
}

function rowUsesFullSubtaskStatuses(row: Pick<AffectedRow, "space_settings_json">): boolean {
  if (!row.space_settings_json) return false;
  try {
    const parsed = JSON.parse(row.space_settings_json) as Record<string, unknown>;
    return usesSpaceStatusesForSubtasks({ settings: parsed });
  } catch {
    return false;
  }
}

function rowStatusName(row: AffectedRow): string | null {
  if (row.parent_id && row.status_group && !rowUsesFullSubtaskStatuses(row)) {
    return subtaskStatusName(row.status_group);
  }
  return row.status_name ?? (row.completed_at ? "Done" : null);
}

function describeContext(
  row: AffectedRow,
  todayKey: string,
  statusName = rowStatusName(row),
): string {
  const day = (dateKey: string) => (dateKey === todayKey ? "today" : dateKey);
  return [
    row.space_name ?? (row.type === "intake" ? "Intake" : "No Space"),
    row.archived_at ? "Archived" : statusName,
    row.scheduled_for && `scheduled ${day(row.scheduled_for)}`,
    row.due_at && `due ${day(row.due_at.slice(0, 10))}`,
    row.parent_title && `subtask of ${row.parent_title}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function toItems(ctx: CoreContext, rows: readonly AffectedRow[]): ProposalAffectedItem[] {
  const todayKey = ctx.todayDateKey();
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    context: describeContext(row, todayKey),
  }));
}

/** Requested items that are gone. Listed first, because they make the whole command fail. */
function missingItems(
  ids: readonly string[],
  rows: readonly AffectedRow[],
): ProposalAffectedItem[] {
  const found = new Set(rows.map((row) => row.id));
  return ids.filter((id) => !found.has(id)).map((id) => ({ id, title: null, context: null }));
}

function joinPhrases(parts: readonly string[]): string {
  return parts.length > 1
    ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
    : (parts[0] ?? "");
}

function countRows(
  ctx: CoreContext,
  table: "pages" | "habits",
  spaceId: string,
  agentSpaceScope?: AgentSpaceScope,
): number {
  if (!isSpaceInAgentScope(spaceId, agentSpaceScope)) return 0;
  const row = ctx.conn.db
    .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE space_id = ? AND deleted_at IS NULL`)
    .get(spaceId) as { cnt: number };
  return row.cnt;
}

/** The unique IDs a bulk payload names, in the order given. */
export function readPayloadIds(value: unknown): string[] {
  return Array.isArray(value)
    ? Array.from(new Set(value.filter((id): id is string => typeof id === "string")))
    : [];
}

/**
 * Checks which Space-local labels and cycles would be left behind when moving `targets` (and any
 * subtasks moving along with them) to `nextSpaceId`. Shared by approval cards AND auto-approve checks.
 */
export function findSpaceMoveDrops(
  ctx: CoreContext,
  targets: readonly Item[],
  nextSpaceId: string | null,
  options: {
    explicitLabelIds?: boolean;
    explicitCycleId?: boolean;
    explicitProjectId?: boolean;
    agentSpaceScope?: AgentSpaceScope;
  } = {},
): { hasDrops: boolean; notes: string[] } {
  const { agentSpaceScope } = options;
  const movingRoots = targets.filter(
    (t) => t.spaceId !== nextSpaceId && isSpaceInAgentScope(t.spaceId, agentSpaceScope),
  );
  if (movingRoots.length === 0) return { hasDrops: false, notes: [] };

  const rootIds = new Set(movingRoots.map((t) => t.id));
  const moveRows = findAffectedWithCascade(
    ctx,
    movingRoots.map((t) => t.id),
    {
      cascadesExpr: "i.space_id IS NOT ?",
      cascadesParams: [nextSpaceId],
      childFilter: "i.space_id IS NOT ?",
      childParams: [nextSpaceId],
      agentSpaceScope,
    },
  );
  const itemsToInspect: Item[] = [];
  for (const row of moveRows) {
    const item = ctx.getItem(row.id);
    if (
      item &&
      item.spaceId !== nextSpaceId &&
      isSpaceInAgentScope(item.spaceId, agentSpaceScope)
    ) {
      itemsToInspect.push(item);
    }
  }

  const droppedLabelsBySpace = new Map<string, Set<string>>();
  const droppedCyclesBySpace = new Map<string, Set<string>>();
  const droppedProjectsBySpace = new Map<string, Set<string>>();
  const spaceOrder: string[] = [];
  const noteSpace = (spaceId: string) => {
    if (!isSpaceInAgentScope(spaceId, agentSpaceScope)) return;
    if (!spaceOrder.includes(spaceId)) spaceOrder.push(spaceId);
  };

  for (const item of itemsToInspect) {
    const isDirect = rootIds.has(item.id);
    if (!(isDirect && options.explicitLabelIds)) {
      for (const labelId of item.labelIds) {
        const label = getLabel(ctx, labelId);
        if (
          label &&
          label.spaceId !== null &&
          label.spaceId !== nextSpaceId &&
          isSpaceInAgentScope(label.spaceId, agentSpaceScope)
        ) {
          if (findMatchingLabelForSpace(ctx, label.name, nextSpaceId)) continue;
          noteSpace(label.spaceId);
          let set = droppedLabelsBySpace.get(label.spaceId);
          if (!set) {
            set = new Set();
            droppedLabelsBySpace.set(label.spaceId, set);
          }
          set.add(label.name);
        }
      }
    }
    if (!(isDirect && options.explicitCycleId) && item.cycleId !== null) {
      const cycle = getCycle(ctx, item.cycleId);
      if (
        cycle &&
        cycle.spaceId !== nextSpaceId &&
        isSpaceInAgentScope(cycle.spaceId, agentSpaceScope)
      ) {
        noteSpace(cycle.spaceId);
        let set = droppedCyclesBySpace.get(cycle.spaceId);
        if (!set) {
          set = new Set();
          droppedCyclesBySpace.set(cycle.spaceId, set);
        }
        set.add(cycle.name);
      }
    }
    if (
      !(isDirect && options.explicitProjectId) &&
      item.projectId !== null &&
      item.projectId !== undefined
    ) {
      const project = ctx.getProject(item.projectId);
      if (
        project &&
        project.kind === "project" &&
        project.spaceId !== nextSpaceId &&
        isSpaceInAgentScope(project.spaceId, agentSpaceScope)
      ) {
        noteSpace(project.spaceId);
        let set = droppedProjectsBySpace.get(project.spaceId);
        if (!set) {
          set = new Set();
          droppedProjectsBySpace.set(project.spaceId, set);
        }
        set.add(project.name);
      }
    }
  }

  const notes: string[] = [];
  for (const spaceId of spaceOrder) {
    if (!isSpaceInAgentScope(spaceId, agentSpaceScope)) continue;
    const spaceName = ctx.getSpace(spaceId)?.name ?? "its old Space";
    const labels = [...(droppedLabelsBySpace.get(spaceId) ?? [])];
    const cycles = [...(droppedCyclesBySpace.get(spaceId) ?? [])];
    const projects = [...(droppedProjectsBySpace.get(spaceId) ?? [])];
    const quote = (name: string) => `“${name}”`;
    const parts: string[] = [];
    if (labels.length > 0) {
      parts.push(
        `the ${labels.length === 1 ? "label" : "labels"} ${joinPhrases(labels.map(quote))}`,
      );
    }
    if (projects.length > 0) {
      parts.push(
        `the ${projects.length === 1 ? "project" : "projects"} ${joinPhrases(projects.map(quote))}`,
      );
    }
    if (cycles.length > 0) {
      parts.push(
        `the ${cycles.length === 1 ? "cycle" : "cycles"} ${joinPhrases(cycles.map(quote))}`,
      );
    }
    if (parts.length > 0) {
      const total = labels.length + projects.length + cycles.length;
      const verb = total === 1 ? "stays" : "stay";
      notes.push(`${capitalize(joinPhrases(parts))} ${verb} in ${spaceName}`);
    }
  }

  return { hasDrops: notes.length > 0, notes };
}

function describeBulkDelete(
  ctx: CoreContext,
  payload: Record<string, unknown>,
  agentSpaceScope?: AgentSpaceScope,
): ProposalAffected {
  const ids = readPayloadIds(payload.ids);
  const rows = findAffected(
    ctx,
    withSubtasks(itemsById(ids, agentSpaceScope), agentSpaceScope),
    agentSpaceScope,
  );
  const subtasks = (rows[0]?.total ?? 0) - (rows[0]?.picked_total ?? 0);
  return {
    label: `Deletes ${joinPhrases([
      countOf(ids.length, "item"),
      ...(subtasks > 0 ? [countOf(subtasks, "subtask")] : []),
    ])}`,
    total: ids.length + subtasks,
    items: [...missingItems(ids, rows), ...toItems(ctx, rows)],
  };
}

function describeBulkUpdate(
  ctx: CoreContext,
  payload: Record<string, unknown>,
  agentSpaceScope?: AgentSpaceScope,
): ProposalAffected {
  const ids = readPayloadIds(payload.ids);
  const patch =
    payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
      ? (payload.patch as Record<string, unknown>)
      : {};
  const targets = ids
    .map((id) => ctx.getItem(id))
    .filter(
      (item): item is Item => item !== null && isSpaceInAgentScope(item.spaceId, agentSpaceScope),
    );
  const action = classifyItemUpdateAction(ctx, patch, targets, "bulk");
  const hasSpaceMove =
    patch.spaceId !== undefined &&
    (typeof patch.spaceId === "string" || patch.spaceId === null) &&
    targets.some((t) => t.spaceId !== patch.spaceId);
  const nextSpaceId = hasSpaceMove ? (patch.spaceId as string | null) : null;

  let rows: AffectedRow[];
  if (action === "archive") {
    rows = findAffectedWithCascade(ctx, ids, {
      cascadesExpr: "i.archived_at IS NULL",
      childFilter: OPEN_ITEM_SQL,
      agentSpaceScope,
    });
  } else if (action === "cancel") {
    rows = findAffectedWithCascade(ctx, ids, {
      cascadesExpr: '(st."group" IS NULL OR st."group" != \'canceled\')',
      childFilter: OPEN_ITEM_SQL,
      agentSpaceScope,
    });
  } else if (action === "restore") {
    rows = findAffectedForRestore(ctx, ids, agentSpaceScope);
  } else if (hasSpaceMove) {
    rows = findAffectedWithCascade(ctx, ids, {
      cascadesExpr: "i.space_id IS NOT ?",
      cascadesParams: [nextSpaceId],
      childFilter: "i.space_id IS NOT ?",
      childParams: [nextSpaceId],
      agentSpaceScope,
    });
  } else {
    rows = findAffected(ctx, itemsById(ids, agentSpaceScope), agentSpaceScope);
  }

  const subtasks = Math.max(0, (rows[0]?.total ?? 0) - (rows[0]?.picked_total ?? 0));
  const openCount = rows[0]?.picked_open_total ?? 0;
  const openPhrase = ids.length > 1 && openCount > 0 ? `, ${openCount} of them open` : "";
  const itemsCount = countOf(ids.length, "item");

  let label: string;
  switch (action) {
    case "archive":
      if (subtasks > 0) {
        label = openPhrase
          ? `Archives ${itemsCount}${openPhrase}, and ${countOf(subtasks, "open subtask")}`
          : `Archives ${itemsCount} and ${countOf(subtasks, "open subtask")}`;
      } else {
        label = `Archives ${itemsCount}${openPhrase}`;
      }
      break;
    case "complete":
      label = `Finishes ${itemsCount}${openPhrase}`;
      break;
    case "reopen":
      label = `Reopens ${itemsCount}`;
      break;
    case "restore":
      label =
        subtasks > 0
          ? `Brings ${itemsCount} and ${countOf(subtasks, "subtask")} back from the archive`
          : `Brings ${itemsCount} back from the archive`;
      break;
    case "cancel":
      label =
        subtasks > 0
          ? `Cancels ${itemsCount} and ${countOf(subtasks, "open subtask")}`
          : `Cancels ${itemsCount}`;
      break;
    case "later":
      label = `Puts ${itemsCount} off to Later`;
      break;
    default:
      label =
        hasSpaceMove && subtasks > 0
          ? `Moves ${itemsCount} and ${countOf(subtasks, "subtask")}`
          : `Changes ${itemsCount}`;
      break;
  }

  return {
    label,
    total: ids.length + subtasks,
    items: [...missingItems(ids, rows), ...toItems(ctx, rows)],
  };
}

function describeReorder(
  ctx: CoreContext,
  payload: Record<string, unknown>,
  agentSpaceScope?: AgentSpaceScope,
): ProposalAffected {
  const moves = (Array.isArray(payload.moves) ? payload.moves : []) as Array<{
    id?: unknown;
    statusId?: unknown;
  }>;
  const ids = readPayloadIds(moves.map((move) => move.id));
  const nextStatusId = new Map(
    moves.flatMap((move) => (typeof move.statusId === "string" ? [[move.id, move.statusId]] : [])),
  );
  const statusScope = buildSpaceScopeSql("space_id", agentSpaceScope);
  const statusesById = new Map(
    (
      ctx.conn.db
        .prepare(
          `SELECT id, name, "group" FROM statuses WHERE id IN (SELECT value FROM json_each(?)) AND ${statusScope.clause}`,
        )
        .all(JSON.stringify([...nextStatusId.values()]), ...statusScope.params) as Array<{
        id: string;
        name: string;
        group: StatusGroup;
      }>
    ).map((status) => [status.id, status]),
  );
  const todayKey = ctx.todayDateKey();
  const rows = findAffected(ctx, itemsById(ids, agentSpaceScope), agentSpaceScope);
  return {
    label: `Moves ${countOf(ids.length, "item")}`,
    total: ids.length,
    items: [
      ...missingItems(ids, rows),
      ...rows.map((row) => {
        const nextRow = statusesById.get(nextStatusId.get(row.id) ?? "");
        const nextStatus = nextRow
          ? row.parent_id && !rowUsesFullSubtaskStatuses(row)
            ? subtaskStatusName(nextRow.group)
            : nextRow.name
          : undefined;
        const currentStatus = rowStatusName(row);
        return {
          id: row.id,
          title: row.title,
          context:
            nextStatus && nextStatus !== currentStatus
              ? describeContext(row, todayKey, `${currentStatus ?? "No status"} → ${nextStatus}`)
              : describeContext(row, todayKey),
        };
      }),
    ],
  };
}

function describeWelcomeBackClear(
  ctx: CoreContext,
  payload: Record<string, unknown>,
  agentSpaceScope?: AgentSpaceScope,
): ProposalAffected {
  const todayKey = ctx.todayDateKey();
  const dateKey = typeof payload.dateKey === "string" ? payload.dateKey : todayKey;
  const only = payload.itemIds === undefined ? null : new Set(readPayloadIds(payload.itemIds));
  // The command picks its targets from this same list, so what is shown is what would be cleared.
  const ids = (ctx.isModuleEnabled("today") ? getTodaySummary(ctx, dateKey).rolloverItems : [])
    .filter((item) => isSpaceInAgentScope(item.spaceId, agentSpaceScope))
    .map((item) => item.id)
    .filter((id) => only === null || only.has(id));
  const unfinished = `${countOf(ids.length, "unfinished item")} from earlier days`;
  return {
    label:
      ids.length === 0
        ? "No unfinished items from earlier days right now"
        : payload.action === "drop_all"
          ? `Archives ${unfinished}`
          : payload.action === "park_later"
            ? `Unschedules ${unfinished}`
            : `Moves ${unfinished} to ${dateKey === todayKey ? "today" : dateKey}`,
    total: ids.length,
    items: toItems(ctx, findAffected(ctx, itemsById(ids, agentSpaceScope), agentSpaceScope)),
  };
}

function describeReach(
  ctx: CoreContext,
  query: AffectedQuery,
  label: (total: number) => string,
  agentSpaceScope?: AgentSpaceScope,
): ProposalAffected {
  const rows = findAffected(ctx, query, agentSpaceScope);
  const total = rows[0]?.total ?? 0;
  return { label: label(total), total, items: toItems(ctx, rows) };
}

function describeSingleSubtaskCascade(
  ctx: CoreContext,
  id: string,
  kind: "archive" | "cancel" | "restore" | "move",
  nextSpaceId?: string | null,
  agentSpaceScope?: AgentSpaceScope,
): ProposalAffected | undefined {
  let rows: AffectedRow[];
  if (kind === "archive") {
    rows = findAffectedWithCascade(ctx, [id], {
      cascadesExpr: "i.archived_at IS NULL",
      childFilter: OPEN_ITEM_SQL,
      agentSpaceScope,
    });
  } else if (kind === "cancel") {
    rows = findAffectedWithCascade(ctx, [id], {
      cascadesExpr: '(st."group" IS NULL OR st."group" != \'canceled\')',
      childFilter: OPEN_ITEM_SQL,
      agentSpaceScope,
    });
  } else if (kind === "restore") {
    rows = findAffectedForRestore(ctx, [id], agentSpaceScope);
  } else {
    rows = findAffectedWithCascade(ctx, [id], {
      cascadesExpr: "i.space_id IS NOT ?",
      cascadesParams: [nextSpaceId ?? null],
      childFilter: "i.space_id IS NOT ?",
      childParams: [nextSpaceId ?? null],
      agentSpaceScope,
    });
  }
  const subtasks = rows.filter((row) => row.picked === 0);
  if (subtasks.length === 0) return undefined;
  const total = Math.max(subtasks.length, (rows[0]?.total ?? 0) - (rows[0]?.picked_total ?? 0));
  const label =
    kind === "archive"
      ? `Also archives ${countOf(total, "open subtask")}`
      : kind === "cancel"
        ? `Also cancels ${countOf(total, "open subtask")}`
        : kind === "restore"
          ? `Also brings ${countOf(total, "subtask")} back from the archive`
          : `Moves ${countOf(total, "subtask")} too`;
  return {
    label,
    total,
    items: toItems(ctx, subtasks),
  };
}

function isPatchCompleting(ctx: CoreContext, patch: Record<string, unknown>): boolean {
  if (patch.completedAt !== undefined && patch.completedAt !== null) return true;
  if (
    typeof patch.statusId === "string" &&
    patch.statusId.length > 0 &&
    patch.completedAt !== null
  ) {
    return getStatusGroupById(ctx, patch.statusId) === "done";
  }
  return false;
}

/**
 * Counts how many distinct items (direct targets + cascading open subtasks) currently have a live
 * repeat that would end on archive or cancel. Uses the same `hasLiveRepeat` rule as `items.ts`, so
 * already-completed, already-canceled, and already-archived items are never counted.
 */
function countEndingRepeatsForTargets(
  ctx: CoreContext,
  targets: readonly Item[],
  action: "archive" | "cancel",
  options: { completing?: boolean; clearsRepeat?: boolean; agentSpaceScope?: AgentSpaceScope } = {},
): { directRepeating: number; subtaskRepeating: number } {
  if (options.completing || options.clearsRepeat) {
    return { directRepeating: 0, subtaskRepeating: 0 };
  }
  const seen = new Set<string>();
  let directRepeating = 0;
  const cascadingIds: string[] = [];
  for (const target of targets) {
    if (!isSpaceInAgentScope(target.spaceId, options.agentSpaceScope)) continue;
    if (hasLiveRepeat(ctx, target) && !seen.has(target.id)) {
      seen.add(target.id);
      directRepeating += 1;
    }
    if (action === "archive" && target.archivedAt === null) {
      cascadingIds.push(target.id);
    } else if (action === "cancel" && getStatusGroupById(ctx, target.statusId) !== "canceled") {
      cascadingIds.push(target.id);
    }
  }
  let subtaskRepeating = 0;
  if (cascadingIds.length > 0) {
    const rows = findAffectedWithCascade(ctx, cascadingIds, {
      cascadesExpr:
        action === "archive"
          ? "i.archived_at IS NULL"
          : '(st."group" IS NULL OR st."group" != \'canceled\')',
      childFilter: OPEN_ITEM_SQL,
      agentSpaceScope: options.agentSpaceScope,
    });
    for (const row of rows) {
      if (row.picked !== 0 || seen.has(row.id)) continue;
      const sub = ctx.getItem(row.id);
      if (
        sub &&
        isSpaceInAgentScope(sub.spaceId, options.agentSpaceScope) &&
        hasLiveRepeat(ctx, sub)
      ) {
        seen.add(sub.id);
        subtaskRepeating += 1;
      }
    }
  }
  return { directRepeating, subtaskRepeating };
}

function formatSingleRepeatEndingNote(counts: {
  directRepeating: number;
  subtaskRepeating: number;
}): string | null {
  const total = counts.directRepeating + counts.subtaskRepeating;
  if (total <= 0) return null;
  if (counts.directRepeating > 0 && counts.subtaskRepeating === 0) {
    return "It won't repeat again";
  }
  if (counts.directRepeating === 0) {
    return `${countOf(counts.subtaskRepeating, "repeating subtask")} won't repeat again`;
  }
  return `${countOf(total, "repeating item")} won't repeat again`;
}

function formatBulkRepeatEndingNote(
  targetCount: number,
  counts: { directRepeating: number; subtaskRepeating: number },
): string | null {
  const total = counts.directRepeating + counts.subtaskRepeating;
  if (total <= 0) return null;
  if (targetCount === 1 && counts.directRepeating === 1 && counts.subtaskRepeating === 0) {
    return "It won't repeat again";
  }
  return `${countOf(total, "repeating item")} won't repeat again`;
}

/**
 * Consequence notes that belong on the approval card besides the field rows and affected list:
 * Space-local labels/cycles left behind on a move, and repeating items stopped by archiving/canceling.
 */
export function describeProposalNotes(
  ctx: CoreContext,
  { commandId, payload }: Pick<Proposal, "commandId" | "payload">,
  action: ProposalDiffAction,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): string[] {
  const { agentSpaceScope } = options;
  const notes: string[] = [];
  if (commandId === "items.update" || commandId === "intake.triage") {
    const id = typeof payload.id === "string" ? payload.id : "";
    const existing = id ? ctx.getItem(id) : null;
    if (!existing || !isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) return notes;
    if (
      payload.spaceId !== undefined &&
      (typeof payload.spaceId === "string" || payload.spaceId === null) &&
      payload.spaceId !== existing.spaceId
    ) {
      const drops = findSpaceMoveDrops(ctx, [existing], payload.spaceId, {
        explicitLabelIds: payload.labelIds !== undefined,
        explicitCycleId: payload.cycleId !== undefined,
        explicitProjectId: payload.projectId !== undefined,
        agentSpaceScope,
      });
      notes.push(...drops.notes);
    }
    if (action === "archive" || action === "cancel") {
      const note = formatSingleRepeatEndingNote(
        countEndingRepeatsForTargets(ctx, [existing], action, {
          completing: isPatchCompleting(ctx, payload),
          clearsRepeat: payload.repeatRule === null,
          agentSpaceScope,
        }),
      );
      if (note) notes.push(note);
    }
    return notes;
  }

  if (
    (commandId === "items.archive" ||
      (commandId === "today.rollover" && payload.action === "drop")) &&
    typeof payload.id === "string"
  ) {
    const existing = ctx.getItem(payload.id);
    if (existing && isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) {
      const note = formatSingleRepeatEndingNote(
        countEndingRepeatsForTargets(ctx, [existing], "archive", { agentSpaceScope }),
      );
      if (note) notes.push(note);
    }
    return notes;
  }

  if (commandId === "items.bulk_update") {
    const ids = readPayloadIds(payload.ids);
    const patch =
      payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
        ? (payload.patch as Record<string, unknown>)
        : {};
    const targets = ids
      .map((id) => ctx.getItem(id))
      .filter(
        (item): item is Item => item !== null && isSpaceInAgentScope(item.spaceId, agentSpaceScope),
      );
    if (
      patch.spaceId !== undefined &&
      (typeof patch.spaceId === "string" || patch.spaceId === null)
    ) {
      const drops = findSpaceMoveDrops(ctx, targets, patch.spaceId, {
        explicitCycleId: patch.cycleId !== undefined,
        explicitProjectId: patch.projectId !== undefined,
        agentSpaceScope,
      });
      notes.push(...drops.notes);
    }
    if (action === "archive" || action === "cancel") {
      const note = formatBulkRepeatEndingNote(
        ids.length,
        countEndingRepeatsForTargets(ctx, targets, action, {
          completing: isPatchCompleting(ctx, patch),
          agentSpaceScope,
        }),
      );
      if (note) notes.push(note);
    }
    return notes;
  }

  if (commandId === "today.welcome_back_clear" && payload.action === "drop_all") {
    const todayKey = ctx.todayDateKey();
    const dateKey = typeof payload.dateKey === "string" ? payload.dateKey : todayKey;
    const only = payload.itemIds === undefined ? null : new Set(readPayloadIds(payload.itemIds));
    const targets = (
      ctx.isModuleEnabled("today") ? getTodaySummary(ctx, dateKey).rolloverItems : []
    ).filter(
      (item) =>
        isSpaceInAgentScope(item.spaceId, agentSpaceScope) && (only === null || only.has(item.id)),
    );
    const note = formatBulkRepeatEndingNote(
      targets.length,
      countEndingRepeatsForTargets(ctx, targets, "archive", { agentSpaceScope }),
    );
    if (note) notes.push(note);
    return notes;
  }

  if (commandId === "board.reorder_items" || commandId === "items.reorder_subtasks") {
    const moves = (Array.isArray(payload.moves) ? payload.moves : []) as Array<{
      id?: unknown;
      statusId?: unknown;
    }>;
    const canceledIds = readPayloadIds(
      moves
        .filter(
          (move) =>
            typeof move.statusId === "string" &&
            getStatusGroupById(ctx, move.statusId) === "canceled",
        )
        .map((move) => move.id),
    );
    if (canceledIds.length > 0) {
      const targets = canceledIds
        .map((id) => ctx.getItem(id))
        .filter(
          (item): item is Item =>
            item !== null && isSpaceInAgentScope(item.spaceId, agentSpaceScope),
        );
      const note = formatBulkRepeatEndingNote(
        readPayloadIds(moves.map((move) => move.id)).length,
        countEndingRepeatsForTargets(ctx, targets, "cancel", { agentSpaceScope }),
      );
      if (note) notes.push(note);
    }
    return notes;
  }

  if (commandId === "habits.delete" && typeof payload.id === "string") {
    const habitRow = ctx.conn.db
      .prepare("SELECT space_id FROM habits WHERE id = ? AND deleted_at IS NULL")
      .get(payload.id) as { space_id: string | null } | undefined;
    if (habitRow && isSpaceInAgentScope(habitRow.space_id, agentSpaceScope)) {
      const { cnt } = ctx.conn.db
        .prepare("SELECT COUNT(*) AS cnt FROM habit_entries WHERE habit_id = ? AND completed = 1")
        .get(payload.id) as { cnt: number };
      notes.push(cnt > 0 ? `Also deletes ${countOf(cnt, "ticked day")}` : "No ticked days yet");
    }
    return notes;
  }

  if (commandId === "pages.update" && payload.refactorWikiLinks === true) {
    const id = typeof payload.id === "string" ? payload.id : "";
    const existing = id ? ctx.getPage(id) : null;
    if (
      existing &&
      isSpaceInAgentScope(existing.spaceId, agentSpaceScope) &&
      typeof payload.title === "string" &&
      payload.title.trim().length > 0 &&
      payload.title.trim() !== existing.title.trim()
    ) {
      notes.push("Updates links to this page too");
    }
    return notes;
  }

  if (commandId === "spaces.create") {
    const rawTemplate = typeof payload.template === "string" ? payload.template : "project";
    const template: SpaceTemplate =
      rawTemplate in SPACE_TEMPLATES ? (rawTemplate as SpaceTemplate) : "project";
    const agentsState = resolveEffectiveModules(listRawModuleConfigs(ctx, null), {
      spaceTemplate: template,
    }).find((mod) => mod.manifest.id === "agents");
    if (agentsState && !agentsState.effectiveEnabled) {
      notes.push("Agents will be switched off in this Space, so they won't be able to see it");
    }
    return notes;
  }

  return notes;
}

/**
 * Lists the items a proposal reaches beyond the single target its card already names: everything a
 * bulk command touches, and everything a delete, archive, cancel, restore, or move takes along.
 */
export function describeAffectedItems(
  ctx: CoreContext,
  { commandId, payload }: Pick<Proposal, "commandId" | "payload">,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): ProposalAffected | undefined {
  const { agentSpaceScope } = options;
  const id = typeof payload.id === "string" ? payload.id : "";
  switch (commandId) {
    case "items.delete": {
      if (agentSpaceScope) {
        const existing = id ? ctx.getItem(id) : null;
        if (!existing || !isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) return undefined;
      }
      const rows = findAffected(
        ctx,
        withSubtasks(itemsById([id], agentSpaceScope), agentSpaceScope),
        agentSpaceScope,
      );
      const subtasks = rows.filter((row) => row.picked === 0);
      if (subtasks.length === 0) return undefined;
      const total = (rows[0]?.total ?? 0) - (rows[0]?.picked_total ?? 0);
      return {
        label: `Also deletes ${countOf(total, "subtask")}`,
        total,
        items: toItems(ctx, subtasks),
      };
    }
    case "items.archive": {
      if (!id) return undefined;
      if (agentSpaceScope) {
        const existing = ctx.getItem(id);
        if (!existing || !isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) return undefined;
      }
      return describeSingleSubtaskCascade(ctx, id, "archive", undefined, agentSpaceScope);
    }
    case "today.rollover": {
      if (!id || payload.action !== "drop") return undefined;
      if (agentSpaceScope) {
        const existing = ctx.getItem(id);
        if (!existing || !isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) return undefined;
      }
      return describeSingleSubtaskCascade(ctx, id, "archive", undefined, agentSpaceScope);
    }
    case "items.update": {
      if (!id) return undefined;
      const existing = ctx.getItem(id);
      if (!existing || !isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) return undefined;
      const action = classifyItemUpdateAction(ctx, payload, [existing], "single");
      if (action === "archive") {
        return describeSingleSubtaskCascade(ctx, id, "archive", undefined, agentSpaceScope);
      }
      if (action === "cancel") {
        return describeSingleSubtaskCascade(ctx, id, "cancel", undefined, agentSpaceScope);
      }
      if (action === "restore") {
        return describeSingleSubtaskCascade(ctx, id, "restore", undefined, agentSpaceScope);
      }
      if (
        payload.spaceId !== undefined &&
        (typeof payload.spaceId === "string" || payload.spaceId === null) &&
        payload.spaceId !== existing.spaceId
      ) {
        return describeSingleSubtaskCascade(ctx, id, "move", payload.spaceId, agentSpaceScope);
      }
      return undefined;
    }
    case "items.bulk_delete":
      return describeBulkDelete(ctx, payload, agentSpaceScope);
    case "items.bulk_update":
      return describeBulkUpdate(ctx, payload, agentSpaceScope);
    case "board.reorder_items":
    case "items.reorder_subtasks":
      return describeReorder(ctx, payload, agentSpaceScope);
    case "today.welcome_back_clear":
      return describeWelcomeBackClear(ctx, payload, agentSpaceScope);
    case "statuses.delete": {
      const existing = id ? getStatus(ctx, id) : null;
      if (!existing || !isSpaceInAgentScope(existing.spaceId, agentSpaceScope)) return undefined;
      const others = listStatuses(ctx, existing.spaceId).filter((s) => s.id !== existing.id);
      const fallbackId =
        typeof payload.fallbackStatusId === "string" ? payload.fallbackStatusId : null;
      const fallback =
        (fallbackId ? others.find((s) => s.id === fallbackId) : undefined) ??
        others.find((s) => s.group === existing.group) ??
        others.find((s) => s.isDefault) ??
        others.find((s) => isOpenGroup(s.group));
      return describeReach(
        ctx,
        liveItems("i.status_id = ?", [id], agentSpaceScope),
        (total) =>
          total > 0
            ? fallback
              ? `Moves ${countOf(total, "item")} to ${fallback.name}`
              : `Reassigns ${countOf(total, "item")}`
            : "No items have this status",
        agentSpaceScope,
      );
    }
    case "labels.delete": {
      if (agentSpaceScope) {
        const label = id ? getLabel(ctx, id) : null;
        if (
          label &&
          label.spaceId !== null &&
          !isSpaceInAgentScope(label.spaceId, agentSpaceScope)
        ) {
          return undefined;
        }
      }
      return describeReach(
        ctx,
        liveItems(
          "EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value = ?)",
          [id],
          agentSpaceScope,
        ),
        (total) =>
          total > 0
            ? `Removes this label from ${countOf(total, "item")}`
            : "No items use this label",
        agentSpaceScope,
      );
    }
    case "projects.delete": {
      const proj = id ? ctx.getProject(id) : null;
      if (agentSpaceScope) {
        if (!proj || !isSpaceInAgentScope(proj.spaceId, agentSpaceScope)) return undefined;
      }
      const noun = proj?.kind === "list" ? "list" : "project";
      return describeReach(
        ctx,
        liveItems("i.project_id = ?", [id], agentSpaceScope),
        (total) =>
          total > 0
            ? `Moves ${countOf(total, "item")} to the trash with this ${noun}`
            : `No items are in this ${noun}`,
        agentSpaceScope,
      );
    }
    case "cycles.finish": {
      if (agentSpaceScope) {
        const cyc = id ? getCycle(ctx, id) : null;
        if (!cyc || !isSpaceInAgentScope(cyc.spaceId, agentSpaceScope)) return undefined;
      }
      const next = payload.moveOpenItemsTo;
      return describeReach(
        ctx,
        itemsById(listOpenItemIds(ctx, id), agentSpaceScope),
        (total) => {
          const items = countOf(total, "open item");
          if (total === 0) return "Nothing in this cycle is open";
          if (typeof next === "string") {
            const nextCycle = getCycle(ctx, next);
            const nextName =
              nextCycle && isSpaceInAgentScope(nextCycle.spaceId, agentSpaceScope)
                ? nextCycle.name
                : undefined;
            return nextName ? `Moves ${items} to ${nextName}` : `Moves ${items}`;
          }
          return next === null
            ? `Takes ${items} out of this cycle`
            : `Leaves ${items} in this cycle`;
        },
        agentSpaceScope,
      );
    }
    case "cycles.delete": {
      if (agentSpaceScope) {
        const cyc = id ? getCycle(ctx, id) : null;
        if (!cyc || !isSpaceInAgentScope(cyc.spaceId, agentSpaceScope)) return undefined;
      }
      return describeReach(
        ctx,
        liveItems("i.cycle_id = ?", [id], agentSpaceScope),
        (total) =>
          total > 0
            ? `Takes ${countOf(total, "item")} out of this cycle`
            : "No items are in this cycle",
        agentSpaceScope,
      );
    }
    case "fields.delete_definition": {
      if (agentSpaceScope) {
        const def = id ? getFieldDefinition(ctx, id) : null;
        if (!def || !isSpaceInAgentScope(def.spaceId, agentSpaceScope)) return undefined;
      }
      return describeReach(
        ctx,
        liveItems(
          `EXISTS (SELECT 1
                   FROM field_definitions fd
                   JOIN json_each(i.fields_json) stored ON stored.key = fd.key
                   WHERE fd.id = ? AND fd.space_id = i.space_id)`,
          [id],
          agentSpaceScope,
        ),
        (total) =>
          total > 0
            ? `Hides this field's value on ${countOf(total, "item")}`
            : "No items have a value for this field",
        agentSpaceScope,
      );
    }
    case "spaces.delete": {
      if (!isSpaceInAgentScope(id, agentSpaceScope)) return undefined;
      return describeReach(
        ctx,
        liveItems("i.space_id = ? AND i.archived_at IS NULL", [id], agentSpaceScope),
        (total) => {
          const contents = [
            { total, noun: "item" },
            { total: countRows(ctx, "pages", id, agentSpaceScope), noun: "page" },
            { total: countRows(ctx, "habits", id, agentSpaceScope), noun: "habit" },
          ].filter((entry) => entry.total > 0);
          return contents.length > 0
            ? `Hides ${joinPhrases(contents.map((c) => countOf(c.total, c.noun)))} in this Space`
            : "This Space is empty";
        },
        agentSpaceScope,
      );
    }
    default:
      return undefined;
  }
}
