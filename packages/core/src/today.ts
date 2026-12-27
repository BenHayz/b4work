import { randomUUID } from "node:crypto";
import type {
  EveningDraft,
  Item,
  RolloverItemInput,
  TodayReorderItemsInput,
  TodaySummary,
  WelcomeBackClearInput,
} from "@b4work/contracts";
import { agentName, formatDuration, getLocalDateKey, shiftDateKey } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { getUnreadAnswerItemIds } from "./agentReads.ts";
import type { CoreContext, ItemUpdateEffects, MutationOptions } from "./context.ts";
import { DUE_SOON_DAYS, listDueItems, waitingOnAfterLater } from "./deadlines.ts";
import { B4WorkError } from "./errors.ts";
import { getFocusSummaryForDate } from "./focus.ts";
import { ITEM_COLUMNS_SQL, ITEM_EFFECTIVE_END_DATE_SQL } from "./itemSql.ts";
import { getActiveBlockerCounts, getActiveBlockingCounts, getSubtaskCounts } from "./items.ts";
import { type ItemRow, mapItemRow, safeJsonParse } from "./mappers.ts";
import { listSpaces } from "./spaces.ts";

const TODAY_ORDER_STATE_KEY = "today_order";
const MAX_STORED_TODAY_ORDER_DAYS = 30;
const DUE_ITEMS_LIMIT = 30;
const DUE_PRIORITY_THRESHOLD = 25;

/**
 * Selects up to `DUE_ITEMS_LIMIT` due items for Today while guaranteeing that urgent items and
 * items due today/tomorrow/soon are NEVER pushed out by an overdue backlog.
 */
function selectTodayDueItems(allDue: readonly Item[], targetDate: string): Item[] {
  if (allDue.length <= DUE_PRIORITY_THRESHOLD) return [...allDue];
  const front: Item[] = [];
  const restOverdue: Item[] = [];
  for (const item of allDue) {
    const dueKey = item.dueAt?.slice(0, 10) ?? "";
    if (item.priority === "urgent" || dueKey >= targetDate) {
      front.push(item);
    } else {
      restOverdue.push(item);
    }
  }
  front.sort((a, b) => {
    const aUrgent = a.priority === "urgent" ? 0 : 1;
    const bUrgent = b.priority === "urgent" ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    const aDue = a.dueAt ?? "";
    const bDue = b.dueAt ?? "";
    if (aDue !== bDue) return aDue < bDue ? -1 : 1;
    return a.position < b.position ? -1 : a.position > b.position ? 1 : 0;
  });
  const limit = Math.max(DUE_ITEMS_LIMIT, front.length);
  return [...front, ...restOverdue.slice(0, Math.max(0, limit - front.length))];
}

function loadTodayOrderMap(ctx: CoreContext): Record<string, Record<string, string>> {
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
      if (typeof pos === "string" && pos.length > 0 && pos.length <= 64) {
        inner[id] = pos;
      }
    }
    out[dateKey] = inner;
  }
  return out;
}

