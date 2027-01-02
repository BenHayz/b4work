import {
  BUILTIN_SMART_VIEW_BY_ID,
  type PageKind,
  type PinEntityType,
  type PinnedEntry,
  type ReorderPinsInput,
  type SmartView,
  type Space,
  type TogglePinInput,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { getItemRaw } from "./items.ts";
import { safeJsonParse } from "./mappers.ts";
import { formatModuleDisabledMessage } from "./modules.ts";
import { getPageRaw } from "./pages.ts";
import { getSmartView, listSmartViews } from "./smartViews.ts";
import { listSpaces } from "./spaces.ts";

export const MAX_PINNED_ENTRIES = 12;
const PINNED_STATE_KEY = "pinned_entries";

interface RawPinRef {
  entityType: PinEntityType;
  id: string;
  pinnedAt: string;
}

function loadRawPinRefs(ctx: CoreContext): RawPinRef[] {
  const row = ctx.conn.db
    .prepare("SELECT value_json FROM app_state WHERE key = ?")
    .get(PINNED_STATE_KEY) as { value_json: string } | undefined;
  if (!row) return [];

  const parsed = safeJsonParse<unknown>(row.value_json, []);
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const clean: RawPinRef[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const entityType = obj.entityType;
    const id = obj.id;
    const pinnedAt = obj.pinnedAt;
    if (
      (entityType !== "item" && entityType !== "page" && entityType !== "smart_view") ||
      typeof id !== "string" ||
      !id.trim()
    ) {
      continue;
    }
    const key = `${entityType}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({
      entityType,
      id,
      pinnedAt: typeof pinnedAt === "string" && pinnedAt ? pinnedAt : ctx.nowIso(),
    });
  }
  return clean;
}

function saveRawPinRefs(ctx: CoreContext, refs: readonly RawPinRef[]): void {
  const now = ctx.nowIso();
  const valueJson = JSON.stringify(refs);
  ctx.conn.db
    .prepare(
      `INSERT INTO app_state (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(PINNED_STATE_KEY, valueJson, now);
}

function isGlobalPagesRouteEnabled(ctx: CoreContext): boolean {
  const mod = ctx.listEffectiveModules().find((m) => m.manifest.id === "pages");
  return Boolean(mod && mod.globalMode === "enabled" && mod.effectiveEnabled);
}

function isPageVisibleForPin(ctx: CoreContext, spaceId: string | null): boolean {
  if (spaceId !== null) {
    return ctx.isModuleEnabled("pages", spaceId);
  }
  // In `per_space` mode, global `/pages` redirects to Settings -> hide personal pinned pages!
  return isGlobalPagesRouteEnabled(ctx);
}

function isAgentsVisibleForPins(ctx: CoreContext): boolean {
  const mod = ctx.listEffectiveModules().find((m) => m.manifest.id === "agents");
  return Boolean(mod && mod.globalMode !== "disabled");
}

function isSmartViewVisibleForPin(
  ctx: CoreContext,
  sv: SmartView,
  agentsVisible = isAgentsVisibleForPins(ctx),
): boolean {
  if (sv.missingSpace) return false;
  if (!agentsVisible) {
    if (sv.filter.waitingOn.includes("agent") || sv.filter.hasAgentRef === true) {
      return false;
    }
  }
  return true;
}

interface PinVisibilityLookup {
  spaceMap: ReadonlyMap<string, Space>;
  smartViewMap: ReadonlyMap<string, SmartView> | null;
  agentsVisible: boolean;
}

function buildPinVisibilityLookup(
  ctx: CoreContext,
  refs: readonly RawPinRef[],
  spacesById?: ReadonlyMap<string, Space>,
): PinVisibilityLookup {
  const hasSpaceEntity = refs.some((r) => r.entityType === "item" || r.entityType === "page");
  const spaceMap =
    spacesById ??
    (hasSpaceEntity
      ? new Map<string, Space>(listSpaces(ctx).map((sp) => [sp.id, sp]))
      : new Map<string, Space>());
  const hasSmartViewRef = refs.some((r) => r.entityType === "smart_view");
  const smartViewMap = hasSmartViewRef
    ? new Map<string, SmartView>(listSmartViews(ctx).map((sv) => [sv.id, sv]))
    : null;
  const agentsVisible = hasSmartViewRef ? isAgentsVisibleForPins(ctx) : true;
  return { spaceMap, smartViewMap, agentsVisible };
}

/**
 * Single visibility + hydration predicate shared by `listHydratedPins` and `pruneDeadPinRefs`
 * so module-disabled, archived, or deleted pins never consume active cap slots or diverge from
 * what is shown in the sidebar.
 */
function hydratePinRef(
  ctx: CoreContext,
  ref: RawPinRef,
  lookup: PinVisibilityLookup,
): PinnedEntry | null {
  if (ref.entityType === "item") {
    const item = ctx.getItem(ref.id);
    if (!item || item.archivedAt !== null) return null;
    const sp = item.spaceId ? (lookup.spaceMap.get(item.spaceId) ?? null) : null;
    if (item.spaceId !== null && (!sp || sp.archivedAt !== null)) return null;
    return {
      entityType: "item",
      id: item.id,
      title: item.title,
      spaceId: item.spaceId,
      spaceSlug: sp?.slug ?? null,
      spaceColor: sp?.color ?? null,
      ...(item.parentTitle ? { parentTitle: item.parentTitle } : {}),
      completed: Boolean(item.completedAt),
      pinnedAt: ref.pinnedAt,
    };
  }
  if (ref.entityType === "page") {
    const page = ctx.getPage(ref.id);
    if (!page) return null;
    if (!isPageVisibleForPin(ctx, page.spaceId)) return null;
    const sp = page.spaceId ? (lookup.spaceMap.get(page.spaceId) ?? null) : null;
    if (page.spaceId !== null && (!sp || sp.archivedAt !== null)) return null;
    return {
      entityType: "page",
      id: page.id,
      title: page.title,
      spaceId: page.spaceId,
      spaceSlug: sp?.slug ?? null,
      spaceColor: sp?.color ?? null,
      kind: page.kind as PageKind,
      pinnedAt: ref.pinnedAt,
    };
  }
  const builtin = BUILTIN_SMART_VIEW_BY_ID.get(ref.id);
  if (builtin) {
    if (builtin.requiresAgents && !lookup.agentsVisible) return null;
    return {
      entityType: "smart_view",
      id: builtin.id,
      title: builtin.name,
      icon: builtin.icon,
      color: null,
      isBuiltin: true,
      pinnedAt: ref.pinnedAt,
    };
  }
  const sv = lookup.smartViewMap?.get(ref.id);
  if (!sv || !isSmartViewVisibleForPin(ctx, sv, lookup.agentsVisible)) return null;
  return {
    entityType: "smart_view",
    id: sv.id,
    title: sv.name,
    icon: sv.icon,
    color: sv.color,
    isBuiltin: false,
    pinnedAt: ref.pinnedAt,
  };
}

export function listHydratedPins(
  ctx: CoreContext,
  spacesById?: ReadonlyMap<string, Space>,
): PinnedEntry[] {
  const refs = loadRawPinRefs(ctx);
  if (refs.length === 0) return [];

  const lookup = buildPinVisibilityLookup(ctx, refs, spacesById);
  const result: PinnedEntry[] = [];

  for (const ref of refs) {
    const entry = hydratePinRef(ctx, ref, lookup);
    if (entry) result.push(entry);
  }

  return result;
}

export function resolvePinTitle(ctx: CoreContext, entityType: PinEntityType, id: string): string {
  if (entityType === "item") {
    return getItemRaw(ctx, id)?.title ?? id;
  }
  if (entityType === "page") {
    return getPageRaw(ctx, id)?.title ?? id;
  }
  const builtin = BUILTIN_SMART_VIEW_BY_ID.get(id);
  if (builtin) return builtin.name;
  return getSmartView(ctx, id)?.name ?? id;
}

export function isEntityPinned(ctx: CoreContext, entityType: PinEntityType, id: string): boolean {
  return loadRawPinRefs(ctx).some((r) => r.entityType === entityType && r.id === id);
}

function pruneDeadPinRefs(ctx: CoreContext, refs: readonly RawPinRef[]): RawPinRef[] {
  if (refs.length === 0) return [];
  const lookup = buildPinVisibilityLookup(ctx, refs);
  return refs.filter((ref) => hydratePinRef(ctx, ref, lookup) !== null);
}

export function togglePin(
  ctx: CoreContext,
  input: TogglePinInput,
  options: MutationOptions = {},
): { pinned: boolean; pins: PinnedEntry[] } {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may modify pinned favorites");
  }

  return ctx.conn.transaction(() => {
    const refs = loadRawPinRefs(ctx);
    const existsIdx = refs.findIndex((r) => r.entityType === input.entityType && r.id === input.id);

    let pinned: boolean;
    let targetTitle = input.id;
    let nextRefs: RawPinRef[];
    let patchBefore: Record<string, unknown>;
    let patchAfter: Record<string, unknown>;

    if (existsIdx !== -1) {
      // Unpinning ALWAYS succeeds even if the underlying item/page/view was deleted or module-disabled!
      const removed = refs[existsIdx] as RawPinRef;
      targetTitle = resolvePinTitle(ctx, input.entityType, input.id);
      nextRefs = refs.filter((_, idx) => idx !== existsIdx);
      pinned = false;
      patchBefore = {
        entityType: input.entityType,
        id: input.id,
        pinned: true,
        index: existsIdx,
        pinnedAt: removed.pinnedAt,
      };
      patchAfter = {
        entityType: input.entityType,
        id: input.id,
        pinned: false,
        index: null,
        pinnedAt: null,
      };
    } else {
      if (input.entityType === "item") {
        const item = ctx.getItem(input.id);
        if (!item) {
          throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
        }
        if (item.archivedAt !== null) {
          throw new B4WorkError("VALIDATION", "Cannot pin an archived item");
        }
        if (item.spaceId && ctx.getSpace(item.spaceId)?.archivedAt !== null) {
          throw new B4WorkError("VALIDATION", "Cannot pin an item in an archived Space");
        }
        targetTitle = item.title;
      } else if (input.entityType === "page") {
        const page = ctx.getPage(input.id);
        if (!page) {
          throw new B4WorkError("NOT_FOUND", `Page not found: ${input.id}`);
        }
        if (page.spaceId && ctx.getSpace(page.spaceId)?.archivedAt !== null) {
          throw new B4WorkError("VALIDATION", "Cannot pin a page in an archived Space");
        }
        if (!isPageVisibleForPin(ctx, page.spaceId)) {
          const pagesMode =
            ctx.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ??
            "disabled";
          throw new B4WorkError(
            "MODULE_DISABLED",
            formatModuleDisabledMessage("pages", {
              spaceName: page.spaceId ? (ctx.getSpace(page.spaceId)?.name ?? null) : null,
              perSpace: page.spaceId === null && pagesMode === "per_space",
            }),
            { moduleId: "pages", spaceId: page.spaceId },
          );
        }
        targetTitle = page.title;
      } else {
        const builtin = BUILTIN_SMART_VIEW_BY_ID.get(input.id);
        if (builtin) {
          if (builtin.requiresAgents && !isAgentsVisibleForPins(ctx)) {
            throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("agents"), {
              moduleId: "agents",
            });
          }
          targetTitle = builtin.name;
        } else {
          const sv = getSmartView(ctx, input.id);
          if (!sv) {
            throw new B4WorkError("NOT_FOUND", `View not found: ${input.id}`);
          }
          if (sv.missingSpace) {
            throw new B4WorkError(
              "VALIDATION",
              "The Space of this view was deleted. Pick another one first.",
            );
          }
          if (!isSmartViewVisibleForPin(ctx, sv)) {
            throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("agents"), {
              moduleId: "agents",
            });
          }
          targetTitle = sv.name;
        }
      }

      // Enforce the 12-pin cap against live entries while keeping soft-deleted/archived refs intact
      // so undoing a delete or archive still restores the item's pin cleanly.
      const liveRefs = pruneDeadPinRefs(ctx, refs);

      if (liveRefs.length >= MAX_PINNED_ENTRIES) {
        throw new B4WorkError(
          "VALIDATION",
          `You can keep up to ${MAX_PINNED_ENTRIES} things in the sidebar. Remove one first.`,
        );
      }

      const pinnedAt = ctx.nowIso();
      nextRefs = [
        ...refs,
        {
          entityType: input.entityType,
          id: input.id,
          pinnedAt,
        },
      ];
      pinned = true;
      patchBefore = {
        entityType: input.entityType,
        id: input.id,
        pinned: false,
        index: null,
        pinnedAt: null,
      };
      patchAfter = {
        entityType: input.entityType,
        id: input.id,
        pinned: true,
        index: nextRefs.length - 1,
        pinnedAt,
      };
    }

    saveRawPinRefs(ctx, nextRefs);

    ctx.recordEvent({
      options,
      action: pinned ? "pin.added" : "pin.removed",
      entityType: "pin",
      entityId: input.id,
      summary: pinned ? `Pinned "${targetTitle}"` : `Unpinned "${targetTitle}"`,
      patchBefore,
      patchAfter,
    });

    return {
      pinned,
      pins: listHydratedPins(ctx),
    };
  });
}

