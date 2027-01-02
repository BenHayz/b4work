import { randomUUID } from "node:crypto";
import type {
  CreateHabitInput,
  Habit,
  HabitBreak,
  HabitDayCell,
  HabitEntry,
  HabitWithProgress,
  LogHabitInput,
  ReorderHabitsInput,
  SetHabitsBreakInput,
  UpdateHabitInput,
} from "@b4work/contracts";
import {
  DateKeySchema,
  diffDateKeys,
  formatHumanDateKey,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  getLocalDateKey,
  isValidOrderKey,
  MAX_HABIT_HISTORY_DAYS,
  mondayOf,
  recentDateKeys,
  shiftDateKey,
} from "@b4work/contracts";
import {
  countAvailableDaysLeftInWeek,
  effectiveHabitBreaks,
  endHabitBreak,
  findActiveBreak,
  formatHabitAmount,
  habitActiveDaysInWeek,
  habitEffectiveWeekGoal,
  habitTargetForWeek,
  isDateOnBreak,
  normalizeHabitBreaks,
  normalizeHabitTargetHistory,
  recordHabitTargetChange,
  roundHabitValue,
  startHabitBreak,
} from "@b4work/contracts/habits";
import { countOf } from "@b4work/contracts/words";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";
import { ensureDefaultSpace, peekDefaultSpaceId } from "./inbox.ts";
import { deepEqual, type HabitEntryRow, type HabitRow, mapHabitRow } from "./mappers.ts";
import { assertAgentsAllowedForUntargetedAgent, formatModuleDisabledMessage } from "./modules.ts";
import { assertSpaceNotArchivedForAgent } from "./spaces.ts";

function assertValidDateKey(dateKey: string): void {
  const parsed = DateKeySchema.safeParse(dateKey);
  if (!parsed.success) {
    throw new B4WorkError(
      "VALIDATION",
      `"${dateKey}" is not a valid calendar date. Use YYYY-MM-DD, such as 2026-12-30.`,
    );
  }
}

export function assertHabitsEnabledForScope(ctx: CoreContext, spaceId: string | null): void {
  if (spaceId !== null) {
    ctx.assertModuleEnabled("habits", spaceId);
    return;
  }
  const globalMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "habits")?.globalMode ?? "disabled";
  if (globalMode !== "enabled") {
    throw new B4WorkError(
      "MODULE_DISABLED",
      formatModuleDisabledMessage("habits", { perSpace: globalMode === "per_space" }),
      { moduleId: "habits", spaceId: null },
    );
  }
}

function breaksForHabit(habit: Pick<Habit, "archivedAt" | "breaks">): HabitBreak[] {
  const archiveDay = habit.archivedAt ? getLocalDateKey(new Date(habit.archivedAt)) : null;
  return effectiveHabitBreaks(habit, archiveDay);
}

/** Earliest day the habit existed (either when created or its first completed entry if backfilled). */
export function habitStartDateKey(
  habit: Pick<Habit, "createdAt">,
  firstDoneDateKey?: string | null,
): string {
  const createdDay = getLocalDateKey(new Date(habit.createdAt));
  return firstDoneDateKey && firstDoneDateKey < createdDay ? firstDoneDateKey : createdDay;
}

/** Maximum number of weeks `describeWeeks` scans so legacy extreme dates can never hang the daemon. */
const MAX_STREAK_WEEKS = 10_500;

/**
 * How a habit is going, from the days it was done in each week (Monday to Sunday), accounting for:
 * - historical weekly targets (`targetHistory`)
 * - first-week fair share (`began` date)
 * - breaks and archived periods (`breaks` / `archivedAt`): full-break weeks neither add to nor end
 *   the streak, and partial-break weeks ask for their rounded share of the remaining active days.
 */
export function describeWeeks(
  daysByWeek: ReadonlyMap<string, number>,
  habit: Pick<Habit, "targetPerWeek" | "targetHistory" | "createdAt" | "archivedAt" | "breaks">,
  today: string,
  firstDoneDateKey: string | null,
) {
  const thisWeek = mondayOf(today);
  const breaks = breaksForHabit(habit);
  const began = habitStartDateKey(habit, firstDoneDateKey);
  const firstWeek = mondayOf(began);

  const completedThisWeek = daysByWeek.get(thisWeek) ?? 0;
  const thisWeekActive = habitActiveDaysInWeek(thisWeek, began, breaks);
  const thisWeekBaseGoal = habitTargetForWeek(habit, thisWeek);
  const { goal: targetThisWeek } = habitEffectiveWeekGoal(thisWeekBaseGoal, thisWeekActive);

  let weeksInARow = 0;
  let mostWeeksInARow = 0;

  if (thisWeek.length === 10 && (firstWeek.length !== 10 || firstWeek <= thisWeek)) {
    const spanWeeks =
      firstWeek.length === 10 ? Math.floor(diffDateKeys(firstWeek, thisWeek) / 7) + 1 : 1;
    let week =
      firstWeek.length !== 10
        ? thisWeek
        : spanWeeks > MAX_STREAK_WEEKS
          ? shiftDateKey(thisWeek, -7 * (MAX_STREAK_WEEKS - 1))
          : firstWeek;
    if (week.length !== 10 || week > thisWeek) {
      week = thisWeek;
    }

    for (let iter = 0; iter < MAX_STREAK_WEEKS && week <= thisWeek; iter += 1) {
      const done = daysByWeek.get(week) ?? 0;
      const activeDays =
        breaks.length === 0 && week > began ? 7 : habitActiveDaysInWeek(week, began, breaks);
      const baseGoal = habitTargetForWeek(habit, week);
      const { goal, isNeutral } = habitEffectiveWeekGoal(baseGoal, activeDays);
      const isCurrentWeek = week === thisWeek;

      if (activeDays === 0) {
        // Full break week: neither adds to the streak nor ends it
      } else if (done >= goal) {
        weeksInARow += 1;
        mostWeeksInARow = Math.max(mostWeeksInARow, weeksInARow);
      } else if (isCurrentWeek || isNeutral) {
        // Current week is not over yet; a break-reduced week whose rounded share is 0 also stays neutral
      } else {
        weeksInARow = 0;
      }

      const nextWeek = shiftDateKey(week, 7);
      if (nextWeek.length !== 10 || nextWeek <= week) break;
      week = nextWeek;
    }
  }

  return { completedThisWeek, targetThisWeek, weeksInARow, mostWeeksInARow };
}