function saveTodayOrderMap(ctx: CoreContext, map: Record<string, Record<string, string>>): void {
  // Keep only the most recent 30 date buckets so app_state never grows unbounded
  const keys = Object.keys(map).sort().slice(-MAX_STORED_TODAY_ORDER_DAYS);
  const pruned: Record<string, Record<string, string>> = {};
  for (const k of keys) {
    const bucket = map[k];
    if (bucket && Object.keys(bucket).length > 0) pruned[k] = bucket;
  }
  ctx.conn.db
    .prepare(
      `INSERT INTO app_state (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(TODAY_ORDER_STATE_KEY, JSON.stringify(pruned), ctx.nowIso());
}

export function getTodaySummary(ctx: CoreContext, dateKey?: string): TodaySummary {
  ctx.assertModuleEnabled("today");
  const targetDate = dateKey ?? ctx.todayDateKey();

  const needsMeRows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
         AND i.waiting_on = 'me'
       ORDER BY CASE i.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
         WHEN 'low' THEN 3 ELSE 4 END, i.updated_at DESC
       LIMIT 50`,
    )
    .all() as unknown as ItemRow[];

  const needsMeTotal = (
    ctx.conn.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           AND i.waiting_on = 'me'`,
      )
      .get() as { cnt: number }
  ).cnt;

  const rolloverRows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
         AND i.scheduled_for IS NOT NULL
         AND ${ITEM_EFFECTIVE_END_DATE_SQL} < ?
         -- Those are in Needs me already
         AND i.waiting_on IS NOT 'me'
       ORDER BY i.scheduled_for ASC, i.position ASC
       LIMIT 200`,
    )
    .all(targetDate) as unknown as ItemRow[];

  const rolloverTotal = (
    ctx.conn.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           AND i.scheduled_for IS NOT NULL
           AND ${ITEM_EFFECTIVE_END_DATE_SQL} < ?
           AND i.waiting_on IS NOT 'me'`,
      )
      .get(targetDate) as { cnt: number }
  ).cnt;

  const scheduledRows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         AND i.scheduled_for IS NOT NULL
         AND i.scheduled_for <= ?
         AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?
       ORDER BY (i.completed_at IS NOT NULL) ASC, i.position ASC, i.created_at DESC
       LIMIT 200`,
    )
    .all(targetDate, targetDate) as unknown as ItemRow[];

  const scheduledCounts = ctx.conn.db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN i.completed_at IS NULL AND (st."group" IS NULL OR st."group" != 'canceled') THEN 1 ELSE 0 END), 0) AS openTotal,
         COALESCE(SUM(CASE WHEN i.completed_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS doneTotal
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
         AND i.scheduled_for IS NOT NULL
         AND i.scheduled_for <= ?
         AND ${ITEM_EFFECTIVE_END_DATE_SQL} >= ?`,
    )
    .get(targetDate, targetDate) as { total: number; openTotal: number; doneTotal: number };

  const agentsMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  const waitingOnAgentRows =
    agentsMode === "disabled"
      ? ([] as ItemRow[])
      : (ctx.conn.db
          .prepare(
            `SELECT ${ITEM_COLUMNS_SQL}
             FROM items i
             LEFT JOIN spaces sp ON sp.id = i.space_id
             LEFT JOIN statuses st ON st.id = i.status_id
             WHERE i.deleted_at IS NULL
               AND i.archived_at IS NULL
               AND i.completed_at IS NULL
               AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
               AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
               AND i.waiting_on = 'agent'
             ORDER BY i.updated_at DESC
             LIMIT 50`,
          )
          .all() as unknown as ItemRow[]);

  const waitingOnAgentBySpace =
    agentsMode === "disabled"
      ? ([] as Array<{ space_id: string | null; cnt: number }>)
      : (ctx.conn.db
          .prepare(
            `SELECT i.space_id, COUNT(*) AS cnt
             FROM items i
             LEFT JOIN spaces sp ON sp.id = i.space_id
             LEFT JOIN statuses st ON st.id = i.status_id
             WHERE i.deleted_at IS NULL
               AND i.archived_at IS NULL
               AND i.completed_at IS NULL
               AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
               AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
               AND i.waiting_on = 'agent'
             GROUP BY i.space_id`,
          )
          .all() as Array<{ space_id: string | null; cnt: number }>);

  const laterCount = (
    ctx.conn.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           AND (
             (i.space_id IS NULL AND i.type != 'intake' AND i.scheduled_for IS NULL)
             OR i.waiting_on = 'date'
           )`,
      )
      .get() as { cnt: number }
  ).cnt;

  const rolloverItems = rolloverRows.map(mapItemRow);
  const needsMeItems = needsMeRows.map(mapItemRow);
  const todayOrder = loadTodayOrderMap(ctx)[targetDate] ?? {};
  const scheduledItems = scheduledRows.map(mapItemRow).sort((a, b) => {
    const aDone = a.completedAt ? 1 : 0;
    const bDone = b.completedAt ? 1 : 0;
    if (aDone !== bDone) return aDone - bDone;
    // Once someone has put the day in order, what comes later goes to the end
    const aIsNew = todayOrder[a.id] === undefined ? 1 : 0;
    const bIsNew = todayOrder[b.id] === undefined ? 1 : 0;
    if (aIsNew !== bIsNew) return aIsNew - bIsNew;
    const posA = todayOrder[a.id] ?? a.position;
    const posB = todayOrder[b.id] ?? b.position;
    if (posA !== posB) return posA < posB ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });
  const agentsAllowedCache = new Map<string, boolean>();
  const isAgentsAllowedForItem = (spaceId: string | null): boolean => {
    if (agentsMode === "disabled") return false;
    if (spaceId === null) return agentsMode === "enabled";
    const cached = agentsAllowedCache.get(spaceId);
    if (cached !== undefined) return cached;
    const allowed = ctx.isModuleEnabled("agents", spaceId);
    agentsAllowedCache.set(spaceId, allowed);
    return allowed;
  };
  const sanitizeWaiting = (item: Item): Item =>
    item.waitingOn === "agent" && !isAgentsAllowedForItem(item.spaceId)
      ? { ...item, waitingOn: null, waitingNote: null }
      : item;

  const waitingOnAgentItems = waitingOnAgentRows
    .map(mapItemRow)
    .filter((it) => isAgentsAllowedForItem(it.spaceId));
  const waitingOnAgentTotal = waitingOnAgentBySpace.reduce(
    (sum, row) => (isAgentsAllowedForItem(row.space_id) ? sum + row.cnt : sum),
    0,
  );

  // Due soon and overdue, excluding anything that belongs to Needs me, Rollover, or Scheduled
  // (using the exact criteria rather than sliced IDs so truncated lists never cause double-listing).
  const allDueItems = listDueItems(ctx, targetDate, shiftDateKey(targetDate, DUE_SOON_DAYS)).filter(
    (it) => it.waitingOn !== "me" && (it.scheduledFor === null || it.scheduledFor > targetDate),
  );
  const dueTotal = allDueItems.length;
  const overdueCount = allDueItems.filter(
    (it) => it.dueAt !== null && it.dueAt.slice(0, 10) < targetDate,
  ).length;
  const dueItems = selectTodayDueItems(allDueItems, targetDate).map(sanitizeWaiting);

  const sanitizedRolloverItems = rolloverItems.map(sanitizeWaiting);
  const sanitizedScheduledItems = scheduledItems.map(sanitizeWaiting);

  const allVisibleIds = [
    ...needsMeItems.map((i) => i.id),
    ...dueItems.map((i) => i.id),
    ...sanitizedRolloverItems.map((i) => i.id),
    ...sanitizedScheduledItems.map((i) => i.id),
    ...waitingOnAgentItems.map((i) => i.id),
  ];
  const activeBlockerCounts = getActiveBlockerCounts(ctx, allVisibleIds);
  const activeBlockingCounts = getActiveBlockingCounts(ctx, allVisibleIds);
  const subtaskCounts = getSubtaskCounts(ctx, allVisibleIds);
  const unreadAnswerItemIds = getUnreadAnswerItemIds(
    ctx,
    waitingOnAgentItems.map((i) => i.id),
  );

  return {
    dateKey: targetDate,
    needsMeItems,
    needsMeTotal,
    dueItems,
    dueTotal,
    overdueCount,
    rolloverItems: sanitizedRolloverItems,
    rolloverTotal,
    scheduledItems: sanitizedScheduledItems,
    scheduledTotal: scheduledCounts.total,
    scheduledOpenTotal: scheduledCounts.openTotal,
    scheduledDoneTotal: scheduledCounts.doneTotal,
    waitingOnAgentItems,
    waitingOnAgentTotal,
    ...(unreadAnswerItemIds.length > 0 ? { unreadAnswerItemIds } : {}),
    laterCount,
    activeBlockerCounts,
    activeBlockingCounts,
    subtaskCounts,
  };
}

