import { randomUUID } from "node:crypto";
import {
  type CreateStatusInput,
  readSavedViews,
  type Status,
  type UpdateStatusInput,
} from "@b4work/contracts";
import { isOpenGroup, STATUS_KINDS, statusKind } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { closeGaps, moveInList, placeInList } from "./listOrder.ts";
import { mapStatusRow, type StatusRow } from "./mappers.ts";
import { getSpace } from "./spaces.ts";
import { assertNoPatchConflict } from "./undoState.ts";

// The statuses of a Space. New items start with one of the open ones.

/** What can change about a status, as the history has it. */
interface StatusChange {
  name?: string;
  color?: string;
  group?: Status["group"];
  /** Its place in the list. */
  position?: number;
  /** The status that new items of its Space start with. */
  defaultStatusId?: string;
}

/** Snapshot of a trashed item whose status or completion changed alongside a status mutation. */
interface TrashedStatusItem {
  id: string;
  statusId: string;
  completedAt: string | null;
}

export interface StatusReverseResult {
  removed?: Record<string, unknown>;
  effectiveBefore?: Record<string, unknown>;
  effectiveAfter?: Record<string, unknown>;
}

export function listStatuses(ctx: CoreContext, spaceId: string): Status[] {
  const rows = ctx.conn.db
    .prepare("SELECT * FROM statuses WHERE space_id = ? ORDER BY position ASC, rowid ASC")
    .all(spaceId) as unknown as StatusRow[];
  return rows.map(mapStatusRow);
}

export function getStatus(ctx: Pick<CoreContext, "conn">, id: string): Status | null {
  const row = ctx.conn.db.prepare("SELECT * FROM statuses WHERE id = ?").get(id) as unknown as
    | StatusRow
    | undefined;
  return row ? mapStatusRow(row) : null;
}

