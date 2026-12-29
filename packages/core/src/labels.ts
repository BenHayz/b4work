import { randomUUID } from "node:crypto";
import {
  type CreateLabelInput,
  type Label,
  type MergeLabelsInput,
  type MergeLabelsResult,
  normalizeLabelName,
  type PromoteLabelInput,
  readSavedViews,
  SpaceItemTemplatesArraySchema,
  sanitizeLabelColor,
  type UpdateLabelInput,
} from "@b4work/contracts";
import { compareNames } from "./collation.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { IS_OPEN_SQL, ITEM_COLUMNS_SQL } from "./itemSql.ts";
import { type ItemRow, type LabelRow, mapItemRow, mapLabelRow } from "./mappers.ts";
import { remapSmartViewsLabelIds } from "./smartViews.ts";
import { listSpaces, updateSpace } from "./spaces.ts";

export interface LabelUsageCount {
  totalCount: number;
  openCount: number;
}

export function getLabelUsageCounts(ctx: CoreContext): Map<string, LabelUsageCount> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT
         je.value AS label_id,
         COUNT(*) AS total_count,
         COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND (i.space_id IS NULL OR s.archived_at IS NULL) AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_count
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       JOIN json_each(i.label_ids_json) je
       WHERE i.deleted_at IS NULL
         AND (i.space_id IS NULL OR s.deleted_at IS NULL)
         AND i.label_ids_json != '[]'
       GROUP BY je.value`,
    )
    .all() as Array<{ label_id: string; total_count: number; open_count: number }>;

  const counts = new Map<string, LabelUsageCount>();
  for (const row of rows) {
    counts.set(row.label_id, {
      totalCount: Number(row.total_count ?? 0),
      openCount: Number(row.open_count ?? 0),
    });
  }
  return counts;
}

export function listLabels(
  ctx: CoreContext,
  filter: { spaceId?: string | null; includeGlobal?: boolean; includeCounts?: boolean } = {},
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
      `SELECT l.*, s.name AS space_name
       FROM labels l
       LEFT JOIN spaces s ON s.id = l.space_id
       ${where}`,
    )
    .all(...params) as unknown as Array<LabelRow & { space_name: string | null }>;
  rows.sort(
    (a, b) =>
      (a.space_id === null ? 0 : 1) - (b.space_id === null ? 0 : 1) ||
      compareNames(a.name, b.name) ||
      compareNames(a.space_name ?? "", b.space_name ?? "") ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const mapped = rows.map(mapLabelRow);
  if (!filter.includeCounts) return mapped;
  const counts = getLabelUsageCounts(ctx);
  return mapped.map((label) => {
    const usage = counts.get(label.id);
    return {
      ...label,
      totalCount: usage?.totalCount ?? 0,
      openCount: usage?.openCount ?? 0,
    };
  });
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

/** Finds an active label matching `name` in `nextSpaceId` (preferred) or globally (`spaceId === null`). */
export function findMatchingLabelForSpace(
  ctx: CoreContext,
  name: string,
  nextSpaceId: string | null,
): Label | null {
  const wanted = normalizeLabelName(name);
  if (!wanted) return null;
  const candidates = listLabels(ctx, { spaceId: nextSpaceId, includeGlobal: true });
  if (nextSpaceId !== null) {
    const inTargetSpace = candidates.find(
      (l) => l.spaceId === nextSpaceId && normalizeLabelName(l.name) === wanted,
    );
    if (inTargetSpace) return inTargetSpace;
  }
  return (
    candidates.find((l) => l.spaceId === null && normalizeLabelName(l.name) === wanted) ?? null
  );
}

/**
 * Resolves an item's labels when moving to `nextSpaceId`:
 * - Keeps active global labels and labels already belonging to `nextSpaceId`.
 * - Remaps any Space-local label from another Space whose normalized name matches an active label
 *   in `nextSpaceId` (preferred) or globally (`spaceId === null`), deduplicating IDs.
 * - Reports only truly unmatched Space-local label names in `droppedLabelNames`.
 */
export function remapLabelsForSpaceMove(
  ctx: CoreContext,
  existingLabelIds: readonly string[],
  nextSpaceId: string | null,
): { labelIds: string[]; droppedLabelNames: string[]; remappedCount: number } {
  if (existingLabelIds.length === 0) {
    return { labelIds: [], droppedLabelNames: [], remappedCount: 0 };
  }

  let targetIndex: {
    targetSpaceByName: Map<string, Label>;
    globalByName: Map<string, Label>;
  } | null = null;
  const getTargetIndex = () => {
    if (targetIndex !== null) return targetIndex;
    const targetSpaceByName = new Map<string, Label>();
    const globalByName = new Map<string, Label>();
    const candidates = listLabels(ctx, { spaceId: nextSpaceId, includeGlobal: true });
    for (const candidate of candidates) {
      const norm = normalizeLabelName(candidate.name);
      if (candidate.spaceId === null) {
        if (!globalByName.has(norm)) globalByName.set(norm, candidate);
      } else if (nextSpaceId !== null && candidate.spaceId === nextSpaceId) {
        if (!targetSpaceByName.has(norm)) targetSpaceByName.set(norm, candidate);
      }
    }
    targetIndex = { targetSpaceByName, globalByName };
    return targetIndex;
  };

  const kept: string[] = [];
  const droppedLabelNames: string[] = [];
  let remappedCount = 0;

  for (const labelId of existingLabelIds) {
    const label = getLabel(ctx, labelId);
    if (!label) continue;
    if (label.spaceId === null || label.spaceId === nextSpaceId) {
      if (!kept.includes(labelId)) kept.push(labelId);
      continue;
    }
    const { targetSpaceByName, globalByName } = getTargetIndex();
    const norm = normalizeLabelName(label.name);
    const matched = targetSpaceByName.get(norm) ?? globalByName.get(norm);
    if (matched) {
      if (!kept.includes(matched.id)) kept.push(matched.id);
      remappedCount += 1;
    } else if (!droppedLabelNames.includes(label.name)) {
      droppedLabelNames.push(label.name);
    }
  }

  return { labelIds: kept, droppedLabelNames, remappedCount };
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

/**
 * Checks for an active label in the same scope whose normalized Unicode name matches `name`.
 * Enforced in application logic inside transactions so legacy databases that already hold
 * non-ASCII case pairs (e.g. "Срочно" and "срочно") keep opening and working cleanly.
 */
function findActiveLabelConflictInScope(
  ctx: CoreContext,
  spaceId: string | null,
  name: string,
  excludeId?: string,
): Label | null {
  const wanted = normalizeLabelName(name);
  if (!wanted) return null;
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM labels
       WHERE COALESCE(space_id, '') = COALESCE(?, '')
         AND deleted_at IS NULL`,
    )
    .all(spaceId) as unknown as LabelRow[];
  const conflict = rows.find(
    (row) => row.id !== excludeId && normalizeLabelName(row.name) === wanted,
  );
  return conflict ? mapLabelRow(conflict) : null;
}

