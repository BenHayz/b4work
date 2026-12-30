import { randomUUID } from "node:crypto";
import type {
  GlobalModuleMode,
  Item,
  ModuleConfigRecord,
  PurgeTrashInput,
  PurgeTrashResult,
  RestoreTrashInput,
  RestoreTrashResult,
  SpaceTemplate,
  TrashEntityType,
  TrashEntry,
} from "@b4work/contracts";
import { describeHowOften } from "@b4work/contracts/habits";
import { foldText } from "@b4work/contracts/searchWords";
import { countOf } from "@b4work/contracts/words";
import { resolveEffectiveModules } from "@b4work/modules";
import { readBackupAwareness } from "./backup.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { applyCycleFieldMap, getCycleRaw } from "./cycles.ts";
import { scrubSqliteStorage, withSecureDelete } from "./db.ts";
import { B4WorkError } from "./errors.ts";
import { cleanupUnreferencedFiles, extractStoredFileNames } from "./files.ts";
import { applyHabitFieldMap, assertHabitsEnabledForScope, getHabitRaw } from "./habits.ts";
import { readInboxListId } from "./inbox.ts";
import {
  applyItemFieldMap,
  assertNoDependencyCycle,
  assertNoRecurringOccurrenceConflict,
  assertValidParent,
  getItemRaw,
  nextPositionInBucket,
} from "./items.ts";
import { filterValidLabelsForSpaceMove } from "./labels.ts";
import { applyListFieldMap, getListRaw } from "./lists.ts";
import { type ModuleConfigRow, mapModuleConfigRow, safeJsonParse } from "./mappers.ts";
import { applyPageFieldMap, assertPagesEnabledForScope, getPageRaw } from "./pages.ts";
import { applySpaceFieldMap, getSpaceRaw } from "./spaces.ts";
import { getStatus, listStatuses } from "./statuses.ts";
import { isUndone } from "./undoState.ts";

