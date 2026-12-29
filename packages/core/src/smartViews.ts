import { randomUUID } from "node:crypto";
import {
  BUILTIN_SMART_VIEW_BY_ID,
  type CreateSmartViewInput,
  type RunSmartViewResult,
  resolveSmartViewFilterToListQuery,
  type SmartView,
  type SmartViewFilter,
  SmartViewFilterSchema,
  SmartViewSchema,
  type UpdateSmartViewInput,
} from "@b4work/contracts";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { countItems, getActiveBlockerCounts, getSubtaskCounts, listItems } from "./items.ts";
import { deepEqual, safeJsonParse } from "./mappers.ts";
import { formatModuleDisabledMessage } from "./modules.ts";

export const MAX_SMART_VIEWS = 24;
const SMART_VIEWS_STATE_KEY = "smart_views";
const ALREADY_DELETED = "Can't undo this: the view was deleted later. Undo that first.";

function loadRawSmartViews(ctx: CoreContext): SmartView[] {
  const row = ctx.conn.db
    .prepare("SELECT value_json FROM app_state WHERE key = ?")
    .get(SMART_VIEWS_STATE_KEY) as { value_json: string } | undefined;
  if (!row) return [];

  const parsed = safeJsonParse<unknown>(row.value_json, []);
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const out: SmartView[] = [];
  for (const item of parsed) {
    const res = SmartViewSchema.safeParse(item);
    if (!res.success || seen.has(res.data.id)) continue;
    seen.add(res.data.id);
    out.push(res.data);
  }
  return out;
}

