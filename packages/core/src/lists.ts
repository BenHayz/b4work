import { randomUUID } from "node:crypto";
import {
  type BootstrapSpaceList,
  type CreateListInput,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  isValidOrderKey,
  ListSettingsPatchSchema,
  type ReorderListsInput,
  type SpaceList,
  type SpaceListWithCounts,
  type UpdateListInput,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { assertStillVersion, B4WorkError } from "./errors.ts";
import { resolveEntityId } from "./ids.ts";
import { IS_OPEN_SQL, IS_TOP_LEVEL_SQL } from "./itemSql.ts";
import { deepEqual, type ListRow, mapListRow } from "./mappers.ts";

export interface SpaceProgressCounts {
  open: number;
  done: number;
  total: number;
  inProgress: number;
}

const ZERO_PROGRESS: SpaceProgressCounts = { open: 0, done: 0, total: 0, inProgress: 0 };

// ---------------------------------------------------------------------------
// First-Class Lists inside Spaces (Space -> List -> Item -> Subtask)
// ---------------------------------------------------------------------------

export function getListRaw(ctx: CoreContext, id: string): SpaceList | null {
  const row = ctx.conn.db.prepare("SELECT * FROM lists WHERE id = ?").get(id) as unknown as
    | ListRow
    | undefined;
  return row ? mapListRow(row) : null;
}

export function getList(ctx: CoreContext, id: string): SpaceList | null {
  const list = getListRaw(ctx, id);
  if (!list || list.deletedAt !== null) return null;
  if (!ctx.getSpace(list.spaceId)) return null;
  return list;
}

export function getListBySlug(ctx: CoreContext, spaceId: string, slug: string): SpaceList | null {
  const row = ctx.conn.db
    .prepare("SELECT * FROM lists WHERE space_id = ? AND slug = ? AND deleted_at IS NULL")
    .get(spaceId, slug) as unknown as ListRow | undefined;
  if (!row) return null;
  if (!ctx.getSpace(row.space_id)) return null;
  return mapListRow(row);
}

export interface ListListsOptions {
  includeArchived?: boolean;
}

/** Returns the default active List for a Space (first active by position, or first non-deleted). */
export function getDefaultListForSpace(ctx: CoreContext, spaceId: string): SpaceList | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT * FROM lists
       WHERE space_id = ? AND deleted_at IS NULL
       ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC
       LIMIT 1`,
    )
    .get(spaceId) as unknown as ListRow | undefined;
  return row ? mapListRow(row) : null;
}

/** Counts non-deleted, non-archived Lists currently active in a Space. */
export function countActiveListsInSpace(ctx: CoreContext, spaceId: string): number {
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM lists
       WHERE space_id = ? AND deleted_at IS NULL AND archived_at IS NULL`,
    )
    .get(spaceId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function listLists(
  ctx: CoreContext,
  spaceId: string,
  options: ListListsOptions = {},
): SpaceList[] {
  if (!ctx.getSpace(spaceId)) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }
  const clauses = ["space_id = ?", "deleted_at IS NULL"];
  if (options.includeArchived !== true) {
    clauses.push("archived_at IS NULL");
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM lists
       WHERE ${clauses.join(" AND ")}
       ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC`,
    )
    .all(spaceId) as unknown as ListRow[];
  return rows.map(mapListRow);
}

export function listAllListsForExport(ctx: CoreContext): SpaceList[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT l.*
       FROM lists l
       JOIN spaces s ON s.id = l.space_id
       WHERE l.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY s.position ASC, l.position ASC, l.created_at ASC`,
    )
    .all() as unknown as ListRow[];
  return rows.map(mapListRow);
}

/**
 * Top-level item counts for one or all Space Lists.
 * Completed items still count after archiving; canceled items and items archived while open don't.
 */
