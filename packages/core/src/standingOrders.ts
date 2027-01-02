import { randomUUID } from "node:crypto";
import {
  type CreateStandingOrderInput,
  type Proposal,
  STANDING_ORDER_ALLOWED_COMMANDS,
  type StandingOrder,
  type StandingOrderCommandId,
  type StandingOrderStats,
  type UpdateStandingOrderInput,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { getHabit } from "./habits.ts";
import { peekDefaultSpaceId } from "./inbox.ts";
import { mapStandingOrderRow, type StandingOrderRow } from "./mappers.ts";
import { getAgentAccess } from "./modules.ts";
import { findSpaceMoveDrops } from "./proposalAffected.ts";

const ALLOWED_COMMAND_SET = new Set<string>(STANDING_ORDER_ALLOWED_COMMANDS);

function assertHumanActor(options: MutationOptions): void {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError(
      "FORBIDDEN",
      "Only a human user may decide what agents do without asking",
    );
  }
}

function assertAllowedCommand(commandId: string): asserts commandId is StandingOrderCommandId {
  if (!ALLOWED_COMMAND_SET.has(commandId)) {
    throw new B4WorkError(
      "VALIDATION",
      `The command "${commandId}" can't be allowed without asking`,
    );
  }
}

export function listStandingOrders(
  ctx: CoreContext,
  filter: { spaceId?: string | null; includeGlobal?: boolean } = {},
): StandingOrder[] {
  ctx.assertModuleEnabled("agents", filter.spaceId ?? null);

  const clauses: string[] = ["(so.space_id IS NULL OR sp.deleted_at IS NULL)"];
  const params: string[] = [];

  if (filter.spaceId !== undefined) {
    if (filter.spaceId === null) {
      clauses.push("so.space_id IS NULL");
    } else if (filter.includeGlobal) {
      clauses.push("(so.space_id = ? OR so.space_id IS NULL)");
      params.push(filter.spaceId);
    } else {
      clauses.push("so.space_id = ?");
      params.push(filter.spaceId);
    }
  }

  const rows = ctx.conn.db
    .prepare(
      `SELECT so.*
       FROM standing_orders so
       LEFT JOIN spaces sp ON sp.id = so.space_id
       WHERE ${clauses.join(" AND ")}
       ORDER BY so.created_at DESC`,
    )
    .all(...params) as unknown as StandingOrderRow[];

  return rows.map(mapStandingOrderRow);
}

export function getStandingOrder(ctx: CoreContext, id: string): StandingOrder | null {
  const row = ctx.conn.db.prepare("SELECT * FROM standing_orders WHERE id = ?").get(id) as
    | StandingOrderRow
    | undefined;
  return row ? mapStandingOrderRow(row) : null;
}

