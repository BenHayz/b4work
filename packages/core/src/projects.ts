import {
  diffDateKeys,
  getLocalDateKey,
  isDateKey,
  isProjectSpace,
  mondayOf,
  PROJECT_UPCOMING_DAYS,
  type ProjectSummary,
  type QuietProject,
  readSpaceLeftAsItIsOn,
  readSpaceTargetDate,
  shiftDateKey,
  type UpcomingProjectTarget,
} from "@b4work/contracts";
import { compareNames } from "./collation.ts";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { IS_OPEN_SQL, IS_TOP_LEVEL_SQL, ITEM_EFFECTIVE_END_DATE_SQL } from "./itemSql.ts";
import { listDoneItems } from "./metrics.ts";
import { getSample } from "./sample.ts";
import { listSpaces } from "./spaces.ts";

/** A project is considered quiet in Weekly review once it has stood still for a week. */
export const QUIET_PROJECT_AFTER_DAYS = 7;

export interface SpaceProgressCounts {
  open: number;
  done: number;
  total: number;
  inProgress: number;
}

const ZERO_PROGRESS: SpaceProgressCounts = { open: 0, done: 0, total: 0, inProgress: 0 };

/**
 * Top-level item progress for one or all Spaces.
 * Completed items still count after archiving; canceled items and items archived while open don't.
 */