export function countListProgress(
  ctx: CoreContext,
  options: { spaceId?: string; listId?: string } = {},
): Map<string, SpaceProgressCounts> {
  const clauses = [
    "i.deleted_at IS NULL",
    "i.list_id IS NOT NULL",
    "(i.archived_at IS NULL OR i.completed_at IS NOT NULL)",
    `(st."group" IS NULL OR st."group" != 'canceled')`,
    IS_TOP_LEVEL_SQL,
  ];
  const params: string[] = [];
  if (options.spaceId) {
    clauses.push("i.space_id = ?");
    params.push(options.spaceId);
  }
  if (options.listId) {
    clauses.push("i.list_id = ?");
    params.push(options.listId);
  }
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.list_id,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} AND st."group" = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_cnt
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ${clauses.join(" AND ")}
       GROUP BY i.list_id`,
    )
    .all(...params) as Array<{
    list_id: string;
    open_cnt: number;
    done_cnt: number;
    in_progress_cnt: number;
  }>;

  return new Map(
    rows.map((row) => {
      const open = Number(row.open_cnt ?? 0);
      const done = Number(row.done_cnt ?? 0);
      return [
        row.list_id,
        {
          open,
          done,
          total: open + done,
          inProgress: Number(row.in_progress_cnt ?? 0),
        },
      ];
    }),
  );
}

export function listListsWithCounts(
  ctx: CoreContext,
  spaceId: string,
  options: ListListsOptions = {},
): SpaceListWithCounts[] {
  const lists = listLists(ctx, spaceId, options);
  if (lists.length === 0) return [];
  const countsByList = countListProgress(ctx, { spaceId });

  return lists.map((list) => {
    const counts = countsByList.get(list.id) ?? ZERO_PROGRESS;
    return {
      list,
      openItems: counts.open,
      doneItems: counts.done,
      totalItems: counts.total,
      inProgressItems: counts.inProgress,
    };
  });
}

/** Batch-loads all non-deleted Lists with counts grouped by Space for bootstrap & `/api/spaces`. */
export function listBootstrapListsBySpace(ctx: CoreContext): Map<string, BootstrapSpaceList[]> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT l.*
       FROM lists l
       JOIN spaces s ON s.id = l.space_id
       WHERE l.deleted_at IS NULL AND s.deleted_at IS NULL
       ORDER BY l.space_id ASC, (l.archived_at IS NOT NULL) ASC, l.position ASC, l.created_at ASC, l.rowid ASC`,
    )
    .all() as unknown as ListRow[];
  const bySpace = new Map<string, BootstrapSpaceList[]>();
  if (rows.length === 0) return bySpace;

  const countsByList = countListProgress(ctx);
  for (const row of rows) {
    const list = mapListRow(row);
    const counts = countsByList.get(list.id) ?? ZERO_PROGRESS;
    const entry: BootstrapSpaceList = {
      id: list.id,
      spaceId: list.spaceId,
      slug: list.slug,
      name: list.name,
      description: list.description,
      color: list.color,
      position: list.position,
      version: list.version,
      archivedAt: list.archivedAt,
      openItems: counts.open,
      doneItems: counts.done,
      totalItems: counts.total,
      inProgressItems: counts.inProgress,
    };
    const arr = bySpace.get(list.spaceId);
    if (arr) arr.push(entry);
    else bySpace.set(list.spaceId, [entry]);
  }
  return bySpace;
}