export function createLabel(
  ctx: CoreContext,
  input: CreateLabelInput,
  options: MutationOptions & { explicitId?: string } = {},
): Label {
  return ctx.conn.transaction(() => {
    const spaceId = input.spaceId ?? null;
    if (spaceId !== null && !ctx.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }

    const name = input.name.trim();
    if (findActiveLabelConflictInScope(ctx, spaceId, name)) {
      throw new B4WorkError("CONFLICT", `There is already a label "${name}"`);
    }
    const color = sanitizeLabelColor(input.color);
    const id = options.explicitId ?? randomUUID();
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

    if (typeof patchAfter.name === "string") {
      if (findActiveLabelConflictInScope(ctx, existing.spaceId, patchAfter.name, id)) {
        throw new B4WorkError("CONFLICT", `There is already a label "${patchAfter.name}"`);
      }
    }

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
): {
  deleted: true;
  batchId: string;
  affectedItemCount: number;
  affectedSavedViewCount: number;
  affectedSavedViewNames: string[];
} {
  return ctx.conn.transaction(() => {
    const existing = getLabel(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Label not found: ${id}`);

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId };

    // Count saved views that reference this label (without stripping the ID from the view, so
    // Undo of deleting the label makes those views work again automatically).
    const candidateSpaces =
      existing.spaceId !== null
        ? (() => {
            const sp = ctx.getSpace(existing.spaceId);
            return sp ? [sp] : [];
          })()
        : listSpaces(ctx);
    const affectedSavedViewNames: string[] = [];
    for (const sp of candidateSpaces) {
      for (const view of readSavedViews(sp.settings)) {
        if (view.labelIds.includes(id)) {
          affectedSavedViewNames.push(view.name);
        }
      }
    }

    // Detach the label from every active item FIRST, then soft-delete the label LAST in one batchId.
    // This guarantees undoBatch (seq DESC) restores the label BEFORE re-attaching it to items,
    // and redoBatch (seq ASC) detaches items BEFORE re-deleting the label!
    const taggedRows = ctx.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL}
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

    return {
      deleted: true,
      batchId,
      affectedItemCount: taggedRows.length,
      affectedSavedViewCount: affectedSavedViewNames.length,
      affectedSavedViewNames,
    };
  });
}

function executeLabelMergeBatch(
  ctx: CoreContext,
  params: {
    target: Label;
    sources: readonly Label[];
    nextSpaceId: string | null;
    nextName: string;
    nextColor: string;
    batchOpts: MutationOptions & { batchId: string };
  },
): MergeLabelsResult {
  const { target, sources, nextSpaceId, nextName, nextColor, batchOpts } = params;

  // 1. Update/promote target FIRST so it is already valid across all target Spaces before items move.
  const targetPatchBefore: Record<string, unknown> = {};
  const targetPatchAfter: Record<string, unknown> = {};
  if (nextSpaceId !== target.spaceId) {
    targetPatchBefore.spaceId = target.spaceId;
    targetPatchAfter.spaceId = nextSpaceId;
  }
  if (nextName !== target.name) {
    targetPatchBefore.name = target.name;
    targetPatchAfter.name = nextName;
  }
  if (nextColor !== target.color) {
    targetPatchBefore.color = target.color;
    targetPatchAfter.color = nextColor;
  }

  let updatedTarget = target;
  if (Object.keys(targetPatchAfter).length > 0) {
    try {
      updatedTarget = applyLabelFieldMap(ctx, target, targetPatchAfter);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError("CONFLICT", `There is already a label "${nextName}"`);
      }
      throw err;
    }
    const summary =
      target.spaceId !== null && nextSpaceId === null
        ? `Made the label "${updatedTarget.name}" available in all Spaces`
        : `Updated the label "${updatedTarget.name}"`;
    ctx.recordEvent({
      options: batchOpts,
      action: "label.updated",
      entityType: "label",
      entityId: updatedTarget.id,
      summary,
      patchBefore: targetPatchBefore,
      patchAfter: targetPatchAfter,
    });
  }

  let updatedItemCount = 0;
  let updatedSavedViewCount = 0;
  let updatedSmartViewCount = 0;
  const mergedIds = sources.map((s) => s.id);

  if (sources.length > 0) {
    const sourceIdSet = new Set(mergedIds);
    const placeholders = mergedIds.map(() => "?").join(", ");

    // 2. Reassign all active (including archived) items carrying any source label, deduplicating IDs.
    const taggedRows = ctx.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL}
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value IN (${placeholders}))`,
      )
      .all(...mergedIds) as unknown as ItemRow[];

    for (const row of taggedRows) {
      const item = mapItemRow(row);
      const nextLabelIds = Array.from(
        new Set(item.labelIds.map((lid) => (sourceIdSet.has(lid) ? updatedTarget.id : lid))),
      );
      ctx.updateItem(item.id, { labelIds: nextLabelIds }, batchOpts);
      updatedItemCount += 1;
    }

    // 3. Remap Space Saved Views and Space Item Templates referencing any merged label ID.
    for (const space of listSpaces(ctx)) {
      const settingsPatch: Record<string, unknown> = {};

      const savedViews = readSavedViews(space.settings);
      let spaceSavedViewsChanged = false;
      const nextSavedViews = savedViews.map((view) => {
        if (!view.labelIds.some((lid) => sourceIdSet.has(lid))) return view;
        spaceSavedViewsChanged = true;
        updatedSavedViewCount += 1;
        return {
          ...view,
          labelIds: Array.from(
            new Set(view.labelIds.map((lid) => (sourceIdSet.has(lid) ? updatedTarget.id : lid))),
          ),
        };
      });
      if (spaceSavedViewsChanged) {
        settingsPatch.savedViews = nextSavedViews;
      }

      if (Array.isArray(space.settings.itemTemplates)) {
        const parsedTemplates = SpaceItemTemplatesArraySchema.safeParse(
          space.settings.itemTemplates,
        );
        if (parsedTemplates.success) {
          let templatesChanged = false;
          const nextTemplates = parsedTemplates.data.map((tpl) => {
            if (!tpl.labelIds.some((lid) => sourceIdSet.has(lid))) return tpl;
            templatesChanged = true;
            return {
              ...tpl,
              labelIds: Array.from(
                new Set(tpl.labelIds.map((lid) => (sourceIdSet.has(lid) ? updatedTarget.id : lid))),
              ),
            };
          });
          if (templatesChanged) {
            settingsPatch.itemTemplates = nextTemplates;
          }
        }
      }

      if (Object.keys(settingsPatch).length > 0) {
        updateSpace(ctx, space.id, { settings: settingsPatch }, batchOpts);
      }
    }

    // 4. Remap Smart Views whose filter.labelId matches any merged source label.
    updatedSmartViewCount = remapSmartViewsLabelIds(ctx, sourceIdSet, updatedTarget.id, batchOpts);

    // 5. Soft-delete merged-away source labels LAST so Undo (seq DESC) restores them BEFORE
    // reverting views, items, and any target Space promotion.
    const deletedAt = ctx.nowIso();
    for (const src of sources) {
      applyLabelFieldMap(ctx, src, { deletedAt });
      const sameName = normalizeLabelName(src.name) === normalizeLabelName(updatedTarget.name);
      const srcSpaceName = src.spaceId ? ctx.getSpace(src.spaceId)?.name : null;
      const summary =
        sameName && srcSpaceName && updatedTarget.spaceId === null
          ? `Merged "${src.name}" from ${srcSpaceName} into "${updatedTarget.name}" for all Spaces`
          : `Merged the label "${src.name}" into "${updatedTarget.name}"`;
      ctx.recordEvent({
        options: batchOpts,
        action: "label.deleted",
        entityType: "label",
        entityId: src.id,
        summary,
        patchBefore: { deletedAt: null },
        patchAfter: { deletedAt },
      });
    }
  }

  return {
    label: updatedTarget,
    mergedIds,
    updatedItemCount,
    updatedSavedViewCount,
    updatedSmartViewCount,
    batchId: batchOpts.batchId,
  };
}

/**
 * Human-only: merges one or more source labels into a target label (optionally promoting/editing
 * the target) in one atomic, undoable/redoable Event Log batch.
 */
export function mergeLabels(
  ctx: CoreContext,
  input: MergeLabelsInput,
  options: MutationOptions = {},
): MergeLabelsResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can merge labels");
  }
  return ctx.conn.transaction(() => {
    const target = getLabel(ctx, input.targetId);
    if (!target) throw new B4WorkError("NOT_FOUND", `Label not found: ${input.targetId}`);

    const dedupedSourceIds = Array.from(new Set(input.sourceIds)).filter((id) => id !== target.id);
    if (dedupedSourceIds.length === 0) {
      throw new B4WorkError("VALIDATION", "Choose a different label to merge into");
    }

    const sources: Label[] = [];
    for (const sourceId of dedupedSourceIds) {
      const src = getLabel(ctx, sourceId);
      if (!src) throw new B4WorkError("NOT_FOUND", `Label not found: ${sourceId}`);
      sources.push(src);
    }

    const nextSpaceId = input.makeGlobal ? null : target.spaceId;
    const nextName = input.name !== undefined ? input.name.trim() : target.name;
    const nextColor = input.color !== undefined ? sanitizeLabelColor(input.color) : target.color;

    if (nextSpaceId !== null) {
      for (const src of sources) {
        if (src.spaceId !== nextSpaceId) {
          throw new B4WorkError(
            "VALIDATION",
            `Label "${src.name}" belongs to a different scope; make the target label available in all Spaces to merge across Spaces`,
          );
        }
      }
    }

    // Check uniqueness in target scope BEFORE modifying target (even against source labels so
    // forward, Undo, and Redo never hit idx_labels_scope_name collisions).
    if (
      nextSpaceId !== target.spaceId ||
      normalizeLabelName(nextName) !== normalizeLabelName(target.name)
    ) {
      const conflict = findActiveLabelConflictInScope(ctx, nextSpaceId, nextName, target.id);
      if (conflict) {
        throw new B4WorkError("CONFLICT", `There is already a label "${conflict.name}"`);
      }
    }

    const batchId = options.batchId ?? randomUUID();
    return executeLabelMergeBatch(ctx, {
      target,
      sources,
      nextSpaceId,
      nextName,
      nextColor,
      batchOpts: { ...options, batchId },
    });
  });
}

/**
 * Human-only: promotes a Space-scoped label to "For all Spaces" (`spaceId: null`), optionally
 * combining active labels with the same normalized name in other Spaces (and an existing global
 * label, if present) in one atomic, undoable/redoable Event Log batch.
 */
export function promoteLabel(
  ctx: CoreContext,
  id: string,
  input: PromoteLabelInput = {},
  options: MutationOptions = {},
): MergeLabelsResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError(
      "FORBIDDEN",
      "Only a human user can make a label available in all Spaces",
    );
  }
  return ctx.conn.transaction(() => {
    const existing = getLabel(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Label not found: ${id}`);

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const nextColor = input.color !== undefined ? sanitizeLabelColor(input.color) : existing.color;
    const wantedNorm = normalizeLabelName(nextName);

    const sameName = listLabels(ctx).filter(
      (other) => other.id !== existing.id && normalizeLabelName(other.name) === wantedNorm,
    );
    const existingGlobal = sameName.find((l) => l.spaceId === null);
    const otherSpaceLabels = sameName.filter((l) => l.spaceId !== null);

    let target: Label;
    let sources: Label[];

    if (existing.spaceId === null) {
      if (existingGlobal) {
        throw new B4WorkError("CONFLICT", `There is already a label "${existingGlobal.name}"`);
      }
      target = existing;
      sources = input.mergeMatching ? otherSpaceLabels : [];
    } else if (existingGlobal) {
      if (!input.mergeMatching) {
        throw new B4WorkError(
          "CONFLICT",
          `There is already a label "${existingGlobal.name}" in all Spaces`,
        );
      }
      target = existingGlobal;
      sources = [existing, ...otherSpaceLabels];
    } else {
      target = existing;
      sources = input.mergeMatching ? otherSpaceLabels : [];
    }

    const batchId = options.batchId ?? randomUUID();
    return executeLabelMergeBatch(ctx, {
      target,
      sources,
      nextSpaceId: null,
      nextName,
      nextColor,
      batchOpts: { ...options, batchId },
    });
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
       SET space_id = ?, name = ?, color = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.spaceId,
      updated.name,
      updated.color,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}
