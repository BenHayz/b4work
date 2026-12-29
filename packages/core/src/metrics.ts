import {
  type ActorType,
  type DoneItem,
  diffDateKeys,
  getLocalDateKey,
  type MetricsFocusItem,
  type MetricsHabit,
  type MetricsSummary,
  type MetricsTotals,
  type ModuleId,
  shiftDateKey,
} from "@b4work/contracts";
import { effectiveHabitBreaks, habitTargetForWeek, isDateOnBreak } from "@b4work/contracts/habits";
import {
  dateKeysInRange,
  MAX_METRICS_DAYS,
  previousMetricsPeriod,
} from "@b4work/contracts/metrics";
import { type AgentSpaceScope, type CoreContext, SAMPLE_ACTOR } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { ITEM_PARENT_TITLE_SQL } from "./itemSql.ts";
import { type HabitRow, mapHabitRow } from "./mappers.ts";
import { listSpaces } from "./spaces.ts";

// What got done in a date range. Every place that shows such numbers gets them from here, so
// that they are the same everywhere.

/** How many finished items a summary names. Its numbers count all of them. */
const MAX_LISTED = 200;

/**
 * All days from the first to the last one, both included.
 * - `spaceId === undefined`: all Spaces (and No Space)
 * - `spaceId === null`: only items/sessions in No Space
 * - `spaceId === string`: only that Space
 */
interface Period {
  from: string;
  to: string;
  spaceId?: string | null;
}

interface FocusTime {
  dateKey: string;
  spaceId: string | null;
  minutes: number;
  sessions: number;
}

function spaceFilterClause(
  column: string,
  spaceId: string | null | undefined,
): { sql: string; params: string[] } {
  if (spaceId === undefined) return { sql: "", params: [] };
  if (spaceId === null) return { sql: `AND ${column} IS NULL`, params: [] };
  return { sql: `AND ${column} = ?`, params: [spaceId] };
}

/**
 * What was finished on these days, the latest first. That includes what is in the archive by now,
 * but not the finished examples of the sample project: they were never work.
 *
 * Uses two disjoint partial-index branches (`archived_at IS NULL` -> `idx_items_completed_at`,
 * `archived_at IS NOT NULL` -> `idx_items_archived_at`) so full-year queries avoid scanning open items.
 */