function generateUniqueListSlug(ctx: CoreContext, spaceId: string, name: string): string {
  const normalized = name
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = normalized || "list";
  let candidate = base;
  let suffix = 2;
  while (
    ctx.conn.db
      .prepare("SELECT 1 FROM lists WHERE space_id = ? AND slug = ?")
      .get(spaceId, candidate)
  ) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function assertNotArchivedSpaceForAgent(
  ctx: CoreContext,
  spaceId: string,
  options: MutationOptions,
): void {
  if (options.actor?.type !== "agent" || options.humanApproved) return;
  ctx.assertAgentsAllowedForAgent(spaceId);
  const space = ctx.getSpace(spaceId);
  if (space && space.archivedAt !== null) {
    throw new B4WorkError(
      "VALIDATION",
      `The Space "${space.name}" is archived. Unarchive it first.`,
    );
  }
}

export function createList(
  ctx: CoreContext,
  input: CreateListInput,
  options: MutationOptions = {},
): SpaceList {
  assertNotArchivedSpaceForAgent(ctx, input.spaceId, options);

  return ctx.conn.transaction(() => {
    const space = ctx.getSpace(input.spaceId);
    if (!space) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
    }

    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getListRaw(ctx, candidate)),
      "list",
    );
    const now = ctx.nowIso();
    const slug = generateUniqueListSlug(ctx, space.id, input.name);

    if (input.position !== undefined && !isValidOrderKey(input.position)) {
      throw new B4WorkError("VALIDATION", "Invalid order key.");
    }
    let position = input.position;
    if (!position) {
      const lastPosRow = ctx.conn.db
        .prepare(
          `SELECT position FROM lists
           WHERE space_id = ? AND deleted_at IS NULL
           ORDER BY position DESC LIMIT 1`,
        )
        .get(space.id) as { position: string } | undefined;
      const lastPos = lastPosRow?.position ?? null;
      if (lastPos === null || isValidOrderKey(lastPos)) {
        try {
          position = generateOrderKeyBetween(lastPos, null);
        } catch {
          // Fall through to clean rebalance below
        }
      }
      if (!position) {
        const rows = ctx.conn.db
          .prepare(
            `SELECT id FROM lists
             WHERE space_id = ? AND deleted_at IS NULL
             ORDER BY (archived_at IS NOT NULL) ASC, position ASC, created_at ASC, rowid ASC`,
          )
          .all(space.id) as Array<{ id: string }>;
        const keys = generateOrderKeysBetween(null, null, rows.length + 1);
        const updatePos = ctx.conn.db.prepare("UPDATE lists SET position = ? WHERE id = ?");
        for (let i = 0; i < rows.length; i += 1) {
          updatePos.run(keys[i] as string, (rows[i] as { id: string }).id);
        }
        position = keys[rows.length] as string;
      }
    }

    const list: SpaceList = {
      id,
      spaceId: space.id,
      slug,
      name: input.name.trim(),
      description: input.description ?? "",
      color: input.color ?? space.color,
      position,
      settings: {},
      version: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO lists
          (id, space_id, slug, name, description, color, position,
           settings_json, version, archived_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 1, NULL, NULL, ?, ?)`,
      )
      .run(
        list.id,
        list.spaceId,
        list.slug,
        list.name,
        list.description,
        list.color,
        list.position,
        list.createdAt,
        list.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "list.created",
      entityType: "list",
      entityId: list.id,
      summary: `Created list "${list.name}"`,
      patchBefore: null,
      patchAfter: list as unknown as Record<string, unknown>,
    });

    return list;
  });
}

function diffListSettings(
  was: Record<string, unknown>,
  is: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } | null {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const key of Object.keys({ ...was, ...is })) {
    if (deepEqual(was[key] ?? null, is[key] ?? null)) continue;
    before[key] = was[key] ?? null;
    after[key] = is[key] ?? null;
  }
  return Object.keys(after).length > 0 ? { before, after } : null;
}

export function updateList(
  ctx: CoreContext,
  id: string,
  patch: UpdateListInput,
  options: MutationOptions = {},
): SpaceList {
  return ctx.conn.transaction(() => {
    const existing = getList(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `List not found: ${id}`);
    }
    assertNotArchivedSpaceForAgent(ctx, existing.spaceId, options);
    assertStillVersion({ title: existing.name, version: existing.version }, patch.expectedVersion);

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new B4WorkError("VALIDATION", "List name can't be empty.");
      if (trimmed !== existing.name) {
        patchBefore.name = existing.name;
        patchAfter.name = trimmed;
      }
    }
    if (patch.description !== undefined && patch.description !== existing.description) {
      patchBefore.description = existing.description;
      patchAfter.description = patch.description;
    }
    if (patch.color !== undefined && patch.color !== existing.color) {
      patchBefore.color = existing.color;
      patchAfter.color = patch.color;
    }
    if (patch.position !== undefined) {
      if (!isValidOrderKey(patch.position)) {
        throw new B4WorkError("VALIDATION", "Invalid order key.");
      }
      if (patch.position !== existing.position) {
        patchBefore.position = existing.position;
        patchAfter.position = patch.position;
      }
    }
    if (patch.archivedAt !== undefined) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        throw new B4WorkError("FORBIDDEN", "Only a human user can archive or unarchive a list");
      }
      if (patch.archivedAt !== existing.archivedAt) {
        if (
          existing.archivedAt === null &&
          patch.archivedAt !== null &&
          countActiveListsInSpace(ctx, existing.spaceId) <= 1
        ) {
          throw new B4WorkError(
            "VALIDATION",
            "A Space needs at least one active list. Archive the Space instead.",
          );
        }
        patchBefore.archivedAt = existing.archivedAt;
        patchAfter.archivedAt = patch.archivedAt;
      }
    }
    if (patch.settings !== undefined) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        throw new B4WorkError("FORBIDDEN", "Agents cannot modify list settings directly");
      }
      const parsed = ListSettingsPatchSchema.parse(patch.settings);
      const nextSettings: Record<string, unknown> = { ...existing.settings };
      for (const [key, value] of Object.entries(parsed)) {
        if (value === null || value === undefined) {
          delete nextSettings[key];
        } else {
          nextSettings[key] = value;
        }
      }
      const changes = diffListSettings(existing.settings, nextSettings);
      if (changes) {
        patchBefore.settings = changes.before;
        patchAfter.settings = changes.after;
      }
    }

    if (Object.keys(patchAfter).length === 0) {
      return existing;
    }

    const updated = applyListFieldMap(ctx, existing, patchAfter);
    const changedKeys = Object.keys(patchAfter);
    const summary =
      changedKeys.length === 1 && changedKeys[0] === "archivedAt"
        ? updated.archivedAt !== null
          ? `Archived list "${updated.name}"`
          : `Unarchived list "${updated.name}"`
        : `Updated list "${updated.name}"`;

    ctx.recordEvent({
      options,
      action: "list.updated",
      entityType: "list",
      entityId: id,
      summary,
      patchBefore,
      patchAfter,
    });

    return updated;
  });
}

export function reorderLists(
  ctx: CoreContext,
  input: ReorderListsInput,
  options: MutationOptions = {},
): SpaceList[] {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can reorder lists");
  }
  const space = ctx.getSpace(input.spaceId);
  if (!space) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${input.spaceId}`);
  }

  return ctx.conn.transaction(() => {
    const allLists = listLists(ctx, input.spaceId, { includeArchived: true });
    const byId = new Map(allLists.map((l) => [l.id, l]));
    const seen = new Set<string>();
    for (const id of input.ids) {
      if (seen.has(id)) {
        throw new B4WorkError("VALIDATION", `Duplicate list ID in reorder list: ${id}`);
      }
      seen.add(id);
      if (!byId.has(id)) {
        throw new B4WorkError("NOT_FOUND", `List not found in Space: ${id}`);
      }
    }

    const orderedIds = [...input.ids, ...allLists.map((l) => l.id).filter((id) => !seen.has(id))];
    const keys = generateOrderKeysBetween(null, null, orderedIds.length);
    const positionsBefore: Record<string, string> = {};
    const positionsAfter: Record<string, string> = {};

    for (let i = 0; i < orderedIds.length; i += 1) {
      const id = orderedIds[i] as string;
      const key = keys[i] as string;
      const existing = byId.get(id) as SpaceList;
      if (existing.position !== key) {
        positionsBefore[id] = existing.position;
        positionsAfter[id] = key;
      }
    }

    const changedIds = Object.keys(positionsAfter);
    if (changedIds.length === 0) {
      return listLists(ctx, input.spaceId, { includeArchived: true });
    }

    const now = ctx.nowIso();
    const stmt = ctx.conn.db.prepare(
      "UPDATE lists SET position = ?, version = version + 1, updated_at = ? WHERE id = ?",
    );
    for (const id of changedIds) {
      stmt.run(positionsAfter[id] as string, now, id);
    }

    ctx.recordEvent({
      options,
      action: "lists.reordered",
      entityType: "lists",
      entityId: input.spaceId,
      summary: `Reordered lists in ${space.name}`,
      patchBefore: { positions: positionsBefore },
      patchAfter: { positions: positionsAfter },
    });

    return listLists(ctx, input.spaceId, { includeArchived: true });
  });
}

