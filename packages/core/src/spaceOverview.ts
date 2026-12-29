import {
  dueDatesOf,
  type Item,
  isProjectSpace,
  type LinkedPageSummary,
  type ModuleId,
  readSpaceAgentInstructions,
  readSpaceTargetDate,
  type SpaceOverview,
  type Status,
  shiftDateKey,
} from "@b4work/contracts";
import type { CoreContext, ListItemsFilter } from "./context.ts";
import { listCyclesWithProgress } from "./cycles.ts";
import { DUE_SOON_DAYS } from "./deadlines.ts";
import { listHabits } from "./habits.ts";
import { IS_BLOCKED_SQL, IS_OPEN_SQL, IS_TOP_LEVEL_SQL, ITEM_COLUMNS_SQL } from "./itemSql.ts";
import {
  countItems,
  getActiveBlockerCounts,
  getActiveBlockingCounts,
  getSubtaskCounts,
  listItems,
} from "./items.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";
import { summarizeSpace } from "./metrics.ts";
import { countSpaceProgress, listProjectsWithProgress } from "./projects.ts";
import { countWaitingProposalsForSpace } from "./proposals.ts";
import { getSpaceBySlug, listSpaceItemTemplates } from "./spaces.ts";
import { listStatuses } from "./statuses.ts";

const MAX_UP_NEXT = 6;
const MAX_PAGES = 6;
const MAX_NEEDS_ME = 50;
const MAX_DUE_AFTER_TARGET = 20;

/** What is going on in a Space. What belongs to a module that is off there is empty. */
export function getSpaceOverview(
  ctx: CoreContext,
  spaceIdOrSlug: string,
  options: { dateKey?: string } = {},
): SpaceOverview | null {
  const space = ctx.getSpace(spaceIdOrSlug) ?? getSpaceBySlug(ctx, spaceIdOrSlug);
  if (!space) return null;
  const spaceId = space.id;
  const dateKey = options.dateKey ?? ctx.todayDateKey();
  const isOn = (id: ModuleId) => ctx.isModuleEnabled(id, spaceId);
  const agentsOn = isOn("agents");

  // Top-level open items count matches the unfiltered Space list ("Show all N open items").
  // Attribute filters in a Space include matching subtasks, so each attribute count includes subtasks too.
  const totalOpen = countItems(ctx, { spaceId, topLevelOnly: true, includeCompleted: false });
  const countOpenWithSubtasks = (filter: ListItemsFilter) =>
    countItems(ctx, { spaceId, includeCompleted: false, ...filter });

  const needsMe = listItems(ctx, {
    spaceId,
    waitingOn: "me",
    includeCompleted: false,
    urgentFirst: true,
    limit: MAX_NEEDS_ME,
  });
  const needsMeTotal = countItems(ctx, { spaceId, waitingOn: "me", includeCompleted: false });
  const upNext = listUpNext(ctx, { spaceId, dateKey, agentsOn });
  const shownIds = [...needsMe, ...upNext].map((item) => item.id);
  const pagesEnabled = isOn("pages");
  const targetDate = isProjectSpace(space) ? readSpaceTargetDate(space.settings) : null;
  const progressCounts = countSpaceProgress(ctx, spaceId).get(spaceId);
  const progress = {
    done: progressCounts?.done ?? 0,
    total: progressCounts?.total ?? 0,
  };
  const dueAfterFilter = targetDate ? { dueAfter: shiftDateKey(targetDate, 1) } : null;
  const dueAfterTargetCount = dueAfterFilter ? countOpenWithSubtasks(dueAfterFilter) : 0;
  const dueAfterTargetItems = dueAfterFilter
    ? listItems(ctx, {
        spaceId,
        includeCompleted: false,
        ...dueAfterFilter,
        sortBy: "dueAt",
        sortDir: "asc",
        limit: MAX_DUE_AFTER_TARGET,
      }).flatMap((item) =>
        item.dueAt
          ? [
              {
                id: item.id,
                title: item.title,
                dueAt: item.dueAt,
                ...(item.parentTitle ? { parentTitle: item.parentTitle } : {}),
              },
            ]
          : [],
      )
    : [];

  return {
    dateKey,
    space: { ...space, repoPath: null },
    hasRepo: Boolean(space.repoPath),
    targetDate,
    progress,
    dueAfterTargetCount,
    dueAfterTargetItems,
    statuses: countByStatus(ctx, spaceId, listStatuses(ctx, spaceId)),
    open: {
      total: totalOpen,
      overdue: countOpenWithSubtasks(dueDatesOf("overdue", dateKey)),
      dueNext7Days: countOpenWithSubtasks(dueDatesOf("next_7d", dateKey)),
      blocked: countOpenWithSubtasks({ blockedOnly: true }),
      withAgents: agentsOn ? countOpenWithSubtasks({ waitingOn: "agent" }) : 0,
      withOthers: countOpenWithSubtasks({ waitingOn: "other" }),
      later: countOpenWithSubtasks({ waitingOn: "date" }),
    },
    needsMe,
    needsMeTotal,
    approvalsWaiting: agentsOn ? countApprovals(ctx, spaceId) : 0,
    upNext,
    subtaskCounts: getSubtaskCounts(ctx, shownIds),
    activeBlockerCounts: getActiveBlockerCounts(ctx, shownIds),
    activeBlockingCounts: getActiveBlockingCounts(ctx, shownIds),
    last7Days: summarizeSpace(ctx, { spaceId, days: 7, dateKey }),
    projects: listProjectsWithProgress(ctx, spaceId, { includeArchived: false }),
    cycles: isOn("cycles")
      ? listCyclesWithProgress(ctx, spaceId).filter(({ cycle }) => cycle.status !== "completed")
      : [],
    pages: pagesEnabled ? listLatestPages(ctx, spaceId) : [],
    pagesTotal: pagesEnabled ? countSpacePages(ctx, spaceId) : 0,
    habits: isOn("habits") ? listHabits(ctx, { dateKey, spaceId }) : [],
    agentInstructions: agentsOn ? readSpaceAgentInstructions(space.settings) : null,
    templates: listSpaceItemTemplates(ctx, spaceId),
  };
}

