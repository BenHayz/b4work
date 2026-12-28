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
import { MAX_FOCUS_MINUTES, planFocusExtension } from "@b4work/contracts/focus";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";

interface FocusSessionRow {
  id: string;
  space_id: string | null;
  item_id: string | null;
  label: string;
  planned_minutes: number;
  actual_minutes: number;
  status: string;
  date_key: string;
  started_at: string;
  ended_at: string | null;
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
    .prepare("SELECT * FROM focus_sessions WHERE status = 'running' AND deleted_at IS NULL LIMIT 1")
    .get() as unknown as FocusSessionRow | undefined;
  return row ? mapFocusSessionRow(row) : null;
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
  const clauses: string[] = ["f.deleted_at IS NULL"];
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
       LEFT JOIN spaces s ON s.id = COALESCE(i.space_id, f.space_id) AND s.deleted_at IS NULL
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
      `SELECT id, label, actual_minutes
       FROM focus_sessions
       WHERE deleted_at IS NULL AND status = 'completed' AND date_key = ?
       ORDER BY started_at ASC`,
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
    const session: FocusSession = {
      id,
      spaceId,
      itemId,
      label: label.slice(0, 200),
      plannedMinutes: input.plannedMinutes ?? 25,
      actualMinutes: 0,
      status: "running",
      dateKey,
      startedAt: now,
      endedAt: null,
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
             date_key, started_at, ended_at, note, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 'running', ?, ?, NULL, '', NULL, ?, ?)`,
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
      summary: `Started ${session.plannedMinutes}m focus: "${session.label}"`,
      patchBefore: null,
      patchAfter: session as unknown as Record<string, unknown>,
    });

    return session;
  });
}

export function completeFocusSession(
  ctx: CoreContext,
  input: CompleteFocusSessionInput,
  options: MutationOptions = {},
): FocusSession {
  ctx.assertModuleEnabled("today");

  return ctx.conn.transaction(() => {
    const existing = getFocusSession(ctx, input.id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${input.id}`);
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
    let actualMinutes: number;
    if (input.actualMinutes !== undefined) {
      actualMinutes = Math.max(1, Math.min(240, Math.round(input.actualMinutes)));
    } else {
      const elapsedMs = Math.max(0, Date.parse(now) - Date.parse(existing.startedAt));
      const elapsedMin = Math.round(elapsedMs / 60_000);
      // Clamp elapsed minutes to [1, plannedMinutes] so an overnight forgotten timer never logs bogus hours!
      actualMinutes = Math.min(Math.max(1, elapsedMin), existing.plannedMinutes);
    }

    const nextNote = input.note !== undefined ? input.note.trim() : existing.note;
    const patchBefore: Record<string, unknown> = {
      status: existing.status,
      actualMinutes: existing.actualMinutes,
      endedAt: existing.endedAt,
      note: existing.note,
    };
    const patchAfter: Record<string, unknown> = {
      status: "completed",
      actualMinutes,
      endedAt: now,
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

  return ctx.conn.transaction(() => {
    const existing = getFocusSession(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${id}`);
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
      actualMinutes: existing.actualMinutes,
      endedAt: existing.endedAt,
    };
    const patchAfter: Record<string, unknown> = {
      status: "canceled",
      actualMinutes: 0,
      endedAt: now,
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

  return ctx.conn.transaction(() => {
    const existing = getFocusSession(ctx, input.id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Focus session not found: ${input.id}`);
    }
    if (existing.status !== "running") {
      throw new B4WorkError(
        "CONFLICT",
        existing.status === "completed"
          ? "That focus timer is already finished."
          : "That focus timer was already stopped.",
      );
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
    const actualMinutes = Math.max(1, Math.min(240, Math.round(input.actualMinutes)));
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
      note: input.note?.trim() ?? "",
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO focus_sessions
          (id, space_id, item_id, label, planned_minutes, actual_minutes, status,
           date_key, started_at, ended_at, note, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, NULL, ?, ?)`,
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
    plannedMinutes: number;
    actualMinutes: number;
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
    const plannedMinutes = Math.max(1, Math.min(240, Math.round(params.plannedMinutes || 25)));
    const actualMinutes = Math.max(0, Math.min(240, Math.round(params.actualMinutes || 0)));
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
      note: params.note.slice(0, 500),
      deletedAt: null,
      createdAt,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO focus_sessions
          (id, space_id, item_id, label, planned_minutes, actual_minutes, status,
           date_key, started_at, ended_at, note, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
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
           status = ?, date_key = ?, started_at = ?, ended_at = ?, note = ?, deleted_at = ?,
           updated_at = ?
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
      updated.note,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}
