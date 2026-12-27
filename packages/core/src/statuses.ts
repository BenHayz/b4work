import { randomUUID } from "node:crypto";
import type { CreateStatusInput, Status, UpdateStatusInput } from "@b4work/contracts";
import { STATUS_KINDS, isOpenGroup, statusKind } from "@b4work/contracts/statuses";
import { countOf } from "@b4work/contracts/words";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { closeGaps, moveInList, placeInList } from "./listOrder.ts";
import { type StatusRow, mapStatusRow } from "./mappers.ts";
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
    changeStatus(ctx, existing, pick(wanted));
    const updated = requireStatus(ctx, id);
    const onlyMoved = changed.every((key) => key === "position");
    ctx.recordEvent({
      options,
      action: "status.updated",
      entityType: "status",
      entityId: id,
      summary: `${onlyMoved ? "Moved" : "Updated"} the status "${updated.name}"`,
      patchBefore: pick(was),
      patchAfter: pick(wanted),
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
): { deleted: true; batchId: string } {
  assertPerson(options);
  return ctx.conn.transaction(() => {
    const existing = requireStatus(ctx, id);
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
      isOpenGroup(existing.group) === isOpenGroup(fallback.group) &&
      (existing.group === "done") === (fallback.group === "done");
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
    return { deleted: true, batchId: batch.batchId };
  });
}

/** Takes back a change of a status, or makes it again. Returns the status if it is gone now. */
export function applyStatusPatchReverse(
  ctx: CoreContext,
  id: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const current = getStatus(ctx, id);

  if (!patchAfter) {
    if (current) throw new B4WorkError("CONFLICT", "Can't undo this: the status is back already.");
    const status = patchBefore as unknown as Status;
    if (!getSpace(ctx, status.spaceId)) {
      throw new B4WorkError("CONFLICT", "Can't undo this: the Space of the status is gone.");
    }
    insertStatus(ctx, status);
    return null;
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
    return removeStatus(ctx, current);
  }

  assertNoPatchConflict({ ...describeStatus(ctx, current) }, patchAfter, current.name);
  changeStatus(ctx, current, patchBefore);
  return null;
}

function assertPerson({ actor }: MutationOptions): void {
  if (actor?.type === "agent") {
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

function describeStatus(ctx: CoreContext, status: Status): Required<StatusChange> {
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

function changeStatus(ctx: CoreContext, status: Status, change: StatusChange): void {
  const { position, defaultStatusId, ...own } = change;
  const next: Status = { ...status, ...own };

  if ((next.group === "done") !== (status.group === "done")) {
    const count = itemsWith(ctx, status.id).length;
    if (count > 0) {
      throw new B4WorkError(
        "CONFLICT",
        `"${status.name}" has ${countOf(count, "item")}, so it can't change between open and done. Delete it instead, and choose where its items go.`,
      );
    }
    moveTrashed(ctx, status, next);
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
}

/** Takes a status away, and returns it as it was. Items in the trash get another one. */
function removeStatus(
  ctx: CoreContext,
  status: Status,
  fallback = listStatuses(ctx, status.spaceId).find((other) => other.isDefault) ?? status,
): Record<string, unknown> {
  if (status.isDefault) throw new B4WorkError("CONFLICT", startsHere(status));
  const removed = { ...status, position: placeInList(ctx, "statuses", status.spaceId, status.id) };
  moveTrashed(ctx, status, fallback);
  ctx.conn.db.prepare("DELETE FROM statuses WHERE id = ?").run(status.id);
  closeGaps(ctx, "statuses", status.spaceId);
  return removed;
}

/** Items in the trash go along without a word, so that they can still be restored. */
function moveTrashed(ctx: CoreContext, from: Status, to: Status): void {
  ctx.conn.db
    .prepare(
      `UPDATE items
       SET status_id = ?, completed_at = CASE WHEN ? THEN COALESCE(completed_at, ?) END,
           version = version + 1
       WHERE status_id = ? AND deleted_at IS NOT NULL`,
    )
    .run(to.id, to.group === "done" ? 1 : 0, ctx.nowIso(), from.id);
}

function assertOpenStart(ctx: CoreContext, spaceId: string): void {
  const start = listStatuses(ctx, spaceId).find((status) => status.isDefault);
  if (start && !isOpenGroup(start.group)) throw new B4WorkError("CONFLICT", startsHere(start));
}
