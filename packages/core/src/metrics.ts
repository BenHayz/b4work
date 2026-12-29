import {
  type ActorType,
  type DoneItem,
  getLocalDateKey,
  type MetricsHabit,
  type MetricsSummary,
  type MetricsTotals,
  type ModuleId,
  recentDateKeys,
  shiftDateKey,
} from "@b4work/contracts";
import { effectiveHabitBreaks, habitTargetForWeek, isDateOnBreak } from "@b4work/contracts/habits";
import { type AgentSpaceScope, type CoreContext, SAMPLE_ACTOR } from "./context.ts";
import { listHabits, readHabitDays } from "./habits.ts";
import { ITEM_PARENT_TITLE_SQL } from "./itemSql.ts";
import { listSpaces } from "./spaces.ts";

// What got done in a number of days. Every place that shows such numbers gets them from here, so
// that they are the same everywhere.

/** How many finished items a summary names. Its numbers count all of them. */
const MAX_LISTED = 200;

/** All days from the first to the last one, both included. In one Space, or everywhere. */
interface Period {
  from: string;
  to: string;
  spaceId: string | null;
}

interface FocusTime {
  dateKey: string;
  spaceId: string | null;
  minutes: number;
  sessions: number;
}

/**
 * What was finished on these days, the latest first. That includes what is in the archive by now,
 * but not the finished examples of the sample project: they were never work.
 */
export function listDoneItems(ctx: CoreContext, { from, to, spaceId }: Period): DoneItem[] {
  const rows = ctx.conn.db
    .prepare(
      // An item was finished by whoever first gave it this time. Undo and redo can repeat that.
      `SELECT i.id, i.title, i.space_id, ${ITEM_PARENT_TITLE_SQL}, i.completed_at, e.actor_type, e.actor_id
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN event_log e ON e.seq = (
         SELECT MIN(seq)
         FROM event_log
         WHERE entity_type = 'item'
           AND entity_id = i.id
           AND json_extract(patch_after_json, '$.completedAt') = i.completed_at
       )
       WHERE i.deleted_at IS NULL
         AND s.deleted_at IS NULL
         AND COALESCE(json_extract(i.meta_json, '$.undatedCompletion'), 0) != 1
         AND i.completed_at >= ?
         AND i.completed_at < ?
         AND (? IS NULL OR i.space_id = ?)
       ORDER BY i.completed_at DESC`,
    )
    // These times can be in any time zone, so this reads a day more at both ends
    .all(shiftDateKey(from, -1), shiftDateKey(to, 2), spaceId, spaceId) as Array<{
    id: string;
    title: string;
    space_id: string | null;
    parent_title: string | null;
    completed_at: string;
    actor_type: ActorType | null;
    actor_id: string | null;
  }>;
  return rows
    .filter((row) => row.actor_type !== SAMPLE_ACTOR.type || row.actor_id !== SAMPLE_ACTOR.id)
    .map((row) => ({
      id: row.id,
      title: row.title,
      spaceId: row.space_id,
      parentTitle: row.parent_title ?? null,
      dateKey: getLocalDateKey(new Date(row.completed_at)),
      agentId: row.actor_type === "agent" ? row.actor_id : null,
    }))
    .filter(({ dateKey }) => dateKey >= from && dateKey <= to);
}

/** The focus time of these days. It counts for the Space that its item is in now. */
function listFocusTime(ctx: CoreContext, { from, to, spaceId }: Period): FocusTime[] {
  return ctx.conn.db
    .prepare(
      `SELECT f.date_key AS dateKey, s.id AS spaceId,
              SUM(f.actual_minutes) AS minutes, COUNT(*) AS sessions
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id) AND s.deleted_at IS NULL
       WHERE f.deleted_at IS NULL
         AND f.status = 'completed'
         AND f.date_key >= ?
         AND f.date_key <= ?
         AND (? IS NULL OR s.id = ?)
       GROUP BY f.date_key, s.id`,
    )
    .all(from, to, spaceId, spaceId) as unknown as FocusTime[];
}

