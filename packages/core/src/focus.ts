import { randomUUID } from "node:crypto";
import {
  type CompleteFocusSessionInput,
  DateKeySchema,
  type ExtendFocusSessionInput,
  type FocusSession,
  type FocusSessionStatus,
  type ItemFocusSummary,
  type LogManualFocusSessionInput,
  type StartFocusSessionInput,
  type UpdateFocusSessionInput,
} from "@b4work/contracts";
import {
  computeFocusState,
  focusActiveElapsedMs,
  isFocusSessionActive,
  isPausedFocusExpired,
  MAX_FOCUS_MINUTES,
  OPEN_ENDED_CHECKIN_MINUTES,
  OPEN_ENDED_CHECKIN_MS,
  PAUSED_AUTO_END_HOURS,
  planFocusExtension,
} from "@b4work/contracts/focus";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";

const FOCUS_TIMER_SYSTEM_ACTOR = { type: "system" as const, id: "focus-timer" };

interface FocusSessionRow {
  id: string;
  space_id: string | null;
  item_id: string | null;
  label: string;
  planned_minutes: number | null;
  actual_minutes: number;
  status: string;
  date_key: string;
  started_at: string;
  ended_at: string | null;
  paused_at: string | null;
  paused_ms: number;
  checked_in_at: string | null;
  note: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

function mapFocusSessionRow(row: FocusSessionRow): FocusSession {
  return {
    id: row.id,
    spaceId: row.space_id,
    itemId: row.item_id,
    label: row.label,
    plannedMinutes: row.planned_minutes,
    actualMinutes: row.actual_minutes,
    status: row.status as FocusSessionStatus,
    dateKey: row.date_key,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    pausedAt: row.paused_at,
    pausedMs: row.paused_ms ?? 0,
    checkedInAt: row.checked_in_at,
    note: row.note,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getFocusSessionRaw(ctx: CoreContext, id: string): FocusSession | null {
  const row = ctx.conn.db.prepare("SELECT * FROM focus_sessions WHERE id = ?").get(id) as unknown as
    | FocusSessionRow
    | undefined;
  return row ? mapFocusSessionRow(row) : null;
}

export function getFocusSession(ctx: CoreContext, id: string): FocusSession | null {
  const session = getFocusSessionRaw(ctx, id);
  if (!session || session.deletedAt !== null) return null;
  return session;
}

export function getActiveFocusSession(ctx: CoreContext): FocusSession | null {
  if (!ctx.isModuleEnabled("today")) return null;
  const row = ctx.conn.db
    .prepare(
      "SELECT * FROM focus_sessions WHERE status IN ('running', 'paused') AND deleted_at IS NULL LIMIT 1",
    )
    .get() as unknown as FocusSessionRow | undefined;
  return row ? mapFocusSessionRow(row) : null;
}

interface ActiveSpaceFocusRow extends FocusSessionRow {
  linked_item_space_id: string | null;
}

/** Finds any active (running or paused) focus sessions linked to one of the given items. */
export function findActiveFocusSessionsForItems(
  ctx: CoreContext,
  itemIds: readonly string[],
): FocusSession[] {
  if (itemIds.length === 0) return [];
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM focus_sessions
       WHERE status IN ('running', 'paused')
         AND deleted_at IS NULL
         AND item_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(itemIds)) as unknown as FocusSessionRow[];
  return rows.map(mapFocusSessionRow);
}

/**
 * Unlinks any active (running or paused) focus session referencing one of the given items,
 * keeping its tracked time and Space intact while recording a reversible `focus.updated` event.
 */
export function unlinkActiveFocusSessionsForItems(
  ctx: CoreContext,
  itemIds: readonly string[],
  options: MutationOptions = {},
  preloaded?: readonly FocusSession[],
): FocusSession[] {
  const active = preloaded ?? findActiveFocusSessionsForItems(ctx, itemIds);
  const unlinked: FocusSession[] = [];
  for (const session of active) {
    if (session.itemId === null) continue;
    const patchBefore: Record<string, unknown> = { itemId: session.itemId };
    const patchAfter: Record<string, unknown> = { itemId: null };
    const updated = applyFocusSessionFieldMap(ctx, session, patchAfter);
    ctx.recordEvent({
      options,
      action: "focus.updated",
      entityType: "focus_session",
      entityId: session.id,
      summary: `Unlinked active focus timer "${session.label}"`,
      patchBefore,
      patchAfter,
    });
    unlinked.push(updated);
  }
  return unlinked;
}

/** Finds any active (running or paused) focus sessions linked directly or via an item to a Space. */
export function findActiveFocusSessionsForSpace(
  ctx: CoreContext,
  spaceId: string,
): Array<{ session: FocusSession; linkedItemSpaceId: string | null }> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT f.*, i.space_id AS linked_item_space_id
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id
       WHERE f.status IN ('running', 'paused')
         AND f.deleted_at IS NULL
         AND (f.space_id = ? OR i.space_id = ?)`,
    )
    .all(spaceId, spaceId) as unknown as ActiveSpaceFocusRow[];
  return rows.map((row) => ({
    session: mapFocusSessionRow(row),
    linkedItemSpaceId: row.linked_item_space_id,
  }));
}

/**
 * Unlinks any active (running or paused) focus session referencing a trashed or archived Space
 * (directly or via one of its items), keeping tracked time intact with a reversible `focus.updated` event.
 */
export function unlinkActiveFocusSessionsForSpace(
  ctx: CoreContext,
  spaceId: string,
  options: MutationOptions = {},
  preloaded?: ReadonlyArray<{ session: FocusSession; linkedItemSpaceId: string | null }>,
): FocusSession[] {
  const matches = preloaded ?? findActiveFocusSessionsForSpace(ctx, spaceId);
  const unlinked: FocusSession[] = [];
  for (const { session, linkedItemSpaceId } of matches) {
    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};
    if (session.itemId !== null && linkedItemSpaceId === spaceId) {
      patchBefore.itemId = session.itemId;
      patchAfter.itemId = null;
    }
    if (session.spaceId === spaceId) {
      patchBefore.spaceId = session.spaceId;
      patchAfter.spaceId = null;
    }
    if (Object.keys(patchAfter).length === 0) continue;
    const updated = applyFocusSessionFieldMap(ctx, session, patchAfter);
    ctx.recordEvent({
      options,
      action: "focus.updated",
      entityType: "focus_session",
      entityId: session.id,
      summary: `Unlinked active focus timer "${session.label}"`,
      patchBefore,
      patchAfter,
    });
    unlinked.push(updated);
  }
  return unlinked;
}

/**
 * Ends a focus timer that has been paused for at least `PAUSED_AUTO_END_HOURS` (4 hours),
 * logging only the focused time from before the pause (or stopping it if under 30 seconds).
 * Returns the settled session, or `null` when nothing needed settling.
 */
export function settleExpiredPausedFocusSession(ctx: CoreContext): FocusSession | null {
  const current = getActiveFocusSession(ctx);
  if (current?.status !== "paused") return null;
  const now = ctx.nowIso();
  const nowMs = Date.parse(now);
  if (!isPausedFocusExpired(current, nowMs)) return null;

  return ctx.conn.transaction(() => {
    const existing = getFocusSession(ctx, current.id);
    if (existing?.status !== "paused") return null;
    if (!isPausedFocusExpired(existing, nowMs)) return null;

    const elapsedMs = focusActiveElapsedMs(existing, nowMs);
    const roundedMinutes = Math.round(elapsedMs / 60_000);
    const endedAt = existing.pausedAt ?? now;

    if (roundedMinutes >= 1) {
      const actualMinutes = computeFocusState(existing, nowMs).defaultSaveMinutes;
      const patchBefore: Record<string, unknown> = {
        status: existing.status,
        actualMinutes: existing.actualMinutes,
        endedAt: existing.endedAt,
        pausedAt: existing.pausedAt,
      };
      const patchAfter: Record<string, unknown> = {
        status: "completed",
        actualMinutes,
        endedAt,
        pausedAt: null,
      };
      const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);
      ctx.recordEvent({
        options: { actor: FOCUS_TIMER_SYSTEM_ACTOR },
        action: "focus.completed",
        entityType: "focus_session",
        entityId: existing.id,
        summary: `Ended paused focus "${existing.label}" after ${PAUSED_AUTO_END_HOURS} hours (${actualMinutes}m logged)`,
        patchBefore,
        patchAfter,
      });
      return updated;
    }

    const patchBefore: Record<string, unknown> = {
      status: existing.status,
      actualMinutes: existing.actualMinutes,
      endedAt: existing.endedAt,
      pausedAt: existing.pausedAt,
    };
    const patchAfter: Record<string, unknown> = {
      status: "canceled",
      actualMinutes: 0,
      endedAt,
      pausedAt: null,
    };
    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);
    ctx.recordEvent({
      options: { actor: FOCUS_TIMER_SYSTEM_ACTOR },
      action: "focus.canceled",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Stopped paused focus "${existing.label}" after ${PAUSED_AUTO_END_HOURS} hours`,
      patchBefore,
      patchAfter,
    });
    return updated;
  });
}