function escapeLikePattern(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function buildSpaceVisibilityPredicate(
  col: string,
  globalMode: GlobalModuleMode,
  allowedSpaceIds: readonly string[],
  allowNullSpace: boolean,
): { sql: string; params: string[] } | null {
  if (globalMode === "disabled") return null;
  if (allowNullSpace && globalMode === "enabled") {
    if (allowedSpaceIds.length > 0) {
      return {
        sql: `(${col} IS NULL OR ${col} IN (${allowedSpaceIds.map(() => "?").join(", ")}))`,
        params: [...allowedSpaceIds],
      };
    }
    return { sql: `${col} IS NULL`, params: [] };
  }
  if (allowedSpaceIds.length === 0) return null;
  return {
    sql: `${col} IN (${allowedSpaceIds.map(() => "?").join(", ")})`,
    params: [...allowedSpaceIds],
  };
}

export function listTrash(
  ctx: CoreContext,
  filter: {
    entityType?: TrashEntityType;
    idPrefix?: string;
    q?: string;
    limit?: number;
  } = {},
): TrashEntry[] {
  const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
  const rawQ = filter.q?.trim() ?? "";
  const q = rawQ ? foldText(rawQ) || rawQ.toLowerCase() : "";
  const likeParam = q ? `%${escapeLikePattern(q)}%` : null;

  let prefixLike: string | null = null;
  if (filter.idPrefix !== undefined) {
    const normalized = filter.idPrefix.trim().toLowerCase();
    if (!/^[0-9a-f-]{6,36}$/.test(normalized)) {
      throw new B4WorkError(
        "VALIDATION",
        "idPrefix must be 6-36 lowercase hex or hyphen characters",
      );
    }
    prefixLike = `${escapeLikePattern(normalized)}%`;
  }

  // Batch-load all module_configs and all spaces ONCE (zero N+1, exact Space template defaults for deleted Spaces!)
  const allConfigRows = ctx.conn.db
    .prepare("SELECT * FROM module_configs")
    .all() as unknown as ModuleConfigRow[];
  const globalConfigs: ModuleConfigRecord[] = [];
  const spaceConfigsBySpaceId = new Map<string, ModuleConfigRecord[]>();
  for (const row of allConfigRows) {
    const mapped = mapModuleConfigRow(row);
    if (mapped.spaceId === null) {
      globalConfigs.push(mapped);
    } else {
      const list = spaceConfigsBySpaceId.get(mapped.spaceId) ?? [];
      list.push(mapped);
      spaceConfigsBySpaceId.set(mapped.spaceId, list);
    }
  }

  const effectiveGlobal = resolveEffectiveModules(globalConfigs);
  const modeOf = (id: string): GlobalModuleMode =>
    effectiveGlobal.find((m) => m.manifest.id === id)?.globalMode ?? "disabled";
  const intakeEnabled = modeOf("intake") !== "disabled";
  const pagesMode = modeOf("pages");
  const habitsMode = modeOf("habits");
  const cyclesMode = modeOf("cycles");

  const spaceRows = ctx.conn.db
    .prepare("SELECT id, name, color, template, slug, deleted_at FROM spaces")
    .all() as Array<{
    id: string;
    name: string;
    color: string;
    template: SpaceTemplate;
    slug: string;
    deleted_at: string | null;
  }>;
  const spaceMap = new Map(spaceRows.map((s) => [s.id, s]));

  const allowedPageSpaces: string[] = [];
  const allowedHabitSpaces: string[] = [];
  const allowedCycleSpaces: string[] = [];
  if (pagesMode !== "disabled" || habitsMode !== "disabled" || cyclesMode !== "disabled") {
    for (const sp of spaceRows) {
      const mods = resolveEffectiveModules(globalConfigs, {
        spaceTemplate: sp.template,
        spaceConfigs: spaceConfigsBySpaceId.get(sp.id) ?? [],
      });
      if (
        pagesMode !== "disabled" &&
        mods.find((m) => m.manifest.id === "pages")?.effectiveEnabled
      ) {
        allowedPageSpaces.push(sp.id);
      }
      if (
        habitsMode !== "disabled" &&
        mods.find((m) => m.manifest.id === "habits")?.effectiveEnabled
      ) {
        allowedHabitSpaces.push(sp.id);
      }
      if (
        cyclesMode !== "disabled" &&
        mods.find((m) => m.manifest.id === "cycles")?.effectiveEnabled
      ) {
        allowedCycleSpaces.push(sp.id);
      }
    }
  }

  const entries: TrashEntry[] = [];

  if (!filter.entityType || filter.entityType === "item") {
    const inboxListId = readInboxListId(ctx);
    const where: string[] = ["i.deleted_at IS NOT NULL"];
    const params: Array<string | number> = [];
    if (!intakeEnabled && inboxListId) {
      where.push("(i.list_id != ? OR i.scheduled_for IS NOT NULL OR i.waiting_on = 'date')");
      params.push(inboxListId);
    }
    if (prefixLike) {
      where.push("LOWER(i.id) LIKE ? ESCAPE '\\'");
      params.push(prefixLike);
    }
    if (likeParam) {
      where.push(
        `(fold_search(i.id) LIKE ? ESCAPE '\\' OR fold_search(i.title) LIKE ? ESCAPE '\\' OR fold_search(COALESCE(s.name, '')) LIKE ? ESCAPE '\\' OR fold_search(i.type) LIKE ? ESCAPE '\\' OR fold_search(i.priority) LIKE ? ESCAPE '\\' OR 'item' LIKE ? ESCAPE '\\')`,
      );
      params.push(likeParam, likeParam, likeParam, likeParam, likeParam, likeParam);
    }
    const sql = `SELECT i.id, i.title, i.space_id, i.list_id, i.scheduled_for, i.waiting_on, i.parent_id, i.type, i.priority, i.deleted_at,
            p.title AS parent_title, p.deleted_at AS parent_deleted_at
       FROM items i
       LEFT JOIN spaces s ON s.id = i.space_id
       LEFT JOIN items p ON p.id = i.parent_id
       WHERE ${where.join(" AND ")}
       ORDER BY i.deleted_at DESC
       LIMIT ?`;
    params.push(limit);
    const rows = ctx.conn.db.prepare(sql).all(...params) as Array<{
      id: string;
      title: string;
      space_id: string | null;
      list_id: string | null;
      scheduled_for: string | null;
      waiting_on: string | null;
      parent_id: string | null;
      type: string;
      priority: string;
      deleted_at: string;
      parent_title: string | null;
      parent_deleted_at: string | null;
    }>;

    for (const r of rows) {
      const sp = r.space_id ? spaceMap.get(r.space_id) : undefined;
      const isIntake = Boolean(
        inboxListId &&
          r.list_id === inboxListId &&
          r.scheduled_for === null &&
          r.waiting_on !== "date",
      );
      const meta = isIntake
        ? "Intake"
        : r.priority && r.priority !== "none"
          ? `${r.type} · ${r.priority}`
          : r.type;
      entries.push({
        entityType: "item",
        id: r.id,
        title: r.title,
        spaceId: r.space_id,
        spaceName: sp?.name ?? null,
        spaceColor: sp?.color ?? null,
        parentSpaceDeleted: Boolean(r.space_id && (!sp || sp.deleted_at !== null)),
        ...(r.parent_id
          ? {
              parentId: r.parent_id,
              parentTitle: r.parent_title ?? null,
              parentDeleted: r.parent_deleted_at !== null,
            }
          : {}),
        deletedAt: r.deleted_at,
        meta,
      });
    }
  }

  if (!filter.entityType || filter.entityType === "page") {
    const vis = buildSpaceVisibilityPredicate("p.space_id", pagesMode, allowedPageSpaces, true);
    if (vis) {
      const where: string[] = ["p.deleted_at IS NOT NULL", vis.sql];
      const params: Array<string | number> = [...vis.params];
      if (prefixLike) {
        where.push("LOWER(p.id) LIKE ? ESCAPE '\\'");
        params.push(prefixLike);
      }
      if (likeParam) {
        where.push(
          `(fold_search(p.id) LIKE ? ESCAPE '\\' OR fold_search(p.title) LIKE ? ESCAPE '\\' OR fold_search(COALESCE(s.name, '')) LIKE ? ESCAPE '\\' OR fold_search(CASE WHEN p.kind = 'daily_log' THEN 'daily log ' || COALESCE(p.date_key, '') ELSE 'doc' END) LIKE ? ESCAPE '\\' OR 'page' LIKE ? ESCAPE '\\')`,
        );
        params.push(likeParam, likeParam, likeParam, likeParam, likeParam);
      }
      const sql = likeParam
        ? `SELECT p.id, p.title, p.space_id, p.kind, p.date_key, p.deleted_at
           FROM pages p
           LEFT JOIN spaces s ON s.id = p.space_id
           WHERE ${where.join(" AND ")}
           ORDER BY p.deleted_at DESC
           LIMIT ?`
        : `SELECT p.id, p.title, p.space_id, p.kind, p.date_key, p.deleted_at
           FROM pages p
           WHERE ${where.join(" AND ")}
           ORDER BY p.deleted_at DESC
           LIMIT ?`;
      params.push(limit);
      const rows = ctx.conn.db.prepare(sql).all(...params) as Array<{
        id: string;
        title: string;
        space_id: string | null;
        kind: string;
        date_key: string | null;
        deleted_at: string;
      }>;

      for (const r of rows) {
        const sp = r.space_id ? spaceMap.get(r.space_id) : undefined;
        const meta =
          r.kind === "daily_log" ? (r.date_key ? `Daily log · ${r.date_key}` : "Daily log") : "Doc";
        entries.push({
          entityType: "page",
          id: r.id,
          title: r.title,
          spaceId: r.space_id,
          spaceName: sp?.name ?? null,
          spaceColor: sp?.color ?? null,
          parentSpaceDeleted: Boolean(r.space_id && (!sp || sp.deleted_at !== null)),
          deletedAt: r.deleted_at,
          meta,
        });
      }
    }
  }

  if (!filter.entityType || filter.entityType === "space") {
    const where: string[] = ["deleted_at IS NOT NULL"];
    const params: Array<string | number> = [];
    if (prefixLike) {
      where.push("LOWER(id) LIKE ? ESCAPE '\\'");
      params.push(prefixLike);
    }
    if (likeParam) {
      where.push(
        `(fold_search(id) LIKE ? ESCAPE '\\' OR fold_search(name) LIKE ? ESCAPE '\\' OR fold_search(slug) LIKE ? ESCAPE '\\' OR fold_search(template) LIKE ? ESCAPE '\\' OR 'space' LIKE ? ESCAPE '\\')`,
      );
      params.push(likeParam, likeParam, likeParam, likeParam, likeParam);
    }
    const sql = `SELECT id, name, color, template, deleted_at
       FROM spaces
       WHERE ${where.join(" AND ")}
       ORDER BY deleted_at DESC
       LIMIT ?`;
    params.push(limit);
    const rows = ctx.conn.db.prepare(sql).all(...params) as Array<{
      id: string;
      name: string;
      color: string;
      template: string;
      deleted_at: string;
    }>;

    for (const r of rows) {
      entries.push({
        entityType: "space",
        id: r.id,
        title: r.name,
        spaceId: r.id,
        spaceName: r.name,
        spaceColor: r.color,
        parentSpaceDeleted: false,
        deletedAt: r.deleted_at,
        meta: r.template,
      });
    }
  }

  if (!filter.entityType || filter.entityType === "habit") {
    const vis = buildSpaceVisibilityPredicate("h.space_id", habitsMode, allowedHabitSpaces, true);
    if (vis) {
      const where: string[] = ["h.deleted_at IS NOT NULL", vis.sql];
      const params: Array<string | number> = [...vis.params];
      if (prefixLike) {
        where.push("LOWER(h.id) LIKE ? ESCAPE '\\'");
        params.push(prefixLike);
      }
      if (likeParam) {
        where.push(
          `(fold_search(h.id) LIKE ? ESCAPE '\\' OR fold_search(h.title) LIKE ? ESCAPE '\\' OR fold_search(COALESCE(s.name, '')) LIKE ? ESCAPE '\\' OR 'habit' LIKE ? ESCAPE '\\')`,
        );
        params.push(likeParam, likeParam, likeParam, likeParam);
      }
      const sql = likeParam
        ? `SELECT h.id, h.title, h.space_id, h.target_per_week, h.deleted_at
           FROM habits h
           LEFT JOIN spaces s ON s.id = h.space_id
           WHERE ${where.join(" AND ")}
           ORDER BY h.deleted_at DESC
           LIMIT ?`
        : `SELECT h.id, h.title, h.space_id, h.target_per_week, h.deleted_at
           FROM habits h
           WHERE ${where.join(" AND ")}
           ORDER BY h.deleted_at DESC
           LIMIT ?`;
      params.push(limit);
      const rows = ctx.conn.db.prepare(sql).all(...params) as Array<{
        id: string;
        title: string;
        space_id: string | null;
        target_per_week: number;
        deleted_at: string;
      }>;

      for (const r of rows) {
        const sp = r.space_id ? spaceMap.get(r.space_id) : undefined;
        entries.push({
          entityType: "habit",
          id: r.id,
          title: r.title,
          spaceId: r.space_id,
          spaceName: sp?.name ?? null,
          spaceColor: sp?.color ?? null,
          parentSpaceDeleted: Boolean(r.space_id && (!sp || sp.deleted_at !== null)),
          deletedAt: r.deleted_at,
          meta: describeHowOften(r.target_per_week),
        });
      }
    }
  }

  if (!filter.entityType || filter.entityType === "cycle") {
    const vis = buildSpaceVisibilityPredicate("c.space_id", cyclesMode, allowedCycleSpaces, false);
    if (vis) {
      const where: string[] = ["c.deleted_at IS NOT NULL", vis.sql];
      const params: Array<string | number> = [...vis.params];
      if (prefixLike) {
        where.push("LOWER(c.id) LIKE ? ESCAPE '\\'");
        params.push(prefixLike);
      }
      if (likeParam) {
        where.push(
          `(fold_search(c.id) LIKE ? ESCAPE '\\' OR fold_search(c.name) LIKE ? ESCAPE '\\' OR fold_search(COALESCE(s.name, '')) LIKE ? ESCAPE '\\' OR fold_search(c.start_date || ' → ' || c.end_date) LIKE ? ESCAPE '\\' OR 'cycle' LIKE ? ESCAPE '\\')`,
        );
        params.push(likeParam, likeParam, likeParam, likeParam, likeParam);
      }
      const sql = likeParam
        ? `SELECT c.id, c.name, c.space_id, c.start_date, c.end_date, c.deleted_at
           FROM cycles c
           LEFT JOIN spaces s ON s.id = c.space_id
           WHERE ${where.join(" AND ")}
           ORDER BY c.deleted_at DESC
           LIMIT ?`
        : `SELECT c.id, c.name, c.space_id, c.start_date, c.end_date, c.deleted_at
           FROM cycles c
           WHERE ${where.join(" AND ")}
           ORDER BY c.deleted_at DESC
           LIMIT ?`;
      params.push(limit);
      const rows = ctx.conn.db.prepare(sql).all(...params) as Array<{
        id: string;
        name: string;
        space_id: string;
        start_date: string;
        end_date: string;
        deleted_at: string;
      }>;

      for (const r of rows) {
        const sp = spaceMap.get(r.space_id);
        entries.push({
          entityType: "cycle",
          id: r.id,
          title: r.name,
          spaceId: r.space_id,
          spaceName: sp?.name ?? null,
          spaceColor: sp?.color ?? null,
          parentSpaceDeleted: Boolean(!sp || sp.deleted_at !== null),
          deletedAt: r.deleted_at,
          meta: `${r.start_date} → ${r.end_date}`,
        });
      }
    }
  }

  if (!filter.entityType || filter.entityType === "list") {
    const where: string[] = ["l.deleted_at IS NOT NULL"];
    const params: Array<string | number> = [];
    if (prefixLike) {
      where.push("LOWER(l.id) LIKE ? ESCAPE '\\'");
      params.push(prefixLike);
    }
    if (likeParam) {
      where.push(
        `(fold_search(l.id) LIKE ? ESCAPE '\\' OR fold_search(l.name) LIKE ? ESCAPE '\\' OR fold_search(COALESCE(s.name, '')) LIKE ? ESCAPE '\\' OR 'list' LIKE ? ESCAPE '\\')`,
      );
      params.push(likeParam, likeParam, likeParam, likeParam);
    }
    const sql = `SELECT l.id, l.name, l.space_id, l.deleted_at
       FROM lists l
       LEFT JOIN spaces s ON s.id = l.space_id
       WHERE ${where.join(" AND ")}
       ORDER BY l.deleted_at DESC
       LIMIT ?`;
    params.push(limit);
    const rows = ctx.conn.db.prepare(sql).all(...params) as Array<{
      id: string;
      name: string;
      space_id: string;
      deleted_at: string;
    }>;

    for (const r of rows) {
      const sp = spaceMap.get(r.space_id);
      entries.push({
        entityType: "list",
        id: r.id,
        title: r.name,
        spaceId: r.space_id,
        spaceName: sp?.name ?? null,
        spaceColor: sp?.color ?? null,
        parentSpaceDeleted: Boolean(!sp || sp.deleted_at !== null),
        deletedAt: r.deleted_at,
        meta: "List",
      });
    }
  }

  entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  return entries.slice(0, limit);
}

export function restoreFromTrash(
  ctx: CoreContext,
  input: RestoreTrashInput,
  options: MutationOptions = {},
): RestoreTrashResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can restore deleted records from Trash");
  }

  return ctx.conn.transaction(() => {
    try {
      switch (input.entityType) {
        case "space": {
          const space = getSpaceRaw(ctx, input.id);
          if (!space) {
            throw new B4WorkError("NOT_FOUND", `Space not found: ${input.id}`);
          }
          if (space.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `"${space.name}" is already active, not in the Trash.`,
            );
          }
          const slugCollision = ctx.conn.db
            .prepare(
              "SELECT id FROM spaces WHERE slug = ? AND deleted_at IS NULL AND id != ? LIMIT 1",
            )
            .get(space.slug, space.id) as { id: string } | undefined;
          if (slugCollision) {
            throw new B4WorkError(
              "CONFLICT",
              `Can't restore "${space.name}": another Space already uses that address ("${space.slug}"). Rename or delete the other Space first.`,
            );
          }
          const itemsToPruneLabels = (
            ctx.conn.db
              .prepare(
                `SELECT id, label_ids_json FROM items
                 WHERE space_id = ? AND deleted_at IS NULL AND label_ids_json != '[]'`,
              )
              .all(space.id) as Array<{ id: string; label_ids_json: string }>
          )
            .map((row) => {
              const currentLabels = safeJsonParse<string[]>(row.label_ids_json, []);
              const validLabels = filterValidLabelsForSpaceMove(ctx, currentLabels, space.id);
              return validLabels.length !== currentLabels.length
                ? { id: row.id, nextLabelIds: validLabels }
                : null;
            })
            .filter((entry): entry is { id: string; nextLabelIds: string[] } => entry !== null);

          const effectiveBatchId =
            itemsToPruneLabels.length > 0
              ? (options.batchId ?? randomUUID())
              : (options.batchId ?? null);
          const effectiveOpts: MutationOptions = effectiveBatchId
            ? { ...options, batchId: effectiveBatchId }
            : options;

          const patchBefore = { deletedAt: space.deletedAt };
          const patchAfter = { deletedAt: null };
          applySpaceFieldMap(ctx, space, patchAfter);
          ctx.recordEvent({
            options: effectiveOpts,
            action: "space.restored",
            entityType: "space",
            entityId: space.id,
            summary: `Restored the Space "${space.name}"`,
            patchBefore,
            patchAfter,
          });
          for (const entry of itemsToPruneLabels) {
            ctx.updateItem(entry.id, { labelIds: entry.nextLabelIds }, effectiveOpts);
          }
          return {
            entityType: "space",
            id: space.id,
            title: space.name,
            warnings: [],
            ...(itemsToPruneLabels.length > 0 && effectiveBatchId
              ? { batchId: effectiveBatchId }
              : {}),
          };
        }

        case "item": {
          const requestedItem = getItemRaw(ctx, input.id);
          if (!requestedItem) {
            throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
          }
          if (requestedItem.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `"${requestedItem.title}" is already active, not in the Trash.`,
            );
          }

          // When restoring a subtask with `includeParent`, walk up soft-deleted ancestors to restore the root first
          let rootItem = requestedItem;
          const extraChainToRestore: Item[] = [];
          if (input.includeParent && requestedItem.parentId !== null) {
            const chain: Item[] = [requestedItem];
            const seen = new Set<string>([requestedItem.id]);
            let curParentId: string | null = requestedItem.parentId;
            while (curParentId && !seen.has(curParentId)) {
              seen.add(curParentId);
              const parentRaw = getItemRaw(ctx, curParentId);
              if (!parentRaw || parentRaw.deletedAt === null) break;
              chain.push(parentRaw);
              curParentId = parentRaw.parentId;
            }
            chain.reverse(); // topmost soft-deleted ancestor first
            const top = chain[0];
            if (top && top.id !== requestedItem.id) {
              rootItem = top;
              extraChainToRestore.push(...chain.slice(1));
            }
          }

          const coDeletedSubtasks = findCoDeletedSubtasks(ctx, rootItem.id);
          const willRestoreMultiple =
            coDeletedSubtasks.length > 0 || extraChainToRestore.length > 0;
          const effectiveBatchId = willRestoreMultiple
            ? (options.batchId ?? randomUUID())
            : (options.batchId ?? null);
          const effectiveOpts: MutationOptions = effectiveBatchId
            ? { ...options, batchId: effectiveBatchId }
            : options;

          const warnings: string[] = [];
          restoreSingleItemRecord(ctx, rootItem, effectiveOpts, warnings);

          const restoredIds = new Set<string>([rootItem.id]);
          let restoredSubtaskCount = 0;

          // Build ordered list of descendants to restore (co-deleted subtasks + any requested ancestor chain)
          const pendingDescendants: Item[] = [...coDeletedSubtasks];
          for (const extra of extraChainToRestore) {
            if (!pendingDescendants.some((d) => d.id === extra.id)) {
              pendingDescendants.push(extra);
            }
          }

          for (const sub of pendingDescendants) {
            if (restoredIds.has(sub.id)) continue;
            const freshSub = getItemRaw(ctx, sub.id);
            if (!freshSub || freshSub.deletedAt === null) continue;
            try {
              const subWarnings: string[] = [];
              restoreSingleItemRecord(ctx, freshSub, effectiveOpts, subWarnings);
              restoredIds.add(freshSub.id);
              restoredSubtaskCount += 1;
              for (const w of subWarnings) {
                warnings.push(`For subtask "${freshSub.title}": ${w}`);
              }
            } catch (err) {
              if (err instanceof B4WorkError) {
                warnings.push(`Subtask "${freshSub.title}" couldn't be restored: ${err.message}`);
              } else {
                throw err;
              }
            }
          }

          return {
            entityType: "item",
            id: rootItem.id,
            title: rootItem.title,
            warnings,
            ...(restoredSubtaskCount > 0 ? { restoredSubtaskCount } : {}),
            ...(willRestoreMultiple && effectiveBatchId ? { batchId: effectiveBatchId } : {}),
          };
        }

        case "page": {
          const page = getPageRaw(ctx, input.id);
          if (!page) {
            throw new B4WorkError("NOT_FOUND", `Page not found: ${input.id}`);
          }
          if (page.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `"${page.title}" is already active, not in the Trash.`,
            );
          }
          if (page.spaceId !== null && !ctx.getSpace(page.spaceId)) {
            throw new B4WorkError(
              "CONFLICT",
              `Can't restore "${page.title}" while its Space is in the Trash. Restore its Space first.`,
            );
          }
          assertPagesEnabledForScope(ctx, page.spaceId);

          if (page.kind === "daily_log" && page.dateKey) {
            const existingLog = ctx.conn.db
              .prepare(
                `SELECT id FROM pages
               WHERE kind = 'daily_log'
                 AND date_key = ?
                 AND ((space_id IS NULL AND ? IS NULL) OR space_id = ?)
                 AND deleted_at IS NULL
                 AND id != ?
               LIMIT 1`,
              )
              .get(page.dateKey, page.spaceId, page.spaceId, page.id) as { id: string } | undefined;
            if (existingLog) {
              throw new B4WorkError(
                "CONFLICT",
                `Can't restore this daily log because there is already a daily log for ${page.dateKey}.`,
              );
            }
          }

          const warnings: string[] = [];
          const patchBefore: Record<string, unknown> = { deletedAt: page.deletedAt };
          const patchAfter: Record<string, unknown> = { deletedAt: null };
          // Keep the link when the item is in Trash (just as an active page keeps its link when
          // its item is deleted); only clear it if the item record is gone completely.
          if (page.linkedItemId && !getItemRaw(ctx, page.linkedItemId)) {
            patchBefore.linkedItemId = page.linkedItemId;
            patchAfter.linkedItemId = null;
            warnings.push("It belonged to a deleted item. It belongs to no item now.");
          }

          applyPageFieldMap(ctx, page, patchAfter);
          ctx.recordEvent({
            options,
            action: "page.restored",
            entityType: "page",
            entityId: page.id,
            summary: `Restored page "${page.title}"`,
            patchBefore,
            patchAfter,
          });
          return { entityType: "page", id: page.id, title: page.title, warnings };
        }

        case "habit": {
          const habit = getHabitRaw(ctx, input.id);
          if (!habit) {
            throw new B4WorkError("NOT_FOUND", `Habit not found: ${input.id}`);
          }
          if (habit.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `"${habit.title}" is already active, not in the Trash.`,
            );
          }
          if (habit.spaceId !== null && !ctx.getSpace(habit.spaceId)) {
            throw new B4WorkError(
              "CONFLICT",
              `Can't restore "${habit.title}" while its Space is in the Trash. Restore its Space first.`,
            );
          }
          assertHabitsEnabledForScope(ctx, habit.spaceId);

          const patchBefore = { deletedAt: habit.deletedAt };
          const patchAfter = { deletedAt: null };
          applyHabitFieldMap(ctx, habit, patchAfter);
          ctx.recordEvent({
            options,
            action: "habit.restored",
            entityType: "habit",
            entityId: habit.id,
            summary: `Restored habit "${habit.title}"`,
            patchBefore,
            patchAfter,
          });
          return { entityType: "habit", id: habit.id, title: habit.title, warnings: [] };
        }

        case "list": {
          const list = getListRaw(ctx, input.id);
          if (!list) {
            throw new B4WorkError("NOT_FOUND", `List not found: ${input.id}`);
          }
          if (list.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `"${list.name}" is already active, not in the Trash.`,
            );
          }
          if (!ctx.getSpace(list.spaceId)) {
            throw new B4WorkError(
              "CONFLICT",
              `Can't restore "${list.name}" while its Space is in the Trash. Restore its Space first.`,
            );
          }
          const slugCollision = ctx.conn.db
            .prepare(
              "SELECT id FROM lists WHERE space_id = ? AND slug = ? AND deleted_at IS NULL AND id != ? LIMIT 1",
            )
            .get(list.spaceId, list.slug, list.id) as { id: string } | undefined;
          if (slugCollision) {
            throw new B4WorkError(
              "CONFLICT",
              `Can't restore "${list.name}": another list in this Space already uses that address ("${list.slug}").`,
            );
          }

          const itemsDeletedWithList = findItemsDeletedWithListDelete(ctx, list.id, list.spaceId);
          const itemsToRelink = findItemsDetachedWithListDelete(ctx, list.id, list.spaceId);
          const willTouchItems = itemsDeletedWithList.length > 0 || itemsToRelink.length > 0;
          const effectiveBatchId = willTouchItems
            ? (options.batchId ?? randomUUID())
            : (options.batchId ?? null);
          const effectiveOpts: MutationOptions = effectiveBatchId
            ? { ...options, batchId: effectiveBatchId }
            : options;

          const patchBefore = { deletedAt: list.deletedAt };
          const patchAfter = { deletedAt: null };
          applyListFieldMap(ctx, list, patchAfter);
          ctx.recordEvent({
            options: effectiveOpts,
            action: "list.restored",
            entityType: "list",
            entityId: list.id,
            summary: `Restored list "${list.name}"`,
            patchBefore,
            patchAfter,
          });

          const warnings: string[] = [];
          let restoredItemCount = 0;
          for (const trashedItem of itemsDeletedWithList) {
            const fresh = getItemRaw(ctx, trashedItem.id);
            if (!fresh || fresh.deletedAt === null) continue;
            try {
              const itemWarnings: string[] = [];
              restoreSingleItemRecord(ctx, fresh, effectiveOpts, itemWarnings);
              restoredItemCount += 1;
              for (const w of itemWarnings) {
                warnings.push(`For "${fresh.title}": ${w}`);
              }
            } catch (err) {
              if (err instanceof B4WorkError) {
                warnings.push(`Item "${fresh.title}" couldn't be restored: ${err.message}`);
              } else {
                throw err;
              }
            }
          }

          let relinkedItemCount = restoredItemCount;
          for (const itemId of itemsToRelink) {
            const current = ctx.getItem(itemId);
            if (!current || current.spaceId !== list.spaceId) {
              continue;
            }
            if ((current.listId ?? null) !== null && current.listId !== list.id) {
              continue;
            }
            ctx.updateItem(itemId, { listId: list.id }, effectiveOpts);
            relinkedItemCount += 1;
          }

          return {
            entityType: "list",
            id: list.id,
            title: list.name,
            warnings,
            ...(relinkedItemCount > 0 ? { relinkedItemCount } : {}),
            ...(relinkedItemCount > 0 && effectiveBatchId ? { batchId: effectiveBatchId } : {}),
          };
        }

        case "cycle": {
          const cycle = getCycleRaw(ctx, input.id);
          if (!cycle) {
            throw new B4WorkError("NOT_FOUND", `Cycle not found: ${input.id}`);
          }
          if (cycle.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `"${cycle.name}" is already active, not in the Trash.`,
            );
          }
          if (!ctx.getSpace(cycle.spaceId)) {
            throw new B4WorkError(
              "CONFLICT",
              `Can't restore "${cycle.name}" while its Space is in the Trash. Restore its Space first.`,
            );
          }
          ctx.assertModuleEnabled("cycles", cycle.spaceId);

          const itemsToRelink = findItemsDetachedWithCycleDelete(ctx, cycle.id, cycle.spaceId);
          const willRelink = itemsToRelink.length > 0;
          const effectiveBatchId = willRelink
            ? (options.batchId ?? randomUUID())
            : (options.batchId ?? null);
          const effectiveOpts: MutationOptions = effectiveBatchId
            ? { ...options, batchId: effectiveBatchId }
            : options;

          const patchBefore = { deletedAt: cycle.deletedAt };
          const patchAfter = { deletedAt: null };
          applyCycleFieldMap(ctx, cycle, patchAfter);
          ctx.recordEvent({
            options: effectiveOpts,
            action: "cycle.restored",
            entityType: "cycle",
            entityId: cycle.id,
            summary: `Restored cycle "${cycle.name}"`,
            patchBefore,
            patchAfter,
          });

          let relinkedItemCount = 0;
          for (const itemId of itemsToRelink) {
            const current = ctx.getItem(itemId);
            if (!current || current.spaceId !== cycle.spaceId || current.cycleId !== null) {
              continue;
            }
            ctx.updateItem(itemId, { cycleId: cycle.id }, effectiveOpts);
            relinkedItemCount += 1;
          }

          return {
            entityType: "cycle",
            id: cycle.id,
            title: cycle.name,
            warnings: [],
            ...(relinkedItemCount > 0 ? { relinkedItemCount } : {}),
            ...(relinkedItemCount > 0 && effectiveBatchId ? { batchId: effectiveBatchId } : {}),
          };
        }
      }
    } catch (err) {
      if (err instanceof B4WorkError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE constraint failed")) {
        throw new B4WorkError(
          "CONFLICT",
          "Can't put this back: something else with the same name or date is already there.",
        );
      }
      throw err;
    }
  });
}

