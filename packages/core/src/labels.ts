import { randomUUID } from "node:crypto";
import type { CreateLabelInput, Label, UpdateLabelInput } from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { type ItemRow, type LabelRow, mapItemRow, mapLabelRow } from "./mappers.ts";

export function listLabels(
  ctx: CoreContext,
  filter: { spaceId?: string | null; includeGlobal?: boolean } = {},
): Label[] {
  const clauses: string[] = [
    "l.deleted_at IS NULL",
    "(l.space_id IS NULL OR s.deleted_at IS NULL)",
  ];
  const params: Array<string | number> = [];

  if (filter.spaceId !== undefined) {
    if (filter.spaceId === null) {
      clauses.push("l.space_id IS NULL");
    } else if (filter.includeGlobal) {
      clauses.push("(l.space_id = ? OR l.space_id IS NULL)");
      params.push(filter.spaceId);
    } else {
      clauses.push("l.space_id = ?");
      params.push(filter.spaceId);
    }
  }

  const where = `WHERE ${clauses.join(" AND ")}`;
  const rows = ctx.conn.db
    .prepare(
      `SELECT l.*
       FROM labels l
       LEFT JOIN spaces s ON s.id = l.space_id
       ${where}
       ORDER BY (l.space_id IS NOT NULL) ASC, l.name COLLATE NOCASE ASC`,
    )
    .all(...params) as unknown as LabelRow[];
  return rows.map(mapLabelRow);
}

export function listAllLabelsForExport(ctx: CoreContext): Label[] {
  return listLabels(ctx);
}

export function getLabelRaw(ctx: CoreContext, id: string): Label | null {
  const row = ctx.conn.db.prepare("SELECT * FROM labels WHERE id = ?").get(id) as unknown as
    | LabelRow
    | undefined;
  return row ? mapLabelRow(row) : null;
}

export function getLabel(ctx: CoreContext, id: string): Label | null {
  const label = getLabelRaw(ctx, id);
  if (!label || label.deletedAt !== null) return null;
  if (label.spaceId && !ctx.getSpace(label.spaceId)) return null;
  return label;
}

export function validateLabelIdsForSpace(
  ctx: CoreContext,
  labelIds: readonly string[],
  spaceId: string | null,
): string[] {
  const deduped = Array.from(new Set(labelIds));
  if (deduped.length > 20) {
    throw new B4WorkError("VALIDATION", "Items may have at most 20 labels");
  }
  for (const labelId of deduped) {
    const label = getLabel(ctx, labelId);
    if (!label) {
      throw new B4WorkError("NOT_FOUND", `Label not found: ${labelId}`);
    }
    if (label.spaceId !== null && label.spaceId !== spaceId) {
      throw new B4WorkError(
        "VALIDATION",
        `Label "${label.name}" belongs to a different Space and cannot be applied here`,
      );
    }
  }
  return deduped;
}

export function filterValidLabelsForSpaceMove(
  ctx: CoreContext,
  existingLabelIds: readonly string[],
  nextSpaceId: string | null,
): string[] {
  if (existingLabelIds.length === 0) return [];
  const kept: string[] = [];
  for (const labelId of existingLabelIds) {
    const label = getLabel(ctx, labelId);
    if (!label) continue;
    if (label.spaceId === null || label.spaceId === nextSpaceId) {
      if (!kept.includes(labelId)) kept.push(labelId);
    }
  }
  return kept;
}

/**
 * Validates `nextLabelIds` during an item update while silently dropping any stale (deleted or
 * out-of-scope) label IDs that were ALREADY on `existingLabelIds`, strictly validating only newly
 * added IDs so a deleted label never locks out future label edits on restored items.
 */
export function validateLabelIdsForUpdate(
  ctx: CoreContext,
  nextLabelIds: readonly string[],
  existingLabelIds: readonly string[],
  spaceId: string | null,
): string[] {
  const deduped = Array.from(new Set(nextLabelIds));
  const existingSet = new Set(existingLabelIds);
  const kept: string[] = [];
  for (const labelId of deduped) {
    const label = getLabel(ctx, labelId);
    if (!label) {
      if (existingSet.has(labelId)) continue;
      throw new B4WorkError("NOT_FOUND", `Label not found: ${labelId}`);
    }
    if (label.spaceId !== null && label.spaceId !== spaceId) {
      if (existingSet.has(labelId)) continue;
      throw new B4WorkError(
        "VALIDATION",
        `Label "${label.name}" belongs to a different Space and cannot be applied here`,
      );
    }
    kept.push(labelId);
  }
  if (kept.length > 20) {
    throw new B4WorkError("VALIDATION", "Items may have at most 20 labels");
  }
  return kept;
}