/**
 * Puts the items of a day in another order. Each day has its own order, so that the lists and boards
 * of the Spaces stay as they are. The items themselves only change when they go to another time.
 */
export function reorderTodayItems(
  ctx: CoreContext,
  input: TodayReorderItemsInput,
  options: MutationOptions = {},
): Item[] {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can reorder Today items");
  }
  ctx.assertModuleEnabled("today");
  const targetDate = input.dateKey ?? ctx.todayDateKey();
  const seen = new Set<string>();
  for (const mv of input.moves) {
    if (seen.has(mv.id)) {
      throw new B4WorkError("VALIDATION", `Duplicate item ID in reorder moves: ${mv.id}`);
    }
    seen.add(mv.id);
  }

  return ctx.conn.transaction(() => {
    const existingById = new Map<string, Item>();
    let hasDaySlotChange = false;
    for (const mv of input.moves) {
      const existing = ctx.getItem(mv.id);
      if (!existing) {
        throw new B4WorkError("NOT_FOUND", `Item not found: ${mv.id}`);
      }
      if (existing.archivedAt !== null) {
        throw new B4WorkError("VALIDATION", `Cannot reorder archived item: ${mv.id}`);
      }
      const rawEnd = existing.meta.endDate;
      const effectiveEnd =
        typeof rawEnd === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(rawEnd) &&
        existing.scheduledFor !== null &&
        rawEnd >= existing.scheduledFor
          ? rawEnd
          : existing.scheduledFor;
      const isOnTargetDate =
        existing.scheduledFor !== null &&
        effectiveEnd !== null &&
        existing.scheduledFor <= targetDate &&
        effectiveEnd >= targetDate;
      if (!isOnTargetDate) {
        throw new B4WorkError(
          "VALIDATION",
          `Item "${existing.title}" is not scheduled for ${targetDate}`,
        );
      }
      existingById.set(mv.id, existing);
      if (mv.daySlot !== undefined && mv.daySlot !== existing.daySlot) {
        hasDaySlotChange = true;
      }
    }

    const effectiveOptions: MutationOptions =
      hasDaySlotChange && !options.batchId ? { ...options, batchId: randomUUID() } : options;

    const items: Item[] = [];
    for (const mv of input.moves) {
      const existing = existingById.get(mv.id) as Item;
      const staysInTime = mv.daySlot === undefined || mv.daySlot === existing.daySlot;
      items.push(
        staysInTime ? existing : ctx.updateItem(mv.id, { daySlot: mv.daySlot }, effectiveOptions),
      );
    }

    const orderMap = loadTodayOrderMap(ctx);
    const prevBucket = { ...(orderMap[targetDate] ?? {}) };
    const nextBucket = { ...prevBucket };
    const positionsBefore: Record<string, string | null> = {};
    const positionsAfter: Record<string, string | null> = {};
    for (const mv of input.moves) {
      positionsBefore[mv.id] = prevBucket[mv.id] ?? null;
      positionsAfter[mv.id] = mv.position;
      nextBucket[mv.id] = mv.position;
    }
    orderMap[targetDate] = nextBucket;
    saveTodayOrderMap(ctx, orderMap);

    ctx.recordEvent({
      options: effectiveOptions,
      action: "today.reordered",
      entityType: "today",
      entityId: targetDate,
      summary: `Reordered ${countOf(input.moves.length, "item")} on Today`,
      patchBefore: { dateKey: targetDate, positions: positionsBefore },
      patchAfter: { dateKey: targetDate, count: input.moves.length, positions: positionsAfter },
    });

    return items;
  });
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
    if (typeof prevPos === "string" && prevPos.length > 0 && prevPos.length <= 64) {
      currentBucket[itemId] = prevPos;
    } else {
      delete currentBucket[itemId];
    }
  }

  orderMap[dateKey] = currentBucket;
  saveTodayOrderMap(ctx, orderMap);
}