/** Adds a status behind the others of its kind. */
export function createStatus(
  ctx: CoreContext,
  input: CreateStatusInput,
  options: MutationOptions = {},
): Status {
  assertPerson(options);
  return ctx.conn.transaction(() => {
    if (!getSpace(ctx, input.spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    }
    const rankOf = (group: Status["group"]) => STATUS_KINDS.indexOf(statusKind(group));
    const before = listStatuses(ctx, input.spaceId).findLastIndex(
      (other) => rankOf(other.group) <= rankOf(input.group),
    );
    const status: Status = {
      id: randomUUID(),
      spaceId: input.spaceId,
      group: input.group,
      name: input.name,
      color: input.color ?? statusKind(input.group).color,
      position: before + 1,
      isDefault: false,
    };
    insertStatus(ctx, status);

    const batch = input.isDefault ? inOneBatch(options) : options;
    ctx.recordEvent({
      options: batch,
      action: "status.created",
      entityType: "status",
      entityId: status.id,
      summary: `Added the status "${status.name}"`,
      patchBefore: null,
      patchAfter: { ...status },
    });
    return input.isDefault ? updateStatus(ctx, status.id, { isDefault: true }, batch) : status;
  });
}

export function updateStatus(
  ctx: CoreContext,
  id: string,
  patch: UpdateStatusInput,
  options: MutationOptions = {},
): Status {
  assertPerson(options);
  return ctx.conn.transaction(() => {
    const existing = requireStatus(ctx, id);
    if (existing.isDefault && patch.isDefault === false) {
      throw new B4WorkError("VALIDATION", startsHere(existing));
    }
    const last = listStatuses(ctx, existing.spaceId).length - 1;
    const wanted: Record<string, unknown> = {
      name: patch.name,
      color: patch.color,
      group: patch.group,
      position: patch.position === undefined ? undefined : Math.min(patch.position, last),
      defaultStatusId: patch.isDefault ? id : undefined,
    };
    const was: Record<string, unknown> = { ...describeStatus(ctx, existing) };
    const changed = Object.keys(wanted).filter(
      (key) => wanted[key] !== undefined && wanted[key] !== was[key],
    );
    if (changed.length === 0) return existing;

    const pick = (from: Record<string, unknown>) =>
      Object.fromEntries(changed.map((key) => [key, from[key]]));
    const trashedChange = changeStatus(ctx, existing, pick(wanted));
    const updated = requireStatus(ctx, id);
    const onlyMoved = changed.every((key) => key === "position");
    const patchBefore: Record<string, unknown> = pick(was);
    const patchAfter: Record<string, unknown> = pick(wanted);
    if (trashedChange.trashedBefore.length > 0) {
      patchBefore.trashedItems = trashedChange.trashedBefore;
      patchAfter.trashedItems = trashedChange.trashedAfter;
    }
    ctx.recordEvent({
      options,
      action: "status.updated",
      entityType: "status",
      entityId: id,
      summary: `${onlyMoved ? "Moved" : "Updated"} the status "${updated.name}"`,
      patchBefore,
      patchAfter,
    });
    return updated;
  });
}

/**
 * Removes a status and gives its items another one. All of it is one batch. An undo goes backwards, so
 * the status is the last to go: it has to be there again before its items can come back to it.
 */
export function deleteStatus(
  ctx: CoreContext,
  id: string,
  fallbackStatusId?: string | null,
  options: MutationOptions = {},
): {
  deleted: true;
  batchId: string;
  affectedSavedViewCount: number;
  affectedSavedViewNames: string[];
} {
  assertPerson(options);
  return ctx.conn.transaction(() => {
    const existing = requireStatus(ctx, id);
    const space = getSpace(ctx, existing.spaceId);
    const affectedSavedViewNames = space
      ? readSavedViews(space.settings)
          .filter((view) => view.statusIds.includes(id))
          .map((view) => view.name)
      : [];
    const others = listStatuses(ctx, existing.spaceId).filter((other) => other.id !== id);
    const firstOpen = others.find((other) => isOpenGroup(other.group));
    if (!firstOpen) {
      throw new B4WorkError(
        "VALIDATION",
        `"${existing.name}" is the only open status. Add another one first.`,
      );
    }
    const fallback = fallbackStatusId
      ? others.find((other) => other.id === fallbackStatusId)
      : (others.find((other) => other.group === existing.group) ??
        others.find((other) => other.isDefault) ??
        firstOpen);
    if (!fallback) {
      throw new B4WorkError(
        "VALIDATION",
        `The status "${fallbackStatusId}" isn't one of this Space's other statuses.`,
      );
    }

    const items = itemsWith(ctx, id);
    const isSameKind =
      statusLifecycleBucket(existing.group) === statusLifecycleBucket(fallback.group);
    if (items.length > 0 && !fallbackStatusId && !isSameKind) {
      throw new B4WorkError(
        "VALIDATION",
        `Choose another status for the ${countOf(items.length, "item")} with the status "${existing.name}".`,
        { affectedCount: items.length },
      );
    }

    const batch = inOneBatch(options);
    if (existing.isDefault) {
      const start = isOpenGroup(fallback.group) ? fallback : firstOpen;
      updateStatus(ctx, start.id, { isDefault: true }, batch);
    }
    for (const itemId of items) ctx.updateItem(itemId, { statusId: fallback.id }, batch);
    // Finishing a repeating item can put its next one here
    for (const itemId of itemsWith(ctx, id)) {
      ctx.updateItem(itemId, { statusId: firstOpen.id }, batch);
    }

    const removed = removeStatus(ctx, requireStatus(ctx, id), fallback);
    ctx.recordEvent({
      options: batch,
      action: "status.deleted",
      entityType: "status",
      entityId: id,
      summary: `Deleted the status "${existing.name}"`,
      patchBefore: removed,
      patchAfter: null,
    });
    return {
      deleted: true,
      batchId: batch.batchId,
      affectedSavedViewCount: affectedSavedViewNames.length,
      affectedSavedViewNames,
    };
  });
}

/** Takes back a change of a status, or makes it again. */
export function applyStatusPatchReverse(
  ctx: CoreContext,
  id: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): StatusReverseResult {
  const current = getStatus(ctx, id);

  if (!patchAfter) {
    if (current) throw new B4WorkError("CONFLICT", "Can't undo this: the status is back already.");
    const status = patchBefore as unknown as Status;
    if (!getSpace(ctx, status.spaceId)) {
      throw new B4WorkError("CONFLICT", "Can't undo this: the Space of the status is gone.");
    }
    insertStatus(ctx, status);
    const savedTrashed = parseTrashedStatusItems(patchBefore?.trashedItems);
    const expectedAfter = parseTrashedStatusItems(patchBefore?.trashedAfter);
    if (savedTrashed.length > 0) {
      restoreTrashedItems(ctx, savedTrashed, expectedAfter);
    }
    return {};
  }

  if (!current) throw new B4WorkError("CONFLICT", "Can't undo this: the status is gone.");
  if (!patchBefore) {
    const items = itemsWith(ctx, id);
    if (items.length > 0) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this: ${countOf(items.length, "item")} ${items.length === 1 ? "has" : "have"} the status "${current.name}" now.`,
      );
    }
    const savedFallbackId =
      typeof patchAfter.fallbackStatusId === "string" ? patchAfter.fallbackStatusId : null;
    const savedFallback =
      savedFallbackId && savedFallbackId !== current.id ? getStatus(ctx, savedFallbackId) : null;
    const fallback =
      savedFallback && savedFallback.spaceId === current.spaceId ? savedFallback : undefined;
    const savedTrashedAfter = parseTrashedStatusItems(patchAfter.trashedAfter);
    return { removed: removeStatus(ctx, current, fallback, savedTrashedAfter) };
  }

  const { trashedItems: beforeTrashedRaw, ...statusBefore } = patchBefore;
  const { trashedItems: _afterTrashedRaw, ...statusAfter } = patchAfter;
  assertNoPatchConflict({ ...describeStatus(ctx, current) }, statusAfter, current.name);
  const targetTrashed = parseTrashedStatusItems(beforeTrashedRaw);
  const trashedChange = changeStatus(ctx, current, statusBefore as StatusChange, targetTrashed);
  if (trashedChange.trashedBefore.length > 0) {
    return {
      effectiveBefore: { ...statusAfter, trashedItems: trashedChange.trashedBefore },
      effectiveAfter: { ...statusBefore, trashedItems: trashedChange.trashedAfter },
    };
  }
  return {};
}

function assertPerson({ actor, humanApproved }: MutationOptions): void {
  if (actor?.type === "agent" && !humanApproved) {
    throw new B4WorkError("FORBIDDEN", "Agents can't change the statuses of a Space");
  }
}

function requireStatus(ctx: CoreContext, id: string): Status {
  const status = getStatus(ctx, id);
  if (!status) throw new B4WorkError("NOT_FOUND", `Status not found: ${id}`);
  return status;
}

function inOneBatch(options: MutationOptions): MutationOptions & { batchId: string } {
  return { ...options, batchId: options.batchId ?? randomUUID() };
}

function startsHere(status: Status): string {
  return `New items start with "${status.name}". Choose another open status for that first.`;
}

/** The items with a status, in their order. Those in the trash don't count. */
function itemsWith(ctx: CoreContext, statusId: string): string[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT id FROM items WHERE status_id = ? AND deleted_at IS NULL
       ORDER BY position ASC, created_at ASC, rowid ASC`,
    )
    .all(statusId) as Array<{ id: string }>;
  return rows.map(({ id }) => id);
}

export function describeStatus(ctx: CoreContext, status: Status): Required<StatusChange> {
  const all = listStatuses(ctx, status.spaceId);
  return {
    name: status.name,
    color: status.color,
    group: status.group,
    position: all.findIndex((other) => other.id === status.id),
    defaultStatusId: all.find((other) => other.isDefault)?.id ?? "",
  };
}

function insertStatus(ctx: CoreContext, status: Status): void {
  ctx.conn.db
    .prepare(
      `INSERT INTO statuses (id, space_id, "group", name, color, position, is_default)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(status.id, status.spaceId, status.group, status.name, status.color, status.position);
  moveInList(ctx, "statuses", status.spaceId, status.id, status.position);
}

type StatusLifecycleBucket = "open" | "done" | "canceled";

function statusLifecycleBucket(group: Status["group"]): StatusLifecycleBucket {
  if (group === "done") return "done";
  if (group === "canceled") return "canceled";
  return "open";
}

function describeBucketPair(from: StatusLifecycleBucket, to: StatusLifecycleBucket): string {
  if (from !== "canceled" && to !== "canceled") return "open and done";
  if (from !== "done" && to !== "done") return "open and canceled";
  return "done and canceled";
}

function changeStatus(
  ctx: CoreContext,
  status: Status,
  change: StatusChange,
  targetTrashed: readonly TrashedStatusItem[] = [],
): { trashedBefore: TrashedStatusItem[]; trashedAfter: TrashedStatusItem[] } {
  const { position, defaultStatusId, ...own } = change;
  const next: Status = { ...status, ...own };
  let trashedChange: { trashedBefore: TrashedStatusItem[]; trashedAfter: TrashedStatusItem[] } = {
    trashedBefore: [],
    trashedAfter: [],
  };

  const fromBucket = statusLifecycleBucket(status.group);
  const toBucket = statusLifecycleBucket(next.group);
  if (fromBucket !== toBucket) {
    const count = itemsWith(ctx, status.id).length;
    if (count > 0) {
      throw new B4WorkError(
        "CONFLICT",
        `"${status.name}" has ${countOf(count, "item")}, so it can't change between ${describeBucketPair(fromBucket, toBucket)}. Delete it instead, and choose where its items go.`,
      );
    }
    trashedChange = moveTrashed(ctx, status, next, targetTrashed);
  }
  ctx.conn.db
    .prepare(`UPDATE statuses SET name = ?, "group" = ?, color = ? WHERE id = ?`)
    .run(next.name, next.group, next.color, status.id);

  if (position !== undefined) moveInList(ctx, "statuses", status.spaceId, status.id, position);
  if (defaultStatusId !== undefined) {
    if (!getStatus(ctx, defaultStatusId)) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this: the status that new items had before is gone.",
      );
    }
    ctx.conn.db
      .prepare("UPDATE statuses SET is_default = 0 WHERE space_id = ?")
      .run(status.spaceId);
    ctx.conn.db.prepare("UPDATE statuses SET is_default = 1 WHERE id = ?").run(defaultStatusId);
  }
  assertOpenStart(ctx, status.spaceId);
  return trashedChange;
}