export function listDoneItems(ctx: CoreContext, { from, to, spaceId }: Period): DoneItem[] {
  const fromPad = shiftDateKey(from, -1);
  const toPad = shiftDateKey(to, 2);
  const sp = spaceFilterClause("i.space_id", spaceId);
  const selectBranch = (archivedCond: string) => `
    SELECT i.id, i.title, i.space_id, ${ITEM_PARENT_TITLE_SQL}, i.completed_at, e.actor_type, e.actor_id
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
      AND ${archivedCond}
      AND (i.space_id IS NULL OR s.deleted_at IS NULL)
      AND COALESCE(json_extract(i.meta_json, '$.undatedCompletion'), 0) != 1
      AND i.completed_at IS NOT NULL
      AND i.completed_at >= ?
      AND i.completed_at < ?
      ${sp.sql}
  `;

  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM (
         ${selectBranch("i.archived_at IS NULL")}
         UNION ALL
         ${selectBranch("i.archived_at IS NOT NULL")}
       )
       ORDER BY completed_at DESC`,
    )
    .all(fromPad, toPad, ...sp.params, fromPad, toPad, ...sp.params) as Array<{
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
  const sp = spaceFilterClause("s.id", spaceId);
  return ctx.conn.db
    .prepare(
      `SELECT f.date_key AS dateKey, s.id AS spaceId,
              SUM(f.actual_minutes) AS minutes, COUNT(*) AS sessions
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id)
       WHERE f.deleted_at IS NULL
         AND f.status = 'completed'
         AND (COALESCE(i.space_id, f.space_id) IS NULL OR (s.id IS NOT NULL AND s.deleted_at IS NULL))
         AND f.date_key >= ?
         AND f.date_key <= ?
         ${sp.sql}
       GROUP BY f.date_key, s.id`,
    )
    .all(from, to, ...sp.params) as unknown as FocusTime[];
}

/** Focus time grouped by item (or label for unattached sessions), longest first. */
function listFocusByItem(
  ctx: CoreContext,
  { from, to, spaceId }: Period,
  agentSpaceScope?: AgentSpaceScope,
): MetricsFocusItem[] {
  const sp = spaceFilterClause("s.id", spaceId);
  const rows = ctx.conn.db
    .prepare(
      `SELECT
         CASE WHEN i.id IS NOT NULL THEN f.item_id ELSE NULL END AS itemId,
         COALESCE(i.title, NULLIF(TRIM(f.label), ''), 'Focus session') AS title,
         s.id AS spaceId,
         CASE
           WHEN i.id IS NOT NULL THEN (
             SELECT p.title FROM items p WHERE p.id = i.parent_id AND p.deleted_at IS NULL
           )
           ELSE NULL
         END AS parentTitle,
         SUM(f.actual_minutes) AS minutes,
         COUNT(*) AS sessions
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id)
       WHERE f.deleted_at IS NULL
         AND f.status = 'completed'
         AND f.actual_minutes > 0
         AND (COALESCE(i.space_id, f.space_id) IS NULL OR (s.id IS NOT NULL AND s.deleted_at IS NULL))
         AND f.date_key >= ?
         AND f.date_key <= ?
         ${sp.sql}
       GROUP BY
         CASE WHEN i.id IS NOT NULL THEN 'item:' || f.item_id
              ELSE 'label:' || COALESCE(s.id, '') || ':' || COALESCE(NULLIF(TRIM(f.label), ''), 'Focus session')
         END
       ORDER BY minutes DESC, sessions DESC, title ASC`,
    )
    .all(from, to, ...sp.params) as Array<{
    itemId: string | null;
    title: string;
    spaceId: string | null;
    parentTitle: string | null;
    minutes: number;
    sessions: number;
  }>;

  return rows
    .filter((row) => isSpaceVisible(row.spaceId, agentSpaceScope))
    .map((row) => ({
      itemId: row.itemId,
      title: row.title,
      spaceId: row.spaceId,
      ...(row.parentTitle ? { parentTitle: row.parentTitle } : {}),
      minutes: row.minutes,
      sessions: row.sessions,
    }));
}

/** How long these items were meant to take, and how long they took. */
function compareEstimates(
  ctx: CoreContext,
  doneItems: DoneItem[],
  lastDay: string,
): MetricsSummary["estimates"] {
  if (doneItems.length === 0) return null;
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

/**
 * Lightweight habit metrics aggregation for any range up to 2 years:
 * avoids `listHabits`'s full streak scan and avoids allocating unchecked day cells.
 */
function countHabitDays(
  ctx: CoreContext,
  dateKeys: string[],
  spaceId: string | null | undefined,
  agentSpaceScope?: AgentSpaceScope,
): { doneByDay: Map<string, number>; habits: MetricsHabit[] } {
  const from = dateKeys[0];
  const to = dateKeys.at(-1);
  if (!from || !to) return { doneByDay: new Map(), habits: [] };

  const habitsGlobalMode =
    ctx.listEffectiveModules().find(({ manifest }) => manifest.id === "habits")?.globalMode ??
    "disabled";
  if (habitsGlobalMode === "disabled") return { doneByDay: new Map(), habits: [] };

  const sp = spaceFilterClause("h.space_id", spaceId);
  const habitRows = ctx.conn.db
    .prepare(
      `SELECT h.*
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE h.deleted_at IS NULL
         AND h.archived_at IS NULL
         AND (h.space_id IS NULL OR s.deleted_at IS NULL)
         ${sp.sql}
       ORDER BY CASE WHEN h.position = '' THEN 1 ELSE 0 END, h.position ASC, h.created_at ASC, h.rowid ASC`,
    )
    .all(...sp.params) as unknown as HabitRow[];

  const enabledCache = new Map<string, boolean>();
  const isHabitScopeEnabled = (sid: string | null): boolean => {
    if (sid === null) return habitsGlobalMode === "enabled";
    const cached = enabledCache.get(sid);
    if (cached !== undefined) return cached;
    const ok = ctx.isModuleEnabled("habits", sid);
    enabledCache.set(sid, ok);
    return ok;
  };

  const habits = habitRows
    .map(mapHabitRow)
    .filter((h) => isHabitScopeEnabled(h.spaceId) && isSpaceVisible(h.spaceId, agentSpaceScope));
  if (habits.length === 0) return { doneByDay: new Map(), habits: [] };

  const idsJson = JSON.stringify(habits.map(({ id }) => id));
  const entryRows = ctx.conn.db
    .prepare(
      `SELECT habit_id AS id, date_key AS dateKey
       FROM habit_entries
       WHERE completed = 1
         AND habit_id IN (SELECT value FROM json_each(?))
         AND date_key >= ?
         AND date_key <= ?`,
    )
    .all(idsJson, from, to) as Array<{ id: string; dateKey: string }>;

  const doneByDay = new Map<string, number>();
  const doneByHabit = new Map<string, number>();
  for (const row of entryRows) {
    doneByDay.set(row.dateKey, (doneByDay.get(row.dateKey) ?? 0) + 1);
    doneByHabit.set(row.id, (doneByHabit.get(row.id) ?? 0) + 1);
  }

  const firstRows = ctx.conn.db
    .prepare(
      `SELECT habit_id AS id, MIN(date_key) AS dateKey
       FROM habit_entries
       WHERE completed = 1 AND habit_id IN (SELECT value FROM json_each(?))
       GROUP BY habit_id`,
    )
    .all(idsJson) as Array<{ id: string; dateKey: string }>;
  const firstByHabit = new Map(firstRows.map((r) => [r.id, r.dateKey]));

  const metricsHabits: MetricsHabit[] = habits.map((habit) => {
    const { id, title, color, spaceId: habitSpaceId, createdAt } = habit;
    // It is only expected since it began, which can be before someone wrote it down here
    const added = getLocalDateKey(new Date(createdAt));
    const firstDone = firstByHabit.get(id) ?? added;
    const began = firstDone < added ? firstDone : added;
    const archiveDay = habit.archivedAt ? getLocalDateKey(new Date(habit.archivedAt)) : null;
    const breaks = effectiveHabitBreaks(habit, archiveDay);

    let activeDays = 0;
    let plannedSum = 0;
    if (habit.targetHistory.length === 0 && breaks.length === 0) {
      if (began <= from) {
        activeDays = dateKeys.length;
      } else if (began <= to) {
        for (const dk of dateKeys) {
          if (dk >= began) activeDays += 1;
        }
      }
      plannedSum = activeDays * habit.targetPerWeek;
    } else {
      for (const dk of dateKeys) {
        if (dk >= began && !isDateOnBreak(breaks, dk)) {
          activeDays += 1;
          plannedSum += habitTargetForWeek(habit, dk);
        }
      }
    }

    return {
      id,
      title,
      color,
      spaceId: habitSpaceId,
      daysDone: doneByHabit.get(id) ?? 0,
      daysPlanned: activeDays === 0 ? 0 : Math.max(1, Math.round(plannedSum / 7)),
    };
  });

  return { doneByDay, habits: metricsHabits };
}

function emptyTotals(): MetricsTotals {
  return { itemsDone: 0, itemsDoneByAgents: 0, focusMinutes: 0, focusSessions: 0 };
}

function addUp(items: readonly DoneItem[], focus: readonly FocusTime[]): MetricsTotals {
  let itemsDoneByAgents = 0;
  for (const item of items) {
    if (item.agentId !== null) itemsDoneByAgents += 1;
  }
  let focusMinutes = 0;
  let focusSessions = 0;
  for (const entry of focus) {
    focusMinutes += entry.minutes;
    focusSessions += entry.sessions;
  }
  return {
    itemsDone: items.length,
    itemsDoneByAgents,
    focusMinutes,
    focusSessions,
  };
}

/**
 * Whether agent attribution should be visible for items in `spaceId` (`null` for No Space):
 * - Global `"disabled"`: never allowed anywhere.
 * - Global `"per_space"`: disallowed for `null` (No Space); allowed in Spaces that enable Agents.
 * - Global `"enabled"`: allowed unless a Space explicitly turns Agents off.
 */
function createAgentsAllowedChecker(ctx: CoreContext): (spaceId: string | null) => boolean {
  const agentsGlobalMode =
    ctx.listEffectiveModules().find(({ manifest }) => manifest.id === "agents")?.globalMode ??
    "disabled";
  if (agentsGlobalMode === "disabled") return () => false;
  const cache = new Map<string, boolean>();
  return (spaceId: string | null): boolean => {
    if (spaceId === null) return agentsGlobalMode === "enabled";
    const cached = cache.get(spaceId);
    if (cached !== undefined) return cached;
    const allowed = ctx.isModuleEnabled("agents", spaceId);
    cache.set(spaceId, allowed);
    return allowed;
  };
}

function redactDoneItemsForAgents(ctx: CoreContext, items: readonly DoneItem[]): DoneItem[] {
  const isAgentsAllowed = createAgentsAllowedChecker(ctx);
  return items.map((item) =>
    item.agentId === null || isAgentsAllowed(item.spaceId) ? item : { ...item, agentId: null },
  );
}

/** What got done in one Space in this many days, the last of which is `dateKey`. */
export function summarizeSpace(
  ctx: CoreContext,
  { spaceId, days, dateKey }: { spaceId: string; days: number; dateKey: string },
): Pick<MetricsSummary, "total" | "doneItems"> {
  const period: Period = { from: shiftDateKey(dateKey, 1 - days), to: dateKey, spaceId };
  const items = redactDoneItemsForAgents(ctx, listDoneItems(ctx, period));
  const focus = ctx.isModuleEnabled("today", spaceId) ? listFocusTime(ctx, period) : [];
  return { total: addUp(items, focus), doneItems: items.slice(0, MAX_LISTED) };
}

/** What got done in `[from, to]` (inclusive), optionally narrowed to one Space (or `null` for No Space). */
export function summarizeRange(
  ctx: CoreContext,
  {
    from,
    to,
    spaceId,
    agentSpaceScope,
  }: {
    from: string;
    to: string;
    spaceId?: string | null;
    agentSpaceScope?: AgentSpaceScope;
  },
): MetricsSummary {
  if (from > to) {
    throw new B4WorkError("VALIDATION", '"from" must be on or before "to".');
  }
  const dayCount = diffDateKeys(from, to) + 1;
  if (dayCount <= 0 || dayCount > MAX_METRICS_DAYS) {
    throw new B4WorkError(
      "VALIDATION",
      `Choose a period between 1 and ${MAX_METRICS_DAYS} days long.`,
    );
  }
  const dateKeys = dateKeysInRange(from, to, MAX_METRICS_DAYS);

  const modules = ctx.listEffectiveModules();
  const isUsed = (id: ModuleId) =>
    modules.some(({ manifest, globalMode }) => manifest.id === id && globalMode !== "disabled");

  const prev = previousMetricsPeriod(from, to);
  const visible = (sid: string | null) => isSpaceVisible(sid, agentSpaceScope);

  // Query current + preceding window in one shot when adjacent (`prev.to === shiftDateKey(from, -1)`)
  const combinedFrom = prev.from < from ? prev.from : from;
  const combinedTo = prev.to > to ? prev.to : to;
  const combinedPeriod: Period = { from: combinedFrom, to: combinedTo, spaceId };

  const allItems = redactDoneItemsForAgents(
    ctx,
    listDoneItems(ctx, combinedPeriod).filter(({ spaceId: sid }) => visible(sid)),
  );
  const todayUsed = isUsed("today");
  const allFocus = todayUsed
    ? listFocusTime(ctx, combinedPeriod).filter(({ spaceId: sid }) => visible(sid))
    : [];

  const items: DoneItem[] = [];
  const beforeItems: DoneItem[] = [];
  const dayStats = new Map<string, MetricsTotals>();
  const spaceStats = new Map<string | null, MetricsTotals>();

  const bumpTotals = (map: Map<string | null, MetricsTotals>, key: string | null) => {
    let entry = map.get(key);
    if (!entry) {
      entry = emptyTotals();
      map.set(key, entry);
    }
    return entry;
  };
  const bumpDay = (key: string) => {
    let entry = dayStats.get(key);
    if (!entry) {
      entry = emptyTotals();
      dayStats.set(key, entry);
    }
    return entry;
  };

  for (const item of allItems) {
    if (item.dateKey >= from && item.dateKey <= to) {
      items.push(item);
      const d = bumpDay(item.dateKey);
      d.itemsDone += 1;
      if (item.agentId !== null) d.itemsDoneByAgents += 1;
      const s = bumpTotals(spaceStats, item.spaceId);
      s.itemsDone += 1;
      if (item.agentId !== null) s.itemsDoneByAgents += 1;
    } else if (item.dateKey >= prev.from && item.dateKey <= prev.to) {
      beforeItems.push(item);
    }
  }

  const focus: FocusTime[] = [];
  const beforeFocus: FocusTime[] = [];
  for (const entry of allFocus) {
    if (entry.dateKey >= from && entry.dateKey <= to) {
      focus.push(entry);
      const d = bumpDay(entry.dateKey);
      d.focusMinutes += entry.minutes;
      d.focusSessions += entry.sessions;
      const s = bumpTotals(spaceStats, entry.spaceId);
      s.focusMinutes += entry.minutes;
      s.focusSessions += entry.sessions;
    } else if (entry.dateKey >= prev.from && entry.dateKey <= prev.to) {
      beforeFocus.push(entry);
    }
  }

  const { doneByDay: habitDoneByDay, habits } = isUsed("habits")
    ? countHabitDays(ctx, dateKeys, spaceId, agentSpaceScope)
    : { doneByDay: new Map<string, number>(), habits: [] };

  const visibleSpaces = [
    ...listSpaces(ctx).filter((space) => visible(space.id)),
    ...(visible(null) ? [null] : []),
  ];

  const spaces = visibleSpaces
    .map((space) => {
      const totals = spaceStats.get(space?.id ?? null);
      if (!totals || (totals.itemsDone === 0 && totals.focusMinutes === 0)) return null;
      return {
        space: space && {
          id: space.id,
          name: space.name,
          slug: space.slug,
          color: space.color,
          archivedAt: space.archivedAt,
        },
        ...totals,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  return {
    days: dateKeys.map((day) => {
      const totals = dayStats.get(day) ?? emptyTotals();
      return {
        dateKey: day,
        ...totals,
        habitsDone: habitDoneByDay.get(day) ?? 0,
      };
    }),
    total: addUp(items, focus),
    before: addUp(beforeItems, beforeFocus),
    spaces,
    habits,
    doneItems: items.slice(0, MAX_LISTED),
    focusByItem: todayUsed ? listFocusByItem(ctx, { from, to, spaceId }, agentSpaceScope) : [],
    estimates: todayUsed ? compareEstimates(ctx, items, to) : null,
  };
}

/** What got done in this many days, the last of which is `dateKey`. */
export function summarizeDays(
  ctx: CoreContext,
  {
    days,
    dateKey,
    spaceId,
    agentSpaceScope,
  }: {
    days: number;
    dateKey: string;
    spaceId?: string | null;
    agentSpaceScope?: AgentSpaceScope;
  },
): MetricsSummary {
  if (!Number.isInteger(days) || days < 1 || days > MAX_METRICS_DAYS) {
    throw new B4WorkError(
      "VALIDATION",
      `Choose a period between 1 and ${MAX_METRICS_DAYS} days long.`,
    );
  }
  return summarizeRange(ctx, {
    from: shiftDateKey(dateKey, 1 - days),
    to: dateKey,
    spaceId,
    agentSpaceScope,
  });
}

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

function csvCell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const safe = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats every completed focus session in `[from, to]` (optionally for one Space or No Space)
 * as a spreadsheet-ready CSV table: `Day,Space,Item,Minutes,Note`.
 */
export function exportFocusSessionsCsv(
  ctx: CoreContext,
  {
    from,
    to,
    spaceId,
    agentSpaceScope,
  }: {
    from: string;
    to: string;
    spaceId?: string | null;
    agentSpaceScope?: AgentSpaceScope;
  },
): string {
  ctx.assertModuleEnabled("metrics");
  ctx.assertModuleEnabled("today");
  if (from > to) {
    throw new B4WorkError("VALIDATION", '"from" must be on or before "to".');
  }
  const sp = spaceFilterClause("s.id", spaceId);
  const rows = ctx.conn.db
    .prepare(
      `SELECT
         f.date_key AS dateKey,
         s.id AS spaceId,
         s.name AS spaceName,
         COALESCE(i.title, NULLIF(TRIM(f.label), ''), 'Focus session') AS itemTitle,
         f.actual_minutes AS minutes,
         f.note AS note
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id)
       WHERE f.deleted_at IS NULL
         AND f.status = 'completed'
         AND (COALESCE(i.space_id, f.space_id) IS NULL OR (s.id IS NOT NULL AND s.deleted_at IS NULL))
         AND f.date_key >= ?
         AND f.date_key <= ?
         ${sp.sql}
       ORDER BY f.date_key ASC, f.started_at ASC`,
    )
    .all(from, to, ...sp.params) as Array<{
    dateKey: string;
    spaceId: string | null;
    spaceName: string | null;
    itemTitle: string;
    minutes: number;
    note: string;
  }>;

  const lines = ["Day,Space,Item,Minutes,Note"];
  for (const row of rows) {
    if (!isSpaceVisible(row.spaceId, agentSpaceScope)) continue;
    lines.push(
      [
        csvCell(row.dateKey),
        csvCell(row.spaceName ?? ""),
        csvCell(row.itemTitle),
        csvCell(row.minutes),
        csvCell(row.note),
      ].join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