export function createStandingOrder(
  ctx: CoreContext,
  input: CreateStandingOrderInput,
  options: MutationOptions = {},
): StandingOrder {
  assertHumanActor(options);
  assertAllowedCommand(input.commandId);

  return ctx.conn.transaction(() => {
    const spaceId = input.spaceId ?? null;
    const actorId = input.actorId?.trim() || null;
    ctx.assertModuleEnabled("agents", spaceId);
    if (spaceId !== null && !ctx.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }

    const now = ctx.nowIso();
    const order: StandingOrder = {
      id: randomUUID(),
      name: input.name.trim(),
      enabled: input.enabled ?? true,
      commandId: input.commandId,
      spaceId,
      actorId,
      maxPerHour: input.maxPerHour ?? 20,
      createdAt: now,
      updatedAt: now,
    };

    try {
      ctx.conn.db
        .prepare(
          `INSERT INTO standing_orders
            (id, name, enabled, command_id, space_id, actor_id, max_per_hour, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          order.id,
          order.name,
          order.enabled ? 1 : 0,
          order.commandId,
          order.spaceId,
          order.actorId,
          order.maxPerHour,
          order.createdAt,
          order.updatedAt,
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError("CONFLICT", "This is already allowed for the same agent and Space");
      }
      throw err;
    }

    ctx.recordEvent({
      options,
      action: "standing_order.created",
      entityType: "standing_order",
      entityId: order.id,
      summary: `Allowed without asking: "${order.name}"`,
      patchBefore: null,
      patchAfter: order as unknown as Record<string, unknown>,
    });

    return order;
  });
}

export function updateStandingOrder(
  ctx: CoreContext,
  id: string,
  patch: UpdateStandingOrderInput,
  options: MutationOptions = {},
): StandingOrder {
  assertHumanActor(options);
  if (patch.commandId !== undefined) {
    assertAllowedCommand(patch.commandId);
  }

  return ctx.conn.transaction(() => {
    const existing = getStandingOrder(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Standing order not found: ${id}`);
    }

    const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : existing.spaceId;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    if (nextEnabled) {
      ctx.assertModuleEnabled("agents", nextSpaceId);
    }
    if (nextSpaceId !== null && !ctx.getSpace(nextSpaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${nextSpaceId}`);
    }

    const updated: StandingOrder = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      enabled: nextEnabled,
      commandId: patch.commandId ?? existing.commandId,
      spaceId: nextSpaceId,
      actorId: patch.actorId !== undefined ? patch.actorId?.trim() || null : existing.actorId,
      maxPerHour: patch.maxPerHour ?? existing.maxPerHour,
      updatedAt: ctx.nowIso(),
    };

    try {
      ctx.conn.db
        .prepare(
          `UPDATE standing_orders
           SET name = ?, enabled = ?, command_id = ?, space_id = ?, actor_id = ?, max_per_hour = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          updated.name,
          updated.enabled ? 1 : 0,
          updated.commandId,
          updated.spaceId,
          updated.actorId,
          updated.maxPerHour,
          updated.updatedAt,
          id,
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError("CONFLICT", "This is already allowed for the same agent and Space");
      }
      throw err;
    }

    ctx.recordEvent({
      options,
      action: "standing_order.updated",
      entityType: "standing_order",
      entityId: id,
      summary: `Changed what is allowed without asking: "${updated.name}"`,
      patchBefore: existing as unknown as Record<string, unknown>,
      patchAfter: updated as unknown as Record<string, unknown>,
    });

    return updated;
  });
}