/** Takes a status away, and returns it as it was (including any trashed items moved off it). */
function removeStatus(
  ctx: CoreContext,
  status: Status,
  fallback = listStatuses(ctx, status.spaceId).find((other) => other.isDefault) ?? status,
  savedTrashedAfter: readonly TrashedStatusItem[] = [],
): Record<string, unknown> {
  if (status.isDefault) throw new B4WorkError("CONFLICT", startsHere(status));
  const position = placeInList(ctx, "statuses", status.spaceId, status.id);
  const { trashedBefore, trashedAfter } = moveTrashed(ctx, status, fallback, savedTrashedAfter);
  ctx.conn.db.prepare("DELETE FROM statuses WHERE id = ?").run(status.id);
  closeGaps(ctx, "statuses", status.spaceId);
  return {
    ...status,
    position,
    fallbackStatusId: fallback.id,
    ...(trashedBefore.length > 0 ? { trashedItems: trashedBefore, trashedAfter } : {}),
  };
}

function parseTrashedStatusItems(raw: unknown): TrashedStatusItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TrashedStatusItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.statusId !== "string") continue;
    const completedAt =
      typeof rec.completedAt === "string" || rec.completedAt === null ? rec.completedAt : null;
    out.push({ id: rec.id, statusId: rec.statusId, completedAt });
  }
  return out;
}

