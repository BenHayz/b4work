import { randomUUID } from "node:crypto";
import {
  type BootstrapActiveCycle,
  type CreateCycleInput,
  type Cycle,
  type CycleFinishedSummary,
  type CycleStatus,
  type CycleWithProgress,
  DateKeySchema,
  type FinishCycleInput,
  type FinishCycleResult,
  getLocalDateKey,
  type UpdateCycleInput,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";
import { type CycleRow, deepEqual, mapCycleRow } from "./mappers.ts";

export function getCycleRaw(ctx: CoreContext, id: string): Cycle | null {
  const row = ctx.conn.db.prepare("SELECT * FROM cycles WHERE id = ?").get(id) as unknown as
    | CycleRow
    | undefined;
  return row ? mapCycleRow(row) : null;
}

export function getCycle(ctx: CoreContext, id: string): Cycle | null {
  const cyc = getCycleRaw(ctx, id);
  if (!cyc || cyc.deletedAt !== null) return null;
  if (!ctx.getSpace(cyc.spaceId)) return null;
  return cyc;
}

export function listAllCyclesForExport(ctx: CoreContext): Cycle[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT c.*
       FROM cycles c
       JOIN spaces s ON s.id = c.space_id
       WHERE c.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY c.start_date DESC`,
    )
    .all() as unknown as CycleRow[];
  return rows.map(mapCycleRow);
}

interface LiveCycleCounts {
  totalItems: number;
  completedItems: number;
  inProgressItems: number;
  percentComplete: number;
  canceledItems: number;
  remainingMinutes: number;
  unestimatedOpenItems: number;
  addedAfterStart: number;
}

const NO_ITEMS: LiveCycleCounts = {
  totalItems: 0,
  completedItems: 0,
  inProgressItems: 0,
  percentComplete: 0,
  canceledItems: 0,
  remainingMinutes: 0,
  unestimatedOpenItems: 0,
  addedAfterStart: 0,
};

function cycleBaselineDay(cycle: Pick<Cycle, "startDate" | "createdAt">): string {
  const createdDay = getLocalDateKey(new Date(cycle.createdAt));
  return cycle.startDate >= createdDay ? cycle.startDate : createdDay;
}

/**
 * Live item counts for these cycles. Canceled items are tracked separately (not counted as open),
 * archived open items and deleted items don't count, and archived completed items still count.
 */
function countItems(
  ctx: CoreContext,
  cycles: readonly Pick<Cycle, "id" | "startDate" | "createdAt">[],
): Map<string, LiveCycleCounts> {
  if (cycles.length === 0) return new Map();
  const cycleIds = cycles.map(({ id }) => id);
  const baselineByCycle = new Map(cycles.map((c) => [c.id, cycleBaselineDay(c)]));
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.cycle_id,
              i.completed_at,
              i.created_at,
              st."group" AS status_group,
              i.estimated_minutes,
              json_extract(i.meta_json, '$.cycleAddedOn') AS cycle_added_on
       FROM items i
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.cycle_id IN (SELECT value FROM json_each(?))
         AND i.deleted_at IS NULL
         AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)`,
    )
    .all(JSON.stringify(cycleIds)) as Array<{
    cycle_id: string;
    completed_at: string | null;
    created_at: string;
    status_group: string | null;
    estimated_minutes: number | null;
    cycle_added_on: string | null;
  }>;

  const acc = new Map<string, LiveCycleCounts>();
  for (const row of rows) {
    let counts = acc.get(row.cycle_id);
    if (!counts) {
      counts = { ...NO_ITEMS };
      acc.set(row.cycle_id, counts);
    }
    if (row.status_group === "canceled") {
      counts.canceledItems += 1;
      continue;
    }
    counts.totalItems += 1;
    const isDone = row.completed_at !== null || row.status_group === "done";
    if (isDone) {
      counts.completedItems += 1;
    } else {
      if (row.status_group === "in_progress") {
        counts.inProgressItems += 1;
      }
      if (typeof row.estimated_minutes === "number" && row.estimated_minutes > 0) {
        counts.remainingMinutes += row.estimated_minutes;
      } else {
        counts.unestimatedOpenItems += 1;
      }
    }
    const baseline = baselineByCycle.get(row.cycle_id);
    const addedDay =
      typeof row.cycle_added_on === "string"
        ? row.cycle_added_on
        : getLocalDateKey(new Date(row.created_at));
    if (baseline && addedDay > baseline) {
      counts.addedAfterStart += 1;
    }
  }

  for (const counts of acc.values()) {
    counts.percentComplete =
      counts.totalItems > 0 ? Math.round((counts.completedItems / counts.totalItems) * 100) : 0;
  }
  return acc;
}