export function countSpaceProgress(
  ctx: CoreContext,
  spaceId?: string,
): Map<string, SpaceProgressCounts> {
  const spaceClause = spaceId ? "AND i.space_id = ?" : "AND i.space_id IS NOT NULL";
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.space_id,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} AND st."group" = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_cnt
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         ${spaceClause}
         AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)
         AND (st."group" IS NULL OR st."group" != 'canceled')
         AND ${IS_TOP_LEVEL_SQL}
       GROUP BY i.space_id`,
    )
    .all(...(spaceId ? [spaceId] : [])) as Array<{
    space_id: string;
    open_cnt: number;
    done_cnt: number;
    in_progress_cnt: number;
  }>;

  return new Map(
    rows.map((row) => {
      const open = Number(row.open_cnt ?? 0);
      const done = Number(row.done_cnt ?? 0);
      return [
        row.space_id,
        {
          open,
          done,
          total: open + done,
          inProgress: Number(row.in_progress_cnt ?? 0),
        },
      ];
    }),
  );
}

function toLocalDateKeySafe(moment: string): string {
  const raw: unknown = moment;
  if (isDateKey(raw)) return raw;
  const parsed = new Date(moment);
  if (Number.isNaN(parsed.getTime())) return moment.slice(0, 10);
  return getLocalDateKey(parsed);
}

function isSpaceVisible(spaceId: string, agentSpaceScope?: AgentSpaceScope): boolean {
  if (!agentSpaceScope) return true;
  return agentSpaceScope.allowedSpaceIds.includes(spaceId);
}

function maxTimestamp(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

/**
 * Batch-computes progress, target dates, next due items, recent completions, and last activity
 * across active Spaces. Used by the all-projects overview, Today, and Weekly review.
 */
export function listProjectsOverview(
  ctx: CoreContext,
  options: {
    dateKey?: string;
    includeAllSpaces?: boolean;
    agentSpaceScope?: AgentSpaceScope;
  } = {},
): ProjectSummary[] {
  const dateKey = options.dateKey ?? ctx.todayDateKey();
  const includeAllSpaces = options.includeAllSpaces === true;
  const allSpaces = listSpaces(ctx, { includeArchived: false }).filter(
    (space) =>
      isSpaceVisible(space.id, options.agentSpaceScope) &&
      (includeAllSpaces || isProjectSpace(space)),
  );
  if (allSpaces.length === 0) return [];

  const spaceIds = new Set(allSpaces.map((s) => s.id));
  const targetBySpace = new Map<string, string | null>(
    allSpaces.map((s) => [s.id, isProjectSpace(s) ? readSpaceTargetDate(s.settings) : null]),
  );

  const progressBySpace = countSpaceProgress(ctx);

  // Completions in the last 7 days (same source as Metrics & Space Overview, excluding sample work).
  const doneLast7BySpace = new Map<string, number>();
  for (const item of listDoneItems(ctx, {
    from: shiftDateKey(dateKey, -6),
    to: dateKey,
    spaceId: null,
    ...(options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {}),
  })) {
    if (!item.spaceId || !spaceIds.has(item.spaceId)) continue;
    doneLast7BySpace.set(item.spaceId, (doneLast7BySpace.get(item.spaceId) ?? 0) + 1);
  }

  // Earliest due open item, overdue count, and due-after-target count per Space (including subtasks).
  const dueRows = ctx.conn.db
    .prepare(
      `SELECT i.id, i.space_id, i.title, i.due_at, parent.title AS parent_title
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
         AND i.due_at IS NOT NULL
       ORDER BY substr(i.due_at, 1, 10) ASC,
         CASE i.priority
           WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4
         END,
         i.position ASC,
         i.id ASC`,
    )
    .all() as Array<{
    id: string;
    space_id: string;
    title: string;
    due_at: string;
    parent_title: string | null;
  }>;

  const nextDueBySpace = new Map<
    string,
    { itemId: string; title: string; dueAt: string; parentTitle?: string | null }
  >();
  const overdueBySpace = new Map<string, number>();
  const dueAfterTargetBySpace = new Map<string, number>();

  for (const row of dueRows) {
    if (!spaceIds.has(row.space_id)) continue;
    if (!nextDueBySpace.has(row.space_id)) {
      nextDueBySpace.set(row.space_id, {
        itemId: row.id,
        title: row.title,
        dueAt: row.due_at,
        ...(row.parent_title ? { parentTitle: row.parent_title } : {}),
      });
    }
    const dueDay = row.due_at.slice(0, 10);
    if (dueDay < dateKey) {
      overdueBySpace.set(row.space_id, (overdueBySpace.get(row.space_id) ?? 0) + 1);
    }
    const targetDate = targetBySpace.get(row.space_id) ?? null;
    if (targetDate && dueDay > targetDate) {
      dueAfterTargetBySpace.set(row.space_id, (dueAfterTargetBySpace.get(row.space_id) ?? 0) + 1);
    }
  }

  // Open items (including subtasks) currently in progress in each Space.
  const inProgressAnyRows = ctx.conn.db
    .prepare(
      `SELECT DISTINCT i.space_id
       FROM items i
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
         AND st."group" = 'in_progress'`,
    )
    .all() as Array<{ space_id: string }>;
  const spacesWithAnyInProgress = new Set(inProgressAnyRows.map((r) => r.space_id));

  // Open items planned for this week (Monday onward) or future days.
  const weekMonday = mondayOf(dateKey);
  const plannedRows = ctx.conn.db
    .prepare(
      `SELECT DISTINCT i.space_id
       FROM items i
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_OPEN_SQL}
         AND i.scheduled_for IS NOT NULL
         AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?`,
    )
    .all(weekMonday) as Array<{ space_id: string }>;
  const spacesWithPlannedWork = new Set(plannedRows.map((r) => r.space_id));

  // Last completed timestamp per Space (including archived completions).
  const lastDoneRows = ctx.conn.db
    .prepare(
      `SELECT i.space_id, MAX(i.completed_at) AS last_done_at
       FROM items i
       WHERE i.space_id IS NOT NULL
         AND i.deleted_at IS NULL
         AND i.completed_at IS NOT NULL
       GROUP BY i.space_id`,
    )
    .all() as Array<{ space_id: string; last_done_at: string | null }>;
  const lastDoneBySpace = new Map(lastDoneRows.map((r) => [r.space_id, r.last_done_at]));

  // Last real work activity per Space (items, comments, focus sessions, pages — never Space settings edits).
  const lastActivityBySpace = new Map<string, string>();
  const mergeActivity = (rows: Array<{ space_id: string; ts: string | null }>) => {
    for (const row of rows) {
      if (!row.ts || !spaceIds.has(row.space_id)) continue;
      const merged = maxTimestamp(lastActivityBySpace.get(row.space_id), row.ts);
      if (merged) lastActivityBySpace.set(row.space_id, merged);
    }
  };

  mergeActivity(
    ctx.conn.db
      .prepare(
        `SELECT space_id, MAX(updated_at) AS ts
         FROM items
         WHERE space_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );
  mergeActivity(
    ctx.conn.db
      .prepare(
        `SELECT i.space_id, MAX(c.created_at) AS ts
         FROM item_comments c
         JOIN items i ON i.id = c.item_id
         WHERE i.space_id IS NOT NULL AND i.deleted_at IS NULL AND c.deleted_at IS NULL
         GROUP BY i.space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );
  mergeActivity(
    ctx.conn.db
      .prepare(
        `SELECT space_id, MAX(updated_at) AS ts
         FROM focus_sessions
         WHERE space_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );
  mergeActivity(
    ctx.conn.db
      .prepare(
        `SELECT space_id, MAX(updated_at) AS ts
         FROM pages
         WHERE space_id IS NOT NULL AND deleted_at IS NULL
         GROUP BY space_id`,
      )
      .all() as Array<{ space_id: string; ts: string | null }>,
  );

  const sampleSpaceId = getSample(ctx)?.spaceId ?? null;

  const summaries: ProjectSummary[] = allSpaces.map((space) => {
    const isProject = isProjectSpace(space);
    const targetDate = targetBySpace.get(space.id) ?? null;
    const progress = progressBySpace.get(space.id) ?? ZERO_PROGRESS;
    const doneLast7Days = doneLast7BySpace.get(space.id) ?? 0;
    const hasPlannedWork = spacesWithPlannedWork.has(space.id);
    const lastActivityAt = lastActivityBySpace.get(space.id) ?? null;
    const lastDoneAt = lastDoneBySpace.get(space.id) ?? null;
    const createdOldEnough =
      diffDateKeys(toLocalDateKeySafe(space.createdAt), dateKey) >= QUIET_PROJECT_AFTER_DAYS;
    const activityOldEnough =
      lastActivityAt === null ||
      diffDateKeys(toLocalDateKeySafe(lastActivityAt), dateKey) >= QUIET_PROJECT_AFTER_DAYS;

    const isQuiet =
      isProject &&
      space.id !== sampleSpaceId &&
      progress.open > 0 &&
      progress.inProgress === 0 &&
      !spacesWithAnyInProgress.has(space.id) &&
      !hasPlannedWork &&
      doneLast7Days === 0 &&
      createdOldEnough &&
      activityOldEnough;

    return {
      space: {
        id: space.id,
        slug: space.slug,
        name: space.name,
        description: space.description,
        color: space.color,
        template: space.template,
      },
      isProject,
      targetDate,
      openItems: progress.open,
      doneItems: progress.done,
      totalItems: progress.total,
      inProgressItems: progress.inProgress,
      doneLast7Days,
      nextDue: nextDueBySpace.get(space.id) ?? null,
      overdueCount: overdueBySpace.get(space.id) ?? 0,
      dueAfterTargetCount: dueAfterTargetBySpace.get(space.id) ?? 0,
      lastActivityAt,
      lastDoneAt,
      hasPlannedWork,
      isQuiet,
    };
  });

  const orderBySpace = new Map(allSpaces.map((space, idx) => [space.id, idx]));
  summaries.sort((a, b) => {
    const aHas = a.targetDate !== null ? 0 : 1;
    const bHas = b.targetDate !== null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (a.targetDate && b.targetDate && a.targetDate !== b.targetDate) {
      return a.targetDate.localeCompare(b.targetDate);
    }
    const aPos = orderBySpace.get(a.space.id) ?? 0;
    const bPos = orderBySpace.get(b.space.id) ?? 0;
    if (aPos !== bPos) return aPos - bPos;
    return compareNames(a.space.name, b.space.name) || a.space.id.localeCompare(b.space.id);
  });

  return summaries;
}