/**
 * Moves trashed items off a removed or regrouped status so SQLite's status FK stays valid and
 * Trash items can still be restored, while returning exact before/after snapshots so Undo & Redo
 * restore every trashed item's original status and completion state.
 */
function moveTrashed(
  ctx: CoreContext,
  from: Status,
  to: Status,
  savedTargets: readonly TrashedStatusItem[] = [],
): { trashedBefore: TrashedStatusItem[]; trashedAfter: TrashedStatusItem[] } {
  const rows = ctx.conn.db
    .prepare(
      `SELECT id, status_id, completed_at
       FROM items
       WHERE status_id = ? AND deleted_at IS NOT NULL
       ORDER BY rowid ASC`,
    )
    .all(from.id) as Array<{ id: string; status_id: string; completed_at: string | null }>;
  if (rows.length === 0) return { trashedBefore: [], trashedAfter: [] };

  const targetById = new Map(savedTargets.map((entry) => [entry.id, entry]));
  const now = ctx.nowIso();
  const updateStmt = ctx.conn.db.prepare(
    `UPDATE items
     SET status_id = ?, completed_at = ?, version = version + 1
     WHERE id = ? AND deleted_at IS NOT NULL`,
  );
  const trashedBefore: TrashedStatusItem[] = [];
  const trashedAfter: TrashedStatusItem[] = [];
  for (const row of rows) {
    trashedBefore.push({
      id: row.id,
      statusId: row.status_id,
      completedAt: row.completed_at,
    });
    const saved = targetById.get(row.id);
    const nextCompletedAt =
      saved && saved.statusId === to.id
        ? saved.completedAt
        : to.group === "done"
          ? (row.completed_at ?? now)
          : null;
    updateStmt.run(to.id, nextCompletedAt, row.id);
    trashedAfter.push({
      id: row.id,
      statusId: to.id,
      completedAt: nextCompletedAt,
    });
  }
  return { trashedBefore, trashedAfter };
}