function findLatestDeleteBatchId(
  ctx: CoreContext,
  entityType: "item" | "cycle" | "list",
  entityId: string,
): string | null {
  const rows =
    entityType === "list"
      ? (ctx.conn.db
          .prepare(
            `SELECT seq, batch_id FROM event_log
             WHERE entity_type IN ('list', 'project') AND entity_id = ?
               AND (action IN ('list.deleted', 'project.deleted')
                    OR (action = 'event.undone'
                        AND json_extract(patch_after_json, '$.deletedAt') IS NOT NULL))
             ORDER BY seq DESC`,
          )
          .all(entityId) as Array<{ seq: number; batch_id: string | null }>)
      : (ctx.conn.db
          .prepare(
            `SELECT seq, batch_id FROM event_log
             WHERE entity_type = ? AND entity_id = ?
               AND (action = ?
                    OR (action = 'event.undone'
                        AND json_extract(patch_after_json, '$.deletedAt') IS NOT NULL))
             ORDER BY seq DESC`,
          )
          .all(
            entityType,
            entityId,
            entityType === "item" ? "item.deleted" : "cycle.deleted",
          ) as Array<{ seq: number; batch_id: string | null }>);
  for (const row of rows) {
    if (isUndone(ctx, row.seq)) continue;
    return row.batch_id ?? null;
  }
  return null;
}