export function applyListsOrderPatchReverse(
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
      "Can't undo this because the previous list order wasn't saved.",
    );
  }
  const now = ctx.nowIso();
  const stmt = ctx.conn.db.prepare(
    "UPDATE lists SET position = ?, version = version + 1, updated_at = ? WHERE id = ?",
  );
  for (const [listId, expectedAfter] of Object.entries(afterPos)) {
    const list = getListRaw(ctx, listId);
    if (!list || list.deletedAt !== null) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this list order because one of the lists is in the Trash. Restore it first.",
      );
    }
    if (typeof expectedAfter === "string" && list.position !== expectedAfter) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this list order because “${list.name}” was moved again later.`,
      );
    }
  }
  for (const [listId, prevPos] of Object.entries(beforePos)) {
    if (typeof prevPos === "string") {
      stmt.run(prevPos, now, listId);
    }
  }
}

export function deleteList(
  ctx: CoreContext,
  id: string,
  options: MutationOptions = {},
): {
  deleted: true;
  batchId: string;
  deletedItemIds: string[];
  affectedItems: number;
} {
  return ctx.conn.transaction(() => {
    const existing = getList(ctx, id);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `List not found: ${id}`);
    }
    assertNotArchivedSpaceForAgent(ctx, existing.spaceId, options);
    if (existing.archivedAt === null && countActiveListsInSpace(ctx, existing.spaceId) <= 1) {
      throw new B4WorkError(
        "VALIDATION",
        "A Space needs at least one list. Archive or delete the Space instead.",
      );
    }

    const batchId = options.batchId ?? randomUUID();
    const inBatch: MutationOptions = { ...options, batchId };

    // Soft-delete all active items (and their subtasks) in this list in one undoable batch.
    // Undo reverses in seq DESC order (restoring the list first, then its items); Trash restore
    // similarly restores the list together with the items deleted in this batch.
    const rows = ctx.conn.db
      .prepare(
        `SELECT id FROM items
         WHERE list_id = ? AND deleted_at IS NULL
         ORDER BY (parent_id IS NOT NULL) ASC, created_at ASC, id ASC`,
      )
      .all(id) as Array<{ id: string }>;
    const deletedItemIds: string[] = [];
    let affectedItems = 0;
    for (const row of rows) {
      if (!ctx.getItem(row.id)) continue;
      affectedItems += ctx.deleteItem(row.id, inBatch).deletedCount;
      deletedItemIds.push(row.id);
    }

    const deletedAt = ctx.nowIso();
    applyListFieldMap(ctx, existing, { deletedAt });
    ctx.recordEvent({
      options: inBatch,
      action: "list.deleted",
      entityType: "list",
      entityId: id,
      summary: `Deleted list "${existing.name}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });

    return { deleted: true, batchId, deletedItemIds, affectedItems };
  });
}