export function applyPinPatchReverse(
  ctx: CoreContext,
  entityId: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  if (!patchBefore || typeof patchBefore.pinned !== "boolean") {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this: this sidebar change was saved without the previous state.",
    );
  }
  const rawType = patchBefore.entityType ?? patchAfter?.entityType;
  if (rawType !== "item" && rawType !== "page" && rawType !== "smart_view") {
    throw new B4WorkError("VALIDATION", "Can't undo this: unknown pinned entry type.");
  }
  const entityType: PinEntityType = rawType;
  const id = typeof patchBefore.id === "string" && patchBefore.id ? patchBefore.id : entityId;
  const title = resolvePinTitle(ctx, entityType, id);
  const targetPinned = patchBefore.pinned;
  const expectedPinned =
    patchAfter && typeof patchAfter.pinned === "boolean" ? patchAfter.pinned : !targetPinned;

  const refs = loadRawPinRefs(ctx);
  const currentlyPinned = refs.some((r) => r.entityType === entityType && r.id === id);

  if (currentlyPinned !== expectedPinned) {
    throw new B4WorkError(
      "CONFLICT",
      `Can't undo this: "${title}" was ${currentlyPinned ? "pinned" : "unpinned"} again later. Undo that first.`,
      { field: "pinned", entityTitle: title },
    );
  }

  if (!targetPinned) {
    saveRawPinRefs(
      ctx,
      refs.filter((r) => !(r.entityType === entityType && r.id === id)),
    );
    return;
  }

  // Re-pinning: verify target still exists and is pinnable
  if (entityType === "item") {
    const item = ctx.getItem(id);
    if (!item) {
      throw new B4WorkError("CONFLICT", `Can't pin "${title}" back: it is in the Trash.`);
    }
    if (item.archivedAt !== null) {
      throw new B4WorkError("CONFLICT", `Can't pin "${title}" back: it is archived.`);
    }
    if (item.spaceId && ctx.getSpace(item.spaceId)?.archivedAt !== null) {
      throw new B4WorkError("CONFLICT", `Can't pin "${title}" back: its Space is archived.`);
    }
  } else if (entityType === "page") {
    const page = ctx.getPage(id);
    if (!page) {
      throw new B4WorkError("CONFLICT", `Can't pin "${title}" back: it is in the Trash.`);
    }
    if (page.spaceId && ctx.getSpace(page.spaceId)?.archivedAt !== null) {
      throw new B4WorkError("CONFLICT", `Can't pin "${title}" back: its Space is archived.`);
    }
    if (!isPageVisibleForPin(ctx, page.spaceId)) {
      const pagesMode =
        ctx.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled";
      throw new B4WorkError(
        "MODULE_DISABLED",
        formatModuleDisabledMessage("pages", {
          spaceName: page.spaceId ? (ctx.getSpace(page.spaceId)?.name ?? null) : null,
          perSpace: page.spaceId === null && pagesMode === "per_space",
        }),
        { moduleId: "pages", spaceId: page.spaceId },
      );
    }
  } else {
    const builtin = BUILTIN_SMART_VIEW_BY_ID.get(id);
    if (builtin) {
      if (builtin.requiresAgents && !isAgentsVisibleForPins(ctx)) {
        throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("agents"), {
          moduleId: "agents",
        });
      }
    } else {
      const sv = getSmartView(ctx, id);
      if (!sv) {
        throw new B4WorkError("CONFLICT", `Can't pin "${title}" back: the view was deleted.`);
      }
      if (sv.missingSpace) {
        throw new B4WorkError(
          "CONFLICT",
          `Can't pin "${title}" back: the Space of this view was deleted.`,
        );
      }
      if (!isSmartViewVisibleForPin(ctx, sv)) {
        throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("agents"), {
          moduleId: "agents",
        });
      }
    }
  }

  const liveRefs = pruneDeadPinRefs(ctx, refs);
  if (liveRefs.length >= MAX_PINNED_ENTRIES) {
    throw new B4WorkError(
      "CONFLICT",
      `Can't keep "${title}" in the sidebar again: there are already ${MAX_PINNED_ENTRIES} things in the sidebar. Remove one first.`,
    );
  }

  const desiredIndex =
    typeof patchBefore.index === "number" && Number.isInteger(patchBefore.index)
      ? Math.max(0, Math.min(patchBefore.index, refs.length))
      : refs.length;
  const pinnedAt =
    typeof patchBefore.pinnedAt === "string" && patchBefore.pinnedAt
      ? patchBefore.pinnedAt
      : ctx.nowIso();

  const nextRefs = [...refs];
  nextRefs.splice(desiredIndex, 0, { entityType, id, pinnedAt });
  saveRawPinRefs(ctx, nextRefs);
}