/**
 * Finds soft-deleted descendants of `parentId` that were deleted together with `parentId`
 * in the same deletion batch, returned in parent-first depth order.
 */
function findCoDeletedSubtasks(ctx: CoreContext, parentId: string): Item[] {
  const parentBatchId = findLatestDeleteBatchId(ctx, "item", parentId);
  if (!parentBatchId) return [];

  const descendants: Item[] = [];
  const queue: string[] = [parentId];
  const visited = new Set<string>([parentId]);
  const selectChildren = ctx.conn.db.prepare(
    "SELECT id FROM items WHERE parent_id = ? AND deleted_at IS NOT NULL ORDER BY position ASC, created_at ASC",
  );

  while (queue.length > 0) {
    const curId = queue.shift();
    if (!curId) break;
    const childRows = selectChildren.all(curId) as Array<{ id: string }>;
    for (const row of childRows) {
      if (visited.has(row.id)) continue;
      visited.add(row.id);
      if (findLatestDeleteBatchId(ctx, "item", row.id) !== parentBatchId) continue;
      const item = getItemRaw(ctx, row.id);
      if (!item || item.deletedAt === null) continue;
      descendants.push(item);
      queue.push(row.id);
    }
  }
  return descendants;
}

function findItemsDeletedWithListDelete(ctx: CoreContext, listId: string, spaceId: string): Item[] {
  const deleteBatchId = findLatestDeleteBatchId(ctx, "list", listId);
  if (!deleteBatchId) return [];

  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, entity_id
       FROM event_log
       WHERE batch_id = ?
         AND entity_type = 'item'
         AND (action = 'item.deleted'
              OR (action = 'event.undone'
                  AND json_extract(patch_after_json, '$.deletedAt') IS NOT NULL))
       ORDER BY seq ASC`,
    )
    .all(deleteBatchId) as Array<{ seq: number; entity_id: string }>;

  const candidates = new Map<string, Item>();
  for (const row of rows) {
    if (candidates.has(row.entity_id) || isUndone(ctx, row.seq)) continue;
    if (findLatestDeleteBatchId(ctx, "item", row.entity_id) !== deleteBatchId) continue;
    const raw = getItemRaw(ctx, row.entity_id);
    if (!raw || raw.deletedAt === null || raw.spaceId !== spaceId) continue;
    if (raw.listId !== listId) continue;
    candidates.set(raw.id, raw);
  }
  if (candidates.size === 0) return [];

  // Order parents before subtasks so parent links stay intact on restore.
  const depthOf = (item: Item): number => {
    let depth = 0;
    let cur = item.parentId;
    const seen = new Set<string>([item.id]);
    while (cur && candidates.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      depth += 1;
      cur = candidates.get(cur)?.parentId ?? null;
    }
    return depth;
  };
  return Array.from(candidates.values()).sort((a, b) => {
    const d = depthOf(a) - depthOf(b);
    if (d !== 0) return d;
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  });
}

function findItemsDetachedWithListDelete(
  ctx: CoreContext,
  listId: string,
  spaceId: string,
): string[] {
  const deleteBatchId = findLatestDeleteBatchId(ctx, "list", listId);
  if (!deleteBatchId) return [];

  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, entity_id, patch_before_json, patch_after_json
       FROM event_log
       WHERE batch_id = ? AND entity_type = 'item' AND action IN ('item.updated', 'event.undone')
       ORDER BY seq ASC`,
    )
    .all(deleteBatchId) as Array<{
    seq: number;
    entity_id: string;
    patch_before_json: string | null;
    patch_after_json: string | null;
  }>;

  const itemIds: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.entity_id) || isUndone(ctx, row.seq)) continue;
    const before = row.patch_before_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
      : null;
    const after = row.patch_after_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
      : null;
    const detachedList =
      (before?.listId === listId && after?.listId === null) ||
      (before?.projectId === listId && after?.projectId === null);
    if (!detachedList) continue;
    const current = ctx.getItem(row.entity_id);
    if (!current || current.spaceId !== spaceId || (current.listId ?? null) !== null) continue;
    seen.add(row.entity_id);
    itemIds.push(row.entity_id);
  }
  return itemIds;
}

/**
 * Finds active item IDs in `spaceId` whose `cycleId` was cleared in the same batch that deleted
 * `cycleId`, and that are still in no other cycle.
 */
function findItemsDetachedWithCycleDelete(
  ctx: CoreContext,
  cycleId: string,
  spaceId: string,
): string[] {
  const deleteBatchId = findLatestDeleteBatchId(ctx, "cycle", cycleId);
  if (!deleteBatchId) return [];

  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, entity_id, patch_before_json, patch_after_json
       FROM event_log
       WHERE batch_id = ? AND entity_type = 'item' AND action IN ('item.updated', 'event.undone')
       ORDER BY seq ASC`,
    )
    .all(deleteBatchId) as Array<{
    seq: number;
    entity_id: string;
    patch_before_json: string | null;
    patch_after_json: string | null;
  }>;

  const itemIds: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.entity_id) || isUndone(ctx, row.seq)) continue;
    const before = row.patch_before_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
      : null;
    const after = row.patch_after_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
      : null;
    if (before?.cycleId !== cycleId || after?.cycleId !== null) continue;
    const current = ctx.getItem(row.entity_id);
    if (!current || current.spaceId !== spaceId || current.cycleId !== null) continue;
    seen.add(row.entity_id);
    itemIds.push(row.entity_id);
  }
  return itemIds;
}

function restoreSingleItemRecord(
  ctx: CoreContext,
  item: Item,
  options: MutationOptions,
  warnings: string[],
): void {
  const inboxListId = readInboxListId(ctx);
  if (
    inboxListId &&
    item.listId === inboxListId &&
    item.scheduledFor === null &&
    item.waitingOn !== "date"
  ) {
    ctx.assertModuleEnabled("intake");
  }
  if (item.spaceId !== null && !ctx.getSpace(item.spaceId)) {
    throw new B4WorkError(
      "CONFLICT",
      `Can't restore "${item.title}" while its Space is in the Trash. Restore its Space first.`,
    );
  }
  if (item.externalRef !== null) {
    const extCollision = ctx.conn.db
      .prepare(
        "SELECT id FROM items WHERE source = ? AND external_ref = ? AND deleted_at IS NULL AND id != ? LIMIT 1",
      )
      .get(item.source, item.externalRef, item.id) as { id: string } | undefined;
    if (extCollision) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't put "${item.title}" back because another active item already came from the same source (${item.externalRef}).`,
      );
    }
  }
  assertNoRecurringOccurrenceConflict(ctx, item);

  const patchBefore: Record<string, unknown> = { deletedAt: item.deletedAt };
  const patchAfter: Record<string, unknown> = { deletedAt: null };

  // 1) Validate/heal statusId + keep status-group <-> completedAt & waitingOn invariants intact
  let resolvedStatus =
    item.spaceId !== null && item.statusId ? getStatus(ctx, item.statusId) : null;
  if (item.spaceId !== null && (!resolvedStatus || resolvedStatus.spaceId !== item.spaceId)) {
    const statuses = listStatuses(ctx, item.spaceId);
    const fallback =
      statuses.find((s) => s.isDefault && s.group !== "done" && s.group !== "canceled") ??
      statuses.find((s) => s.group !== "done" && s.group !== "canceled") ??
      statuses[0] ??
      null;
    resolvedStatus = fallback;
    patchBefore.statusId = item.statusId;
    patchAfter.statusId = fallback?.id ?? null;
    warnings.push(
      fallback ? `Its status is gone, so it's in "${fallback.name}" now.` : "Its status is gone.",
    );
  }
  if (resolvedStatus) {
    if (resolvedStatus.group === "done" && !item.completedAt) {
      patchBefore.completedAt = item.completedAt;
      patchAfter.completedAt = ctx.nowIso();
    } else if (resolvedStatus.group !== "done" && item.completedAt) {
      patchBefore.completedAt = item.completedAt;
      patchAfter.completedAt = null;
    }
    if (resolvedStatus.group === "done" || resolvedStatus.group === "canceled") {
      if (item.waitingOn !== null) {
        patchBefore.waitingOn = item.waitingOn;
        patchAfter.waitingOn = null;
      }
      if (item.waitingNote !== null) {
        patchBefore.waitingNote = item.waitingNote;
        patchAfter.waitingNote = null;
      }
      if ("waitingSince" in item.meta) {
        const { waitingSince: _omitWaitingSince, ...cleanedMeta } = item.meta;
        patchBefore.meta = item.meta;
        patchAfter.meta = cleanedMeta;
      }
    }
  }

  // Keep scheduledFor <-> waitingOn="date" mutual exclusion intact on restore (the day counts)
  const restoredWaitingOn = "waitingOn" in patchAfter ? patchAfter.waitingOn : item.waitingOn;
  if (item.scheduledFor !== null && restoredWaitingOn === "date") {
    patchBefore.waitingOn = item.waitingOn;
    patchAfter.waitingOn = null;
    if (item.waitingNote !== null) {
      patchBefore.waitingNote = item.waitingNote;
      patchAfter.waitingNote = null;
    }
    if ("waitingSince" in item.meta) {
      const { waitingSince: _omitWaitingSince, ...cleanedMeta } = item.meta;
      patchBefore.meta = item.meta;
      patchAfter.meta = cleanedMeta;
    }
  }

  // 2) Heal parentId if parent is missing/deleted, would create a parent cycle, or moved to another Space
  if (item.parentId !== null) {
    let parentValid = false;
    try {
      assertValidParent(ctx, item.id, item.parentId);
      parentValid = true;
    } catch {
      parentValid = false;
    }
    const liveParent = parentValid ? ctx.getItem(item.parentId) : null;
    if (!parentValid || !liveParent) {
      const parentRaw = getItemRaw(ctx, item.parentId);
      patchBefore.parentId = item.parentId;
      patchAfter.parentId = null;
      if (parentRaw && parentRaw.deletedAt !== null) {
        warnings.push(
          `It was a subtask of "${parentRaw.title}", which is in the trash. It's an item of its own now.`,
        );
      } else if (parentRaw) {
        warnings.push(
          `It was a subtask of "${parentRaw.title}", which isn't available. It's an item of its own now.`,
        );
      } else {
        warnings.push("Its parent item is gone, so it's an item of its own now.");
      }
    } else if (liveParent.spaceId !== item.spaceId) {
      patchBefore.parentId = item.parentId;
      patchAfter.parentId = null;
      warnings.push(
        liveParent.spaceId === null
          ? `It was a subtask of "${liveParent.title}", which left this Space. It's an item of its own now.`
          : `It was a subtask of "${liveParent.title}", which moved to another Space. It's an item of its own now.`,
      );
    }
  }

  // 2b) Strict Space -> List invariant: Space items must reference a live list in the same Space
  if (item.spaceId === null) {
    if (item.listId !== null && item.listId !== undefined) {
      patchBefore.listId = item.listId;
      patchAfter.listId = null;
    }
  } else {
    const list = item.listId ? getListRaw(ctx, item.listId) : null;
    const listValid = Boolean(list) && list?.deletedAt === null && list?.spaceId === item.spaceId;
    if (!listValid) {
      const fallback = ctx.getDefaultListForSpace(item.spaceId);
      patchBefore.listId = item.listId ?? null;
      patchAfter.listId = fallback?.id ?? null;
      if (fallback) {
        if (list) {
          warnings.push(`Its list "${list.name}" is gone, so it's in "${fallback.name}" now.`);
        } else if (item.listId) {
          warnings.push(`Its list is gone, so it's in "${fallback.name}" now.`);
        }
      }
    }
  }

  // 3) Heal cycleId if cycle is deleted/cross-Space or Cycles disabled in Space
  if (item.cycleId !== null) {
    const cycle = getCycleRaw(ctx, item.cycleId);
    const cycleValid =
      Boolean(cycle) &&
      cycle?.deletedAt === null &&
      item.spaceId !== null &&
      cycle?.spaceId === item.spaceId &&
      ctx.isModuleEnabled("cycles", item.spaceId);
    if (!cycleValid) {
      patchBefore.cycleId = item.cycleId;
      patchAfter.cycleId = null;
      if (
        cycle &&
        cycle.deletedAt === null &&
        item.spaceId !== null &&
        !ctx.isModuleEnabled("cycles", item.spaceId)
      ) {
        warnings.push("Cycles are off here, so it's in no cycle.");
      } else if (cycle) {
        warnings.push(`Its cycle "${cycle.name}" is gone, so it's in no cycle.`);
      } else {
        warnings.push("Its cycle is gone, so it's in no cycle.");
      }
    }
  }

  // 4) Prune deleted or cross-Space labels
  if (item.labelIds.length > 0) {
    const filtered = filterValidLabelsForSpaceMove(ctx, item.labelIds, item.spaceId);
    if (filtered.length !== item.labelIds.length) {
      const keptSet = new Set(filtered);
      const removedIds = item.labelIds.filter((lid) => !keptSet.has(lid));
      const labelRows = ctx.conn.db
        .prepare(
          `SELECT id, name FROM labels WHERE id IN (${removedIds.map(() => "?").join(", ")})`,
        )
        .all(...removedIds) as Array<{ id: string; name: string }>;
      const nameById = new Map(labelRows.map((r) => [r.id, r.name]));
      const removedNames = removedIds
        .map((lid) => nameById.get(lid))
        .filter((n): n is string => Boolean(n));
      patchBefore.labelIds = item.labelIds;
      patchAfter.labelIds = filtered;
      if (removedNames.length === 1) {
        warnings.push(`The label "${removedNames[0]}" is gone.`);
      } else if (removedNames.length > 1) {
        const quoted = removedNames.map((n) => `"${n}"`);
        warnings.push(`The labels ${new Intl.ListFormat("en").format(quoted)} are gone.`);
      } else {
        warnings.push(
          `${countOf(removedIds.length, "label")} ${removedIds.length === 1 ? "is" : "are"} gone.`,
        );
      }
    }
  }

  // 5) Enforce dependency acyclicity against current graph
  if (item.blockedByIds.length > 0) {
    assertNoDependencyCycle(ctx, item.id, item.blockedByIds);
  }

  // 6) Keep compacted short keys in place between original neighbors, but heal any long (>8-char),
  // colliding, or cross-status key cleanly to the end of the target column.
  const restoredStatusId =
    "statusId" in patchAfter ? ((patchAfter.statusId as string | null) ?? null) : item.statusId;
  const statusChangedOnRestore = "statusId" in patchAfter && restoredStatusId !== item.statusId;
  const hasPositionCollision = Boolean(
    ctx.conn.db
      .prepare(
        `SELECT 1 FROM items
         WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL AND id != ? AND position = ?
         LIMIT 1`,
      )
      .get(item.spaceId, restoredStatusId, item.id, item.position),
  );
  if (item.position.length > 8 || statusChangedOnRestore || hasPositionCollision) {
    patchBefore.position = item.position;
    patchAfter.position = nextPositionInBucket(ctx, item.spaceId, restoredStatusId, item.id);
  }

  const currentMeta =
    "meta" in patchAfter ? (patchAfter.meta as Record<string, unknown>) : item.meta;
  if ("_canceledByConnector" in currentMeta) {
    const { _canceledByConnector: _omitCanceledByConnector, ...cleanedMeta } = currentMeta;
    patchBefore.meta = item.meta;
    patchAfter.meta = cleanedMeta;
  }

  applyItemFieldMap(ctx, item, patchAfter);
  ctx.recordEvent({
    options,
    action: "item.restored",
    entityType: "item",
    entityId: item.id,
    summary: `Restored ${item.type} "${item.title}"`,
    patchBefore,
    patchAfter,
  });
}