/** How many active days of this week can go by without it, or null once the goal is met or out of reach. */
function countDaysToSpare(
  goal: number,
  completedThisWeek: number,
  today: string,
  completedToday: boolean,
  breaks: readonly HabitBreak[],
): number | null {
  if (goal <= 0) return null;
  const stillNeeded = goal - completedThisWeek;
  if (stillNeeded <= 0) return null;
  const daysLeft = countAvailableDaysLeftInWeek(today, completedToday, breaks);
  return daysLeft >= stillNeeded ? daysLeft - stillNeeded : null;
}

function toDayCell(
  dateKey: string,
  entry: HabitEntryRow | undefined,
  breaks?: readonly HabitBreak[],
): HabitDayCell {
  const cell: HabitDayCell = {
    dateKey,
    completed: Boolean(entry?.completed),
  };
  if (typeof entry?.value === "number" && Number.isFinite(entry.value)) {
    cell.value = roundHabitValue(entry.value);
  }
  if (entry?.note) {
    cell.note = entry.note;
  }
  if (breaks && isDateOnBreak(breaks, dateKey)) {
    cell.onBreak = true;
  }
  return cell;
}

/** Whether a habit was done on each of these days, with values, notes, and break markers. */
export function readHabitDays(
  ctx: CoreContext,
  habitIds: string[],
  dateKeys: string[],
  breaksByHabit?: ReadonlyMap<string, readonly HabitBreak[]>,
): Map<string, HabitDayCell[]> {
  if (habitIds.length === 0 || dateKeys.length === 0) {
    return new Map(habitIds.map((id) => [id, []]));
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?))
         AND date_key >= ? AND date_key <= ?`,
    )
    .all(
      JSON.stringify(habitIds),
      dateKeys[0] ?? "",
      dateKeys.at(-1) ?? "",
    ) as unknown as HabitEntryRow[];
  const entries = new Map(rows.map((row) => [`${row.habit_id} ${row.date_key}`, row]));
  return new Map(
    habitIds.map((id) => {
      const breaks = breaksByHabit?.get(id);
      return [
        id,
        dateKeys.map((dateKey) => toDayCell(dateKey, entries.get(`${id} ${dateKey}`), breaks)),
      ];
    }),
  );
}

/** On how many days each of these habits was done, for every week up to this day. */
function countHabitDaysByWeek(
  ctx: CoreContext,
  habitIds: string[],
  today: string,
): {
  byWeek: Map<string, Map<string, number>>;
  firstDone: Map<string, string>;
} {
  const rows = ctx.conn.db
    .prepare(
      `SELECT habit_id,
              date(date_key, 'weekday 0', '-6 days') AS monday,
              COUNT(*) AS days,
              MIN(date_key) AS earliest
       FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?))
         AND completed = 1
         AND date_key <= ?
       GROUP BY habit_id, monday`,
    )
    .all(JSON.stringify(habitIds), today) as Array<{
    habit_id: string;
    monday: string;
    days: number;
    earliest: string;
  }>;
  const byWeek = new Map(habitIds.map((id) => [id, new Map<string, number>()]));
  const firstDone = new Map<string, string>();
  for (const row of rows) {
    byWeek.get(row.habit_id)?.set(row.monday, row.days);
    const prev = firstDone.get(row.habit_id);
    if (!prev || row.earliest < prev) firstDone.set(row.habit_id, row.earliest);
  }
  return { byWeek, firstDone };
}

/** Sums numeric entry values for this week, last week, and all time up to `today`. */
function sumHabitValues(
  ctx: CoreContext,
  habitIds: string[],
  today: string,
): Map<string, { totalThisWeek: number; totalLastWeek: number; totalValue: number }> {
  if (habitIds.length === 0) return new Map();
  const thisWeek = mondayOf(today);
  const lastWeekStart = shiftDateKey(thisWeek, -7);
  const lastWeekEnd = shiftDateKey(thisWeek, -1);
  const rows = ctx.conn.db
    .prepare(
      `SELECT habit_id,
              COALESCE(SUM(CASE WHEN date_key >= ? AND date_key <= ? THEN value ELSE 0 END), 0) AS this_week,
              COALESCE(SUM(CASE WHEN date_key >= ? AND date_key <= ? THEN value ELSE 0 END), 0) AS last_week,
              COALESCE(SUM(value), 0) AS all_time
       FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?))
         AND value IS NOT NULL
         AND date_key <= ?
       GROUP BY habit_id`,
    )
    .all(thisWeek, today, lastWeekStart, lastWeekEnd, JSON.stringify(habitIds), today) as Array<{
    habit_id: string;
    this_week: number;
    last_week: number;
    all_time: number;
  }>;
  const result = new Map<
    string,
    { totalThisWeek: number; totalLastWeek: number; totalValue: number }
  >();
  for (const row of rows) {
    result.set(row.habit_id, {
      totalThisWeek: roundHabitValue(row.this_week),
      totalLastWeek: roundHabitValue(row.last_week),
      totalValue: roundHabitValue(row.all_time),
    });
  }
  return result;
}

export function getHabitRaw(ctx: CoreContext, id: string): Habit | null {
  const row = ctx.conn.db.prepare("SELECT * FROM habits WHERE id = ?").get(id) as unknown as
    | HabitRow
    | undefined;
  return row ? mapHabitRow(row) : null;
}

export function getHabit(ctx: CoreContext, id: string): Habit | null {
  const habit = getHabitRaw(ctx, id);
  if (!habit || habit.deletedAt !== null) return null;
  if (habit.spaceId && !ctx.getSpace(habit.spaceId)) return null;
  return habit;
}

/** Logged entries (completed, valued, or with a note) for these habits between `from` and `to`, inclusive. */
function readHabitRangeEntries(
  ctx: CoreContext,
  habitIds: string[],
  from: string,
  to: string,
  breaksByHabit?: ReadonlyMap<string, readonly HabitBreak[]>,
): Map<string, HabitDayCell[]> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT habit_id, date_key, completed, value, note
       FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?))
         AND date_key >= ? AND date_key <= ?
         AND (completed = 1 OR value IS NOT NULL OR note != '')
       ORDER BY date_key ASC`,
    )
    .all(JSON.stringify(habitIds), from, to) as unknown as HabitEntryRow[];
  const byHabit = new Map<string, HabitDayCell[]>(habitIds.map((id) => [id, []]));
  for (const row of rows) {
    byHabit.get(row.habit_id)?.push(toDayCell(row.date_key, row, breaksByHabit?.get(row.habit_id)));
  }
  return byHabit;
}