/** Puts still-trashed items back onto a restored status with their exact saved completion state. */
function restoreTrashedItems(
  ctx: CoreContext,
  savedBefore: readonly TrashedStatusItem[],
  expectedAfter: readonly TrashedStatusItem[],
): void {
  const expectedById = new Map(expectedAfter.map((entry) => [entry.id, entry]));
  const selectStmt = ctx.conn.db.prepare(
    "SELECT status_id, completed_at, deleted_at FROM items WHERE id = ?",
  );
  const updateStmt = ctx.conn.db.prepare(
    `UPDATE items
     SET status_id = ?, completed_at = ?, version = version + 1
     WHERE id = ? AND deleted_at IS NOT NULL`,
  );
  for (const saved of savedBefore) {
    const current = selectStmt.get(saved.id) as
      | { status_id: string | null; completed_at: string | null; deleted_at: string | null }
      | undefined;
    if (!current || current.deleted_at === null) continue;
    const expected = expectedById.get(saved.id);
    if (
      expected &&
      (current.status_id !== expected.statusId || current.completed_at !== expected.completedAt)
    ) {
      continue;
    }
    updateStmt.run(saved.statusId, saved.completedAt, saved.id);
  }
}

function assertOpenStart(ctx: CoreContext, spaceId: string): void {
  const start = listStatuses(ctx, spaceId).find((status) => status.isDefault);
  if (start && !isOpenGroup(start.group)) throw new B4WorkError("CONFLICT", startsHere(start));
}
