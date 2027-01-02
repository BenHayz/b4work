import {
  generateOrderKeyBetween,
  type Item,
  isValidOrderKey,
  shiftDateKey,
} from "@b4work/contracts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { safeJsonParse } from "./mappers.ts";

export const TODAY_ORDER_STATE_KEY = "today_order";
export const PAST_TODAY_ORDER_RETENTION_DAYS = 30;
export const MAX_FUTURE_TODAY_ORDER_DAYS = 400;

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ORDER_KEY_LEN = 64;

export function loadTodayOrderMap(ctx: CoreContext): Record<string, Record<string, string>> {
  const row = ctx.conn.db
    .prepare("SELECT value_json FROM app_state WHERE key = ?")
    .get(TODAY_ORDER_STATE_KEY) as { value_json: string } | undefined;
  if (!row) return {};
  const parsed = safeJsonParse<unknown>(row.value_json, {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [dateKey, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const inner: Record<string, string> = {};
    for (const [id, pos] of Object.entries(entry as Record<string, unknown>)) {
      if (typeof pos === "string" && pos.length > 0 && pos.length <= MAX_ORDER_KEY_LEN) {
        inner[id] = pos;
      }
    }
    out[dateKey] = inner;
  }
  return out;
}

function findActiveItemIds(ctx: CoreContext, candidateIds: readonly string[]): Set<string> {
  const active = new Set<string>();
  const unique = Array.from(new Set(candidateIds));
  for (let start = 0; start < unique.length; start += 400) {
    const chunk = unique.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `SELECT id FROM items
         WHERE id IN (${placeholders})
           AND deleted_at IS NULL
           AND archived_at IS NULL`,
      )
      .all(...chunk) as Array<{ id: string }>;
    for (const row of rows) active.add(row.id);
  }
  return active;
}

/**
 * Persists per-day Today ordering while pruning stale past buckets (> 30 days ago) and dead future
 * buckets without ever evicting today, recent days, or active upcoming days because of far-future
 * or yearly repeating items.
 */
export function saveTodayOrderMap(
  ctx: CoreContext,
  map: Record<string, Record<string, string>>,
  protectedDateKey?: string,
): void {
  const todayKey = ctx.todayDateKey();
  const pastCutoff = shiftDateKey(todayKey, -PAST_TODAY_ORDER_RETENTION_DAYS);

  const kept = new Map<string, Record<string, string>>();
  const futureCandidates: Array<[string, Record<string, string>]> = [];

  for (const [dateKey, bucket] of Object.entries(map)) {
    if (!DATE_KEY_RE.test(dateKey) || !bucket || Object.keys(bucket).length === 0) continue;
    if (dateKey === todayKey || dateKey === protectedDateKey) {
      kept.set(dateKey, bucket);
    } else if (dateKey < todayKey) {
      if (dateKey >= pastCutoff) {
        kept.set(dateKey, bucket);
      }
    } else {
      futureCandidates.push([dateKey, bucket]);
    }
  }

  if (futureCandidates.length > 0) {
    futureCandidates.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const allFutureItemIds: string[] = [];
    for (const [, bucket] of futureCandidates) {
      for (const id of Object.keys(bucket)) allFutureItemIds.push(id);
    }
    const activeIds = findActiveItemIds(ctx, allFutureItemIds);
    let keptFutureCount =
      protectedDateKey !== undefined && protectedDateKey > todayKey && kept.has(protectedDateKey)
        ? 1
        : 0;
    for (const [dateKey, bucket] of futureCandidates) {
      if (keptFutureCount >= MAX_FUTURE_TODAY_ORDER_DAYS) break;
      const hasActiveItem = Object.keys(bucket).some((id) => activeIds.has(id));
      if (!hasActiveItem) continue;
      kept.set(dateKey, bucket);
      keptFutureCount += 1;
    }
  }

  const pruned: Record<string, Record<string, string>> = {};
  for (const dateKey of Array.from(kept.keys()).sort()) {
    const bucket = kept.get(dateKey);
    if (bucket && Object.keys(bucket).length > 0) pruned[dateKey] = bucket;
  }

  ctx.conn.db
    .prepare(
      `INSERT INTO app_state (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(TODAY_ORDER_STATE_KEY, JSON.stringify(pruned), ctx.nowIso());
}

export function getTodayOrderBucket(ctx: CoreContext, dateKey: string): Record<string, string> {
  return { ...(loadTodayOrderMap(ctx)[dateKey] ?? {}) };
}

export function applyTodayPatchReverse(
  ctx: CoreContext,
  entityId: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): void {
  if (!patchBefore || typeof patchBefore.positions !== "object" || patchBefore.positions === null) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this: this Today order was saved without the previous order.",
    );
  }
  const dateKey =
    typeof patchBefore.dateKey === "string" && patchBefore.dateKey ? patchBefore.dateKey : entityId;
  const beforePositions = patchBefore.positions as Record<string, unknown>;
  const afterPositions =
    patchAfter && typeof patchAfter.positions === "object" && patchAfter.positions !== null
      ? (patchAfter.positions as Record<string, unknown>)
      : null;

  const orderMap = loadTodayOrderMap(ctx);
  const currentBucket = { ...(orderMap[dateKey] ?? {}) };

  if (afterPositions) {
    for (const [itemId, expectedPos] of Object.entries(afterPositions)) {
      const actualPos = currentBucket[itemId] ?? null;
      const expected = typeof expectedPos === "string" ? expectedPos : null;
      if (actualPos !== expected) {
        throw new B4WorkError(
          "CONFLICT",
          "Can't undo this: the order of Today was changed again later. Undo that first.",
          { field: "positions", entityTitle: "Today" },
        );
      }
    }
  }

  for (const [itemId, prevPos] of Object.entries(beforePositions)) {
    if (typeof prevPos === "string" && prevPos.length > 0 && prevPos.length <= MAX_ORDER_KEY_LEN) {
      currentBucket[itemId] = prevPos;
    } else {
      delete currentBucket[itemId];
    }
  }

  orderMap[dateKey] = currentBucket;
  saveTodayOrderMap(ctx, orderMap, dateKey);
}

interface OrderedTargetEntry {
  id: string;
  targetPos: string;
  spawnedFromItemId: string | null;
  sourcePos: string | null;
}

function safeOrderKeyBetween(lo: string | null, hi: string | null, fallback: string): string {
  try {
    const key = generateOrderKeyBetween(lo, hi);
    if (key.length > 0 && key.length <= MAX_ORDER_KEY_LEN && isValidOrderKey(key)) return key;
  } catch {
    // Fall through if an existing bucket contained a malformed legacy key
  }
  try {
    const after =
      lo !== null ? generateOrderKeyBetween(lo, null) : generateOrderKeyBetween(null, hi);
    if (after.length > 0 && after.length <= MAX_ORDER_KEY_LEN && isValidOrderKey(after)) {
      return after;
    }
  } catch {
    // Fall through to fallback
  }
  return isValidOrderKey(fallback) ? fallback : generateOrderKeyBetween(null, null);
}

function findStrictlyGreaterPos(
  entries: readonly OrderedTargetEntry[],
  startIdx: number,
  lo: string,
): string | null {
  for (let i = startIdx; i < entries.length; i += 1) {
    const pos = entries[i]?.targetPos;
    if (pos !== undefined && pos > lo) return pos;
  }
  return null;
}

function compareOnSourceDay(aPos: string, aId: string, bPos: string, bId: string): number {
  if (aPos !== bPos) return aPos < bPos ? -1 : 1;
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

/**
 * Picks a fractional key for `nextItem` inside `targetBucket` without mutating any existing key,
 * preserving the exact relative order from the source day regardless of tick order while respecting
 * items that were already manually ordered on the target day.
 */
function computeNextDayOrderPosition(
  existingEntries: readonly OrderedTargetEntry[],
  completedItemId: string,
  sourcePos: string,
): string {
  const takenPositions = new Set(existingEntries.map((e) => e.targetPos));

  let prevPeerIdx = -1;
  let nextPeerIdx = existingEntries.length;

  for (let i = 0; i < existingEntries.length; i += 1) {
    const entry = existingEntries[i] as OrderedTargetEntry;
    if (entry.sourcePos === null || entry.spawnedFromItemId === null) continue;
    const cmp = compareOnSourceDay(
      entry.sourcePos,
      entry.spawnedFromItemId,
      sourcePos,
      completedItemId,
    );
    if (cmp < 0) {
      prevPeerIdx = i;
    } else if (cmp > 0 && nextPeerIdx === existingEntries.length) {
      nextPeerIdx = i;
    }
  }

  // Case 1: No same-source-day peers exist on the target day yet.
  const canReuseSourcePos = isValidOrderKey(sourcePos);
  if (prevPeerIdx === -1 && nextPeerIdx === existingEntries.length) {
    if (existingEntries.length === 0) {
      return canReuseSourcePos ? sourcePos : generateOrderKeyBetween(null, null);
    }
    const allCarriedRecurring = existingEntries.every((e) => e.spawnedFromItemId !== null);
    if (canReuseSourcePos && allCarriedRecurring && !takenPositions.has(sourcePos)) {
      return sourcePos;
    }
    const lastPos = (existingEntries[existingEntries.length - 1] as OrderedTargetEntry).targetPos;
    return safeOrderKeyBetween(lastPos, null, sourcePos);
  }

  // Guard against a manually scrambled target day where a later peer sits before an earlier peer.
  if (prevPeerIdx >= nextPeerIdx) {
    const lo = (existingEntries[prevPeerIdx] as OrderedTargetEntry).targetPos;
    const hi = findStrictlyGreaterPos(existingEntries, prevPeerIdx + 1, lo);
    return safeOrderKeyBetween(lo, hi, sourcePos);
  }

  // Case 2: At least one same-source-day peer is already ordered on the target day.
  const peerLoIdx = prevPeerIdx;
  const peerHiIdx = nextPeerIdx < existingEntries.length ? nextPeerIdx : -1;

  let lo: string | null;
  let hi: string | null;

  if (peerLoIdx !== -1 && peerHiIdx !== -1) {
    const prevPeerPos = (existingEntries[peerLoIdx] as OrderedTargetEntry).targetPos;
    const nextPeerPos = (existingEntries[peerHiIdx] as OrderedTargetEntry).targetPos;
    if (
      canReuseSourcePos &&
      sourcePos > prevPeerPos &&
      sourcePos < nextPeerPos &&
      !takenPositions.has(sourcePos)
    ) {
      return sourcePos;
    }
    lo = (existingEntries[peerHiIdx - 1] as OrderedTargetEntry).targetPos;
    hi = nextPeerPos;
  } else if (peerHiIdx !== -1) {
    const beforeNext =
      peerHiIdx > 0 ? (existingEntries[peerHiIdx - 1] as OrderedTargetEntry) : null;
    const nextPeerPos = (existingEntries[peerHiIdx] as OrderedTargetEntry).targetPos;
    const onlyCarriedBefore = existingEntries
      .slice(0, peerHiIdx)
      .every((e) => e.spawnedFromItemId !== null);
    if (
      canReuseSourcePos &&
      sourcePos < nextPeerPos &&
      !takenPositions.has(sourcePos) &&
      (beforeNext === null || onlyCarriedBefore || sourcePos > beforeNext.targetPos)
    ) {
      return sourcePos;
    }
    lo = beforeNext?.targetPos ?? null;
    hi = nextPeerPos;
  } else {
    const prevPeerPos = (existingEntries[peerLoIdx] as OrderedTargetEntry).targetPos;
    const afterPrev =
      peerLoIdx + 1 < existingEntries.length
        ? (existingEntries[peerLoIdx + 1] as OrderedTargetEntry)
        : null;
    const onlyCarriedAfter = existingEntries
      .slice(peerLoIdx + 1)
      .every((e) => e.spawnedFromItemId !== null);
    if (
      canReuseSourcePos &&
      sourcePos > prevPeerPos &&
      !takenPositions.has(sourcePos) &&
      (afterPrev === null || onlyCarriedAfter || sourcePos < afterPrev.targetPos)
    ) {
      return sourcePos;
    }
    lo = prevPeerPos;
    hi = afterPrev?.targetPos ?? null;
  }

  if (lo !== null && hi !== null && lo >= hi) {
    hi = findStrictlyGreaterPos(existingEntries, Math.max(0, peerHiIdx), lo);
  }
  return safeOrderKeyBetween(lo, hi, sourcePos);
}

function candidateSourceDatesForItem(
  item: Item,
  todayKey: string,
  previousScheduledFor?: string | null,
): string[] {
  const candidates: string[] = [];
  const push = (dateKey: string | null | undefined) => {
    if (dateKey && DATE_KEY_RE.test(dateKey) && !candidates.includes(dateKey)) {
      candidates.push(dateKey);
    }
  };

  const baseStart = previousScheduledFor ?? item.scheduledFor;
  const rawEnd = item.meta.endDate;
  const effectiveEnd =
    typeof rawEnd === "string" && DATE_KEY_RE.test(rawEnd) && baseStart && rawEnd >= baseStart
      ? rawEnd
      : baseStart;
  if (baseStart && effectiveEnd && baseStart <= todayKey && effectiveEnd >= todayKey) {
    push(todayKey);
  }
  push(previousScheduledFor);
  push(item.scheduledFor);
  return candidates;
}

/**
 * Whether `carryRecurringTodayOrder` will record a Today-order entry for `nextDateKey`.
 * Used by callers such as `skipRecurringOccurrence` to group multi-event mutations into one batch.
 */
export function hasRecurringTodayOrderToCarry(
  ctx: CoreContext,
  sourceItem: Item,
  nextDateKey: string | null,
  previousScheduledFor?: string | null,
): boolean {
  if (!ctx.isModuleEnabled("today")) return false;
  if (!nextDateKey || !DATE_KEY_RE.test(nextDateKey)) return false;
  const orderMap = loadTodayOrderMap(ctx);
  const candidates = candidateSourceDatesForItem(
    sourceItem,
    ctx.todayDateKey(),
    previousScheduledFor,
  );
  return candidates.some(
    (candidate) => candidate !== nextDateKey && orderMap[candidate]?.[sourceItem.id] !== undefined,
  );
}

/**
 * When a completed or skipped repeating item had an explicit Today order on its source day, places
 * its next occurrence into `today_order[nextItem.scheduledFor]` at the corresponding relative
 * position and logs a reversible `today.reordered` event in the same undoable batch.
 */
export function carryRecurringTodayOrder(
  ctx: CoreContext,
  completedItem: Item,
  nextItem: Item,
  options: MutationOptions,
  previousScheduledFor?: string | null,
): void {
  if (!ctx.isModuleEnabled("today")) return;
  const nextDateKey = nextItem.scheduledFor;
  if (!nextDateKey || !DATE_KEY_RE.test(nextDateKey)) return;

  const orderMap = loadTodayOrderMap(ctx);
  const todayKey = ctx.todayDateKey();
  const candidates = candidateSourceDatesForItem(completedItem, todayKey, previousScheduledFor);

  let sourceDateKey: string | null = null;
  let sourcePos: string | undefined;
  for (const candidate of candidates) {
    if (candidate === nextDateKey) continue;
    const pos = orderMap[candidate]?.[completedItem.id];
    if (pos !== undefined) {
      sourceDateKey = candidate;
      sourcePos = pos;
      break;
    }
  }
  if (!sourceDateKey || sourcePos === undefined) return;

  const sourceBucket = orderMap[sourceDateKey] ?? {};
  const targetBucket = { ...(orderMap[nextDateKey] ?? {}) };
  const targetIds = Object.keys(targetBucket).filter((id) => id !== nextItem.id);

  const spawnedFromById = new Map<string, string | null>();
  for (let start = 0; start < targetIds.length; start += 400) {
    const chunk = targetIds.slice(start, start + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(
        `SELECT id, meta_json FROM items
         WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      )
      .all(...chunk) as Array<{ id: string; meta_json: string | null }>;
    for (const row of rows) {
      const meta = row.meta_json ? safeJsonParse<Record<string, unknown>>(row.meta_json, {}) : {};
      const fromId =
        typeof meta.spawnedFromItemId === "string" && meta.spawnedFromItemId.length > 0
          ? meta.spawnedFromItemId
          : null;
      spawnedFromById.set(row.id, fromId);
    }
  }

  const existingEntries: OrderedTargetEntry[] = [];
  for (const id of targetIds) {
    if (!spawnedFromById.has(id)) continue;
    const targetPos = targetBucket[id];
    if (targetPos === undefined) continue;
    const spawnedFromItemId = spawnedFromById.get(id) ?? null;
    // Recognize both spawned successors (meta.spawnedFromItemId in sourceBucket) and skipped-in-place
    // peers (the item's own id in sourceBucket) so skipping or completing in any order preserves order.
    const carriedFromId =
      spawnedFromItemId && sourceBucket[spawnedFromItemId] !== undefined
        ? spawnedFromItemId
        : sourceBucket[id] !== undefined
          ? id
          : spawnedFromItemId;
    existingEntries.push({
      id,
      targetPos,
      spawnedFromItemId: carriedFromId,
      sourcePos: carriedFromId ? (sourceBucket[carriedFromId] ?? null) : null,
    });
  }
  existingEntries.sort((a, b) => {
    if (a.targetPos !== b.targetPos) return a.targetPos < b.targetPos ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const assignedPos = computeNextDayOrderPosition(existingEntries, completedItem.id, sourcePos);
  const prevPos = targetBucket[nextItem.id] ?? null;
  targetBucket[nextItem.id] = assignedPos;
  orderMap[nextDateKey] = targetBucket;
  saveTodayOrderMap(ctx, orderMap, nextDateKey);

  ctx.recordEvent({
    options,
    action: "today.reordered",
    entityType: "today",
    entityId: nextDateKey,
    summary: `Kept "${nextItem.title}" in Today order`,
    patchBefore: {
      dateKey: nextDateKey,
      positions: { [nextItem.id]: prevPos },
      ...(nextItem.spaceId !== null ? { spaceId: nextItem.spaceId } : {}),
    },
    patchAfter: {
      dateKey: nextDateKey,
      count: 1,
      positions: { [nextItem.id]: assignedPos },
      ...(nextItem.spaceId !== null ? { spaceId: nextItem.spaceId } : {}),
    },
  });
}