/** The habits of the whole app or of one Space, and how each one is going on a day. */
export function listHabits(
  ctx: CoreContext,
  options: {
    dateKey?: string;
    spaceId?: string | null;
    includeArchived?: boolean;
    archivedOnly?: boolean;
    includeArchivedSpaces?: boolean;
    from?: string;
    to?: string;
  } = {},
): HabitWithProgress[] {
  ctx.assertModuleEnabled("habits", options.spaceId ?? null);
  const today = options.dateKey ?? ctx.todayDateKey();
  assertValidDateKey(today);

  let range: { from: string; to: string } | null = null;
  if (options.from !== undefined || options.to !== undefined) {
    if (options.from === undefined) {
      throw new B4WorkError("VALIDATION", 'Give "from" as well when setting "to"');
    }
    assertValidDateKey(options.from);
    const rangeTo = options.to ?? today;
    assertValidDateKey(rangeTo);
    if (options.from > rangeTo) {
      throw new B4WorkError("VALIDATION", '"from" must be on or before "to"');
    }
    if (diffDateKeys(options.from, rangeTo) + 1 > MAX_HABIT_HISTORY_DAYS) {
      throw new B4WorkError(
        "VALIDATION",
        `Date range cannot exceed ${MAX_HABIT_HISTORY_DAYS} days`,
      );
    }
    range = { from: options.from, to: rangeTo };
  }

  const clauses: string[] = [
    "h.deleted_at IS NULL",
    "(h.space_id IS NULL OR s.deleted_at IS NULL)",
  ];
  if (options.spaceId === undefined && !options.includeArchivedSpaces) {
    clauses.push("(h.space_id IS NULL OR s.archived_at IS NULL)");
  }
  if (options.archivedOnly) {
    clauses.push("h.archived_at IS NOT NULL");
  } else if (!options.includeArchived) {
    clauses.push("h.archived_at IS NULL");
  }
  const params: string[] = [];

  if (options.spaceId !== undefined) {
    if (options.spaceId === null) {
      clauses.push("h.space_id IS NULL");
    } else {
      clauses.push("h.space_id = ?");
      params.push(options.spaceId);
    }
  }

  const habitRows = ctx.conn.db
    .prepare(
      `SELECT h.*
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY CASE WHEN h.position = '' THEN 1 ELSE 0 END, h.position ASC, h.created_at ASC, h.rowid ASC`,
    )
    .all(...params) as unknown as HabitRow[];

  // Habits can be on in some Spaces only. Then those without a Space don't show either.
  const isOnGlobally =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "habits")?.globalMode === "enabled";
  const isOnInSpace = new Map<string, boolean>();
  const habits = habitRows.map(mapHabitRow).filter(({ spaceId }) => {
    if (!spaceId) return isOnGlobally;
    const isOn = isOnInSpace.get(spaceId) ?? ctx.isModuleEnabled("habits", spaceId);
    isOnInSpace.set(spaceId, isOn);
    return isOn;
  });
  if (habits.length === 0) return [];

  const ids = habits.map((habit) => habit.id);
  const breaksByHabit = new Map(habits.map((h) => [h.id, breaksForHabit(h)] as const));
  const recentDays = readHabitDays(ctx, ids, recentDateKeys(today, 14), breaksByHabit);
  const { byWeek: daysByWeek, firstDone } = countHabitDaysByWeek(ctx, ids, today);
  const numericIds = habits.filter((h) => h.dailyTarget !== null).map((h) => h.id);
  const valueSums = sumHabitValues(ctx, numericIds, today);
  const rangeEntries = range
    ? readHabitRangeEntries(ctx, ids, range.from, range.to, breaksByHabit)
    : null;

  return habits.map((habit) => {
    const days = recentDays.get(habit.id) ?? [];
    const weeks = daysByWeek.get(habit.id) ?? new Map<string, number>();
    const breaks = breaksByHabit.get(habit.id) ?? [];
    const todayCell = days.at(-1);
    const completedToday = todayCell?.completed ?? false;
    const activeBreak = findActiveBreak(breaks, today);
    const progress = describeWeeks(weeks, habit, today, firstDone.get(habit.id) ?? null);
    const sums = habit.dailyTarget !== null ? valueSums.get(habit.id) : undefined;
    return {
      habit,
      completedToday,
      ...progress,
      daysToSpare: countDaysToSpare(
        progress.targetThisWeek,
        progress.completedThisWeek,
        today,
        completedToday,
        breaks,
      ),
      totalCompletions: [...weeks.values()].reduce((sum, count) => sum + count, 0),
      ...(activeBreak ? { onBreak: true, activeBreak } : { onBreak: false, activeBreak: null }),
      ...(habit.dailyTarget !== null
        ? {
            valueToday: todayCell?.value ?? 0,
            totalThisWeek: sums?.totalThisWeek ?? 0,
            totalLastWeek: sums?.totalLastWeek ?? 0,
            totalValue: sums?.totalValue ?? 0,
          }
        : {}),
      recentDays: days,
      ...(rangeEntries ? { rangeDays: rangeEntries.get(habit.id) ?? [] } : {}),
    };
  });
}