function saveRawSmartViews(ctx: CoreContext, views: readonly SmartView[]): void {
  const now = ctx.nowIso();
  ctx.conn.db
    .prepare(
      `INSERT INTO app_state (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(SMART_VIEWS_STATE_KEY, JSON.stringify(views), now);
}

function assertHumanActor(options: MutationOptions): void {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Agents can't change views");
  }
}

export function listSmartViews(ctx: CoreContext): SmartView[] {
  const raw = loadRawSmartViews(ctx);
  if (raw.length === 0) return [];
  const activeSpaceIds = new Set(
    (
      ctx.conn.db.prepare("SELECT id FROM spaces WHERE deleted_at IS NULL").all() as Array<{
        id: string;
      }>
    ).map((r) => r.id),
  );
  const activeLabelIds = new Set(
    (
      ctx.conn.db.prepare("SELECT id FROM labels WHERE deleted_at IS NULL").all() as Array<{
        id: string;
      }>
    ).map((r) => r.id),
  );
  const activeProjectIds = new Set(
    (
      ctx.conn.db.prepare("SELECT id FROM projects WHERE deleted_at IS NULL").all() as Array<{
        id: string;
      }>
    ).map((r) => r.id),
  );

  // Flag deleted spaceIds via `missingSpace: true` when no active Space remains (never silently widen
  // to all Spaces!), while gracefully pruning deleted labelIds and projectIds on read.
  return raw.map((v) => {
    const requestedSpaces = v.filter.spaceIds;
    const activeSpaces = requestedSpaces.filter((sid) => sid === null || activeSpaceIds.has(sid));
    const isMissingSpace = requestedSpaces.length > 0 && activeSpaces.length === 0;
    const prunedSpaces =
      requestedSpaces.length > 0 &&
      activeSpaces.length > 0 &&
      activeSpaces.length < requestedSpaces.length;
    const activeLabels = v.filter.labelIds.filter((lid) => activeLabelIds.has(lid));
    const droppedLabels = activeLabels.length !== v.filter.labelIds.length;
    const requestedProjects = v.filter.projectIds ?? [];
    const activeProjects = requestedProjects.filter(
      (pid) => pid === "none" || pid === "null" || activeProjectIds.has(pid),
    );
    const droppedProjects = activeProjects.length !== requestedProjects.length;

    if (!isMissingSpace && !prunedSpaces && !droppedLabels && !droppedProjects) {
      if (!v.missingSpace) return v;
      const { missingSpace: _m, ...clean } = v;
      return clean;
    }
    return {
      ...v,
      ...(isMissingSpace ? { missingSpace: true } : {}),
      filter: {
        ...v.filter,
        ...(prunedSpaces ? { spaceIds: activeSpaces } : {}),
        ...(droppedLabels ? { labelIds: activeLabels } : {}),
        ...(droppedProjects ? { projectIds: activeProjects } : {}),
      },
    };
  });
}

export function getSmartViewRaw(ctx: CoreContext, id: string): SmartView | null {
  return loadRawSmartViews(ctx).find((v) => v.id === id) ?? null;
}

export function getSmartView(ctx: CoreContext, id: string): SmartView | null {
  return listSmartViews(ctx).find((v) => v.id === id) ?? null;
}

/**
 * The items of a built-in view (`builtin:*`) or a saved one. Without its Space, a view is empty, and
 * where agents are off, nothing shows that an item waits for one.
 */
export function runSmartView(
  ctx: CoreContext,
  viewId: string,
  options: {
    dateKey?: string;
    limit?: number;
    offset?: number;
    agentSpaceScope?: AgentSpaceScope;
  } = {},
): RunSmartViewResult {
  const todayKey = options.dateKey ?? ctx.todayDateKey();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const offset = Math.max(0, options.offset ?? 0);

  const builtin = BUILTIN_SMART_VIEW_BY_ID.get(viewId);
  const saved = builtin ? null : getSmartView(ctx, viewId);
  if (!builtin && !saved) {
    throw new B4WorkError("NOT_FOUND", `View not found: ${viewId}`);
  }

  const name = builtin ? builtin.name : (saved as SmartView).name;
  const filter: SmartViewFilter = builtin ? builtin.filter : (saved as SmartView).filter;
  const archivedOnly = Boolean(builtin?.archivedOnly);
  const missingSpace = Boolean(saved?.missingSpace);

  const agentsMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  const isAboutAgents =
    Boolean(builtin?.requiresAgents) ||
    filter.waitingOn.includes("agent") ||
    filter.hasAgentRef === true;

  if (isAboutAgents) {
    if (agentsMode === "disabled") {
      throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("agents"), {
        moduleId: "agents",
      });
    }
    if (!missingSpace && filter.spaceIds.length > 0) {
      const anyAllowed = filter.spaceIds.some((sid) =>
        sid === null ? agentsMode === "enabled" : ctx.isModuleEnabled("agents", sid),
      );
      if (!anyAllowed) {
        const firstSpace = filter.spaceIds[0];
        if (firstSpace !== null && firstSpace !== undefined) {
          ctx.assertModuleEnabled("agents", firstSpace);
        } else {
          throw new B4WorkError(
            "MODULE_DISABLED",
            formatModuleDisabledMessage("agents", { perSpace: true, forNoSpace: true }),
            { moduleId: "agents", spaceId: null },
          );
        }
      }
    }
  }

  if (options.agentSpaceScope && !missingSpace && filter.spaceIds.length > 0) {
    for (const sid of filter.spaceIds) {
      ctx.assertAgentsAllowedForAgent(sid);
    }
  }
  if (options.agentSpaceScope && filter.labelIds.length > 0) {
    for (const labelId of filter.labelIds) {
      const labelRow = ctx.conn.db
        .prepare("SELECT space_id FROM labels WHERE id = ? AND deleted_at IS NULL")
        .get(labelId) as { space_id: string | null } | undefined;
      if (labelRow && labelRow.space_id !== null) {
        ctx.assertAgentsAllowedForAgent(labelRow.space_id);
      }
    }
  }
  if (options.agentSpaceScope && (filter.projectIds?.length ?? 0) > 0) {
    for (const projectId of filter.projectIds ?? []) {
      if (projectId === "none" || projectId === "null") continue;
      const projectRow = ctx.conn.db
        .prepare("SELECT space_id FROM projects WHERE id = ? AND deleted_at IS NULL")
        .get(projectId) as { space_id: string } | undefined;
      if (projectRow) {
        ctx.assertAgentsAllowedForAgent(projectRow.space_id);
      }
    }
  }

  if (missingSpace) {
    return {
      viewId,
      name,
      builtin: false,
      missingSpace: true,
      items: [],
      total: 0,
      hasMore: false,
      subtaskCounts: {},
      activeBlockerCounts: {},
    };
  }

  const resolvedQuery = resolveSmartViewFilterToListQuery(filter, todayKey, archivedOnly, {
    sortBy: saved?.sortBy,
    sortDir: saved?.sortDir,
  });
  const { date: resolvedDate, ...restQuery } = resolvedQuery;
  const listQuery = {
    ...restQuery,
    dateKey: resolvedDate ?? todayKey,
    ...(options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : {}),
  };
  const filterArgs = { ...listQuery, limit, offset };
  let items = listItems(ctx, filterArgs);
  let total = countItems(ctx, listQuery);

  const allowedAgentsCache = new Map<string, boolean>();
  const isAgentsAllowedForSpace = (spId: string | null): boolean => {
    if (agentsMode === "disabled") return false;
    if (spId === null) return agentsMode === "enabled";
    const c = allowedAgentsCache.get(spId);
    if (c !== undefined) return c;
    const ok = ctx.isModuleEnabled("agents", spId);
    allowedAgentsCache.set(spId, ok);
    return ok;
  };

  // Enforce per-Space Agents visibility (including Spaces explicitly overriding agents=false under global enabled)
  if (isAboutAgents) {
    const allMatching = listItems(ctx, { ...listQuery, limit: 1000, offset: 0 }).filter((it) =>
      isAgentsAllowedForSpace(it.spaceId),
    );
    total = allMatching.length;
    items = allMatching.slice(offset, offset + limit);
  }

  // Zero-trace Agents redaction for any returned items outside enabled agent scopes
  items = items.map((it) =>
    it.waitingOn === "agent" && !isAgentsAllowedForSpace(it.spaceId)
      ? { ...it, waitingOn: null, waitingNote: null }
      : it,
  );

  const itemIds = items.map(({ id }) => id);
  return {
    viewId,
    name,
    builtin: Boolean(builtin),
    missingSpace: false,
    items,
    total,
    hasMore: offset + items.length < total,
    subtaskCounts: getSubtaskCounts(ctx, itemIds),
    activeBlockerCounts: getActiveBlockerCounts(ctx, itemIds),
  };
}

export function createSmartView(
  ctx: CoreContext,
  input: CreateSmartViewInput,
  options: MutationOptions = {},
): SmartView {
  assertHumanActor(options);

  return ctx.conn.transaction(() => {
    const existing = loadRawSmartViews(ctx);
    if (existing.length >= MAX_SMART_VIEWS) {
      throw new B4WorkError(
        "VALIDATION",
        `You can save up to ${MAX_SMART_VIEWS} views. Delete one first.`,
      );
    }
    const normName = input.name.trim().toLowerCase();
    if (existing.some((v) => v.name.trim().toLowerCase() === normName)) {
      throw new B4WorkError("CONFLICT", `There already is a view "${input.name.trim()}"`);
    }
    const parsedFilter = SmartViewFilterSchema.parse(input.filter);
    for (const sid of parsedFilter.spaceIds) {
      if (sid !== null && !ctx.getSpace(sid)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${sid}`);
      }
    }

    const now = ctx.nowIso();
    const view: SmartView = SmartViewSchema.parse({
      id: randomUUID(),
      name: input.name.trim(),
      icon: input.icon ?? "filter",
      color: input.color ?? "#6366f1",
      filter: parsedFilter,
      ...(input.groupBy !== undefined ? { groupBy: input.groupBy } : {}),
      ...(input.sortBy !== undefined ? { sortBy: input.sortBy } : {}),
      ...(input.sortDir !== undefined ? { sortDir: input.sortDir } : {}),
      createdAt: now,
      updatedAt: now,
    });

    saveRawSmartViews(ctx, [...existing, view]);

    ctx.recordEvent({
      options,
      action: "smart_view.created",
      entityType: "smart_view",
      entityId: view.id,
      summary: `Created view "${view.name}"`,
      patchBefore: null,
      patchAfter: view as unknown as Record<string, unknown>,
    });

    return view;
  });
}