/**
 * Projects whose target date is within the next 7 days (or already past while items remain open),
 * surfaced calmly on Today.
 */
export function listUpcomingProjectTargets(
  ctx: CoreContext,
  dateKey: string,
): UpcomingProjectTarget[] {
  const horizon = shiftDateKey(dateKey, PROJECT_UPCOMING_DAYS);
  const projects = listProjectsOverview(ctx, { dateKey, includeAllSpaces: false });
  return projects
    .filter(
      (project): project is ProjectSummary & { targetDate: string } =>
        project.targetDate !== null &&
        project.targetDate <= horizon &&
        (project.openItems > 0 || project.targetDate >= dateKey),
    )
    .map((project) => ({
      spaceId: project.space.id,
      spaceName: project.space.name,
      spaceSlug: project.space.slug,
      spaceColor: project.space.color,
      targetDate: project.targetDate,
      doneItems: project.doneItems,
      totalItems: project.totalItems,
      openItems: project.openItems,
      dueAfterTargetCount: project.dueAfterTargetCount,
    }));
}

/**
 * Project Spaces with open work that have stood still for at least a week — nothing in progress,
 * nothing planned for this week or later, nothing finished in the last 7 days, and not recently
 * marked "Leave as is". Life areas and other non-project Spaces are excluded.
 */
export function listQuietProjects(
  ctx: CoreContext,
  todayKey: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): QuietProject[] {
  const spacesById = new Map(
    listSpaces(ctx, { includeArchived: false }).map((space) => [space.id, space]),
  );
  const projects = listProjectsOverview(ctx, {
    dateKey: todayKey,
    includeAllSpaces: false,
    ...(options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {}),
  });

  return projects
    .filter((project) => {
      if (!project.isQuiet) return false;
      const space = spacesById.get(project.space.id);
      if (!space) return false;
      const leftAsItIsOn = readSpaceLeftAsItIsOn(space.settings);
      if (leftAsItIsOn && diffDateKeys(leftAsItIsOn, todayKey) < QUIET_PROJECT_AFTER_DAYS) {
        return false;
      }
      return true;
    })
    .map((project) => ({
      spaceId: project.space.id,
      spaceName: project.space.name,
      spaceSlug: project.space.slug,
      spaceColor: project.space.color,
      openItems: project.openItems,
      doneItems: project.doneItems,
      totalItems: project.totalItems,
      targetDate: project.targetDate,
      lastDoneAt: project.lastDoneAt,
      lastActivityAt: project.lastActivityAt,
    }))
    .sort((a, b) => {
      const aSince = a.lastActivityAt ?? spacesById.get(a.spaceId)?.createdAt ?? "";
      const bSince = b.lastActivityAt ?? spacesById.get(b.spaceId)?.createdAt ?? "";
      if (aSince !== bSince) return aSince.localeCompare(bSince);
      const aTarget = a.targetDate ?? "9999-12-31";
      const bTarget = b.targetDate ?? "9999-12-31";
      if (aTarget !== bTarget) return aTarget.localeCompare(bTarget);
      return compareNames(a.spaceName, b.spaceName) || a.spaceId.localeCompare(b.spaceId);
    });
}