function countByStatus(
  ctx: CoreContext,
  spaceId: string,
  statuses: readonly Status[],
): SpaceOverview["statuses"] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.status_id AS id, COUNT(*) AS items
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       WHERE i.space_id = ?
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_TOP_LEVEL_SQL}
       GROUP BY i.status_id`,
    )
    .all(spaceId) as Array<{ id: string | null; items: number }>;
  const items = new Map(rows.map((row) => [row.id, row.items]));
  return statuses.map(({ id, name, group, color }) => ({
    id,
    name,
    group,
    color,
    items: items.get(id) ?? 0,
  }));
}

/**
 * What someone could start with: open items that wait for nothing and nobody. What is started, planned
 * for now or due soon comes first, and what has its day later comes last.
 */
function listUpNext(
  ctx: CoreContext,
  { spaceId, dateKey, agentsOn }: { spaceId: string; dateKey: string; agentsOn: boolean },
): Item[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.space_id = ?
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND ${IS_TOP_LEVEL_SQL}
         AND ${IS_OPEN_SQL}
         AND NOT ${IS_BLOCKED_SQL}
         AND (i.waiting_on IS NULL OR i.waiting_on = ?)
       ORDER BY
         CASE
           WHEN substr(i.due_at, 1, 10) <= ? THEN 0
           WHEN i.scheduled_for > ? THEN 2
           WHEN i.scheduled_for IS NOT NULL OR st."group" = 'in_progress' THEN 0
           ELSE 1
         END,
         CASE i.priority
           WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4
         END,
         COALESCE(substr(i.due_at, 1, 10), i.scheduled_for, '9999-12-31'),
         i.position
       LIMIT ?`,
    )
    .all(
      spaceId,
      // Where agents are off, nobody can see that an item still waits for one
      agentsOn ? null : "agent",
      shiftDateKey(dateKey, DUE_SOON_DAYS),
      dateKey,
      MAX_UP_NEXT,
    ) as unknown as ItemRow[];
  return rows
    .map(mapItemRow)
    .map((item) => (item.waitingOn ? { ...item, waitingOn: null, waitingNote: null } : item));
}

function countApprovals(ctx: CoreContext, spaceId: string): number {
  return countWaitingProposalsForSpace(ctx, spaceId);
}

function listLatestPages(ctx: CoreContext, spaceId: string): LinkedPageSummary[] {
  return ctx.conn.db
    .prepare(
      `SELECT id, title, kind, space_id AS spaceId, updated_at AS updatedAt
       FROM pages
       WHERE space_id = ? AND deleted_at IS NULL
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(spaceId, MAX_PAGES) as unknown as LinkedPageSummary[];
}

function countSpacePages(ctx: CoreContext, spaceId: string): number {
  const { cnt } = ctx.conn.db
    .prepare("SELECT COUNT(*) AS cnt FROM pages WHERE space_id = ? AND deleted_at IS NULL")
    .get(spaceId) as { cnt: number };
  return cnt;
}