export function applyListFieldMap(
  ctx: CoreContext,
  existing: SpaceList,
  fields: Record<string, unknown>,
): SpaceList {
  let nextSettings = existing.settings;
  if ("settings" in fields && fields.settings && typeof fields.settings === "object") {
    nextSettings = { ...existing.settings };
    for (const [key, value] of Object.entries(fields.settings as Record<string, unknown>)) {
      if (value === null || value === undefined) {
        delete nextSettings[key];
      } else {
        nextSettings[key] = value;
      }
    }
  }

  const {
    settings: _omitSettings,
    kind: _omitKind,
    status: _omitStatus,
    targetDate: _omitTargetDate,
    ...restFields
  } = fields;
  const updated: SpaceList = {
    ...existing,
    ...(restFields as Partial<SpaceList>),
    settings: nextSettings,
    version: existing.version + 1,
    updatedAt: ctx.nowIso(),
  };

  ctx.conn.db
    .prepare(
      `UPDATE lists
       SET slug = ?, name = ?, description = ?, color = ?,
           position = ?, settings_json = ?, version = ?, archived_at = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      updated.slug,
      updated.name,
      updated.description,
      updated.color,
      updated.position,
      JSON.stringify(updated.settings),
      updated.version,
      updated.archivedAt,
      updated.deletedAt,
      updated.updatedAt,
      updated.id,
    );

  return updated;
}

/**
 * Top-level item progress for one or all Spaces.
 * Completed items still count after archiving; canceled items and items archived while open don't.
 */
export function countSpaceProgress(
  ctx: CoreContext,
  spaceId?: string,
): Map<string, SpaceProgressCounts> {
  const spaceClause = spaceId ? "AND i.space_id = ?" : "AND i.space_id IS NOT NULL";
  const rows = ctx.conn.db
    .prepare(
      `SELECT i.space_id,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} THEN 1 ELSE 0 END), 0) AS open_cnt,
              COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL OR st."group" = 'done' THEN 1 ELSE 0 END), 0) AS done_cnt,
              COALESCE(SUM(CASE WHEN i.archived_at IS NULL AND ${IS_OPEN_SQL} AND st."group" = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_cnt
       FROM items i
       LEFT JOIN items parent ON parent.id = i.parent_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         ${spaceClause}
         AND (i.archived_at IS NULL OR i.completed_at IS NOT NULL)
         AND (st."group" IS NULL OR st."group" != 'canceled')
         AND ${IS_TOP_LEVEL_SQL}
       GROUP BY i.space_id`,
    )
    .all(...(spaceId ? [spaceId] : [])) as Array<{
    space_id: string;
    open_cnt: number;
    done_cnt: number;
    in_progress_cnt: number;
  }>;

  return new Map(
    rows.map((row) => {
      const open = Number(row.open_cnt ?? 0);
      const done = Number(row.done_cnt ?? 0);
      return [
        row.space_id,
        {
          open,
          done,
          total: open + done,
          inProgress: Number(row.in_progress_cnt ?? 0),
        },
      ];
    }),
  );
}