export function createLabel(
  ctx: CoreContext,
  input: CreateLabelInput,
  options: MutationOptions = {},
): Label {
  return ctx.conn.transaction(() => {
    const spaceId = input.spaceId ?? null;
    if (spaceId !== null && !ctx.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }

    const name = input.name.trim();
    const color = sanitizeLabelColor(input.color);
    const id = randomUUID();
    const now = ctx.nowIso();

    try {
      ctx.conn.db
        .prepare(
          `INSERT INTO labels (id, space_id, name, color, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(id, spaceId, name, color, now, now);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError("CONFLICT", `There is already a label "${name}"`);
      }
      throw err;
    }

    const label: Label = {
      id,
      spaceId,
      name,
      color,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.recordEvent({
      options,
      action: "label.created",
      entityType: "label",
      entityId: id,
      summary: `Added the label "${label.name}"`,
      patchBefore: null,
      patchAfter: label as unknown as Record<string, unknown>,
    });

    return label;
  });
}

export function updateLabel(
  ctx: CoreContext,
  id: string,
  patch: UpdateLabelInput,
  options: MutationOptions = {},
): Label {
  return ctx.conn.transaction(() => {
    const existing = getLabel(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Label not found: ${id}`);

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};

    if (patch.name !== undefined) {
      const nextName = patch.name.trim();
      if (nextName !== existing.name) {
        patchBefore.name = existing.name;
        patchAfter.name = nextName;
      }
    }
    if (patch.color !== undefined) {
      const nextColor = sanitizeLabelColor(patch.color);
      if (nextColor !== existing.color) {
        patchBefore.color = existing.color;
        patchAfter.color = nextColor;
      }
    }

    if (Object.keys(patchAfter).length === 0) return existing;

    let updated: Label;
    try {
      updated = applyLabelFieldMap(ctx, existing, patchAfter);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError(
          "CONFLICT",
          `There is already a label "${String(patchAfter.name ?? existing.name)}"`,
        );
      }
      throw err;
    }

    ctx.recordEvent({
      options,
      action: "label.updated",
      entityType: "label",
      entityId: id,
      summary: `Updated the label "${updated.name}"`,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function deleteLabel(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): { deleted: true; batchId: string } {
  return ctx.conn.transaction(() => {
    const existing = getLabel(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Label not found: ${id}`);

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId };

    // Detach the label from every active item FIRST, then soft-delete the label LAST in one batchId.
    // This guarantees undoBatch (seq DESC) restores the label BEFORE re-attaching it to items,
    // and redoBatch (seq ASC) detaches items BEFORE re-deleting the label!
    const taggedRows = ctx.conn.db
      .prepare(
        `SELECT i.*
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value = ?)`,
      )
      .all(id) as unknown as ItemRow[];

    for (const row of taggedRows) {
      const item = mapItemRow(row);
      const nextLabelIds = item.labelIds.filter((lid) => lid !== id);
      ctx.updateItem(item.id, { labelIds: nextLabelIds }, batchOpts);
    }

    const deletedAt = ctx.nowIso();
    applyLabelFieldMap(ctx, existing, { deletedAt });

    ctx.recordEvent({
      options: batchOpts,
      action: "label.deleted",
      entityType: "label",
      entityId: id,
      summary: `Deleted the label "${existing.name}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });

    return { deleted: true, batchId };
  });
}

export function applyLabelFieldMap(
  ctx: CoreContext,
  existing: Label,
  fields: Record<string, unknown>,
): Label {
  const updated: Label = {
    ...existing,
    ...(fields as Partial<Label>),
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE labels
       SET name = ?, color = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(updated.name, updated.color, updated.deletedAt, updated.updatedAt, updated.id);

  return updated;
}