/** How long these items were meant to take, and how long they took. */
function compareEstimates(
  ctx: CoreContext,
  doneItems: DoneItem[],
  lastDay: string,
): MetricsSummary["estimates"] {
  const sums = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS items, SUM(estimate) AS estimated, SUM(minutes) AS spent
       FROM (
         SELECT i.estimated_minutes AS estimate, SUM(f.actual_minutes) AS minutes
         FROM items i
         JOIN focus_sessions f ON f.item_id = i.id
         WHERE i.id IN (SELECT value FROM json_each(?))
           AND i.estimated_minutes IS NOT NULL
           AND f.deleted_at IS NULL
           AND f.status = 'completed'
           AND f.actual_minutes > 0
           AND f.date_key <= ?
         GROUP BY i.id
       )`,
    )
    .get(JSON.stringify(doneItems.map(({ id }) => id)), lastDay) as {
    items: number;
    estimated: number;
    spent: number;
  };
  return sums.items === 0
    ? null
    : { items: sums.items, estimatedMinutes: sums.estimated, focusMinutes: sums.spent };
}

function isSpaceVisible(spaceId: string | null, agentSpaceScope?: AgentSpaceScope): boolean {
  if (!agentSpaceScope) return true;
  if (spaceId === null) return agentSpaceScope.allowsGlobal;
  return agentSpaceScope.allowedSpaceIds.includes(spaceId);
}

/** On which of these days each habit was done, and on how many it was meant to be. */
function countHabitDays(ctx: CoreContext, dateKeys: string[], agentSpaceScope?: AgentSpaceScope) {
  const habits = listHabits(ctx, { dateKey: dateKeys.at(-1) })
    .map(({ habit }) => habit)
    .filter(({ spaceId }) => isSpaceVisible(spaceId, agentSpaceScope));
  if (habits.length === 0) return { done: [], habits: [] };
  const ids = habits.map(({ id }) => id);
  const daysOf = readHabitDays(ctx, ids, dateKeys);
  const done = ids.flatMap((id) =>
    (daysOf.get(id) ?? []).filter((day) => day.completed).map(({ dateKey }) => ({ id, dateKey })),
  );
  const firstDays = ctx.conn.db
    .prepare(
      `SELECT habit_id AS id, MIN(date_key) AS dateKey
       FROM habit_entries
       WHERE completed = 1 AND habit_id IN (SELECT value FROM json_each(?))
       GROUP BY habit_id`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string; dateKey: string }>;
  return {
    done,
    habits: habits.map((habit): MetricsHabit => {
      const { id, title, color, spaceId, createdAt } = habit;
      // It is only expected since it began, which can be before someone wrote it down here
      const added = getLocalDateKey(new Date(createdAt));
      const firstDone = firstDays.find((first) => first.id === id)?.dateKey ?? added;
      const began = firstDone < added ? firstDone : added;
      const archiveDay = habit.archivedAt ? getLocalDateKey(new Date(habit.archivedAt)) : null;
      const breaks = effectiveHabitBreaks(habit, archiveDay);
      const activeDates = dateKeys.filter(
        (dateKey) => dateKey >= began && !isDateOnBreak(breaks, dateKey),
      );
      const plannedSum = activeDates.reduce(
        (sum, dateKey) => sum + habitTargetForWeek(habit, dateKey),
        0,
      );
      return {
        id,
        title,
        color,
        spaceId,
        daysDone: done.filter((day) => day.id === id).length,
        daysPlanned: activeDates.length === 0 ? 0 : Math.max(1, Math.round(plannedSum / 7)),
      };
    }),
  };
}

function addUp(items: DoneItem[], focus: FocusTime[]): MetricsTotals {
  return {
    itemsDone: items.length,
    itemsDoneByAgents: items.filter(({ agentId }) => agentId !== null).length,
    focusMinutes: focus.reduce((sum, { minutes }) => sum + minutes, 0),
    focusSessions: focus.reduce((sum, { sessions }) => sum + sessions, 0),
  };
}

/** What got done in one Space in this many days, the last of which is `dateKey`. */
export function summarizeSpace(
  ctx: CoreContext,
  { spaceId, days, dateKey }: { spaceId: string; days: number; dateKey: string },
): Pick<MetricsSummary, "total" | "doneItems"> {
  const period = { from: shiftDateKey(dateKey, 1 - days), to: dateKey, spaceId };
  const withAgents = ctx.isModuleEnabled("agents", spaceId);
  const items = listDoneItems(ctx, period).map((item) =>
    withAgents ? item : { ...item, agentId: null },
  );
  const focus = ctx.isModuleEnabled("today", spaceId) ? listFocusTime(ctx, period) : [];
  return { total: addUp(items, focus), doneItems: items.slice(0, MAX_LISTED) };
}

/** What got done in this many days, the last of which is `dateKey`. */
export function summarizeDays(
  ctx: CoreContext,
  {
    days,
    dateKey,
    agentSpaceScope,
  }: { days: number; dateKey: string; agentSpaceScope?: AgentSpaceScope },
): MetricsSummary {
  const modules = ctx.listEffectiveModules();
  const isUsed = (id: ModuleId) =>
    modules.some(({ manifest, globalMode }) => manifest.id === id && globalMode !== "disabled");

  const dateKeys = recentDateKeys(dateKey, days);
  const from = shiftDateKey(dateKey, 1 - days);
  const isBefore = (entry: { dateKey: string }) => entry.dateKey < from;
  const isNow = (entry: { dateKey: string }) => entry.dateKey >= from;
  const visible = (spaceId: string | null) => isSpaceVisible(spaceId, agentSpaceScope);
  const both = { from: shiftDateKey(from, -days), to: dateKey, spaceId: null };
  const allItems = listDoneItems(ctx, both).filter(({ spaceId }) => visible(spaceId));
  const allFocus = isUsed("today")
    ? listFocusTime(ctx, both).filter(({ spaceId }) => visible(spaceId))
    : [];
  const items = allItems.filter(isNow);
  const focus = allFocus.filter(isNow);
  const { done: habitDays, habits } = isUsed("habits")
    ? countHabitDays(ctx, dateKeys, agentSpaceScope)
    : { done: [], habits: [] };
  const visibleSpaces = [
    ...listSpaces(ctx).filter((space) => visible(space.id)),
    ...(visible(null) ? [null] : []),
  ];

  return {
    days: dateKeys.map((day) => {
      const isOnDay = (entry: { dateKey: string }) => entry.dateKey === day;
      return {
        dateKey: day,
        ...addUp(items.filter(isOnDay), focus.filter(isOnDay)),
        habitsDone: habitDays.filter(isOnDay).length,
      };
    }),
    total: addUp(items, focus),
    before: addUp(allItems.filter(isBefore), allFocus.filter(isBefore)),
    spaces: visibleSpaces
      .map((space) => {
        const isInSpace = (entry: { spaceId: string | null }) =>
          entry.spaceId === (space?.id ?? null);
        return {
          space: space && {
            id: space.id,
            name: space.name,
            slug: space.slug,
            color: space.color,
            archivedAt: space.archivedAt,
          },
          ...addUp(items.filter(isInSpace), focus.filter(isInSpace)),
        };
      })
      .filter(({ itemsDone, focusMinutes }) => itemsDone > 0 || focusMinutes > 0),
    habits,
    doneItems: items.slice(0, MAX_LISTED),
    estimates: isUsed("today") ? compareEstimates(ctx, items, dateKey) : null,
  };
}