/** Where a cycle is on a day. Its dates decide that until someone finishes it. */
function statusOn(cycle: Cycle, openItems: number, today: string): CycleStatus {
  if (cycle.status === "completed") return "completed";
  if (today < cycle.startDate) return "upcoming";
  if (today <= cycle.endDate) return "active";
  // Somebody still has to say what happens to the open items
  return openItems > 0 ? "overdue" : "completed";
}

const STATUS_ORDER: readonly CycleStatus[] = ["overdue", "active", "upcoming", "completed"];

/** What needs someone comes first, and the latest of the finished ones. */
function compareCycles(a: Cycle, b: Cycle): number {
  const later = b.startDate.localeCompare(a.startDate) || b.endDate.localeCompare(a.endDate);
  return (
    STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
    (a.status === "completed" ? later : -later) ||
    a.name.localeCompare(b.name)
  );
}

/** Cycles as they are on this day, with how much is in them. */
function addProgress(
  ctx: CoreContext,
  cycles: readonly Cycle[],
  today: string,
): CycleWithProgress[] {
  const liveNeeded = cycles.filter(
    (cycle) => !(cycle.status === "completed" && cycle.finishedSummary),
  );
  const counts = countItems(ctx, liveNeeded);
  return cycles
    .map((cycle) => {
      if (cycle.status === "completed" && cycle.finishedSummary) {
        const snap = cycle.finishedSummary;
        const percentComplete =
          snap.totalItems > 0 ? Math.round((snap.completedItems / snap.totalItems) * 100) : 0;
        return {
          cycle,
          totalItems: snap.totalItems,
          completedItems: snap.completedItems,
          inProgressItems: 0,
          percentComplete,
          ...(snap.canceledItems > 0 ? { canceledItems: snap.canceledItems } : {}),
          ...(snap.addedAfterStart && snap.addedAfterStart > 0
            ? { addedAfterStart: snap.addedAfterStart }
            : {}),
        };
      }
      const items = counts.get(cycle.id) ?? NO_ITEMS;
      const status = statusOn(cycle, items.totalItems - items.completedItems, today);
      return {
        cycle: { ...cycle, status },
        totalItems: items.totalItems,
        completedItems: items.completedItems,
        inProgressItems: items.inProgressItems,
        percentComplete: items.percentComplete,
        ...(items.canceledItems > 0 ? { canceledItems: items.canceledItems } : {}),
        ...(items.remainingMinutes > 0
          ? {
              remainingMinutes: items.remainingMinutes,
              unestimatedOpenItems: items.unestimatedOpenItems,
            }
          : {}),
        ...(items.addedAfterStart > 0 ? { addedAfterStart: items.addedAfterStart } : {}),
      };
    })
    .sort((a, b) => compareCycles(a.cycle, b.cycle));
}

/** All cycles of a Space. */
export function listCyclesWithProgress(ctx: CoreContext, spaceId: string): CycleWithProgress[] {
  ctx.assertModuleEnabled("cycles", spaceId);
  if (!ctx.getSpace(spaceId)) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }
  const rows = ctx.conn.db
    .prepare("SELECT * FROM cycles WHERE space_id = ? AND deleted_at IS NULL")
    .all(spaceId) as unknown as CycleRow[];
  return addProgress(ctx, rows.map(mapCycleRow), ctx.todayDateKey());
}