interface PinOrderKey {
  entityType: PinEntityType;
  id: string;
}

function pinKey(ref: { entityType: PinEntityType; id: string }): string {
  return `${ref.entityType}:${ref.id}`;
}

function readPinOrderList(raw: unknown): PinOrderKey[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PinOrderKey[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const entityType = obj.entityType;
    const id = obj.id;
    if (
      (entityType !== "item" && entityType !== "page" && entityType !== "smart_view") ||
      typeof id !== "string" ||
      !id.trim()
    ) {
      continue;
    }
    const key = `${entityType}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ entityType, id });
  }
  return out;
}

/** Places matching `orderedKeys` into the slots currently held by those keys, keeping hidden refs in place. */
function reorderRefsKeepingOthersInPlace(
  refs: readonly RawPinRef[],
  orderedKeys: readonly PinOrderKey[],
): RawPinRef[] {
  const refByKey = new Map(refs.map((r) => [pinKey(r), r]));
  const requested: RawPinRef[] = [];
  const requestedKeys = new Set<string>();
  for (const item of orderedKeys) {
    const key = pinKey(item);
    if (requestedKeys.has(key)) continue;
    const existing = refByKey.get(key);
    if (!existing) continue;
    requestedKeys.add(key);
    requested.push(existing);
  }
  if (requested.length <= 1) return [...refs];

  let cursor = 0;
  return refs.map((ref) => {
    if (!requestedKeys.has(pinKey(ref))) return ref;
    const replacement = requested[cursor];
    cursor += 1;
    return replacement ?? ref;
  });
}

export function reorderPins(
  ctx: CoreContext,
  input: ReorderPinsInput,
  options: MutationOptions = {},
): { pins: PinnedEntry[] } {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may modify pinned favorites");
  }

  return ctx.conn.transaction(() => {
    const refs = loadRawPinRefs(ctx);
    if (refs.length <= 1) {
      return { pins: listHydratedPins(ctx) };
    }

    const nextRefs = reorderRefsKeepingOthersInPlace(refs, input.pins);
    const changed = refs.some((ref, idx) => {
      const next = nextRefs[idx];
      return !next || pinKey(ref) !== pinKey(next);
    });
    if (!changed) {
      return { pins: listHydratedPins(ctx) };
    }

    saveRawPinRefs(ctx, nextRefs);
    ctx.recordEvent({
      options,
      action: "pins.reordered",
      entityType: "pin",
      entityId: "pins",
      summary: "Changed the order in the sidebar",
      patchBefore: { order: refs.map(({ entityType, id }) => ({ entityType, id })) },
      patchAfter: { order: nextRefs.map(({ entityType, id }) => ({ entityType, id })) },
    });

    return { pins: listHydratedPins(ctx) };
  });
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function getPinOrderConflictState(
  ctx: CoreContext,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): "revert" | "already_reverted" | "conflict" {
  const beforeOrder = readPinOrderList(patchBefore?.order);
  const afterOrder = readPinOrderList(patchAfter?.order);
  if (!beforeOrder || !afterOrder) return "conflict";

  const refs = loadRawPinRefs(ctx);
  const currentKeys = new Set(refs.map(pinKey));
  const beforeSubset = beforeOrder.map(pinKey).filter((k) => currentKeys.has(k));
  const afterSubset = afterOrder.map(pinKey).filter((k) => currentKeys.has(k));
  const tracked = new Set(beforeSubset);
  const currentSubset = refs.map(pinKey).filter((k) => tracked.has(k));

  if (sameOrder(currentSubset, beforeSubset)) return "already_reverted";
  if (sameOrder(currentSubset, afterSubset)) return "revert";
  return "conflict";
}

export function applyPinReorderPatchReverse(
  ctx: CoreContext,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  const beforeOrder = readPinOrderList(patchBefore?.order);
  if (!beforeOrder) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this: this sidebar order change was saved without the previous order.",
    );
  }
  const state = getPinOrderConflictState(ctx, patchBefore, patchAfter);
  if (state === "already_reverted") return;
  if (state === "conflict") {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo this: you have changed the order in the sidebar since. Undo that first.",
      { field: "order", entityTitle: "Sidebar" },
    );
  }
  const refs = loadRawPinRefs(ctx);
  saveRawPinRefs(ctx, reorderRefsKeepingOthersInPlace(refs, beforeOrder));
}