/** The days up to and including `dateKey`, with today at the end when none is given. */
export function getHabitHistory(
  ctx: CoreContext,
  habitId: string,
  options: { days?: number; dateKey?: string } = {},
): HabitDayCell[] {
  const habit = getHabit(ctx, habitId);
  if (!habit) {
    throw new B4WorkError("NOT_FOUND", `Habit not found: ${habitId}`);
  }
  assertHabitsEnabledForScope(ctx, habit.spaceId);

  const lastDay = options.dateKey ?? ctx.todayDateKey();
  assertValidDateKey(lastDay);
  const dateKeys = recentDateKeys(lastDay, options.days ?? 84);
  const breaksByHabit = new Map([[habitId, breaksForHabit(habit)]]);
  return readHabitDays(ctx, [habitId], dateKeys, breaksByHabit).get(habitId) ?? [];
}

/** Every note written on a habit, newest first, all the way back to the first one. */
export function listHabitNotes(ctx: CoreContext, habitId: string): HabitDayCell[] {
  const habit = getHabit(ctx, habitId);
  if (!habit) {
    throw new B4WorkError("NOT_FOUND", `Habit not found: ${habitId}`);
  }
  assertHabitsEnabledForScope(ctx, habit.spaceId);
  const breaks = breaksForHabit(habit);
  const rows = ctx.conn.db
    .prepare(
      `SELECT id, habit_id, date_key, completed, value, note, created_at, updated_at
       FROM habit_entries
       WHERE habit_id = ? AND note != ''
       ORDER BY date_key DESC`,
    )
    .all(habitId) as unknown as HabitEntryRow[];
  return rows.map((row) => toDayCell(row.date_key, row, breaks));
}

export function listAllHabitsForExport(ctx: CoreContext): Array<{
  habit: Habit;
  entries: Array<{ dateKey: string; completed: boolean; value?: number | null; note: string }>;
}> {
  const habitRows = ctx.conn.db
    .prepare(
      `SELECT h.* FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY CASE WHEN h.position = '' THEN 1 ELSE 0 END, h.position ASC, h.created_at ASC, h.rowid ASC`,
    )
    .all() as unknown as HabitRow[];
  const habits = habitRows.map(mapHabitRow);
  if (habits.length === 0) return [];

  const entryRows = ctx.conn.db
    .prepare("SELECT * FROM habit_entries ORDER BY date_key ASC")
    .all() as unknown as HabitEntryRow[];
  const byHabit = new Map<
    string,
    Array<{ dateKey: string; completed: boolean; value?: number | null; note: string }>
  >();
  for (const row of entryRows) {
    const list = byHabit.get(row.habit_id) ?? [];
    list.push({
      dateKey: row.date_key,
      completed: Boolean(row.completed),
      ...(typeof row.value === "number" && Number.isFinite(row.value)
        ? { value: roundHabitValue(row.value) }
        : {}),
      note: row.note,
    });
    byHabit.set(row.habit_id, list);
  }

  return habits.map((habit) => ({
    habit,
    entries: byHabit.get(habit.id) ?? [],
  }));
}

function nextHabitPosition(ctx: CoreContext): string {
  const lastRow = ctx.conn.db
    .prepare(
      `SELECT position FROM habits
       WHERE position != ''
       ORDER BY position DESC
       LIMIT 1`,
    )
    .get() as { position: string } | undefined;
  const lastPos = lastRow?.position ?? null;
  if (lastPos === null || isValidOrderKey(lastPos)) {
    try {
      return generateOrderKeyBetween(lastPos, null);
    } catch {
      // Fall through to clean rebalance below
    }
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT id FROM habits
       ORDER BY CASE WHEN position = '' THEN 1 ELSE 0 END, position ASC, created_at ASC, rowid ASC`,
    )
    .all() as Array<{ id: string }>;
  const keys = generateOrderKeysBetween(null, null, rows.length + 1);
  const updatePos = ctx.conn.db.prepare("UPDATE habits SET position = ? WHERE id = ?");
  for (let i = 0; i < rows.length; i += 1) {
    updatePos.run(keys[i] as string, (rows[i] as { id: string }).id);
  }
  return keys[rows.length] as string;
}

function parseDailyTargetInput(raw: number | null | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new B4WorkError("VALIDATION", "Daily amount must be a number of at least 0.01.");
  }
  const rounded = roundHabitValue(raw);
  if (rounded <= 0 || rounded > 1_000_000) {
    throw new B4WorkError("VALIDATION", "Daily amount must be at least 0.01 (up to 1,000,000).");
  }
  return rounded;
}

export function createHabit(
  ctx: CoreContext,
  input: CreateHabitInput,
  options: MutationOptions = {},
): Habit {
  const explicitSpaceId =
    typeof input.spaceId === "string" && input.spaceId.trim().length > 0 ? input.spaceId : null;
  const candidateSpaceId = explicitSpaceId ?? peekDefaultSpaceId(ctx, "habits");
  if (options.actor?.type === "agent" && !options.humanApproved) {
    if (explicitSpaceId === null) {
      assertAgentsAllowedForUntargetedAgent(ctx, candidateSpaceId);
    } else {
      ctx.assertAgentsAllowedForAgent(candidateSpaceId);
    }
    assertSpaceNotArchivedForAgent(ctx, candidateSpaceId, options);
  }
  assertHabitsEnabledForScope(ctx, candidateSpaceId);

  return ctx.conn.transaction(() => {
    let spaceId: string;
    if (explicitSpaceId !== null) {
      if (!ctx.getSpace(explicitSpaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${explicitSpaceId}`);
      }
      spaceId = explicitSpaceId;
    } else {
      spaceId = ensureDefaultSpace(ctx, "habits").id;
    }
    if (options.actor?.type === "agent" && !options.humanApproved) {
      if (explicitSpaceId === null) {
        assertAgentsAllowedForUntargetedAgent(ctx, spaceId);
      } else {
        ctx.assertAgentsAllowedForAgent(spaceId);
      }
      assertSpaceNotArchivedForAgent(ctx, spaceId, options);
    }
    assertHabitsEnabledForScope(ctx, spaceId);

    const now = ctx.nowIso();
    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getHabitRaw(ctx, candidate)),
      "habit",
    );

    const targetPerWeek = input.targetPerWeek ?? 7;
    const targetHistory = normalizeHabitTargetHistory(input.targetHistory, targetPerWeek);
    const breaks = normalizeHabitBreaks(input.breaks);
    const dailyTarget = parseDailyTargetInput(input.dailyTarget);
    const unit = dailyTarget !== null ? (input.unit ?? "").trim() : "";
    if (input.position !== undefined && !isValidOrderKey(input.position)) {
      throw new B4WorkError("VALIDATION", "Invalid order key.");
    }
    const position = input.position ?? nextHabitPosition(ctx);
    const habit: Habit = {
      id,
      spaceId,
      title: input.title,
      description: input.description ?? "",
      targetPerWeek,
      targetHistory,
      position,
      breaks,
      dailyTarget,
      unit,
      color: input.color ?? "#10b981",
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO habits
          (id, space_id, title, description, target_per_week, target_history_json,
           position, breaks_json, daily_target, unit, color, archived_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        habit.id,
        habit.spaceId,
        habit.title,
        habit.description,
        habit.targetPerWeek,
        JSON.stringify(habit.targetHistory),
        habit.position,
        JSON.stringify(habit.breaks),
        habit.dailyTarget,
        habit.unit,
        habit.color,
        habit.createdAt,
        habit.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "habit.created",
      entityType: "habit",
      entityId: habit.id,
      summary: `Created habit "${habit.title}"`,
      patchBefore: null,
      patchAfter: habit as unknown as Record<string, unknown>,
    });

    return habit;
  });
}

