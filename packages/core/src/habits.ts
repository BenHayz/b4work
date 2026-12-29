import { randomUUID } from "node:crypto";
import type {
  CreateHabitInput,
  Habit,
  HabitDayCell,
  HabitEntry,
  HabitWithProgress,
  LogHabitInput,
  UpdateHabitInput,
} from "@b4work/contracts";
import {
  DateKeySchema,
  diffDateKeys,
  formatHumanDateKey,
  getLocalDateKey,
  MAX_HABIT_HISTORY_DAYS,
  mondayOf,
  recentDateKeys,
  shiftDateKey,
} from "@b4work/contracts";
import {
  habitTargetForWeek,
  normalizeHabitTargetHistory,
  recordHabitTargetChange,
} from "@b4work/contracts/habits";
import { countOf } from "@b4work/contracts/words";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";
import { deepEqual, type HabitEntryRow, type HabitRow, mapHabitRow } from "./mappers.ts";
import { formatModuleDisabledMessage } from "./modules.ts";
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

/** How a habit is going, from the days it was done in each week. A week is named by its Monday. */
function describeWeeks(
  daysByWeek: ReadonlyMap<string, number>,
  habit: Pick<Habit, "targetPerWeek" | "targetHistory">,
  today: string,
) {
  const thisWeek = mondayOf(today);
  let weeksInARow = 0;
  let mostWeeksInARow = 0;
  let previous: string | null = null;
  for (const week of [...daysByWeek.keys()].sort()) {
    const goal = habitTargetForWeek(habit, week);
    if ((daysByWeek.get(week) ?? 0) < goal) continue;
    weeksInARow = previous && shiftDateKey(previous, 7) === week ? weeksInARow + 1 : 1;
    mostWeeksInARow = Math.max(mostWeeksInARow, weeksInARow);
    previous = week;
  }
  // This week is not over, so it doesn't end the row when it has yet to meet the goal
  if (previous !== thisWeek && previous !== shiftDateKey(thisWeek, -7)) weeksInARow = 0;
  return { completedThisWeek: daysByWeek.get(thisWeek) ?? 0, weeksInARow, mostWeeksInARow };
}

/** How many days of this week can go by without it, or null once the goal is met or out of reach. */
function countDaysToSpare(
  goal: number,
  completedThisWeek: number,
  today: string,
  completedToday: boolean,
): number | null {
  const stillNeeded = goal - completedThisWeek;
  const lastDay = shiftDateKey(mondayOf(today), 6);
  const daysLeft = diffDateKeys(today, lastDay) + (completedToday ? 0 : 1);
  return stillNeeded > 0 && daysLeft >= stillNeeded ? daysLeft - stillNeeded : null;
}

/** Whether a habit was done on each of these days, with the notes, for every one of these habits. */
export function readHabitDays(
  ctx: CoreContext,
  habitIds: string[],
  dateKeys: string[],
): Map<string, HabitDayCell[]> {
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
    habitIds.map((id) => [
      id,
      dateKeys.map((dateKey) => {
        const entry = entries.get(`${id} ${dateKey}`);
        const day = { dateKey, completed: Boolean(entry?.completed) };
        return entry?.note ? { ...day, note: entry.note } : day;
      }),
    ]),
  );
}

/** On how many days each of these habits was done, for every week up to this day. */
function countHabitDaysByWeek(
  ctx: CoreContext,
  habitIds: string[],
  today: string,
): Map<string, Map<string, number>> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT habit_id, date(date_key, 'weekday 0', '-6 days') AS monday, COUNT(*) AS days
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
  }>;
  const counts = new Map(habitIds.map((id) => [id, new Map<string, number>()]));
  for (const row of rows) counts.get(row.habit_id)?.set(row.monday, row.days);
  return counts;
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