export function updateSmartView(
  ctx: CoreContext,
  id: string,
  patch: UpdateSmartViewInput,
  options: MutationOptions = {},
): SmartView {
  assertHumanActor(options);

  return ctx.conn.transaction(() => {
    const existing = loadRawSmartViews(ctx);
    const idx = existing.findIndex((v) => v.id === id);
    if (idx === -1) {
      throw new B4WorkError("NOT_FOUND", `View not found: ${id}`);
    }
    const current = existing[idx] as SmartView;
    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    const normName = nextName.toLowerCase();
    if (existing.some((v) => v.id !== id && v.name.trim().toLowerCase() === normName)) {
      throw new B4WorkError("CONFLICT", `There already is a view "${nextName}"`);
    }
    const nextFilter =
      patch.filter !== undefined ? SmartViewFilterSchema.parse(patch.filter) : current.filter;
    // A view whose Space was deleted can still get another name or sort/group
    if (patch.filter !== undefined) {
      for (const sid of nextFilter.spaceIds) {
        if (sid !== null && !ctx.getSpace(sid)) {
          throw new B4WorkError("NOT_FOUND", `Space not found: ${sid}`);
        }
      }
    }

    const updated: SmartView = SmartViewSchema.parse({
      ...current,
      name: nextName,
      icon: patch.icon ?? current.icon,
      color: patch.color ?? current.color,
      filter: nextFilter,
      groupBy: patch.groupBy !== undefined ? patch.groupBy : current.groupBy,
      sortBy: patch.sortBy !== undefined ? patch.sortBy : current.sortBy,
      sortDir: patch.sortDir !== undefined ? patch.sortDir : current.sortDir,
      updatedAt: ctx.nowIso(),
    });

    const next = existing.map((v) => (v.id === id ? updated : v));
    saveRawSmartViews(ctx, next);

    ctx.recordEvent({
      options,
      action: "smart_view.updated",
      entityType: "smart_view",
      entityId: updated.id,
      summary: `Updated view "${updated.name}"`,
      patchBefore: current as unknown as Record<string, unknown>,
      patchAfter: updated as unknown as Record<string, unknown>,
    });

    return updated;
  });
}