/**
 * Restores a soft-deleted external item (and any subtasks deleted in the same batch) ONLY when
 * an external connector (such as `.ics` calendar import) put it into Trash (`_canceledByConnector`).
 * Items deleted by a human always stay in the Trash.
 */
export function restoreConnectorCanceledItem(
  ctx: CoreContext,
  itemId: string,
  options: MutationOptions = {},
): Item | null {
  return ctx.conn.transaction(() => {
    const item = getItemRaw(ctx, itemId);
    if (
      !item ||
      item.deletedAt === null ||
      item.meta._canceledByConnector !== true ||
      item.completedAt !== null ||
      item.archivedAt !== null
    ) {
      return null;
    }
    if (item.spaceId !== null && !ctx.getSpace(item.spaceId)) {
      return null;
    }
    const coDeletedSubtasks = findCoDeletedSubtasks(ctx, item.id);
    const warnings: string[] = [];
    restoreSingleItemRecord(ctx, item, options, warnings);
    for (const sub of coDeletedSubtasks) {
      const freshSub = getItemRaw(ctx, sub.id);
      if (!freshSub || freshSub.deletedAt === null) continue;
      try {
        restoreSingleItemRecord(ctx, freshSub, options, warnings);
      } catch {
        // Leave any conflicted subtask in Trash rather than failing the calendar re-sync.
      }
    }
    return ctx.getItem(item.id);
  });
}

// ---------------------------------------------------------------------------
// Permanent Purge ("Delete for good") — Human-Only
// ---------------------------------------------------------------------------

function jsonContainsAnyId(value: unknown, ids: ReadonlySet<string>): boolean {
  if (typeof value === "string") return ids.has(value);
  if (Array.isArray(value)) return value.some((entry) => jsonContainsAnyId(entry, ids));
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      jsonContainsAnyId(entry, ids),
    );
  }
  return false;
}

function collectEventSeqsForEntities(
  ctx: CoreContext,
  pairs: ReadonlyArray<{ entityType: string; ids: readonly string[] }>,
): Set<number> {
  const seqs = new Set<number>();
  const stmt = ctx.conn.db.prepare(
    `SELECT seq FROM event_log
     WHERE entity_type = ? AND entity_id IN (SELECT value FROM json_each(?))`,
  );
  for (const { entityType, ids } of pairs) {
    if (ids.length === 0) continue;
    const rows = stmt.all(entityType, JSON.stringify(ids)) as Array<{ seq: number }>;
    for (const r of rows) seqs.add(r.seq);
  }
  return seqs;
}

function deleteEventsBySeqs(
  ctx: CoreContext,
  initialSeqs: ReadonlySet<number>,
  candidateFiles: Set<string>,
): void {
  const allSeqs = new Set<number>(initialSeqs);
  if (allSeqs.size === 0) return;

  // Expand to include any `event.undone` chain pointing at these seqs so no FK reference remains.
  const findDependents = ctx.conn.db.prepare(
    "SELECT seq FROM event_log WHERE undoes_seq IN (SELECT value FROM json_each(?))",
  );
  let frontier = Array.from(allSeqs);
  while (frontier.length > 0) {
    const rows = findDependents.all(JSON.stringify(frontier)) as Array<{ seq: number }>;
    const next: number[] = [];
    for (const r of rows) {
      if (!allSeqs.has(r.seq)) {
        allSeqs.add(r.seq);
        next.push(r.seq);
      }
    }
    frontier = next;
  }

  const seqJson = JSON.stringify(Array.from(allSeqs));
  const textRows = ctx.conn.db
    .prepare(
      `SELECT summary, patch_before_json, patch_after_json
       FROM event_log
       WHERE seq IN (SELECT value FROM json_each(?))`,
    )
    .all(seqJson) as Array<{
    summary: string;
    patch_before_json: string | null;
    patch_after_json: string | null;
  }>;
  for (const r of textRows) {
    extractStoredFileNames(r.summary, candidateFiles);
    extractStoredFileNames(r.patch_before_json, candidateFiles);
    extractStoredFileNames(r.patch_after_json, candidateFiles);
  }

  ctx.conn.db
    .prepare(
      `UPDATE event_log SET undoes_seq = NULL
       WHERE seq IN (SELECT value FROM json_each(?))
          OR undoes_seq IN (SELECT value FROM json_each(?))`,
    )
    .run(seqJson, seqJson);
  ctx.conn.db
    .prepare("DELETE FROM event_log WHERE seq IN (SELECT value FROM json_each(?))")
    .run(seqJson);
}