export function rolloverItem(
  ctx: CoreContext,
  input: RolloverItemInput,
  options: MutationOptions = {},
): Item {
  ctx.assertModuleEnabled("today");
  const targetDate = input.dateKey ?? ctx.todayDateKey();
  const existing = ctx.getItem(input.id);
  if (!existing) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${input.id}`);
  }

  switch (input.action) {
    case "today":
      return ctx.updateItem(input.id, { scheduledFor: targetDate }, options);
    case "tomorrow":
      return ctx.updateItem(input.id, { scheduledFor: shiftDateKey(targetDate, 1) }, options);
    case "later":
      // Keep deferred tasks visible under waitingOn="date" (Later queue) instead of orphaning them.
      return ctx.updateItem(
        input.id,
        { scheduledFor: null, waitingOn: waitingOnAfterLater(existing) },
        options,
      );
    case "drop":
      return ctx.updateItem(input.id, { archivedAt: ctx.nowIso(), waitingOn: null }, options);
  }
}

export function welcomeBackClear(
  ctx: CoreContext,
  input: WelcomeBackClearInput,
  options: MutationOptions = {},
): { batchId: string; count: number; items: Item[]; endedRepeatCount?: number } {
  ctx.assertModuleEnabled("today");
  const targetDate = input.dateKey ?? ctx.todayDateKey();
  const batchId = options.batchId ?? randomUUID();

  return ctx.conn.transaction(() => {
    // Query ALL rollover items without the display LIMIT 200 so "Move all to today" moves every one.
    const allRolloverRows = ctx.conn.db
      .prepare(
        `SELECT ${ITEM_COLUMNS_SQL}
         FROM items i
         LEFT JOIN spaces sp ON sp.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND i.completed_at IS NULL
           AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
           AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
           AND i.scheduled_for IS NOT NULL
           AND ${ITEM_EFFECTIVE_END_DATE_SQL} < ?
           AND i.waiting_on IS NOT 'me'
         ORDER BY i.scheduled_for ASC, i.position ASC`,
      )
      .all(targetDate) as unknown as ItemRow[];
    const allRolloverItems = allRolloverRows.map(mapItemRow);
    const idFilter = input.itemIds ? new Set(input.itemIds) : null;
    const targets = idFilter
      ? allRolloverItems.filter((item) => idFilter.has(item.id))
      : allRolloverItems;

    const rolloverAction =
      input.action === "keep_today" ? "today" : input.action === "park_later" ? "later" : "drop";

    const endedRepeatIds = new Set<string>();
    const updated: Item[] = [];
    for (const item of targets) {
      const perItemEffects: ItemUpdateEffects = {
        affectedSubtasks: 0,
        archivedBecauseNoCanceledStatus: false,
        endedRepeatCount: 0,
        endedRepeatIds,
        openSubtaskIds: [],
      };
      updated.push(
        rolloverItem(
          ctx,
          { id: item.id, action: rolloverAction, dateKey: targetDate },
          { ...options, batchId, itemEffects: perItemEffects },
        ),
      );
    }

    const endedRepeatCount = endedRepeatIds.size;
    return {
      batchId,
      count: updated.length,
      items: updated,
      ...(endedRepeatCount > 0 ? { endedRepeatCount } : {}),
    };
  });
}

export function getEveningDraft(ctx: CoreContext, dateKey?: string): EveningDraft {
  ctx.assertModuleEnabled("today");
  const targetDate = dateKey ?? ctx.todayDateKey();

  const spaceNameById = new Map(listSpaces(ctx).map((s) => [s.id, s.name]));

  const candidateCompletedRows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NOT NULL
         AND (i.space_id IS NULL OR sp.deleted_at IS NULL)
       ORDER BY i.completed_at DESC
       LIMIT 200`,
    )
    .all() as unknown as ItemRow[];

  const completedItemsWithParent = candidateCompletedRows
    .map(mapItemRow)
    .filter((item) => {
      if (item.scheduledFor === targetDate) return true;
      if (!item.completedAt) return false;
      return getLocalDateKey(new Date(item.completedAt)) === targetDate;
    })
    .map((item) => ({
      id: item.id,
      title: item.title,
      parentTitle: item.parentTitle ?? null,
      spaceName: item.spaceId ? (spaceNameById.get(item.spaceId) ?? null) : null,
    }));
  const completedItems = completedItemsWithParent.map(({ id, title, spaceName }) => ({
    id,
    title,
    spaceName,
  }));

  // Completed habits on targetDate (include per_space habits whenever Habits is not globally disabled!)
  const completedHabits: Array<{ id: string; title: string }> = [];
  const habitsGlobalMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "habits")?.globalMode ?? "disabled";
  if (habitsGlobalMode !== "disabled") {
    const habitRows = ctx.conn.db
      .prepare(
        `SELECT h.id, h.title, h.space_id
         FROM habit_entries he
         JOIN habits h ON h.id = he.habit_id
         LEFT JOIN spaces sp ON sp.id = h.space_id
         WHERE he.date_key = ?
           AND he.completed = 1
           AND h.deleted_at IS NULL
           AND h.archived_at IS NULL
           AND (h.space_id IS NULL OR sp.deleted_at IS NULL)
         ORDER BY h.title ASC`,
      )
      .all(targetDate) as Array<{ id: string; title: string; space_id: string | null }>;

    for (const row of habitRows) {
      const enabled =
        row.space_id !== null
          ? ctx.isModuleEnabled("habits", row.space_id)
          : habitsGlobalMode === "enabled";
      if (enabled) {
        completedHabits.push({ id: row.id, title: row.title });
      }
    }
  }

  const agentsGlobalMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  const recentAgentRows =
    agentsGlobalMode !== "disabled"
      ? (ctx.conn.db
          .prepare(
            `SELECT e.actor_id, e.summary, e.created_at, e.entity_type, e.entity_id,
                    i.space_id AS item_space_id,
                    p.space_id AS page_space_id,
                    pr.space_id AS prop_space_id,
                    c_i.space_id AS comment_space_id
             FROM event_log e
             LEFT JOIN items i ON e.entity_type = 'item' AND i.id = e.entity_id
             LEFT JOIN pages p ON e.entity_type = 'page' AND p.id = e.entity_id
             LEFT JOIN proposals pr ON e.entity_type = 'proposal' AND pr.id = e.entity_id
             LEFT JOIN item_comments c ON e.entity_type = 'comment' AND c.id = e.entity_id
             LEFT JOIN items c_i ON c_i.id = c.item_id
             WHERE e.actor_type = 'agent' AND e.action != 'event.undone'
             ORDER BY e.seq DESC
             LIMIT 40`,
          )
          .all() as Array<{
          actor_id: string;
          summary: string;
          created_at: string;
          entity_type: string;
          entity_id: string;
          item_space_id: string | null;
          page_space_id: string | null;
          prop_space_id: string | null;
          comment_space_id: string | null;
        }>)
      : [];

  const agentHighlights = recentAgentRows
    .filter((r) => {
      if (getLocalDateKey(new Date(r.created_at)) !== targetDate) return false;
      const spaceId =
        r.entity_type === "item"
          ? r.item_space_id
          : r.entity_type === "page"
            ? r.page_space_id
            : r.entity_type === "proposal"
              ? r.prop_space_id
              : r.entity_type === "comment"
                ? r.comment_space_id
                : r.entity_type === "space"
                  ? r.entity_id
                  : null;
      if (spaceId !== null) {
        return ctx.getSpace(spaceId) !== null && ctx.isModuleEnabled("agents", spaceId);
      }
      return agentsGlobalMode === "enabled";
    })
    .slice(0, 8)
    .map((r) => ({ actorId: r.actor_id, summary: r.summary }));

  const summary = getTodaySummary(ctx, targetDate);
  const carryingForwardWithParent = summary.scheduledItems
    .filter((i) => !i.completedAt)
    .map((i) => ({ id: i.id, title: i.title, parentTitle: i.parentTitle ?? null }));
  const carryingForward = carryingForwardWithParent.map(({ id, title }) => ({ id, title }));

  const focusSummary = getFocusSummaryForDate(ctx, targetDate);

  const lines: string[] = ["## Recap", ""];

  if (completedItemsWithParent.length > 0) {
    lines.push("### Done");
    for (const item of completedItemsWithParent) {
      const label = item.parentTitle ? `${item.title} · ${item.parentTitle}` : item.title;
      lines.push(item.spaceName ? `- ${label} *(${item.spaceName})*` : `- ${label}`);
    }
    lines.push("");
  }

  if (focusSummary.totalMinutes > 0) {
    const { sessions, sessionCount, totalMinutes } = focusSummary;
    const subjects = sessions
      .slice(0, 6)
      .map(({ label, minutes }) => `${label} (${formatDuration(minutes)})`);
    lines.push(
      "### Focus",
      `- ${formatDuration(totalMinutes)} in ${countOf(sessionCount, "session")}: ${subjects.join(", ")}`,
      "",
    );
  }

  if (completedHabits.length > 0) {
    lines.push("### Habits");
    for (const habit of completedHabits) {
      lines.push(`- ${habit.title}`);
    }
    lines.push("");
  }

  if (agentHighlights.length > 0) {
    lines.push("### What agents did");
    for (const ev of agentHighlights) {
      lines.push(`- **${agentName(ev.actorId)}:** ${ev.summary}`);
    }
    lines.push("");
  }

  if (carryingForwardWithParent.length > 0) {
    lines.push("### Still open");
    for (const item of carryingForwardWithParent) {
      const label = item.parentTitle ? `${item.title} · ${item.parentTitle}` : item.title;
      lines.push(`- [ ] ${label}`);
    }
    lines.push("");
  }

  lines.push("### Thoughts", "- What went well: ", "- For tomorrow: ");

  return {
    dateKey: targetDate,
    completedItems,
    completedHabits,
    agentHighlights,
    carryingForward,
    focusSummary,
    draftMd: lines.join("\n"),
  };
}