export function deleteSmartView(ctx: CoreContext, id: string, options: MutationOptions = {}): void {
  assertHumanActor(options);

  ctx.conn.transaction(() => {
    const existing = loadRawSmartViews(ctx);
    const target = existing.find((v) => v.id === id);
    if (!target) {
      throw new B4WorkError("NOT_FOUND", `View not found: ${id}`);
    }
    saveRawSmartViews(
      ctx,
      existing.filter((v) => v.id !== id),
    );
    ctx.recordEvent({
      options,
      action: "smart_view.deleted",
      entityType: "smart_view",
      entityId: target.id,
      summary: `Deleted view "${target.name}"`,
      patchBefore: target as unknown as Record<string, unknown>,
      patchAfter: null,
    });
  });
}

/**
 * Remaps Smart Views whose `filter.labelIds` includes any of `sourceIdSet` to `targetId`
 * inside an existing transaction/batch (including views whose Space is currently in Trash).
 */
export function remapSmartViewsLabelIds(
  ctx: CoreContext,
  sourceIdSet: ReadonlySet<string>,
  targetId: string,
  options: MutationOptions = {},
): number {
  assertHumanActor(options);
  if (sourceIdSet.size === 0) return 0;
  const currentViews = loadRawSmartViews(ctx);
  if (currentViews.length === 0) return 0;

  let updatedCount = 0;
  const nextViews = [...currentViews];
  const now = ctx.nowIso();

  for (let i = 0; i < nextViews.length; i += 1) {
    const view = nextViews[i] as SmartView;
    if (!view.filter.labelIds.some((lid) => sourceIdSet.has(lid))) continue;
    const nextLabelIds = Array.from(
      new Set(view.filter.labelIds.map((lid) => (sourceIdSet.has(lid) ? targetId : lid))),
    );
    const updated: SmartView = SmartViewSchema.parse({
      ...view,
      filter: { ...view.filter, labelIds: nextLabelIds },
      updatedAt: now,
    });
    nextViews[i] = updated;
    saveRawSmartViews(ctx, nextViews);
    ctx.recordEvent({
      options,
      action: "smart_view.updated",
      entityType: "smart_view",
      entityId: updated.id,
      summary: `Updated view "${updated.name}"`,
      patchBefore: view as unknown as Record<string, unknown>,
      patchAfter: updated as unknown as Record<string, unknown>,
    });
    updatedCount += 1;
  }

  return updatedCount;
}

/** Upgrades a raw event patch (including pre-#98 single-value filters) to canonical SmartView fields. */
export function normalizeSmartViewPatch(raw: Record<string, unknown>): Record<string, unknown> {
  const full = SmartViewSchema.safeParse(raw);
  if (full.success) return full.data as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  if ("filter" in out && out.filter && typeof out.filter === "object") {
    const parsedFilter = SmartViewFilterSchema.safeParse(out.filter);
    if (parsedFilter.success) out.filter = parsedFilter.data;
  }
  return out;
}