/** Logged entries (completed or with a note) for these habits between `from` and `to`, inclusive. */
function readHabitRangeEntries(
  ctx: CoreContext,
  habitIds: string[],
  from: string,
  to: string,
): Map<string, HabitDayCell[]> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT habit_id, date_key, completed, note
       FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?))
         AND date_key >= ? AND date_key <= ?
         AND (completed = 1 OR note != '')
       ORDER BY date_key ASC`,
    )
    .all(JSON.stringify(habitIds), from, to) as unknown as HabitEntryRow[];
  const byHabit = new Map<string, HabitDayCell[]>(habitIds.map((id) => [id, []]));
  for (const row of rows) {
    const cell: HabitDayCell = {
      dateKey: row.date_key,
      completed: Boolean(row.completed),
      ...(row.note ? { note: row.note } : {}),
    };
    byHabit.get(row.habit_id)?.push(cell);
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
       ORDER BY h.created_at, h.rowid`,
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
  const recentDays = readHabitDays(ctx, ids, recentDateKeys(today, 14));
  const daysByWeek = countHabitDaysByWeek(ctx, ids, today);
  const rangeEntries = range ? readHabitRangeEntries(ctx, ids, range.from, range.to) : null;

  return habits.map((habit) => {
    const days = recentDays.get(habit.id) ?? [];
    const weeks = daysByWeek.get(habit.id) ?? new Map<string, number>();
    const completedToday = days.at(-1)?.completed ?? false;
    const progress = describeWeeks(weeks, habit, today);
    const weekGoal = habitTargetForWeek(habit, today);
    return {
      habit,
      completedToday,
      ...progress,
      daysToSpare: countDaysToSpare(weekGoal, progress.completedThisWeek, today, completedToday),
      totalCompletions: [...weeks.values()].reduce((sum, count) => sum + count, 0),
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
  return readHabitDays(ctx, [habitId], dateKeys).get(habitId) ?? [];
}

export function listAllHabitsForExport(ctx: CoreContext): Array<{
  habit: Habit;
  entries: Array<{ dateKey: string; completed: boolean; note: string }>;
}> {
  const habitRows = ctx.conn.db
    .prepare(
      `SELECT h.* FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE h.deleted_at IS NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY h.created_at ASC`,
    )
    .all() as unknown as HabitRow[];
  const habits = habitRows.map(mapHabitRow);
  if (habits.length === 0) return [];

  const entryRows = ctx.conn.db
    .prepare("SELECT * FROM habit_entries ORDER BY date_key ASC")
    .all() as unknown as HabitEntryRow[];
  const byHabit = new Map<string, Array<{ dateKey: string; completed: boolean; note: string }>>();
  for (const row of entryRows) {
    const list = byHabit.get(row.habit_id) ?? [];
    list.push({ dateKey: row.date_key, completed: Boolean(row.completed), note: row.note });
    byHabit.set(row.habit_id, list);
  }

  return habits.map((habit) => ({
    habit,
    entries: byHabit.get(habit.id) ?? [],
  }));
}

export function createHabit(
  ctx: CoreContext,
  input: CreateHabitInput,
  options: MutationOptions = {},
): Habit {
  const spaceId = input.spaceId ?? null;
  if (options.actor?.type === "agent" && !options.humanApproved) {
    ctx.assertAgentsAllowedForAgent(spaceId);
    assertSpaceNotArchivedForAgent(ctx, spaceId, options);
  }
  assertHabitsEnabledForScope(ctx, spaceId);

  return ctx.conn.transaction(() => {
    if (spaceId !== null && !ctx.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }

    const now = ctx.nowIso();
    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getHabitRaw(ctx, candidate)),
      "habit",
    );

    const targetPerWeek = input.targetPerWeek ?? 7;
    const targetHistory = normalizeHabitTargetHistory(input.targetHistory, targetPerWeek);
    const habit: Habit = {
      id,
      spaceId,
      title: input.title,
      description: input.description ?? "",
      targetPerWeek,
      targetHistory,
      color: input.color ?? "#10b981",
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO habits
          (id, space_id, title, description, target_per_week, target_history_json, color, archived_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        habit.id,
        habit.spaceId,
        habit.title,
        habit.description,
        habit.targetPerWeek,
        JSON.stringify(habit.targetHistory),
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

    const nextTargetPerWeek = patch.targetPerWeek ?? existing.targetPerWeek;
    let nextTargetHistory = existing.targetHistory;
    if (nextTargetPerWeek !== existing.targetPerWeek) {
      const today = ctx.todayDateKey();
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

    const candidate: Record<string, unknown> = {
      spaceId: nextSpaceId,
      title: patch.title ?? existing.title,
      description: patch.description ?? existing.description,
      targetPerWeek: nextTargetPerWeek,
      targetHistory: nextTargetHistory,
      color: patch.color ?? existing.color,
      archivedAt: patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt,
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
  if (Object.keys(changes).join() !== "archivedAt") return "Updated";
  return changes.archivedAt ? "Archived" : "Restored";
}

export function deleteHabit(ctx: CoreContext, id: string, options: MutationOptions = {}): void {
  ctx.conn.transaction(() => {
    const existing = getHabit(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Habit not found: ${id}`);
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

function describeLog(isDone: boolean, wasDone: boolean): string {
  if (isDone === wasDone) return "Changed the note of";
  return isDone ? "Checked off" : "Unchecked";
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

    const effectiveOptions: MutationOptions =
      days.length > 1 && !options.batchId ? { ...options, batchId: randomUUID() } : options;
    const now = ctx.nowIso();
    const today = ctx.todayDateKey();
    let lastEntry: HabitEntry | null = null;

    for (const dateKey of days) {
      const existing = ctx.conn.db
        .prepare("SELECT * FROM habit_entries WHERE habit_id = ? AND date_key = ?")
        .get(input.habitId, dateKey) as unknown as HabitEntryRow | undefined;

      const note = input.note !== undefined ? input.note.trim() : (existing?.note ?? "");
      if (existing && Boolean(existing.completed) === input.completed && existing.note === note) {
        lastEntry = {
          id: existing.id,
          habitId: existing.habit_id,
          dateKey: existing.date_key,
          completed: Boolean(existing.completed),
          note: existing.note,
          createdAt: existing.created_at,
          updatedAt: existing.updated_at,
        };
        continue;
      }

      let entry: HabitEntry;

      if (existing) {
        ctx.conn.db
          .prepare("UPDATE habit_entries SET completed = ?, note = ?, updated_at = ? WHERE id = ?")
          .run(input.completed ? 1 : 0, note, now, existing.id);
        entry = {
          id: existing.id,
          habitId: existing.habit_id,
          dateKey: existing.date_key,
          completed: input.completed,
          note,
          createdAt: existing.created_at,
          updatedAt: now,
        };
      } else {
        const id = randomUUID();
        ctx.conn.db
          .prepare(
            `INSERT INTO habit_entries (id, habit_id, date_key, completed, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, input.habitId, dateKey, input.completed ? 1 : 0, note, now, now);
        entry = {
          id,
          habitId: input.habitId,
          dateKey,
          completed: input.completed,
          note,
          createdAt: now,
          updatedAt: now,
        };
      }

      ctx.recordEvent({
        options: effectiveOptions,
        action: "habit.logged",
        entityType: "habit",
        entityId: habit.id,
        summary: `${describeLog(input.completed, Boolean(existing?.completed))} "${habit.title}"${
          dateKey === today ? "" : ` for ${formatHumanDateKey(dateKey)}`
        }`,
        patchBefore: {
          dateKey,
          existed: Boolean(existing),
          completed: existing ? Boolean(existing.completed) : false,
          note: existing?.note ?? "",
        },
        patchAfter: {
          dateKey,
          existed: true,
          completed: input.completed,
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
  entries: ReadonlyArray<{ dateKey: string; completed: boolean; note: string }>,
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
    const inserted: Array<{ id: string; dateKey: string; completed: boolean; note: string }> = [];
    const stmt = ctx.conn.db.prepare(
      `INSERT INTO habit_entries (id, habit_id, date_key, completed, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of entries) {
      if (existingDates.has(entry.dateKey)) continue;
      existingDates.add(entry.dateKey);
      const id = randomUUID();
      const cleanNote = entry.note.trim().slice(0, 300);
      stmt.run(id, habitId, entry.dateKey, entry.completed ? 1 : 0, cleanNote, now, now);
      inserted.push({ id, dateKey: entry.dateKey, completed: entry.completed, note: cleanNote });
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

  ctx.conn.db
    .prepare(
      `UPDATE habits
       SET space_id = ?, title = ?, description = ?, target_per_week = ?,
           target_history_json = ?, color = ?, archived_at = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.spaceId,
      updated.title,
      updated.description,
      updated.targetPerWeek,
      JSON.stringify(updated.targetHistory),
      updated.color,
      updated.archivedAt,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}