export function updateHabit(
  ctx: CoreContext,
  id: string,
  patch: UpdateHabitInput,
  options: MutationOptions = {},
): Habit {
  return ctx.conn.transaction(() => {
    const existing = getHabit(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Habit not found: ${id}`);

    if (
      patch.spaceId !== undefined &&
      (typeof patch.spaceId !== "string" || patch.spaceId.trim().length === 0)
    ) {
      throw new B4WorkError("VALIDATION", "Every habit must belong to a Space.");
    }
    const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : existing.spaceId;
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
      if (nextSpaceId !== existing.spaceId) {
        ctx.assertAgentsAllowedForAgent(nextSpaceId);
      }
      assertSpaceNotArchivedForAgent(ctx, existing.spaceId, options);
      if (nextSpaceId !== existing.spaceId) {
        assertSpaceNotArchivedForAgent(ctx, nextSpaceId, options);
      }
    }
    assertHabitsEnabledForScope(ctx, existing.spaceId);
    if (nextSpaceId !== existing.spaceId) {
      assertHabitsEnabledForScope(ctx, nextSpaceId);
    }
    if (nextSpaceId !== null && !ctx.getSpace(nextSpaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${nextSpaceId}`);
    }

    const today = ctx.todayDateKey();
    const nextTargetPerWeek = patch.targetPerWeek ?? existing.targetPerWeek;
    let nextTargetHistory = existing.targetHistory;
    if (nextTargetPerWeek !== existing.targetPerWeek) {
      const thisWeek = mondayOf(today);
      const createdDay = getLocalDateKey(new Date(existing.createdAt));
      const hasPriorWeeks =
        existing.targetHistory.length > 0 ||
        mondayOf(createdDay) < thisWeek ||
        Boolean(
          ctx.conn.db
            .prepare(
              `SELECT 1 FROM habit_entries
               WHERE habit_id = ? AND completed = 1 AND date_key < ?
               LIMIT 1`,
            )
            .get(id, thisWeek),
        );
      nextTargetHistory = recordHabitTargetChange(
        existing.targetPerWeek,
        existing.targetHistory,
        nextTargetPerWeek,
        today,
        hasPriorWeeks,
      );
    }

    const nextArchivedAt = patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt;
    let nextBreaks =
      patch.breaks !== undefined ? normalizeHabitBreaks(patch.breaks) : existing.breaks;
    // The time in which a habit was archived counts as a break once restored.
    if (existing.archivedAt !== null && nextArchivedAt === null && patch.breaks === undefined) {
      const archiveDay = getLocalDateKey(new Date(existing.archivedAt));
      if (archiveDay < today) {
        nextBreaks = normalizeHabitBreaks([
          ...nextBreaks,
          { from: archiveDay, to: shiftDateKey(today, -1) },
        ]);
      }
    }

    const nextDailyTarget =
      patch.dailyTarget !== undefined
        ? parseDailyTargetInput(patch.dailyTarget)
        : existing.dailyTarget;
    const nextUnit =
      nextDailyTarget === null ? "" : patch.unit !== undefined ? patch.unit.trim() : existing.unit;

    if (patch.position !== undefined && !isValidOrderKey(patch.position)) {
      throw new B4WorkError("VALIDATION", "Invalid order key.");
    }

    const candidate: Record<string, unknown> = {
      spaceId: nextSpaceId,
      title: patch.title ?? existing.title,
      description: patch.description ?? existing.description,
      targetPerWeek: nextTargetPerWeek,
      targetHistory: nextTargetHistory,
      position: patch.position !== undefined ? patch.position : existing.position,
      breaks: nextBreaks,
      dailyTarget: nextDailyTarget,
      unit: nextUnit,
      color: patch.color ?? existing.color,
      archivedAt: nextArchivedAt,
    };

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(candidate)) {
      const prev = (existing as unknown as Record<string, unknown>)[k];
      if (!deepEqual(prev, v)) {
        patchBefore[k] = prev;
        patchAfter[k] = v;
      }
    }

    if (Object.keys(patchAfter).length === 0) return existing;

    const updated = applyHabitFieldMap(ctx, existing, patchAfter);
    ctx.recordEvent({
      options,
      action: "habit.updated",
      entityType: "habit",
      entityId: id,
      summary: `${describeUpdate(patchAfter)} habit "${updated.title}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

function describeUpdate(changes: Record<string, unknown>): string {
  const keys = Object.keys(changes).filter((k) => k !== "breaks" || !("archivedAt" in changes));
  if (keys.join() === "archivedAt") {
    return changes.archivedAt ? "Archived" : "Restored";
  }
  return "Updated";
}

function generateFreshHabitSlots(
  ctx: CoreContext,
  targetIds: readonly string[],
  count: number,
): string[] {
  const otherRows = (
    targetIds.length > 0
      ? ctx.conn.db
          .prepare(
            `SELECT position FROM habits
             WHERE id NOT IN (SELECT value FROM json_each(?))
               AND position != ''
             ORDER BY position DESC`,
          )
          .all(JSON.stringify(targetIds))
      : ctx.conn.db
          .prepare(
            `SELECT position FROM habits
             WHERE position != ''
             ORDER BY position DESC`,
          )
          .all()
  ) as Array<{ position: string }>;

  const taken = new Set(otherRows.map((r) => r.position));
  let cursor = otherRows.find((r) => isValidOrderKey(r.position))?.position ?? null;
  const keys: string[] = [];
  while (keys.length < count) {
    const nextKey = generateOrderKeyBetween(cursor, null);
    cursor = nextKey;
    if (!taken.has(nextKey)) {
      keys.push(nextKey);
    }
  }
  return keys;
}

/**
 * Atomically reorders active habits (globally or within one Space) while keeping other Spaces'
 * relative slots untouched. Records one reversible `habit.reordered` event. Human-only.
 */
export function reorderHabits(
  ctx: CoreContext,
  input: ReorderHabitsInput,
  options: MutationOptions = {},
): Habit[] {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may reorder habits");
  }
  ctx.assertModuleEnabled("habits", input.spaceId ?? null);

  return ctx.conn.transaction(() => {
    const habits: Habit[] = [];
    for (const id of input.ids) {
      const habit = getHabit(ctx, id);
      if (!habit) throw new B4WorkError("NOT_FOUND", `Habit not found: ${id}`);
      if (habit.archivedAt !== null) {
        throw new B4WorkError("VALIDATION", `Cannot reorder archived habit "${habit.title}"`);
      }
      if (input.spaceId !== undefined && habit.spaceId !== input.spaceId) {
        throw new B4WorkError("VALIDATION", `Habit "${habit.title}" does not belong to that Space`);
      }
      assertHabitsEnabledForScope(ctx, habit.spaceId);
      habits.push(habit);
    }

    // Reuse the sorted set of existing order keys held by these habits so Space-scoped reorders
    // never scramble habits from other Spaces. If any keys are missing or collided, allocate fresh
    // keys strictly after non-target habits' existing keys so other Spaces are never clobbered.
    const existingPositions = habits.map((h) => h.position).filter((pos) => isValidOrderKey(pos));
    const uniqueSorted = [...new Set(existingPositions)].sort();
    const targetSlots =
      uniqueSorted.length === habits.length
        ? uniqueSorted
        : generateFreshHabitSlots(
            ctx,
            habits.map((h) => h.id),
            habits.length,
          );

    const positionsBefore: Record<string, string> = {};
    const positionsAfter: Record<string, string> = {};
    const now = ctx.nowIso();
    const updateStmt = ctx.conn.db.prepare(
      "UPDATE habits SET position = ?, updated_at = ? WHERE id = ?",
    );

    const updated: Habit[] = [];
    for (let i = 0; i < habits.length; i += 1) {
      const habit = habits[i] as Habit;
      const nextPos = targetSlots[i] as string;
      if (habit.position !== nextPos) {
        positionsBefore[habit.id] = habit.position;
        positionsAfter[habit.id] = nextPos;
        updateStmt.run(nextPos, now, habit.id);
        updated.push({ ...habit, position: nextPos, updatedAt: now });
      } else {
        updated.push(habit);
      }
    }

    const changedCount = Object.keys(positionsAfter).length;
    if (changedCount === 0) return updated;

    ctx.recordEvent({
      options,
      action: "habit.reordered",
      entityType: "habits",
      entityId: input.spaceId ?? "all",
      summary: `Reordered ${countOf(habits.length, "habit")}`,
      patchBefore: { positions: positionsBefore },
      patchAfter: { positions: positionsAfter },
    });

    return updated;
  });
}

/** Reverses a `habit.reordered` event (used by Undo and Redo). */
export function applyHabitsReorderReverse(
  ctx: CoreContext,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  const beforePos =
    patchBefore?.positions && typeof patchBefore.positions === "object"
      ? (patchBefore.positions as Record<string, unknown>)
      : null;
  const afterPos =
    patchAfter?.positions && typeof patchAfter.positions === "object"
      ? (patchAfter.positions as Record<string, unknown>)
      : null;
  if (!beforePos || !afterPos) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous habit order wasn't saved.",
    );
  }
  const now = ctx.nowIso();
  const updateStmt = ctx.conn.db.prepare(
    "UPDATE habits SET position = ?, updated_at = ? WHERE id = ?",
  );
  for (const [habitId, expectedAfter] of Object.entries(afterPos)) {
    const habit = getHabitRaw(ctx, habitId);
    if (!habit || habit.deletedAt !== null) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this habit order because one of the habits is in the Trash. Restore it first.",
      );
    }
    if (typeof expectedAfter === "string" && habit.position !== expectedAfter) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this habit order because “${habit.title}” was moved again later.`,
      );
    }
  }
  for (const [habitId, prevPos] of Object.entries(beforePos)) {
    if (typeof prevPos === "string") {
      updateStmt.run(prevPos, now, habitId);
    }
  }
}