export const SMART_VIEW_PATCH_KEYS = [
  "name",
  "icon",
  "color",
  "filter",
  "groupBy",
  "sortBy",
  "sortDir",
] as const;

const OPTIONAL_SMART_VIEW_KEYS = new Set<string>(["groupBy", "sortBy", "sortDir"]);

function assertSmartViewMatchesExpected(
  current: SmartView,
  expected: Record<string, unknown>,
): void {
  const normalizedExpected = normalizeSmartViewPatch(expected);
  for (const key of SMART_VIEW_PATCH_KEYS) {
    if (
      key in normalizedExpected &&
      !deepEqual(current[key] ?? null, normalizedExpected[key] ?? null)
    ) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this: the view "${current.name}" was changed again later. Undo that first.`,
        { field: key, entityTitle: current.name },
      );
    }
  }
}

export function applySmartViewPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  const existing = loadRawSmartViews(ctx);
  const current = existing.find((v) => v.id === id) ?? null;

  // It was made, or deleted again: take it away, unless it is different now
  if (action === "smart_view.created" || (action === "event.undone" && patchBefore === null)) {
    if (!current) throw new B4WorkError("CONFLICT", ALREADY_DELETED);
    if (patchAfter) {
      assertSmartViewMatchesExpected(current, patchAfter);
    }
    saveRawSmartViews(
      ctx,
      existing.filter((v) => v.id !== id),
    );
    return;
  }

  if (patchBefore) {
    const normalizedBefore = normalizeSmartViewPatch(patchBefore);

    // It was changed (supports both full SmartView snapshots and partial field patches)
    if (patchAfter !== null) {
      if (!current) throw new B4WorkError("CONFLICT", ALREADY_DELETED);
      assertSmartViewMatchesExpected(current, patchAfter);

      const fullParsed = SmartViewSchema.safeParse(normalizedBefore);
      const parsed = fullParsed.success
        ? fullParsed
        : (() => {
            const candidate: Record<string, unknown> = { ...current, updatedAt: ctx.nowIso() };
            for (const key of SMART_VIEW_PATCH_KEYS) {
              if (!(key in normalizedBefore)) continue;
              const val = normalizedBefore[key];
              if (OPTIONAL_SMART_VIEW_KEYS.has(key) && (val === undefined || val === null)) {
                delete candidate[key];
              } else {
                candidate[key] = val;
              }
            }
            return SmartViewSchema.safeParse(candidate);
          })();
      if (!parsed.success) {
        throw new B4WorkError("VALIDATION", "Can't undo this: the old view can't be read.");
      }
      const restored = parsed.data;
      const normRestoredName = restored.name.trim().toLowerCase();
      if (existing.some((v) => v.id !== id && v.name.trim().toLowerCase() === normRestoredName)) {
        throw new B4WorkError(
          "CONFLICT",
          `Can't undo this: there is another view "${restored.name}" now.`,
        );
      }
      saveRawSmartViews(
        ctx,
        existing.map((v) => (v.id === id ? restored : v)),
      );
      return;
    }

    // It was deleted
    const parsed = SmartViewSchema.safeParse(normalizedBefore);
    if (!parsed.success) {
      throw new B4WorkError("VALIDATION", "Can't undo this: the old view can't be read.");
    }
    const restored = parsed.data;
    const normRestoredName = restored.name.trim().toLowerCase();
    const takenName = `Can't undo this: there is another view "${restored.name}" now.`;

    if (current) throw new B4WorkError("CONFLICT", "Can't undo this: the view is back already.");
    if (existing.length >= MAX_SMART_VIEWS) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this: there are ${MAX_SMART_VIEWS} views already. Delete one first.`,
      );
    }
    if (existing.some((v) => v.name.trim().toLowerCase() === normRestoredName)) {
      throw new B4WorkError("CONFLICT", takenName);
    }
    saveRawSmartViews(ctx, [...existing, restored]);
    return;
  }

  if (patchAfter === null) {
    if (!current) throw new B4WorkError("CONFLICT", ALREADY_DELETED);
    saveRawSmartViews(
      ctx,
      existing.filter((v) => v.id !== id),
    );
  }
}