export function listFocusSessions(
  ctx: CoreContext,
  filter: {
    dateKey?: string;
    fromDateKey?: string;
    toDateKey?: string;
    itemId?: string;
    spaceId?: string | null;
    limit?: number;
  } = {},
): FocusSession[] {
  ctx.assertModuleEnabled("today");
  const clauses: string[] = [
    "f.deleted_at IS NULL",
    "(COALESCE(i.space_id, f.space_id) IS NULL OR (s.id IS NOT NULL AND s.deleted_at IS NULL))",
  ];
  const params: Array<string | number> = [];

  if (filter.dateKey) {
    clauses.push("f.date_key = ?");
    params.push(filter.dateKey);
  }
  if (filter.fromDateKey) {
    clauses.push("f.date_key >= ?");
    params.push(filter.fromDateKey);
  }
  if (filter.toDateKey) {
    clauses.push("f.date_key <= ?");
    params.push(filter.toDateKey);
  }
  if (filter.itemId) {
    clauses.push("f.item_id = ?");
    params.push(filter.itemId);
  }
  if (filter.spaceId !== undefined) {
    if (filter.spaceId === null) {
      clauses.push("s.id IS NULL");
    } else {
      clauses.push("s.id = ?");
      params.push(filter.spaceId);
    }
  }

  const limit = Math.max(1, Math.min(filter.limit ?? 50, 500));
  const rows = ctx.conn.db
    .prepare(
      `SELECT f.*
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id)
       WHERE ${clauses.join(" AND ")}
       ORDER BY f.date_key DESC, f.started_at DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as FocusSessionRow[];
  return rows.map(mapFocusSessionRow);
}

export function listAllFocusSessionsForExport(ctx: CoreContext): FocusSession[] {
  const rows = ctx.conn.db
    .prepare("SELECT * FROM focus_sessions WHERE deleted_at IS NULL ORDER BY started_at DESC")
    .all() as unknown as FocusSessionRow[];
  return rows.map(mapFocusSessionRow);
}

export function getFocusSummaryForDate(
  ctx: CoreContext,
  dateKey: string,
): {
  sessionCount: number;
  totalMinutes: number;
  sessions: Array<{ id: string; label: string; minutes: number }>;
} {
  const rows = ctx.conn.db
    .prepare(
      `SELECT f.id, f.label, f.actual_minutes
       FROM focus_sessions f
       LEFT JOIN items i ON i.id = f.item_id AND i.deleted_at IS NULL
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id)
       WHERE f.deleted_at IS NULL
         AND f.status = 'completed'
         AND (COALESCE(i.space_id, f.space_id) IS NULL OR (s.id IS NOT NULL AND s.deleted_at IS NULL))
         AND f.date_key = ?
       ORDER BY f.started_at ASC`,
    )
    .all(dateKey) as Array<{ id: string; label: string; actual_minutes: number }>;

  let totalMinutes = 0;
  const sessions = rows.map((r) => {
    totalMinutes += r.actual_minutes;
    return {
      id: r.id,
      label: r.label || "Focus session",
      minutes: r.actual_minutes,
    };
  });

  return { sessionCount: sessions.length, totalMinutes, sessions };
}

export function getItemFocusSummary(
  ctx: CoreContext,
  itemId: string,
  limit = 10,
): ItemFocusSummary {
  ctx.assertModuleEnabled("today");
  const item = ctx.getItem(itemId);
  if (!item) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  }

  const agg = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(actual_minutes), 0) AS mins
       FROM focus_sessions
       WHERE item_id = ? AND status = 'completed' AND deleted_at IS NULL`,
    )
    .get(itemId) as { cnt: number; mins: number };

  const clamped = Math.max(1, Math.min(limit, 50));
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM focus_sessions
       WHERE item_id = ? AND status = 'completed' AND deleted_at IS NULL
       ORDER BY started_at DESC
       LIMIT ?`,
    )
    .all(itemId, clamped) as unknown as FocusSessionRow[];

  return {
    itemId,
    totalMinutes: agg.mins,
    completedCount: agg.cnt,
    sessions: rows.map(mapFocusSessionRow),
  };
}

export function startFocusSession(
  ctx: CoreContext,
  input: StartFocusSessionInput,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const active = getActiveFocusSession(ctx);
    if (active) {
      throw new B4WorkError(
        "CONFLICT",
        active.status === "paused"
          ? "A focus session is paused. Resume, complete, or stop it before starting another."
          : "A focus session is already running. Complete or stop it before starting another.",
      );
    }

    let spaceId = input.spaceId ?? null;
    const itemId = input.itemId ?? null;
    let label = input.label?.trim() ?? "";

    if (itemId !== null) {
      const item = ctx.getItem(itemId);
      if (!item) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
      }
      spaceId = item.spaceId;
      if (!label) label = item.title;
    } else if (spaceId !== null) {
      const space = ctx.getSpace(spaceId);
      if (!space) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
      }
      if (!label) label = space.name;
    }

    if (!label) label = "Focus session";

    const id = randomUUID();
    const now = ctx.nowIso();
    const dateKey = ctx.todayDateKey();
    const plannedMinutes = input.plannedMinutes === undefined ? 25 : input.plannedMinutes;
    const session: FocusSession = {
      id,
      spaceId,
      itemId,
      label: label.slice(0, 200),
      plannedMinutes,
      actualMinutes: 0,
      status: "running",
      dateKey,
      startedAt: now,
      endedAt: null,
      pausedAt: null,
      pausedMs: 0,
      checkedInAt: null,
      note: "",
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    try {
      ctx.conn.db
        .prepare(
          `INSERT INTO focus_sessions
            (id, space_id, item_id, label, planned_minutes, actual_minutes, status,
             date_key, started_at, ended_at, paused_at, paused_ms, checked_in_at,
             note, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 'running', ?, ?, NULL, NULL, 0, NULL, '', NULL, ?, ?)`,
        )
        .run(
          session.id,
          session.spaceId,
          session.itemId,
          session.label,
          session.plannedMinutes,
          session.dateKey,
          session.startedAt,
          session.createdAt,
          session.updatedAt,
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError(
          "CONFLICT",
          "A focus session is already running. Complete or stop it before starting another.",
        );
      }
      throw err;
    }

    ctx.recordEvent({
      options,
      action: "focus.started",
      entityType: "focus_session",
      entityId: id,
      summary:
        session.plannedMinutes === null
          ? `Started open-ended focus: "${session.label}"`
          : `Started ${session.plannedMinutes}m focus: "${session.label}"`,
      patchBefore: null,
      patchAfter: session as unknown as Record<string, unknown>,
    });

    return session;
  });
}

export function pauseFocusSession(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can pause focus sessions");
  }

  settleExpiredPausedFocusSession(ctx);

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
    }
    if (existing.status === "paused") {
      throw new B4WorkError("CONFLICT", "That focus timer is already paused.");
    }
    if (existing.status !== "running") {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
    }

    const now = ctx.nowIso();
    const patchBefore: Record<string, unknown> = {
      status: existing.status,
      pausedAt: existing.pausedAt,
    };
    const patchAfter: Record<string, unknown> = {
      status: "paused",
      pausedAt: now,
    };

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.paused",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Paused focus "${existing.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function resumeFocusSession(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can resume focus sessions");
  }

  settleExpiredPausedFocusSession(ctx);

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
    }
    if (existing.status === "running") {
      throw new B4WorkError("CONFLICT", "That focus timer is already running.");
    }
    if (existing.status !== "paused") {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
    }

    const now = ctx.nowIso();
    const pausedAtMs = existing.pausedAt ? Date.parse(existing.pausedAt) : Number.NaN;
    const addedPauseMs = Number.isNaN(pausedAtMs) ? 0 : Math.max(0, Date.parse(now) - pausedAtMs);
    const nextPausedMs = existing.pausedMs + addedPauseMs;

    const patchBefore: Record<string, unknown> = {
      status: existing.status,
      pausedAt: existing.pausedAt,
      pausedMs: existing.pausedMs,
    };
    const patchAfter: Record<string, unknown> = {
      status: "running",
      pausedAt: null,
      pausedMs: nextPausedMs,
    };

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.resumed",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Resumed focus "${existing.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function checkInFocusSession(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can confirm a focus check-in");
  }

  settleExpiredPausedFocusSession(ctx);

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
    }
    if (existing.status === "paused") {
      throw new B4WorkError(
        "CONFLICT",
        "Resume the focus timer before confirming you're still focusing.",
      );
    }
    if (existing.status !== "running") {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
    }
    if (existing.plannedMinutes !== null) {
      throw new B4WorkError("VALIDATION", "Only an open-ended focus timer asks for a check-in.");
    }
    if (existing.checkedInAt !== null) {
      return existing;
    }

    const now = ctx.nowIso();
    if (computeFocusState(existing, Date.parse(now)).elapsedMs < OPEN_ENDED_CHECKIN_MS) {
      throw new B4WorkError(
        "CONFLICT",
        `Check-in is only available after ${OPEN_ENDED_CHECKIN_MINUTES / 60} hours of active focus.`,
      );
    }

    const patchBefore: Record<string, unknown> = {
      checkedInAt: existing.checkedInAt,
    };
    const patchAfter: Record<string, unknown> = {
      checkedInAt: now,
    };

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.checked_in",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Confirmed still focusing on "${existing.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function completeFocusSession(
  ctx: CoreContext,
  input: CompleteFocusSessionInput,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");

  settleExpiredPausedFocusSession(ctx);

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const existing = getFocusSession(ctx, input.id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${input.id}`);
    }
    if (!isFocusSessionActive(existing)) {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
    }

    const now = ctx.nowIso();
    let actualMinutes: number;
    if (input.actualMinutes !== undefined) {
      actualMinutes = Math.max(1, Math.min(MAX_FOCUS_MINUTES, Math.round(input.actualMinutes)));
    } else {
      // Never more than planned (or the open-ended check-in cap), unless the user says so!
      actualMinutes = computeFocusState(existing, Date.parse(now)).defaultSaveMinutes;
    }

    const baseEndedAt = existing.status === "paused" && existing.pausedAt ? existing.pausedAt : now;
    const startMs = Date.parse(existing.startedAt);
    const baseEndMs = Date.parse(baseEndedAt);
    const minEndMs = Number.isNaN(startMs)
      ? Number.NaN
      : startMs + actualMinutes * 60_000 + Math.max(0, existing.pausedMs);
    const endedAt =
      !Number.isNaN(minEndMs) && (Number.isNaN(baseEndMs) || baseEndMs < minEndMs)
        ? new Date(minEndMs).toISOString()
        : baseEndedAt;
    const nextNote = input.note !== undefined ? input.note.trim() : existing.note;
    const patchBefore: Record<string, unknown> = {
      status: existing.status,
      actualMinutes: existing.actualMinutes,
      endedAt: existing.endedAt,
      pausedAt: existing.pausedAt,
      note: existing.note,
    };
    const patchAfter: Record<string, unknown> = {
      status: "completed",
      actualMinutes,
      endedAt,
      pausedAt: null,
      note: nextNote,
    };

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.completed",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Logged ${actualMinutes}m focus: "${existing.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function cancelFocusSession(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");

  settleExpiredPausedFocusSession(ctx);

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
    }
    if (!isFocusSessionActive(existing)) {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
    }

    const now = ctx.nowIso();
    const patchBefore: Record<string, unknown> = {
      status: existing.status,
      actualMinutes: existing.actualMinutes,
      endedAt: existing.endedAt,
      pausedAt: existing.pausedAt,
    };
    const patchAfter: Record<string, unknown> = {
      status: "canceled",
      actualMinutes: 0,
      endedAt: now,
      pausedAt: null,
    };

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.canceled",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Stopped focus session "${existing.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function extendFocusSession(
  ctx: CoreContext,
  input: ExtendFocusSessionInput,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can extend focus sessions");
  }

  settleExpiredPausedFocusSession(ctx);

  return ctx.conn.transaction(() => {
    settleExpiredPausedFocusSession(ctx);
    const existing = getFocusSession(ctx, input.id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${input.id}`);
    }
    if (!isFocusSessionActive(existing)) {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
    }
    if (existing.plannedMinutes === null) {
      throw new B4WorkError("VALIDATION", "An open-ended focus timer has no end time to extend.");
    }
    if (!Number.isInteger(input.addMinutes) || input.addMinutes < 1 || input.addMinutes > 120) {
      throw new B4WorkError("VALIDATION", "Choose between 1 and 120 minutes to add.");
    }
    const addMinutes = input.addMinutes;
    const nowMs = Date.parse(ctx.nowIso());
    const { baseMinutes, nextPlannedMinutes, addedMinutes } = planFocusExtension(
      existing,
      addMinutes,
      nowMs,
    );
    if (baseMinutes >= MAX_FOCUS_MINUTES) {
      throw new B4WorkError("VALIDATION", "A focus timer can be at most 4 hours long.");
    }

    if (options.focusExtendEffects) {
      options.focusExtendEffects.addedMinutes = addedMinutes;
    }

    const patchBefore: Record<string, unknown> = {
      plannedMinutes: existing.plannedMinutes,
    };
    const patchAfter: Record<string, unknown> = {
      plannedMinutes: nextPlannedMinutes,
    };

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.extended",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Extended focus "${existing.label}" by +${addedMinutes}m (${nextPlannedMinutes}m total)`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function deleteFocusSession(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): void {
  ctx.assertModuleEnabled("today");

  ctx.conn.transaction(() => {
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
    }
    const deletedAt = ctx.nowIso();
    applyFocusSessionFieldMap(ctx, existing, { deletedAt });

    ctx.recordEvent({
      options,
      action: "focus.deleted",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Removed focus session "${existing.label}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
  });
}

export function updateFocusSession(
  ctx: CoreContext,
  id: string,
  input: UpdateFocusSessionInput,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can edit focus sessions");
  }

  return ctx.conn.transaction(() => {
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
    }
    if (existing.status !== "completed") {
      throw new B4WorkError("CONFLICT", "Only finished focus sessions can be edited.");
    }

    let nextActualMinutes = existing.actualMinutes;
    if (input.actualMinutes !== undefined) {
      if (
        !Number.isInteger(input.actualMinutes) ||
        input.actualMinutes < 1 ||
        input.actualMinutes > MAX_FOCUS_MINUTES
      ) {
        throw new B4WorkError(
          "VALIDATION",
          `Focus minutes must be between 1 and ${MAX_FOCUS_MINUTES}.`,
        );
      }
      nextActualMinutes = input.actualMinutes;
    }

    let nextDateKey = existing.dateKey;
    let nextStartedAt = existing.startedAt;
    let nextEndedAt = existing.endedAt;
    if (input.dateKey !== undefined) {
      const dkCheck = DateKeySchema.safeParse(input.dateKey);
      if (!dkCheck.success) {
        throw new B4WorkError(
          "VALIDATION",
          `Invalid focus dateKey "${input.dateKey}" (expected valid YYYY-MM-DD)`,
        );
      }
      nextDateKey = dkCheck.data;
      if (nextDateKey !== existing.dateKey) {
        nextStartedAt = `${nextDateKey}T12:00:00.000Z`;
        nextEndedAt = new Date(
          Date.parse(nextStartedAt) + nextActualMinutes * 60_000,
        ).toISOString();
      }
    }
    if (
      nextDateKey === existing.dateKey &&
      nextActualMinutes !== existing.actualMinutes &&
      nextEndedAt
    ) {
      const startMs = Date.parse(nextStartedAt);
      if (!Number.isNaN(startMs)) {
        nextEndedAt = new Date(startMs + nextActualMinutes * 60_000).toISOString();
      }
    }

    let nextItemId = existing.itemId;
    let nextSpaceId = existing.spaceId;
    let nextLabel = existing.label;

    if (input.itemId !== undefined) {
      if (input.itemId !== null) {
        const item = ctx.getItem(input.itemId);
        if (!item) {
          throw new B4WorkError("NOT_FOUND", `Item not found: ${input.itemId}`);
        }
        nextItemId = item.id;
        nextSpaceId = item.spaceId;
        if (input.label === undefined) {
          nextLabel = item.title.slice(0, 200);
        }
      } else {
        nextItemId = null;
        if (input.spaceId !== undefined) {
          if (input.spaceId !== null && !ctx.getSpace(input.spaceId)) {
            throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
          }
          nextSpaceId = input.spaceId;
        }
      }
    } else if (input.spaceId !== undefined && existing.itemId === null) {
      if (input.spaceId !== null && !ctx.getSpace(input.spaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
      }
      nextSpaceId = input.spaceId;
    }

    if (input.label !== undefined) {
      nextLabel = (input.label.trim() || "Focus session").slice(0, 200);
    }

    const nextNote = input.note !== undefined ? input.note.trim().slice(0, 500) : existing.note;

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};
    const compare = <K extends keyof FocusSession>(key: K, nextVal: FocusSession[K]) => {
      if (existing[key] !== nextVal) {
        patchBefore[key] = existing[key];
        patchAfter[key] = nextVal;
      }
    };

    compare("actualMinutes", nextActualMinutes);
    compare("dateKey", nextDateKey);
    compare("startedAt", nextStartedAt);
    compare("endedAt", nextEndedAt);
    compare("itemId", nextItemId);
    compare("spaceId", nextSpaceId);
    compare("label", nextLabel);
    compare("note", nextNote);

    if (Object.keys(patchAfter).length === 0) return existing;

    const updated = applyFocusSessionFieldMap(ctx, existing, patchAfter);

    ctx.recordEvent({
      options,
      action: "focus.updated",
      entityType: "focus_session",
      entityId: existing.id,
      summary: `Updated focus session "${updated.label}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function logManualFocusSession(
  ctx: CoreContext,
  input: LogManualFocusSessionInput,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can log manual focus sessions");
  }

  return ctx.conn.transaction(() => {
    let spaceId = input.spaceId ?? null;
    const itemId = input.itemId ?? null;
    let label = input.label?.trim() ?? "";

    if (itemId !== null) {
      const item = ctx.getItem(itemId);
      if (!item) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
      }
      spaceId = item.spaceId;
      if (!label) label = item.title;
    } else if (spaceId !== null) {
      const space = ctx.getSpace(spaceId);
      if (!space) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
      }
      if (!label) label = space.name;
    }

    if (!label) label = "Focus session";

    const id = randomUUID();
    const now = ctx.nowIso();
    const todayKey = ctx.todayDateKey();
    const dateKey = input.dateKey ?? todayKey;
    const dkCheck = DateKeySchema.safeParse(dateKey);
    if (!dkCheck.success) {
      throw new B4WorkError(
        "VALIDATION",
        `Invalid focus dateKey "${dateKey}" (expected valid YYYY-MM-DD)`,
      );
    }
    const actualMinutes = Math.max(1, Math.min(MAX_FOCUS_MINUTES, Math.round(input.actualMinutes)));
    let startedAt: string;
    let endedAt: string;
    if (dateKey === todayKey) {
      endedAt = now;
      startedAt = new Date(Date.parse(now) - actualMinutes * 60_000).toISOString();
    } else {
      startedAt = `${dateKey}T12:00:00.000Z`;
      endedAt = new Date(Date.parse(startedAt) + actualMinutes * 60_000).toISOString();
    }

    const session: FocusSession = {
      id,
      spaceId,
      itemId,
      label: label.slice(0, 200),
      plannedMinutes: actualMinutes,
      actualMinutes,
      status: "completed",
      dateKey,
      startedAt,
      endedAt,
      pausedAt: null,
      pausedMs: 0,
      checkedInAt: null,
      note: input.note?.trim() ?? "",
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO focus_sessions
          (id, space_id, item_id, label, planned_minutes, actual_minutes, status,
           date_key, started_at, ended_at, paused_at, paused_ms, checked_in_at,
           note, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, NULL, 0, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        session.id,
        session.spaceId,
        session.itemId,
        session.label,
        session.plannedMinutes,
        session.actualMinutes,
        session.dateKey,
        session.startedAt,
        session.endedAt,
        session.note,
        session.createdAt,
        session.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "focus.logged_manual",
      entityType: "focus_session",
      entityId: id,
      summary: `Logged ${actualMinutes}m focus: "${session.label}"`,
      patchBefore: null,
      patchAfter: session as unknown as Record<string, unknown>,
    });

    return session;
  });
}

export function insertImportedFocusSession(
  ctx: CoreContext,
  params: {
    id?: string;
    spaceId: string | null;
    itemId: string | null;
    label: string;
    plannedMinutes: number | null;
    actualMinutes: number;
    pausedMs?: number;
    status: "completed" | "canceled";
    dateKey: string;
    startedAt: string;
    endedAt: string | null;
    note: string;
    createdAt?: string;
  },
  options: MutationOptions = {},
): FocusSession {
  return ctx.conn.transaction(() => {
    const id = resolveEntityId(
      params.id,
      (candidate) => Boolean(getFocusSessionRaw(ctx, candidate)),
      "focus session",
    );
    const now = ctx.nowIso();
    const createdAt = params.createdAt ?? now;
    const plannedMinutes =
      params.plannedMinutes === null
        ? null
        : Math.max(1, Math.min(MAX_FOCUS_MINUTES, Math.round(params.plannedMinutes || 25)));
    const actualMinutes = Math.max(
      0,
      Math.min(MAX_FOCUS_MINUTES, Math.round(params.actualMinutes || 0)),
    );
    const pausedMs =
      typeof params.pausedMs === "number" && Number.isFinite(params.pausedMs) && params.pausedMs > 0
        ? Math.round(params.pausedMs)
        : 0;
    const session: FocusSession = {
      id,
      spaceId: params.spaceId,
      itemId: params.itemId,
      label: (params.label.trim() || "Focus session").slice(0, 200),
      plannedMinutes,
      actualMinutes,
      status: params.status,
      dateKey: params.dateKey,
      startedAt: params.startedAt,
      endedAt: params.endedAt,
      pausedAt: null,
      pausedMs,
      checkedInAt: null,
      note: params.note.slice(0, 500),
      deletedAt: null,
      createdAt,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO focus_sessions
          (id, space_id, item_id, label, planned_minutes, actual_minutes, status,
           date_key, started_at, ended_at, paused_at, paused_ms, checked_in_at,
           note, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        session.id,
        session.spaceId,
        session.itemId,
        session.label,
        session.plannedMinutes,
        session.actualMinutes,
        session.status,
        session.dateKey,
        session.startedAt,
        session.endedAt,
        session.pausedMs,
        session.note,
        session.createdAt,
        session.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "focus.imported",
      entityType: "focus_session",
      entityId: id,
      summary: `Imported ${actualMinutes}m focus: "${session.label}"`,
      patchBefore: null,
      patchAfter: session as unknown as Record<string, unknown>,
    });

    return session;
  });
}

export function applyFocusSessionFieldMap(
  ctx: CoreContext,
  existing: FocusSession,
  fields: Record<string, unknown>,
): FocusSession {
  const updated: FocusSession = {
    ...existing,
    ...(fields as Partial<FocusSession>),
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE focus_sessions
       SET space_id = ?, item_id = ?, label = ?, planned_minutes = ?, actual_minutes = ?,
           status = ?, date_key = ?, started_at = ?, ended_at = ?,
           paused_at = ?, paused_ms = ?, checked_in_at = ?,
           note = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.spaceId,
      updated.itemId,
      updated.label,
      updated.plannedMinutes,
      updated.actualMinutes,
      updated.status,
      updated.dateKey,
      updated.startedAt,
      updated.endedAt,
      updated.pausedAt,
      updated.pausedMs,
      updated.checkedInAt,
      updated.note,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}