/** The cycles of every Space that uses them, or of one. Finished ones only when asked for. */
export function listCycles(
  ctx: CoreContext,
  options: {
    dateKey?: string;
    includeCompleted?: boolean;
    spaceId?: string;
    includeArchivedSpaces?: boolean;
  } = {},
): BootstrapActiveCycle[] {
  if (!ctx.isModuleEnabled("cycles")) return [];
  const archivedClause =
    options.spaceId !== undefined || options.includeArchivedSpaces
      ? ""
      : "AND s.archived_at IS NULL";
  const rows = ctx.conn.db
    .prepare(
      `SELECT c.*, s.name AS space_name, s.slug AS space_slug, s.color AS space_color
       FROM cycles c
       JOIN spaces s ON s.id = c.space_id
       WHERE c.deleted_at IS NULL AND s.deleted_at IS NULL
         ${archivedClause}
         AND (? IS NULL OR c.space_id = ?)`,
    )
    .all(options.spaceId ?? null, options.spaceId ?? null) as unknown as Array<
    CycleRow & { space_name: string; space_slug: string; space_color: string }
  >;
  const spaces = new Map(rows.map((row) => [row.space_id, row]));
  for (const spaceId of spaces.keys()) {
    if (!ctx.isModuleEnabled("cycles", spaceId)) spaces.delete(spaceId);
  }
  const cycles = rows.filter((row) => spaces.has(row.space_id)).map(mapCycleRow);

  return addProgress(ctx, cycles, options.dateKey ?? ctx.todayDateKey()).flatMap(
    ({ cycle, ...items }) => {
      const { id, spaceId, name, status, startDate, endDate, finishedSummary } = cycle;
      const space = spaces.get(spaceId);
      if (!space || (status === "completed" && !options.includeCompleted)) return [];
      return {
        id,
        spaceId,
        spaceName: space.space_name,
        spaceSlug: space.space_slug,
        spaceColor: space.space_color,
        name,
        status,
        startDate,
        endDate,
        ...(finishedSummary ? { finishedSummary } : {}),
        ...items,
      };
    },
  );
}

/** Whether a cycle can have these days. */
export function assertDates({ startDate, endDate }: Pick<Cycle, "startDate" | "endDate">): void {
  for (const dateKey of [startDate, endDate]) {
    if (!DateKeySchema.safeParse(dateKey).success) {
      throw new B4WorkError("VALIDATION", `"${dateKey}" is not a date`);
    }
  }
  if (endDate < startDate) {
    throw new B4WorkError("VALIDATION", "A cycle can't end before it starts");
  }
}

export function createCycle(
  ctx: CoreContext,
  input: CreateCycleInput,
  options: MutationOptions = {},
): Cycle {
  ctx.assertModuleEnabled("cycles", input.spaceId);
  assertDates(input);

  return ctx.conn.transaction(() => {
    if (!ctx.getSpace(input.spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    }

    // Only someone who finishes it makes it "completed", also when its days are over already
    const status = input.startDate > ctx.todayDateKey() ? "upcoming" : "active";
    const now = ctx.nowIso();
    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getCycleRaw(ctx, candidate)),
      "cycle",
    );
    const finishedSummary = input.finishedSummary ?? null;
    const cycle: Cycle = {
      id,
      spaceId: input.spaceId,
      name: input.name,
      description: input.description ?? "",
      startDate: input.startDate,
      endDate: input.endDate,
      status: input.status ?? status,
      finishedSummary,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO cycles
          (id, space_id, name, description, start_date, end_date, status, finished_summary_json, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        cycle.id,
        cycle.spaceId,
        cycle.name,
        cycle.description,
        cycle.startDate,
        cycle.endDate,
        cycle.status,
        cycle.finishedSummary ? JSON.stringify(cycle.finishedSummary) : null,
        cycle.createdAt,
        cycle.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "cycle.created",
      entityType: "cycle",
      entityId: cycle.id,
      summary: `Created cycle "${cycle.name}"`,
      patchBefore: null,
      patchAfter: cycle as unknown as Record<string, unknown>,
    });

    return cycle;
  });
}

export function updateCycle(
  ctx: CoreContext,
  id: string,
  patch: UpdateCycleInput,
  options: MutationOptions = {},
): Cycle {
  return ctx.conn.transaction(() => {
    const existing = requireCycle(ctx, id);
    const { startDate = existing.startDate, endDate = existing.endDate } = patch;
    assertDates({ startDate, endDate });

    // Finished, but it gets a new end that is still to come: it goes on
    const goesOn =
      existing.status === "completed" &&
      endDate !== existing.endDate &&
      endDate >= ctx.todayDateKey();
    const reopening =
      existing.status === "completed" &&
      (goesOn || (patch.status !== undefined && patch.status !== "completed"));
    const changes: UpdateCycleInput = {
      ...patch,
      ...(goesOn ? { status: patch.status ?? "active" } : {}),
      ...(reopening && patch.finishedSummary === undefined ? { finishedSummary: null } : {}),
    };
    return saveCycle(ctx, existing, changes, options, (name) => `Updated cycle "${name}"`);
  });
}