function purgeMatchingProposals(
  ctx: CoreContext,
  entityIds: ReadonlySet<string>,
  spaceIds: ReadonlySet<string>,
  candidateFiles: Set<string>,
): string[] {
  if (entityIds.size === 0 && spaceIds.size === 0) return [];
  const rows = ctx.conn.db
    .prepare(
      "SELECT id, space_id, based_on_item_id, status, title, payload_json, result_json FROM proposals",
    )
    .all() as Array<{
    id: string;
    space_id: string | null;
    based_on_item_id: string | null;
    status: string;
    title: string;
    payload_json: string;
    result_json: string | null;
  }>;

  const toDelete: string[] = [];
  for (const row of rows) {
    const matchesSpace = row.space_id !== null && spaceIds.has(row.space_id);
    const matchesBasedOn = row.based_on_item_id !== null && entityIds.has(row.based_on_item_id);
    const payload = safeJsonParse<unknown>(row.payload_json, null);
    const result = row.result_json ? safeJsonParse<unknown>(row.result_json, null) : null;
    const matchesEntity =
      jsonContainsAnyId(payload, entityIds) || jsonContainsAnyId(result, entityIds);
    if (!matchesSpace && !matchesBasedOn && !matchesEntity) continue;

    // If a pending bulk proposal targets surviving items alongside a purged item, strip only the
    // purged item IDs instead of discarding the rest of the pending request (unless the proposal's
    // own Space or `based_on_item_id` provenance is being purged).
    if (
      !matchesSpace &&
      !matchesBasedOn &&
      row.status === "pending" &&
      payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      Array.isArray((payload as Record<string, unknown>).ids)
    ) {
      const rec = payload as Record<string, unknown>;
      const rawIds = rec.ids as unknown[];
      const keptIds = rawIds.filter((id) => typeof id !== "string" || !entityIds.has(id));
      if (keptIds.length > 0 && keptIds.length < rawIds.length) {
        const nextPayload = { ...rec, ids: keptIds };
        ctx.conn.db
          .prepare("UPDATE proposals SET payload_json = ? WHERE id = ?")
          .run(JSON.stringify(nextPayload), row.id);
        continue;
      }
    }

    extractStoredFileNames(row.title, candidateFiles);
    extractStoredFileNames(row.payload_json, candidateFiles);
    extractStoredFileNames(row.result_json, candidateFiles);
    toDelete.push(row.id);
  }

  if (toDelete.length > 0) {
    ctx.conn.db
      .prepare("DELETE FROM proposals WHERE id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(toDelete));
  }
  return toDelete;
}

function prunePinnedEntries(
  ctx: CoreContext,
  purgedItemIds: ReadonlySet<string>,
  purgedPageIds: ReadonlySet<string>,
): void {
  if (purgedItemIds.size === 0 && purgedPageIds.size === 0) return;
  const row = ctx.conn.db
    .prepare("SELECT value_json FROM app_state WHERE key = 'pinned_entries'")
    .get() as { value_json: string } | undefined;
  if (!row) return;
  const parsed = safeJsonParse<unknown>(row.value_json, null);
  if (!Array.isArray(parsed)) return;
  const next = parsed.filter((entry) => {
    if (!entry || typeof entry !== "object") return true;
    const rec = entry as Record<string, unknown>;
    if (rec.entityType === "item" && typeof rec.id === "string" && purgedItemIds.has(rec.id)) {
      return false;
    }
    if (rec.entityType === "page" && typeof rec.id === "string" && purgedPageIds.has(rec.id)) {
      return false;
    }
    return true;
  });
  if (next.length !== parsed.length) {
    ctx.conn.db
      .prepare("UPDATE app_state SET value_json = ?, updated_at = ? WHERE key = 'pinned_entries'")
      .run(JSON.stringify(next), ctx.nowIso());
  }
}

function pruneTodayOrder(ctx: CoreContext, purgedItemIds: ReadonlySet<string>): void {
  if (purgedItemIds.size === 0) return;
  const row = ctx.conn.db
    .prepare("SELECT value_json FROM app_state WHERE key = 'today_order'")
    .get() as { value_json: string } | undefined;
  if (!row) return;
  const parsed = safeJsonParse<unknown>(row.value_json, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  let changed = false;
  const next: Record<string, Record<string, string>> = {};
  for (const [dateKey, bucket] of Object.entries(parsed as Record<string, unknown>)) {
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
    const filtered: Record<string, string> = {};
    for (const [id, pos] of Object.entries(bucket as Record<string, unknown>)) {
      if (purgedItemIds.has(id)) {
        changed = true;
        continue;
      }
      if (typeof pos === "string") filtered[id] = pos;
    }
    if (Object.keys(filtered).length > 0) next[dateKey] = filtered;
  }
  if (changed) {
    ctx.conn.db
      .prepare("UPDATE app_state SET value_json = ?, updated_at = ? WHERE key = 'today_order'")
      .run(JSON.stringify(next), ctx.nowIso());
  }
}

function pruneTodayEventLog(
  ctx: CoreContext,
  purgedItemIds: ReadonlySet<string>,
  purgedSpaceIds: ReadonlySet<string>,
  eventSeqsToDelete: Set<number>,
): void {
  if (purgedItemIds.size === 0 && purgedSpaceIds.size === 0) return;
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, id, action, summary, patch_before_json, patch_after_json
       FROM event_log
       WHERE entity_type = 'today'`,
    )
    .all() as Array<{
    seq: number;
    id: string;
    action: string;
    summary: string;
    patch_before_json: string | null;
    patch_after_json: string | null;
  }>;

  const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);

  const upd = ctx.conn.db.prepare(
    "UPDATE event_log SET summary = ?, patch_before_json = ?, patch_after_json = ? WHERE seq = ?",
  );

  for (const row of rows) {
    const before = row.patch_before_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
      : null;
    const after = row.patch_after_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
      : null;

    const beforeSpaceId = typeof before?.spaceId === "string" ? before.spaceId : null;
    const afterSpaceId = typeof after?.spaceId === "string" ? after.spaceId : null;
    if (
      (beforeSpaceId !== null && purgedSpaceIds.has(beforeSpaceId)) ||
      (afterSpaceId !== null && purgedSpaceIds.has(afterSpaceId))
    ) {
      eventSeqsToDelete.add(row.seq);
      continue;
    }

    const beforePos = isRecord(before?.positions) ? before.positions : null;
    const afterPos = isRecord(after?.positions) ? after.positions : null;
    const hasPurgedBefore = Boolean(
      beforePos && Object.keys(beforePos).some((id) => purgedItemIds.has(id)),
    );
    const hasPurgedAfter = Boolean(
      afterPos && Object.keys(afterPos).some((id) => purgedItemIds.has(id)),
    );
    if (!hasPurgedBefore && !hasPurgedAfter) continue;

    const nextBeforePos: Record<string, unknown> = {};
    if (beforePos) {
      for (const [id, pos] of Object.entries(beforePos)) {
        if (!purgedItemIds.has(id)) nextBeforePos[id] = pos;
      }
    }
    const nextAfterPos: Record<string, unknown> = {};
    if (afterPos) {
      for (const [id, pos] of Object.entries(afterPos)) {
        if (!purgedItemIds.has(id)) nextAfterPos[id] = pos;
      }
    }

    const remainingCount = Math.max(
      Object.keys(nextBeforePos).length,
      Object.keys(nextAfterPos).length,
    );
    const baseSummary = row.summary.replace(/^(?:Undid|Redid):\s+/, "");
    const isCarryRow = baseSummary.startsWith('Kept "') && baseSummary.endsWith('" in Today order');
    if (remainingCount === 0 || isCarryRow) {
      eventSeqsToDelete.add(row.seq);
      continue;
    }

    const nextBefore: Record<string, unknown> | null = before
      ? { ...before, positions: nextBeforePos }
      : null;
    if (nextBefore && typeof nextBefore.count === "number") {
      nextBefore.count = Object.keys(nextBeforePos).length;
    }
    const nextAfter: Record<string, unknown> | null = after
      ? { ...after, positions: nextAfterPos }
      : null;
    if (nextAfter && typeof nextAfter.count === "number") {
      nextAfter.count = Object.keys(nextAfterPos).length;
    }

    let nextSummary = row.summary;
    const prefixMatch = /^(Undid|Redid):\s+/.exec(row.summary);
    if (/^Reordered \d+ items? on Today$/.test(baseSummary)) {
      const updatedBase = `Reordered ${countOf(remainingCount, "item")} on Today`;
      nextSummary = prefixMatch?.[1] ? `${prefixMatch[1]}: ${updatedBase}` : updatedBase;
    }

    upd.run(
      nextSummary,
      nextBefore ? JSON.stringify(nextBefore) : row.patch_before_json,
      nextAfter ? JSON.stringify(nextAfter) : row.patch_after_json,
      row.seq,
    );
  }
}

function pruneSpaceReorderEventLog(
  ctx: CoreContext,
  spaceId: string,
  eventSeqsToDelete: Set<number>,
): void {
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, summary, patch_before_json, patch_after_json
       FROM event_log
       WHERE entity_type = 'spaces'`,
    )
    .all() as Array<{
    seq: number;
    summary: string;
    patch_before_json: string | null;
    patch_after_json: string | null;
  }>;

  const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);

  const upd = ctx.conn.db.prepare(
    "UPDATE event_log SET summary = ?, patch_before_json = ?, patch_after_json = ? WHERE seq = ?",
  );

  for (const row of rows) {
    const before = row.patch_before_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
      : null;
    const after = row.patch_after_json
      ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
      : null;
    const beforePos = isRecord(before?.positions) ? before.positions : null;
    const afterPos = isRecord(after?.positions) ? after.positions : null;
    const hasSpaceBefore = Boolean(beforePos && Object.hasOwn(beforePos, spaceId));
    const hasSpaceAfter = Boolean(afterPos && Object.hasOwn(afterPos, spaceId));
    if (!hasSpaceBefore && !hasSpaceAfter) continue;

    const nextBeforePos: Record<string, unknown> = {};
    if (beforePos) {
      for (const [id, pos] of Object.entries(beforePos)) {
        if (id !== spaceId) nextBeforePos[id] = pos;
      }
    }
    const nextAfterPos: Record<string, unknown> = {};
    if (afterPos) {
      for (const [id, pos] of Object.entries(afterPos)) {
        if (id !== spaceId) nextAfterPos[id] = pos;
      }
    }
    if (Object.keys(nextBeforePos).length === 0 && Object.keys(nextAfterPos).length === 0) {
      eventSeqsToDelete.add(row.seq);
      continue;
    }

    const prefixMatch = /^(Undid|Redid):\s+/.exec(row.summary);
    const nextSummary = prefixMatch?.[1]
      ? `${prefixMatch[1]}: Reordered Spaces`
      : "Reordered Spaces";
    upd.run(
      nextSummary,
      before ? JSON.stringify({ ...before, positions: nextBeforePos }) : row.patch_before_json,
      after ? JSON.stringify({ ...after, positions: nextAfterPos }) : row.patch_after_json,
      row.seq,
    );
  }
}

function pruneItemReferences(
  ctx: CoreContext,
  purgedItemIds: ReadonlySet<string>,
  purgedLabelIds: ReadonlySet<string>,
): void {
  if (purgedItemIds.size > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, blocked_by_ids_json FROM items WHERE blocked_by_ids_json != '[]'")
      .all() as Array<{ id: string; blocked_by_ids_json: string }>;
    const upd = ctx.conn.db.prepare("UPDATE items SET blocked_by_ids_json = ? WHERE id = ?");
    for (const row of rows) {
      if (purgedItemIds.has(row.id)) continue;
      const ids = safeJsonParse<string[]>(row.blocked_by_ids_json, []);
      const filtered = ids.filter((id) => !purgedItemIds.has(id));
      if (filtered.length !== ids.length) {
        upd.run(JSON.stringify(filtered), row.id);
      }
    }
  }
  if (purgedLabelIds.size > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, label_ids_json FROM items WHERE label_ids_json != '[]'")
      .all() as Array<{ id: string; label_ids_json: string }>;
    const upd = ctx.conn.db.prepare("UPDATE items SET label_ids_json = ? WHERE id = ?");
    for (const row of rows) {
      if (purgedItemIds.has(row.id)) continue;
      const ids = safeJsonParse<string[]>(row.label_ids_json, []);
      const filtered = ids.filter((id) => !purgedLabelIds.has(id));
      if (filtered.length !== ids.length) {
        upd.run(JSON.stringify(filtered), row.id);
      }
    }
  }
}

/**
 * Permanently removes a soft-deleted record from Trash along with its comments, page versions,
 * history events, search index entries, proposals, and any uploaded files that nothing else uses.
 * Strictly human-only; cannot be undone and records no new event containing the deleted title.
 */