/**
 * Starts or ends a break across one, several, or all active habits (globally or within a Space)
 * in a single transaction under one undoable batch. Human-only.
 */
export function setHabitsBreak(
  ctx: CoreContext,
  input: SetHabitsBreakInput,
  options: MutationOptions = {},
): { habits: Habit[]; batchId: string } {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may pause or resume habits");
  }
  ctx.assertModuleEnabled("habits", input.spaceId ?? null);

  return ctx.conn.transaction(() => {
    const today = ctx.todayDateKey();
    const from = input.from ?? today;
    assertValidDateKey(from);
    const to = input.to ?? null;
    if (to !== null) {
      assertValidDateKey(to);
      if (to < from) {
        throw new B4WorkError("VALIDATION", "Break end date must be on or after its start date.");
      }
    }

    let targets: Habit[];
    if (input.habitIds && input.habitIds.length > 0) {
      targets = [];
      for (const id of new Set(input.habitIds)) {
        const habit = getHabit(ctx, id);
        if (!habit) throw new B4WorkError("NOT_FOUND", `Habit not found: ${id}`);
        if (habit.archivedAt !== null) {
          throw new B4WorkError(
            "VALIDATION",
            `The habit "${habit.title}" is archived. Restore it first.`,
          );
        }
        assertHabitsEnabledForScope(ctx, habit.spaceId);
        targets.push(habit);
      }
    } else {
      targets = listHabits(ctx, {
        dateKey: today,
        spaceId: input.spaceId,
      }).map((entry) => entry.habit);
    }

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId };
    const updated: Habit[] = [];

    for (const habit of targets) {
      const nextBreaks =
        input.action === "start"
          ? startHabitBreak(habit.breaks, from, to)
          : endHabitBreak(habit.breaks, today);
      if (!deepEqual(habit.breaks, nextBreaks)) {
        updated.push(updateHabit(ctx, habit.id, { breaks: nextBreaks }, batchOpts));
      }
    }

    return { habits: updated, batchId };
  });
}