function buildSnapshotFromLive(
  ctx: CoreContext,
  live: LiveCycleCounts,
  move: {
    movedItems: number;
    movedToCycleId: string | null;
    movedToCycleName: string | null;
    tookOut?: boolean;
  },
): CycleFinishedSummary {
  return {
    totalItems: live.totalItems,
    completedItems: live.completedItems,
    canceledItems: live.canceledItems,
    movedItems: move.movedItems,
    movedToCycleId: move.movedToCycleId,
    movedToCycleName: move.movedToCycleName,
    ...(move.tookOut ? { tookOut: true } : {}),
    ...(live.addedAfterStart > 0 ? { addedAfterStart: live.addedAfterStart } : {}),
    finishedAt: ctx.nowIso(),
  };
}

/**
 * Returns true when a cycle has not been explicitly finished yet, its end date has passed,
 * it has at least one finished or canceled item, and zero open items remain.
 */
export function isAutoCompletedCycle(ctx: CoreContext, cycleId: string): boolean {
  const cycle = getCycle(ctx, cycleId);
  if (!cycle || cycle.status === "completed" || cycle.finishedSummary) return false;
  if (cycle.endDate >= ctx.todayDateKey()) return false;
  const live = countItems(ctx, [cycle]).get(cycle.id) ?? NO_ITEMS;
  if (live.totalItems - live.completedItems > 0) return false;
  return live.totalItems > 0 || live.canceledItems > 0;
}

/**
 * Before mutating or deleting an item in a cycle that ended on its own (endDate passed with
 * nothing left open), record its completion snapshot via `saveCycle` in the same batch so later
 * deletes, archives, moves, or reopens cannot rewrite what the cycle achieved — and Undo takes
 * both the item change and the snapshot back cleanly.
 */
export function freezeAutoCompletedCycleIfNeeded(
  ctx: CoreContext,
  cycleId: string,
  options: MutationOptions,
): void {
  const cycle = getCycle(ctx, cycleId);
  if (!cycle || cycle.status === "completed" || cycle.finishedSummary) return;
  if (cycle.endDate >= ctx.todayDateKey()) return;
  const live = countItems(ctx, [cycle]).get(cycle.id) ?? NO_ITEMS;
  if (live.totalItems - live.completedItems > 0) return;
  if (live.totalItems === 0 && live.canceledItems === 0) return;
  const finishedSummary = buildSnapshotFromLive(ctx, live, {
    movedItems: 0,
    movedToCycleId: null,
    movedToCycleName: null,
  });
  saveCycle(
    ctx,
    cycle,
    { status: "completed", finishedSummary },
    options,
    (name) => `Finished cycle "${name}"`,
  );
}

/**
 * Ends a cycle, whether or not its time is up, and says what happens to the items in it that are
 * still open. Records a permanent completion snapshot before moving open items out.
 */