export function purgeFromTrash(
  ctx: CoreContext,
  input: PurgeTrashInput,
  options: MutationOptions = {},
): PurgeTrashResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError(
      "FORBIDDEN",
      "Only a human user can permanently delete records from Trash",
    );
  }

  const candidateFiles = new Set<string>();

  const summary = withSecureDelete(ctx.conn, () =>
    ctx.conn.transaction(() => {
      switch (input.entityType) {
        case "item": {
          const item = getItemRaw(ctx, input.id);
          if (!item) {
            throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
          }
          if (item.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `Item "${item.title}" is still active; move it to Trash before deleting it for good`,
            );
          }

          const coDeletedSubtasks = findCoDeletedSubtasks(ctx, item.id);
          const allItems = [item, ...coDeletedSubtasks];
          const itemIds = allItems.map((it) => it.id);
          const itemIdSet = new Set(itemIds);
          const itemIdsJson = JSON.stringify(itemIds);

          for (const it of allItems) {
            extractStoredFileNames(it.title, candidateFiles);
            extractStoredFileNames(it.description, candidateFiles);
            extractStoredFileNames(it.waitingNote, candidateFiles);
            extractStoredFileNames(JSON.stringify(it.fields), candidateFiles);
            extractStoredFileNames(JSON.stringify(it.meta), candidateFiles);
          }

          const commentRows = ctx.conn.db
            .prepare(
              "SELECT id, body FROM item_comments WHERE item_id IN (SELECT value FROM json_each(?))",
            )
            .all(itemIdsJson) as Array<{ id: string; body: string }>;
          const commentIds = commentRows.map((c) => c.id);
          for (const c of commentRows) extractStoredFileNames(c.body, candidateFiles);

          const focusRows = ctx.conn.db
            .prepare(
              "SELECT id, label, note, status, deleted_at FROM focus_sessions WHERE item_id IN (SELECT value FROM json_each(?))",
            )
            .all(itemIdsJson) as Array<{
            id: string;
            label: string;
            note: string;
            status: string;
            deleted_at: string | null;
          }>;
          const activeFocus = focusRows.find(
            (f) => f.deleted_at === null && (f.status === "running" || f.status === "paused"),
          );
          if (activeFocus) {
            throw new B4WorkError(
              "CONFLICT",
              `A focus timer ("${activeFocus.label}") is still linked to this item. Stop or finish it before deleting for good.`,
            );
          }
          const focusIds = focusRows.map((f) => f.id);
          for (const f of focusRows) {
            extractStoredFileNames(f.label, candidateFiles);
            extractStoredFileNames(f.note, candidateFiles);
          }

          const proposalEntityIds = new Set([...itemIds, ...commentIds]);
          const purgedProposalIds = purgeMatchingProposals(
            ctx,
            proposalEntityIds,
            new Set(),
            candidateFiles,
          );

          const eventSeqs = collectEventSeqsForEntities(ctx, [
            { entityType: "item", ids: itemIds },
            { entityType: "comment", ids: commentIds },
            { entityType: "focus_session", ids: focusIds },
            { entityType: "pin", ids: itemIds },
            { entityType: "proposal", ids: purgedProposalIds },
          ]);
          pruneTodayEventLog(ctx, itemIdSet, new Set(), eventSeqs);
          deleteEventsBySeqs(ctx, eventSeqs, candidateFiles);

          if (focusIds.length > 0) {
            ctx.conn.db
              .prepare("DELETE FROM focus_sessions WHERE id IN (SELECT value FROM json_each(?))")
              .run(JSON.stringify(focusIds));
          }
          if (commentIds.length > 0) {
            // Delete explicitly BEFORE `items` so `item_comments_ad` fires regardless of recursive_triggers!
            ctx.conn.db
              .prepare(
                "DELETE FROM item_comments WHERE item_id IN (SELECT value FROM json_each(?))",
              )
              .run(itemIdsJson);
            ctx.conn.db.exec(
              "INSERT INTO item_comments_fts(item_comments_fts) VALUES('optimize');",
            );
          }

          ctx.conn.db
            .prepare(
              "DELETE FROM agent_item_reads WHERE item_id IN (SELECT value FROM json_each(?))",
            )
            .run(itemIdsJson);
          ctx.conn.db
            .prepare(
              "DELETE FROM mirror_state WHERE entity_type = 'item' AND entity_id IN (SELECT value FROM json_each(?))",
            )
            .run(itemIdsJson);
          ctx.conn.db
            .prepare(
              "UPDATE pages SET linked_item_id = NULL WHERE linked_item_id IN (SELECT value FROM json_each(?))",
            )
            .run(itemIdsJson);
          ctx.conn.db
            .prepare(
              "UPDATE items SET parent_id = NULL WHERE parent_id IN (SELECT value FROM json_each(?))",
            )
            .run(itemIdsJson);
          pruneItemReferences(ctx, itemIdSet, new Set());
          prunePinnedEntries(ctx, itemIdSet, new Set());
          pruneTodayOrder(ctx, itemIdSet);

          ctx.conn.db
            .prepare("DELETE FROM items WHERE id IN (SELECT value FROM json_each(?))")
            .run(itemIdsJson);
          ctx.conn.db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize');");

          return {
            entityType: "item" as const,
            id: item.id,
            title: item.title,
            ...(coDeletedSubtasks.length > 0
              ? { purgedSubtaskCount: coDeletedSubtasks.length }
              : {}),
          };
        }

        case "page": {
          const page = getPageRaw(ctx, input.id);
          if (!page) {
            throw new B4WorkError("NOT_FOUND", `Page not found: ${input.id}`);
          }
          if (page.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `Page "${page.title}" is still active; move it to Trash before deleting it for good`,
            );
          }

          extractStoredFileNames(page.title, candidateFiles);
          extractStoredFileNames(page.contentMd, candidateFiles);

          const revRows = ctx.conn.db
            .prepare("SELECT title, content_md FROM page_revisions WHERE page_id = ?")
            .all(page.id) as Array<{ title: string; content_md: string }>;
          for (const r of revRows) {
            extractStoredFileNames(r.title, candidateFiles);
            extractStoredFileNames(r.content_md, candidateFiles);
          }

          const purgedProposalIds = purgeMatchingProposals(
            ctx,
            new Set([page.id]),
            new Set(),
            candidateFiles,
          );
          const eventSeqs = collectEventSeqsForEntities(ctx, [
            { entityType: "page", ids: [page.id] },
            { entityType: "pin", ids: [page.id] },
            { entityType: "proposal", ids: purgedProposalIds },
          ]);
          deleteEventsBySeqs(ctx, eventSeqs, candidateFiles);

          ctx.conn.db.prepare("DELETE FROM page_revisions WHERE page_id = ?").run(page.id);
          ctx.conn.db
            .prepare("DELETE FROM mirror_state WHERE entity_type = 'page' AND entity_id = ?")
            .run(page.id);
          prunePinnedEntries(ctx, new Set(), new Set([page.id]));
          ctx.conn.db.prepare("DELETE FROM pages WHERE id = ?").run(page.id);
          ctx.conn.db.exec("INSERT INTO pages_fts(pages_fts) VALUES('optimize');");

          return { entityType: "page" as const, id: page.id, title: page.title };
        }

        case "habit": {
          const habit = getHabitRaw(ctx, input.id);
          if (!habit) {
            throw new B4WorkError("NOT_FOUND", `Habit not found: ${input.id}`);
          }
          if (habit.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `Habit "${habit.title}" is still active; move it to Trash before deleting it for good`,
            );
          }

          extractStoredFileNames(habit.title, candidateFiles);
          extractStoredFileNames(habit.description, candidateFiles);
          const entryRows = ctx.conn.db
            .prepare("SELECT note FROM habit_entries WHERE habit_id = ?")
            .all(habit.id) as Array<{ note: string }>;
          for (const r of entryRows) extractStoredFileNames(r.note, candidateFiles);

          const purgedProposalIds = purgeMatchingProposals(
            ctx,
            new Set([habit.id]),
            new Set(),
            candidateFiles,
          );
          const eventSeqs = collectEventSeqsForEntities(ctx, [
            { entityType: "habit", ids: [habit.id] },
            { entityType: "habit_entries", ids: [habit.id] },
            { entityType: "proposal", ids: purgedProposalIds },
          ]);
          deleteEventsBySeqs(ctx, eventSeqs, candidateFiles);

          ctx.conn.db.prepare("DELETE FROM habit_entries WHERE habit_id = ?").run(habit.id);
          ctx.conn.db.prepare("DELETE FROM habits WHERE id = ?").run(habit.id);

          return { entityType: "habit" as const, id: habit.id, title: habit.title };
        }

        case "list": {
          const list = getListRaw(ctx, input.id);
          if (!list) {
            throw new B4WorkError("NOT_FOUND", `List not found: ${input.id}`);
          }
          if (list.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `List "${list.name}" is still active; move it to Trash before deleting it for good`,
            );
          }

          extractStoredFileNames(list.name, candidateFiles);
          extractStoredFileNames(list.description, candidateFiles);

          const purgedProposalIds = purgeMatchingProposals(
            ctx,
            new Set([list.id]),
            new Set(),
            candidateFiles,
          );
          const eventSeqs = collectEventSeqsForEntities(ctx, [
            { entityType: "list", ids: [list.id] },
            { entityType: "project", ids: [list.id] },
            { entityType: "proposal", ids: purgedProposalIds },
          ]);
          deleteEventsBySeqs(ctx, eventSeqs, candidateFiles);

          // Reassign any remaining trashed items pointing to this list to another list in the
          // same Space so purging the list never fails NOT NULL or silently drops trashed items.
          const fallbackList = ctx.conn.db
            .prepare(
              `SELECT id FROM lists
               WHERE space_id = ? AND id != ?
               ORDER BY (deleted_at IS NOT NULL) ASC, (archived_at IS NOT NULL) ASC, position ASC, created_at ASC
               LIMIT 1`,
            )
            .get(list.spaceId, list.id) as { id: string } | undefined;
          if (fallbackList) {
            ctx.conn.db
              .prepare("UPDATE items SET list_id = ? WHERE list_id = ?")
              .run(fallbackList.id, list.id);
          } else {
            const orphanItemIds = (
              ctx.conn.db.prepare("SELECT id FROM items WHERE list_id = ?").all(list.id) as Array<{
                id: string;
              }>
            ).map((r) => r.id);
            if (orphanItemIds.length > 0) {
              const orphanJson = JSON.stringify(orphanItemIds);
              ctx.conn.db
                .prepare(
                  "DELETE FROM item_comments WHERE item_id IN (SELECT value FROM json_each(?))",
                )
                .run(orphanJson);
              ctx.conn.db
                .prepare("DELETE FROM items WHERE id IN (SELECT value FROM json_each(?))")
                .run(orphanJson);
              ctx.conn.db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize');");
            }
          }
          ctx.conn.db.prepare("UPDATE pages SET list_id = NULL WHERE list_id = ?").run(list.id);
          ctx.conn.db.prepare("DELETE FROM lists WHERE id = ?").run(list.id);

          return { entityType: "list" as const, id: list.id, title: list.name };
        }

        case "cycle": {
          const cycle = getCycleRaw(ctx, input.id);
          if (!cycle) {
            throw new B4WorkError("NOT_FOUND", `Cycle not found: ${input.id}`);
          }
          if (cycle.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `Cycle "${cycle.name}" is still active; move it to Trash before deleting it for good`,
            );
          }

          extractStoredFileNames(cycle.name, candidateFiles);
          extractStoredFileNames(cycle.description, candidateFiles);

          const purgedProposalIds = purgeMatchingProposals(
            ctx,
            new Set([cycle.id]),
            new Set(),
            candidateFiles,
          );
          const eventSeqs = collectEventSeqsForEntities(ctx, [
            { entityType: "cycle", ids: [cycle.id] },
            { entityType: "proposal", ids: purgedProposalIds },
          ]);
          deleteEventsBySeqs(ctx, eventSeqs, candidateFiles);

          ctx.conn.db.prepare("UPDATE items SET cycle_id = NULL WHERE cycle_id = ?").run(cycle.id);
          ctx.conn.db.prepare("DELETE FROM cycles WHERE id = ?").run(cycle.id);

          return { entityType: "cycle" as const, id: cycle.id, title: cycle.name };
        }

        case "space": {
          const space = getSpaceRaw(ctx, input.id);
          if (!space) {
            throw new B4WorkError("NOT_FOUND", `Space not found: ${input.id}`);
          }
          if (space.deletedAt === null) {
            throw new B4WorkError(
              "CONFLICT",
              `Space "${space.name}" is still active; move it to Trash before deleting it for good`,
            );
          }

          extractStoredFileNames(space.name, candidateFiles);
          extractStoredFileNames(space.description, candidateFiles);
          extractStoredFileNames(JSON.stringify(space.settings), candidateFiles);

          const itemRows = ctx.conn.db
            .prepare(
              "SELECT id, title, description, waiting_note, fields_json, meta_json FROM items WHERE space_id = ?",
            )
            .all(space.id) as Array<{
            id: string;
            title: string;
            description: string;
            waiting_note: string | null;
            fields_json: string;
            meta_json: string;
          }>;
          const itemIds = itemRows.map((r) => r.id);
          const itemIdSet = new Set(itemIds);
          const itemIdsJson = JSON.stringify(itemIds);
          for (const r of itemRows) {
            extractStoredFileNames(r.title, candidateFiles);
            extractStoredFileNames(r.description, candidateFiles);
            extractStoredFileNames(r.waiting_note, candidateFiles);
            extractStoredFileNames(r.fields_json, candidateFiles);
            extractStoredFileNames(r.meta_json, candidateFiles);
          }

          const commentRows =
            itemIds.length > 0
              ? (ctx.conn.db
                  .prepare(
                    "SELECT id, body FROM item_comments WHERE item_id IN (SELECT value FROM json_each(?))",
                  )
                  .all(itemIdsJson) as Array<{ id: string; body: string }>)
              : [];
          const commentIds = commentRows.map((r) => r.id);
          for (const r of commentRows) extractStoredFileNames(r.body, candidateFiles);

          const pageRows = ctx.conn.db
            .prepare("SELECT id, title, content_md FROM pages WHERE space_id = ?")
            .all(space.id) as Array<{ id: string; title: string; content_md: string }>;
          const pageIds = pageRows.map((r) => r.id);
          const pageIdSet = new Set(pageIds);
          const pageIdsJson = JSON.stringify(pageIds);
          for (const r of pageRows) {
            extractStoredFileNames(r.title, candidateFiles);
            extractStoredFileNames(r.content_md, candidateFiles);
          }

          if (pageIds.length > 0) {
            const revRows = ctx.conn.db
              .prepare(
                "SELECT title, content_md FROM page_revisions WHERE page_id IN (SELECT value FROM json_each(?))",
              )
              .all(pageIdsJson) as Array<{ title: string; content_md: string }>;
            for (const r of revRows) {
              extractStoredFileNames(r.title, candidateFiles);
              extractStoredFileNames(r.content_md, candidateFiles);
            }
          }

          const habitRows = ctx.conn.db
            .prepare("SELECT id, title, description FROM habits WHERE space_id = ?")
            .all(space.id) as Array<{ id: string; title: string; description: string }>;
          const habitIds = habitRows.map((r) => r.id);
          const habitIdsJson = JSON.stringify(habitIds);
          for (const r of habitRows) {
            extractStoredFileNames(r.title, candidateFiles);
            extractStoredFileNames(r.description, candidateFiles);
          }
          if (habitIds.length > 0) {
            const heRows = ctx.conn.db
              .prepare(
                "SELECT note FROM habit_entries WHERE habit_id IN (SELECT value FROM json_each(?))",
              )
              .all(habitIdsJson) as Array<{ note: string }>;
            for (const r of heRows) extractStoredFileNames(r.note, candidateFiles);
          }

          const listRows = ctx.conn.db
            .prepare("SELECT id, name, description FROM lists WHERE space_id = ?")
            .all(space.id) as Array<{ id: string; name: string; description: string }>;
          const listIds = listRows.map((r) => r.id);
          for (const r of listRows) {
            extractStoredFileNames(r.name, candidateFiles);
            extractStoredFileNames(r.description, candidateFiles);
          }

          const cycleRows = ctx.conn.db
            .prepare("SELECT id, name, description FROM cycles WHERE space_id = ?")
            .all(space.id) as Array<{ id: string; name: string; description: string }>;
          const cycleIds = cycleRows.map((r) => r.id);
          for (const r of cycleRows) {
            extractStoredFileNames(r.name, candidateFiles);
            extractStoredFileNames(r.description, candidateFiles);
          }

          const labelIds = (
            ctx.conn.db.prepare("SELECT id FROM labels WHERE space_id = ?").all(space.id) as Array<{
              id: string;
            }>
          ).map((r) => r.id);
          const labelIdSet = new Set(labelIds);
          const statusIds = (
            ctx.conn.db
              .prepare("SELECT id FROM statuses WHERE space_id = ?")
              .all(space.id) as Array<{
              id: string;
            }>
          ).map((r) => r.id);
          const fieldDefIds = (
            ctx.conn.db
              .prepare("SELECT id FROM field_definitions WHERE space_id = ?")
              .all(space.id) as Array<{ id: string }>
          ).map((r) => r.id);
          const standingOrderIds = (
            ctx.conn.db
              .prepare("SELECT id FROM standing_orders WHERE space_id = ?")
              .all(space.id) as Array<{ id: string }>
          ).map((r) => r.id);

          const focusRows = (
            itemIds.length > 0
              ? ctx.conn.db
                  .prepare(
                    `SELECT id, label, note, status, deleted_at FROM focus_sessions
                   WHERE space_id = ? OR item_id IN (SELECT value FROM json_each(?))`,
                  )
                  .all(space.id, itemIdsJson)
              : ctx.conn.db
                  .prepare(
                    "SELECT id, label, note, status, deleted_at FROM focus_sessions WHERE space_id = ?",
                  )
                  .all(space.id)
          ) as Array<{
            id: string;
            label: string;
            note: string;
            status: string;
            deleted_at: string | null;
          }>;
          const activeFocus = focusRows.find(
            (f) => f.deleted_at === null && (f.status === "running" || f.status === "paused"),
          );
          if (activeFocus) {
            throw new B4WorkError(
              "CONFLICT",
              `A focus timer ("${activeFocus.label}") is still linked to this Space. Stop or finish it before deleting for good.`,
            );
          }
          const focusIds = focusRows.map((r) => r.id);
          for (const r of focusRows) {
            extractStoredFileNames(r.label, candidateFiles);
            extractStoredFileNames(r.note, candidateFiles);
          }

          const allEntityIds = new Set([
            space.id,
            ...itemIds,
            ...commentIds,
            ...pageIds,
            ...habitIds,
            ...listIds,
            ...cycleIds,
            ...labelIds,
            ...statusIds,
            ...fieldDefIds,
            ...standingOrderIds,
            ...focusIds,
          ]);
          const purgedProposalIds = purgeMatchingProposals(
            ctx,
            allEntityIds,
            new Set([space.id]),
            candidateFiles,
          );

          // Collect Space-scoped module events plus any previously hard-deleted statuses or
          // standing orders whose historical events still reference this Space.
          const allStatusIds = new Set<string>(statusIds);
          const allStandingOrderIds = new Set<string>(standingOrderIds);
          const spaceModuleEventSeqs: number[] = [];
          const spaceScopedEventRows = ctx.conn.db
            .prepare(
              `SELECT seq, entity_type, entity_id, patch_before_json, patch_after_json
             FROM event_log
             WHERE entity_type IN ('module', 'status', 'standing_order')`,
            )
            .all() as Array<{
            seq: number;
            entity_type: string;
            entity_id: string;
            patch_before_json: string | null;
            patch_after_json: string | null;
          }>;
          for (const ev of spaceScopedEventRows) {
            const before = ev.patch_before_json
              ? safeJsonParse<Record<string, unknown> | null>(ev.patch_before_json, null)
              : null;
            const after = ev.patch_after_json
              ? safeJsonParse<Record<string, unknown> | null>(ev.patch_after_json, null)
              : null;
            if (before?.spaceId !== space.id && after?.spaceId !== space.id) continue;
            if (ev.entity_type === "module") {
              spaceModuleEventSeqs.push(ev.seq);
            } else if (ev.entity_type === "status") {
              allStatusIds.add(ev.entity_id);
            } else if (ev.entity_type === "standing_order") {
              allStandingOrderIds.add(ev.entity_id);
            }
          }

          const eventSeqs = collectEventSeqsForEntities(ctx, [
            { entityType: "space", ids: [space.id] },
            { entityType: "item", ids: itemIds },
            { entityType: "comment", ids: commentIds },
            { entityType: "page", ids: pageIds },
            { entityType: "habit", ids: habitIds },
            { entityType: "habit_entries", ids: habitIds },
            { entityType: "habits", ids: [space.id] },
            { entityType: "list", ids: listIds },
            { entityType: "lists", ids: [space.id] },
            { entityType: "project", ids: listIds },
            { entityType: "projects", ids: [space.id] },
            { entityType: "cycle", ids: cycleIds },
            { entityType: "label", ids: labelIds },
            { entityType: "status", ids: Array.from(allStatusIds) },
            { entityType: "field_def", ids: fieldDefIds },
            { entityType: "standing_order", ids: Array.from(allStandingOrderIds) },
            { entityType: "focus_session", ids: focusIds },
            { entityType: "pin", ids: [...itemIds, ...pageIds] },
            { entityType: "proposal", ids: purgedProposalIds },
          ]);
          for (const seq of spaceModuleEventSeqs) eventSeqs.add(seq);
          pruneTodayEventLog(ctx, itemIdSet, new Set([space.id]), eventSeqs);
          pruneSpaceReorderEventLog(ctx, space.id, eventSeqs);
          deleteEventsBySeqs(ctx, eventSeqs, candidateFiles);

          if (focusIds.length > 0) {
            ctx.conn.db
              .prepare("DELETE FROM focus_sessions WHERE id IN (SELECT value FROM json_each(?))")
              .run(JSON.stringify(focusIds));
          }
          if (commentIds.length > 0) {
            ctx.conn.db
              .prepare(
                "DELETE FROM item_comments WHERE item_id IN (SELECT value FROM json_each(?))",
              )
              .run(itemIdsJson);
            ctx.conn.db.exec(
              "INSERT INTO item_comments_fts(item_comments_fts) VALUES('optimize');",
            );
          }
          if (pageIds.length > 0) {
            ctx.conn.db
              .prepare(
                "DELETE FROM page_revisions WHERE page_id IN (SELECT value FROM json_each(?))",
              )
              .run(pageIdsJson);
            ctx.conn.db
              .prepare(
                "DELETE FROM mirror_state WHERE entity_type = 'page' AND entity_id IN (SELECT value FROM json_each(?))",
              )
              .run(pageIdsJson);
          }
          if (itemIds.length > 0) {
            ctx.conn.db
              .prepare(
                "DELETE FROM agent_item_reads WHERE item_id IN (SELECT value FROM json_each(?))",
              )
              .run(itemIdsJson);
            ctx.conn.db
              .prepare(
                "DELETE FROM mirror_state WHERE entity_type = 'item' AND entity_id IN (SELECT value FROM json_each(?))",
              )
              .run(itemIdsJson);
            ctx.conn.db
              .prepare(
                "UPDATE pages SET linked_item_id = NULL WHERE linked_item_id IN (SELECT value FROM json_each(?))",
              )
              .run(itemIdsJson);
            ctx.conn.db
              .prepare(
                "UPDATE items SET parent_id = NULL WHERE parent_id IN (SELECT value FROM json_each(?))",
              )
              .run(itemIdsJson);
          }
          if (cycleIds.length > 0) {
            ctx.conn.db
              .prepare(
                "UPDATE items SET cycle_id = NULL WHERE cycle_id IN (SELECT value FROM json_each(?))",
              )
              .run(JSON.stringify(cycleIds));
          }
          pruneItemReferences(ctx, itemIdSet, labelIdSet);
          prunePinnedEntries(ctx, itemIdSet, pageIdSet);
          pruneTodayOrder(ctx, itemIdSet);

          if (pageIds.length > 0) {
            ctx.conn.db
              .prepare("DELETE FROM pages WHERE id IN (SELECT value FROM json_each(?))")
              .run(pageIdsJson);
            ctx.conn.db.exec("INSERT INTO pages_fts(pages_fts) VALUES('optimize');");
          }
          if (itemIds.length > 0) {
            ctx.conn.db
              .prepare("DELETE FROM items WHERE id IN (SELECT value FROM json_each(?))")
              .run(itemIdsJson);
            ctx.conn.db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize');");
          }
          if (habitIds.length > 0) {
            ctx.conn.db
              .prepare(
                "DELETE FROM habit_entries WHERE habit_id IN (SELECT value FROM json_each(?))",
              )
              .run(habitIdsJson);
            ctx.conn.db
              .prepare("DELETE FROM habits WHERE id IN (SELECT value FROM json_each(?))")
              .run(habitIdsJson);
          }
          if (listIds.length > 0) {
            ctx.conn.db.prepare("DELETE FROM lists WHERE space_id = ?").run(space.id);
          }
          if (cycleIds.length > 0) {
            ctx.conn.db.prepare("DELETE FROM cycles WHERE space_id = ?").run(space.id);
          }
          ctx.conn.db.prepare("DELETE FROM labels WHERE space_id = ?").run(space.id);
          ctx.conn.db.prepare("DELETE FROM field_definitions WHERE space_id = ?").run(space.id);
          ctx.conn.db.prepare("DELETE FROM standing_orders WHERE space_id = ?").run(space.id);
          ctx.conn.db.prepare("DELETE FROM module_configs WHERE space_id = ?").run(space.id);
          ctx.conn.db.prepare("DELETE FROM statuses WHERE space_id = ?").run(space.id);
          ctx.conn.db.prepare("DELETE FROM spaces WHERE id = ?").run(space.id);

          return { entityType: "space" as const, id: space.id, title: space.name };
        }
      }
    }),
  );

  const deletedFiles = cleanupUnreferencedFiles(ctx.conn.db, ctx.filesDir, candidateFiles);
  scrubSqliteStorage(ctx.conn);
  const backupAwareness = readBackupAwareness(ctx.conn.db, ctx.conn.dbPath);

  return {
    ...summary,
    deletedFiles,
    ...backupAwareness,
  };
}