export function deleteStandingOrder(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): void {
  assertHumanActor(options);

  ctx.conn.transaction(() => {
    const existing = getStandingOrder(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Standing order not found: ${id}`);
    }

    ctx.conn.db.prepare("DELETE FROM standing_orders WHERE id = ?").run(id);
    ctx.recordEvent({
      options,
      action: "standing_order.deleted",
      entityType: "standing_order",
      entityId: id,
      summary: `No longer allowed without asking: "${existing.name}"`,
      patchBefore: existing as unknown as Record<string, unknown>,
      patchAfter: null,
    });
  });
}

/**
 * Prevents a Space-scoped Standing Order (e.g. Space A) from auto-approving a proposal
 * that modifies or hijacks an entity belonging to a DIFFERENT Space (e.g. moving an item from Space B into Space A).
 */
function passesSpaceOwnershipCheck(
  ctx: CoreContext,
  order: StandingOrder,
  proposal: Proposal,
): boolean {
  if (order.spaceId === null) return true;
  if (proposal.spaceId !== order.spaceId) return false;

  const payload = proposal.payload;
  const rawId =
    typeof payload.id === "string"
      ? payload.id
      : typeof payload.itemId === "string"
        ? payload.itemId
        : null;

  // Never allow cross-Space parent/link references under a Space-scoped Standing Order!
  if (typeof payload.parentId === "string" && payload.parentId.length > 0) {
    const parent = ctx.getItem(payload.parentId);
    if (!parent || parent.spaceId !== order.spaceId) return false;
  }
  if (typeof payload.linkedItemId === "string" && payload.linkedItemId.length > 0) {
    const linked = ctx.getItem(payload.linkedItemId);
    if (!linked || linked.spaceId !== order.spaceId) return false;
  }
  if (typeof payload.listId === "string" && payload.listId.length > 0) {
    const list = ctx.getList(payload.listId);
    if (!list || list.spaceId !== order.spaceId) return false;
  }

  switch (proposal.commandId) {
    case "items.create": {
      const hasParentId = typeof payload.parentId === "string" && payload.parentId.length > 0;
      const hasListId = typeof payload.listId === "string" && payload.listId.length > 0;
      return (
        payload.spaceId === order.spaceId ||
        (payload.spaceId === undefined && (hasParentId || hasListId))
      );
    }
    case "pages.create": {
      return payload.spaceId === order.spaceId;
    }
    case "pages.upsert_daily_log": {
      if (payload.spaceId !== undefined && payload.spaceId !== null) {
        return payload.spaceId === order.spaceId;
      }
      return peekDefaultSpaceId(ctx, "pages") === order.spaceId;
    }
    case "items.update": {
      if (!rawId) return false;
      if (payload.spaceId !== undefined && payload.spaceId !== order.spaceId) return false;
      const item = ctx.getItem(rawId);
      return Boolean(item && item.spaceId === order.spaceId);
    }
    case "pages.update": {
      if (!rawId) return false;
      if (payload.spaceId !== undefined && payload.spaceId !== order.spaceId) return false;
      const page = ctx.getPage(rawId);
      return Boolean(page && page.spaceId === order.spaceId);
    }
    case "habits.log": {
      const habitId = typeof payload.habitId === "string" ? payload.habitId : null;
      if (!habitId) return false;
      const habit = getHabit(ctx, habitId);
      return Boolean(habit && habit.spaceId === order.spaceId);
    }
    default:
      return false;
  }
}

/**
 * Per-payload safety guard shared by Standing Orders AND `approveSafeProposals`.
 * Evaluates the exact top-level flat payload keys that command execution uses (never unwrapping
 * extraneous `patch` objects on flat commands!). Even when a command is in the non-destructive
 * allowlist, specific destructive or silent-overwrite payload flags MUST always require explicit
 * individual human approval:
 * - `pages.upsert_daily_log` without `mode === "append"`, with `title` set, or with a stale `expectedVersion`
 * - `items.update` setting `archivedAt`, `completedAt`, a `done`/`canceled` status, with a stale `expectedVersion`, moving across Spaces with dropped labels/cycles, or replacing existing non-empty `description` notes
 * - `pages.update` overwriting `contentMd` or `title` on a daily log or non-empty page, or with a stale `expectedVersion`
 * - `habits.log` targeting a missing or archived habit
 */
export function isProposalPayloadSafeForAutoApprove(ctx: CoreContext, proposal: Proposal): boolean {
  if (proposal.tainted) return false;
  if (!ALLOWED_COMMAND_SET.has(proposal.commandId)) return false;
  const payload = proposal.payload;

  if (proposal.commandId === "pages.upsert_daily_log") {
    if (payload.mode !== "append" || payload.title !== undefined || payload.find !== undefined) {
      return false;
    }
    if (typeof payload.expectedVersion === "number") {
      const dateKey = typeof payload.dateKey === "string" ? payload.dateKey : null;
      const rawSpaceId =
        typeof payload.spaceId === "string" && payload.spaceId.trim().length > 0
          ? payload.spaceId
          : null;
      const effectiveSpaceId = rawSpaceId ?? peekDefaultSpaceId(ctx, "pages");
      const existingLog =
        dateKey && effectiveSpaceId !== null
          ? (ctx.conn.db
              .prepare(
                `SELECT version FROM pages
                 WHERE kind = 'daily_log' AND space_id = ? AND date_key = ? AND deleted_at IS NULL
                 LIMIT 1`,
              )
              .get(effectiveSpaceId, dateKey) as { version: number } | undefined)
          : undefined;
      if ((existingLog?.version ?? 0) !== payload.expectedVersion) {
        return false;
      }
    }
  }
  if (proposal.commandId === "items.update") {
    if (
      (payload.archivedAt !== undefined && payload.archivedAt !== null) ||
      (payload.completedAt !== undefined && payload.completedAt !== null)
    ) {
      return false;
    }
    if (typeof payload.expectedVersion === "number") {
      const targetId = typeof payload.id === "string" ? payload.id : null;
      const existing = targetId ? ctx.getItem(targetId) : null;
      if (!existing || existing.version !== payload.expectedVersion) {
        return false;
      }
    }
    if (typeof payload.statusId === "string" && payload.statusId.length > 0) {
      const st = ctx.conn.db
        .prepare('SELECT "group" FROM statuses WHERE id = ?')
        .get(payload.statusId) as { group: string } | undefined;
      if (st && (st.group === "done" || st.group === "canceled")) {
        return false;
      }
    }
    if (payload.find !== undefined) {
      return false;
    }
    if (payload.description !== undefined) {
      const targetId = typeof payload.id === "string" ? payload.id : null;
      const existing = targetId ? ctx.getItem(targetId) : null;
      if (!existing || existing.description.trim().length > 0) {
        return false;
      }
    }
    if (
      payload.spaceId !== undefined &&
      (typeof payload.spaceId === "string" || payload.spaceId === null)
    ) {
      const targetId = typeof payload.id === "string" ? payload.id : null;
      const existing = targetId ? ctx.getItem(targetId) : null;
      if (!existing) {
        return false;
      }
      if (payload.spaceId !== existing.spaceId) {
        const access = getAgentAccess(ctx);
        if (
          access.requiresApprovalFor(existing.spaceId) ||
          access.accessLevelFor(existing.spaceId) !== access.accessLevelFor(payload.spaceId)
        ) {
          return false;
        }
        const drops = findSpaceMoveDrops(ctx, [existing], payload.spaceId, {
          explicitCycleId: typeof payload.cycleId === "string",
        });
        if (drops.hasDrops) {
          return false;
        }
      }
    }
  }
  if (proposal.commandId === "pages.update") {
    if (payload.refactorWikiLinks || payload.find !== undefined) {
      return false;
    }
    const targetId = typeof payload.id === "string" ? payload.id : null;
    const targetPage = targetId ? ctx.getPage(targetId) : null;
    if (!targetPage || targetPage.kind === "daily_log") {
      return false;
    }
    if (
      typeof payload.expectedVersion === "number" &&
      targetPage.version !== payload.expectedVersion
    ) {
      return false;
    }
    if (payload.spaceId !== undefined && payload.spaceId !== targetPage.spaceId) {
      return false;
    }
    const isNonEmpty = targetPage.contentMd.trim().length > 0;
    if (
      payload.linkedItemId !== undefined &&
      payload.linkedItemId !== targetPage.linkedItemId &&
      isNonEmpty
    ) {
      return false;
    }
    const hasContentOrTitle = payload.contentMd !== undefined || payload.title !== undefined;
    if (hasContentOrTitle && isNonEmpty) {
      return false;
    }
  }
  if (proposal.commandId === "habits.log") {
    const habitId = typeof payload.habitId === "string" ? payload.habitId : null;
    const habit = habitId ? getHabit(ctx, habitId) : null;
    if (!habit || habit.archivedAt !== null) {
      return false;
    }
  }
  return true;
}

export function findMatchingStandingOrder(
  ctx: CoreContext,
  proposal: Proposal,
): StandingOrder | null {
  // Hard security invariant: tainted, destructive-flag, or replace-mode proposals NEVER auto-approve!
  if (!isProposalPayloadSafeForAutoApprove(ctx, proposal)) return null;

  const rows = (proposal.spaceId === null
    ? ctx.conn.db
        .prepare(
          `SELECT so.*
             FROM standing_orders so
             WHERE so.enabled = 1
               AND so.command_id = ?
               AND so.space_id IS NULL
               AND (so.actor_id IS NULL OR so.actor_id = ?)
             ORDER BY (so.actor_id IS NOT NULL) DESC, so.created_at ASC, so.id ASC`,
        )
        .all(proposal.commandId, proposal.requestedBy)
    : ctx.conn.db
        .prepare(
          `SELECT so.*
             FROM standing_orders so
             LEFT JOIN spaces sp ON sp.id = so.space_id
             WHERE so.enabled = 1
               AND so.command_id = ?
               AND (so.space_id IS NULL OR (so.space_id = ? AND sp.deleted_at IS NULL))
               AND (so.actor_id IS NULL OR so.actor_id = ?)
             ORDER BY
               ((so.space_id IS NOT NULL) + (so.actor_id IS NOT NULL)) DESC,
               (so.actor_id IS NOT NULL) DESC,
               (so.space_id IS NOT NULL) DESC,
               so.created_at ASC,
               so.id ASC`,
        )
        .all(
          proposal.commandId,
          proposal.spaceId,
          proposal.requestedBy,
        )) as unknown as StandingOrderRow[];

  const firstRow = rows[0];
  if (!firstRow) return null;
  const order = mapStandingOrderRow(firstRow);
  // Deterministic single-rule precedence: if the most-specific matching rule fails
  // Space ownership checks, return null rather than falling through to a looser wildcard rule!
  return passesSpaceOwnershipCheck(ctx, order, proposal) ? order : null;
}

export function isStandingOrderWithinHourlyLimit(
  ctx: CoreContext,
  order: StandingOrder,
  nowIso: string,
): boolean {
  const windowStartIso = new Date(Date.parse(nowIso) - 3_600_000).toISOString();
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM proposals
       WHERE resolved_by = ?
         AND status IN ('executed', 'failed')
         AND resolved_at >= ?`,
    )
    .get(`standing_order:${order.id}`, windowStartIso) as { cnt: number };
  return row.cnt < order.maxPerHour;
}

/**
 * Computes rolling 1-hour usage (matching `isStandingOrderWithinHourlyLimit` 1:1),
 * rolling 24-hour usage, lifetime successful auto-approvals, and last triggered timestamp
 * for a batch of Standing Orders in a single partial-indexed query on `idx_proposals_resolved_by_at`.
 */
export function getStandingOrderStats(
  ctx: CoreContext,
  orderIds: readonly string[],
  nowIso: string = ctx.nowIso(),
): Record<string, StandingOrderStats> {
  const uniqueIds = Array.from(new Set(orderIds.filter((id) => id.length > 0)));
  if (uniqueIds.length === 0) return {};

  const out: Record<string, StandingOrderStats> = {};
  for (const id of uniqueIds) {
    out[id] = {
      lastHourCount: 0,
      last24hCount: 0,
      totalApproved: 0,
      lastTriggeredAt: null,
    };
  }

  const parsedNow = Date.parse(nowIso);
  const safeNowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const hourStartIso = new Date(safeNowMs - 3_600_000).toISOString();
  const dayStartIso = new Date(safeNowMs - 86_400_000).toISOString();

  for (let start = 0; start < uniqueIds.length; start += 400) {
    const chunk = uniqueIds.slice(start, start + 400);
    const resolvedKeys = chunk.map((id) => `standing_order:${id}`);
    const placeholders = resolvedKeys.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `SELECT
           resolved_by,
           SUM(CASE WHEN resolved_at >= ? THEN 1 ELSE 0 END) AS last_hour_count,
           SUM(CASE WHEN resolved_at >= ? THEN 1 ELSE 0 END) AS last_24h_count,
           SUM(CASE WHEN status = 'executed' THEN 1 ELSE 0 END) AS total_approved,
           MAX(resolved_at) AS last_triggered_at
         FROM proposals
         WHERE resolved_by IS NOT NULL
           AND resolved_by IN (${placeholders})
           AND status IN ('executed', 'failed')
         GROUP BY resolved_by`,
      )
      .all(hourStartIso, dayStartIso, ...resolvedKeys) as Array<{
      resolved_by: string;
      last_hour_count: number;
      last_24h_count: number;
      total_approved: number;
      last_triggered_at: string | null;
    }>;

    for (const row of rows) {
      const orderId = row.resolved_by.slice("standing_order:".length);
      if (orderId in out) {
        out[orderId] = {
          lastHourCount: Number(row.last_hour_count ?? 0),
          last24hCount: Number(row.last_24h_count ?? 0),
          totalApproved: Number(row.total_approved ?? 0),
          lastTriggeredAt: row.last_triggered_at ?? null,
        };
      }
    }
  }

  return out;
}