export function finishCycle(
  ctx: CoreContext,
  id: string,
  { moveOpenItemsTo }: FinishCycleInput,
  options: MutationOptions = {},
): FinishCycleResult {
  return ctx.conn.transaction(() => {
    const existing = requireCycle(ctx, id);
    if (existing.status === "completed") {
      throw new B4WorkError("CONFLICT", `Cycle "${existing.name}" is already finished.`);
    }
    const batchId = options.batchId ?? randomUUID();
    const inBatch: MutationOptions = { ...options, batchId };

    let targetCycle: Cycle | null = null;
    if (moveOpenItemsTo) {
      targetCycle = requireCycle(ctx, moveOpenItemsTo);
      const isOver = targetCycle.status === "completed" || targetCycle.endDate < ctx.todayDateKey();
      if (targetCycle.id === id || targetCycle.spaceId !== existing.spaceId || isOver) {
        throw new B4WorkError(
          "VALIDATION",
          `Items can't move to "${targetCycle.name}". Choose a cycle of the same Space that is running or still to come.`,
        );
      }
    }

    const liveBeforeMove = countItems(ctx, [existing]).get(existing.id) ?? NO_ITEMS;
    const openIds = moveOpenItemsTo === undefined ? [] : listOpenItemIds(ctx, id);
    const finishedSummary = buildSnapshotFromLive(ctx, liveBeforeMove, {
      movedItems: openIds.length,
      movedToCycleId: targetCycle ? targetCycle.id : null,
      movedToCycleName: targetCycle ? targetCycle.name : null,
      tookOut: moveOpenItemsTo === null && openIds.length > 0,
    });

    for (const itemId of openIds) {
      ctx.updateItem(
        itemId,
        { cycleId: moveOpenItemsTo },
        { ...inBatch, skipAutoFinalizeCycle: true },
      );
    }

    const cycle = saveCycle(
      ctx,
      existing,
      { status: "completed", finishedSummary },
      inBatch,
      (name) => `Finished cycle "${name}"`,
    );
    return { cycle, movedItems: openIds.length, batchId };
  });
}

/** The items that `countItems` doesn't count as done. */
export function listOpenItemIds(ctx: CoreContext, cycleId: string): string[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.id
       FROM items i
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.cycle_id = ?
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NULL
         AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
       ORDER BY i.position, i.created_at`,
    )
    .all(cycleId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

export function deleteCycle(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): { deleted: true; batchId: string } {
  return ctx.conn.transaction(() => {
    const existing = requireCycle(ctx, id);
    const batchId = options.batchId ?? randomUUID();
    const inBatch: MutationOptions = { ...options, batchId };

    // Its items stay. They come back into the cycle when the batch is undone.
    const rows = ctx.conn.db
      .prepare("SELECT id FROM items WHERE cycle_id = ? AND deleted_at IS NULL")
      .all(id) as Array<{ id: string }>;
    for (const row of rows) {
      ctx.updateItem(row.id, { cycleId: null }, { ...inBatch, skipAutoFinalizeCycle: true });
    }

    const deletedAt = ctx.nowIso();
    applyCycleFieldMap(ctx, existing, { deletedAt });
    ctx.recordEvent({
      options: inBatch,
      action: "cycle.deleted",
      entityType: "cycle",
      entityId: id,
      summary: `Deleted cycle "${existing.name}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
    return { deleted: true, batchId };
  });
}

function requireCycle(ctx: CoreContext, id: string): Cycle {
  const cycle = getCycle(ctx, id);
  if (!cycle) throw new B4WorkError("NOT_FOUND", `Cycle not found: ${id}`);
  ctx.assertModuleEnabled("cycles", cycle.spaceId);
  return cycle;
}

/** Saves what is different, and nothing if it all stays the same. */
function saveCycle(
  ctx: CoreContext,
  existing: Cycle,
  patch: UpdateCycleInput,
  options: MutationOptions,
  summary: (name: string) => string,
): Cycle {
  const changes = Object.entries(patch).filter(
    ([field, value]) =>
      value !== undefined && !deepEqual(value, existing[field as keyof Cycle] ?? null),
  );
  if (changes.length === 0) return existing;

  const patchAfter = Object.fromEntries(changes);
  const patchBefore = Object.fromEntries(
    changes.map(([field]) => [field, existing[field as keyof Cycle] ?? null]),
  );
  const updated = applyCycleFieldMap(ctx, existing, patchAfter);
  ctx.recordEvent({
    options,
    action: "cycle.updated",
    entityType: "cycle",
    entityId: existing.id,
    summary: summary(updated.name),
    patchBefore,
    patchAfter,
  });
  return updated;
}

export function applyCycleFieldMap(
  ctx: CoreContext,
  existing: Cycle,
  fields: Record<string, unknown>,
): Cycle {
  const updated: Cycle = {
    ...existing,
    ...(fields as Partial<Cycle>),
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE cycles
       SET name = ?, description = ?, start_date = ?, end_date = ?, status = ?,
           finished_summary_json = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.name,
      updated.description,
      updated.startDate,
      updated.endDate,
      updated.status,
      updated.finishedSummary ? JSON.stringify(updated.finishedSummary) : null,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}