export function deleteHabit(ctx: CoreContext, id: string, options: MutationOptions = {}): void {
  ctx.conn.transaction(() => {
    const existing = getHabit(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Habit not found: ${id}`);
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
    }
    assertHabitsEnabledForScope(ctx, existing.spaceId);

    const deletedAt = ctx.nowIso();
    applyHabitFieldMap(ctx, existing, { deletedAt });

    ctx.recordEvent({
      options,
      action: "habit.deleted",
      entityType: "habit",
      entityId: id,
      summary: `Deleted habit "${existing.title}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
  });
}

function describeLog(
  habit: Pick<Habit, "title" | "dailyTarget" | "unit">,
  isDone: boolean,
  wasDone: boolean,
  nextValue: number | null,
  prevValue: number | null,
): string {
  if (habit.dailyTarget !== null && nextValue !== prevValue) {
    if (nextValue === null) {
      return `Cleared "${habit.title}"`;
    }
    return `Logged ${formatHabitAmount(nextValue, habit.unit)} for "${habit.title}"`;
  }
  if (isDone === wasDone) return `Changed the note of "${habit.title}"`;
  return isDone ? `Checked off "${habit.title}"` : `Unchecked "${habit.title}"`;
}

export function logHabit(
  ctx: CoreContext,
  input: LogHabitInput,
  options: MutationOptions = {},
): HabitEntry {
  const days = input.dateKeys?.length
    ? Array.from(new Set(input.dateKeys)).sort()
    : [input.dateKey];
  for (const dk of days) {
    if (!DateKeySchema.safeParse(dk).success) {
      throw new B4WorkError(
        "VALIDATION",
        `"${dk}" is not a valid calendar date. Use YYYY-MM-DD, such as 2026-12-30.`,
      );
    }
  }
  return ctx.conn.transaction(() => {
    const habit = getHabit(ctx, input.habitId);
    if (!habit) throw new B4WorkError("NOT_FOUND", `Habit not found: ${input.habitId}`);
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(habit.spaceId);
      assertSpaceNotArchivedForAgent(ctx, habit.spaceId, options);
    }
    if (habit.archivedAt !== null) {
      throw new B4WorkError(
        "VALIDATION",
        `The habit "${habit.title}" is archived. Restore it first.`,
      );
    }
    assertHabitsEnabledForScope(ctx, habit.spaceId);

    if (input.value !== undefined && input.value !== null && habit.dailyTarget === null) {
      throw new B4WorkError(
        "VALIDATION",
        `"${habit.title}" doesn't track a daily amount. Set a daily amount on the habit first, or log it as done/not done.`,
      );
    }

    const effectiveOptions: MutationOptions =
      days.length > 1 && !options.batchId ? { ...options, batchId: randomUUID() } : options;
    const now = ctx.nowIso();
    const today = ctx.todayDateKey();
    let lastEntry: HabitEntry | null = null;

    for (const dateKey of days) {
      const existing = ctx.conn.db
        .prepare("SELECT * FROM habit_entries WHERE habit_id = ? AND date_key = ?")
        .get(input.habitId, dateKey) as unknown as HabitEntryRow | undefined;

      const prevCompleted = Boolean(existing?.completed);
      const prevValue =
        typeof existing?.value === "number" && Number.isFinite(existing.value)
          ? roundHabitValue(existing.value)
          : null;
      const prevNote = existing?.note ?? "";

      let nextValue = prevValue;
      let nextCompleted = prevCompleted;

      if (input.value !== undefined) {
        const roundedValue =
          input.value !== null && Number.isFinite(input.value)
            ? roundHabitValue(input.value)
            : null;
        nextValue = roundedValue !== null && roundedValue > 0 ? roundedValue : null;
        if (habit.dailyTarget !== null) {
          nextCompleted =
            input.completed !== undefined
              ? input.completed
              : nextValue !== null && nextValue >= habit.dailyTarget;
        } else {
          nextCompleted = input.completed ?? prevCompleted;
        }
      } else if (input.completed !== undefined) {
        nextCompleted = input.completed;
        if (habit.dailyTarget !== null && nextCompleted !== prevCompleted) {
          if (nextCompleted) {
            nextValue =
              prevValue !== null && prevValue >= habit.dailyTarget ? prevValue : habit.dailyTarget;
          } else {
            nextValue = null;
          }
        }
      }

      const note = input.note !== undefined ? input.note.trim() : prevNote;

      if (
        existing &&
        prevCompleted === nextCompleted &&
        prevValue === nextValue &&
        prevNote === note
      ) {
        lastEntry = {
          id: existing.id,
          habitId: existing.habit_id,
          dateKey: existing.date_key,
          completed: prevCompleted,
          value: prevValue,
          note: prevNote,
          createdAt: existing.created_at,
          updatedAt: existing.updated_at,
        };
        continue;
      }

      let entry: HabitEntry;

      if (existing) {
        ctx.conn.db
          .prepare(
            "UPDATE habit_entries SET completed = ?, value = ?, note = ?, updated_at = ? WHERE id = ?",
          )
          .run(nextCompleted ? 1 : 0, nextValue, note, now, existing.id);
        entry = {
          id: existing.id,
          habitId: existing.habit_id,
          dateKey: existing.date_key,
          completed: nextCompleted,
          value: nextValue,
          note,
          createdAt: existing.created_at,
          updatedAt: now,
        };
      } else {
        const id = randomUUID();
        ctx.conn.db
          .prepare(
            `INSERT INTO habit_entries (id, habit_id, date_key, completed, value, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, input.habitId, dateKey, nextCompleted ? 1 : 0, nextValue, note, now, now);
        entry = {
          id,
          habitId: input.habitId,
          dateKey,
          completed: nextCompleted,
          value: nextValue,
          note,
          createdAt: now,
          updatedAt: now,
        };
      }

      const daySuffix = dateKey === today ? "" : ` for ${formatHumanDateKey(dateKey)}`;
      ctx.recordEvent({
        options: effectiveOptions,
        action: "habit.logged",
        entityType: "habit",
        entityId: habit.id,
        summary: `${describeLog(habit, nextCompleted, prevCompleted, nextValue, prevValue)}${daySuffix}`,
        patchBefore: {
          dateKey,
          existed: Boolean(existing),
          completed: prevCompleted,
          value: prevValue,
          note: prevNote,
        },
        patchAfter: {
          dateKey,
          existed: true,
          completed: nextCompleted,
          value: nextValue,
          note,
        },
      });

      lastEntry = entry;
    }

    if (!lastEntry) {
      throw new B4WorkError("VALIDATION", "Give at least one date to log.");
    }
    return lastEntry;
  });
}

/**
 * Bulk-inserts deduplicated historical habit entries for lossless B4Work JSON v2 import,
 * recording ONE compact reversible `habit_entries.imported` event per habit.
 */
export function insertImportedHabitEntries(
  ctx: CoreContext,
  habitId: string,
  entries: ReadonlyArray<{
    dateKey: string;
    completed: boolean;
    value?: number | null;
    note: string;
  }>,
  options: MutationOptions = {},
): number {
  if (entries.length === 0) return 0;
  return ctx.conn.transaction(() => {
    const habit = getHabit(ctx, habitId);
    if (!habit) throw new B4WorkError("NOT_FOUND", `Habit not found: ${habitId}`);
    if (habit.spaceId === null) {
      const gMode =
        ctx.listEffectiveModules().find((m) => m.manifest.id === "habits")?.globalMode ??
        "disabled";
      if (gMode !== "enabled") {
        throw new B4WorkError(
          "MODULE_DISABLED",
          formatModuleDisabledMessage("habits", { perSpace: gMode === "per_space" }),
          { moduleId: "habits", spaceId: null },
        );
      }
    } else {
      ctx.assertModuleEnabled("habits", habit.spaceId);
    }

    const existingDates = new Set(
      (
        ctx.conn.db
          .prepare("SELECT date_key FROM habit_entries WHERE habit_id = ?")
          .all(habitId) as Array<{ date_key: string }>
      ).map((r) => r.date_key),
    );

    const now = ctx.nowIso();
    const inserted: Array<{
      id: string;
      dateKey: string;
      completed: boolean;
      value: number | null;
      note: string;
    }> = [];
    const stmt = ctx.conn.db.prepare(
      `INSERT INTO habit_entries (id, habit_id, date_key, completed, value, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of entries) {
      if (existingDates.has(entry.dateKey)) continue;
      existingDates.add(entry.dateKey);
      const id = randomUUID();
      const cleanNote = entry.note.trim().slice(0, 300);
      const roundedEntryValue =
        typeof entry.value === "number" && Number.isFinite(entry.value)
          ? roundHabitValue(entry.value)
          : null;
      const cleanValue =
        roundedEntryValue !== null && roundedEntryValue > 0 ? roundedEntryValue : null;
      stmt.run(
        id,
        habitId,
        entry.dateKey,
        entry.completed ? 1 : 0,
        cleanValue,
        cleanNote,
        now,
        now,
      );
      inserted.push({
        id,
        dateKey: entry.dateKey,
        completed: entry.completed,
        value: cleanValue,
        note: cleanNote,
      });
    }

    if (inserted.length > 0) {
      ctx.recordEvent({
        options,
        action: "habit_entries.imported",
        entityType: "habit_entries",
        entityId: habitId,
        summary: `Imported ${countOf(inserted.length, "day")} of "${habit.title}"`,
        patchBefore: { present: false },
        patchAfter: { present: true, entries: inserted },
      });
    }
    return inserted.length;
  });
}

export function applyHabitFieldMap(
  ctx: CoreContext,
  existing: Habit,
  fields: Record<string, unknown>,
): Habit {
  const updated: Habit = {
    ...existing,
    ...(fields as Partial<Habit>),
    updatedAt: ctx.nowIso(),
  };
  updated.targetHistory = normalizeHabitTargetHistory(updated.targetHistory, updated.targetPerWeek);
  updated.breaks = normalizeHabitBreaks(updated.breaks);
  const roundedDailyTarget =
    typeof updated.dailyTarget === "number" && Number.isFinite(updated.dailyTarget)
      ? roundHabitValue(updated.dailyTarget)
      : null;
  updated.dailyTarget =
    roundedDailyTarget !== null && roundedDailyTarget > 0 ? roundedDailyTarget : null;
  updated.unit = updated.dailyTarget !== null ? (updated.unit ?? "").trim() : "";

  ctx.conn.db
    .prepare(
      `UPDATE habits
       SET space_id = ?, title = ?, description = ?, target_per_week = ?,
           target_history_json = ?, position = ?, breaks_json = ?,
           daily_target = ?, unit = ?, color = ?, archived_at = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.spaceId,
      updated.title,
      updated.description,
      updated.targetPerWeek,
      JSON.stringify(updated.targetHistory),
      updated.position,
      JSON.stringify(updated.breaks),
      updated.dailyTarget,
      updated.unit,
      updated.color,
      updated.archivedAt,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}
