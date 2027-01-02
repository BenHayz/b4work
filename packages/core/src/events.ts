import { randomUUID } from "node:crypto";
import {
  type Actor,
  type ActorType,
  type AgentBatchSummary,
  type BatchCommentSummary,
  type BatchEventEntry,
  type BatchUndoSkippedItem,
  BUILTIN_SMART_VIEW_BY_ID,
  type EventLogEntry,
  formatHumanDateKey,
  type GlobalModuleMode,
  type ModuleId,
  normalizeLabelName,
  type PinEntityType,
  type RedactEventResult,
  readSavedViews,
  type SlimEventNotification,
  type StatusGroup,
  type UndoBatchPreview,
  type UndoBatchResult,
} from "@b4work/contracts";
import { foldText } from "@b4work/contracts/searchWords";
import { capitalize, countOf } from "@b4work/contracts/words";
import { MODULE_MAP } from "@b4work/modules";
import { readBackupAwareness } from "./backup.ts";
import { applyCommentFieldMap, getItemCommentRaw } from "./comments.ts";
import {
  type CoreContext,
  DEFAULT_ACTOR,
  type MutationOptions,
  type RecordEventParams,
} from "./context.ts";
import { applyCycleFieldMap, assertDates, getCycleRaw } from "./cycles.ts";
import { scrubSqliteStorage, withSecureDelete } from "./db.ts";
import { B4WorkError } from "./errors.ts";
import {
  describeEventChanges,
  FIELD_LABELS,
  loadHistoryParentTitles,
  NOT_IN_HISTORY,
  nameLookup,
  subtaskStatusLookup,
} from "./fieldChanges.ts";
import { cleanupUnreferencedFiles, extractStoredFileNames } from "./files.ts";
import { applyFocusSessionFieldMap, getFocusSessionRaw } from "./focus.ts";
import { applyHabitFieldMap, applyHabitsReorderReverse, getHabitRaw } from "./habits.ts";
import { chatIdOf, WAITING_PREFIX } from "./itemChats.ts";
import {
  applyItemFieldMap,
  assertNoDependencyCycle,
  assertNoRecurringOccurrenceConflict,
  assertValidParent,
  collectDescendantSubtasks,
  findReopenStatusInSpace,
  findStatusInSpaceByGroup,
  getItemRaw,
  moveSubtaskWithParent,
  nextPositionInBucket,
} from "./items.ts";
import { applyLabelFieldMap, filterValidLabelsForSpaceMove, getLabelRaw } from "./labels.ts";
import { placeInList } from "./listOrder.ts";
import {
  applyListFieldMap,
  applyListsOrderPatchReverse,
  countActiveListsInSpace,
  getListRaw,
} from "./lists.ts";
import {
  deepEqual,
  type EventRow,
  isReversibleEvent,
  mapEventRow,
  NON_UNDOABLE_USER_ACTIONS,
  type NonUndoableActionMeta,
  normalizeEventSummary,
  omitLargeStrings,
  safeJsonParse,
} from "./mappers.ts";
import {
  applyModulePatchReverse,
  applyPresetPatchReverse,
  getAgentAccess,
  getRawModuleConfigRow,
} from "./modules.ts";
import { applyPageFieldMap, getPageRaw, recordPageRevision } from "./pages.ts";
import {
  applyPageTemplatePatchReverse,
  getUserPageTemplateRaw,
  PAGE_TEMPLATE_PATCH_KEYS,
} from "./pageTemplates.ts";
import {
  applyPinPatchReverse,
  applyPinReorderPatchReverse,
  getPinOrderConflictState,
  isEntityPinned,
  resolvePinTitle,
} from "./pins.ts";
import {
  applySmartViewPatchReverse,
  getSmartViewRaw,
  normalizeSmartViewPatch,
  SMART_VIEW_PATCH_KEYS,
} from "./smartViews.ts";
import {
  applyFieldDefFieldMap,
  applySpaceFieldMap,
  applySpacesOrderPatchReverse,
  assertSpaceNotArchivedForAgent,
  changedSettings,
  freeFieldKey,
  getFieldDefinitionRaw,
  getSpaceRaw,
  listFieldDefinitions,
} from "./spaces.ts";
import { applyStatusPatchReverse, describeStatus, getStatus } from "./statuses.ts";
import { hashText, isTextEdit, revertText } from "./textEdit.ts";
import { applyTodayPatchReverse, getTodayOrderBucket } from "./today.ts";
import {
  assertNoPatchConflict,
  getActiveUndoneSeqs,
  getActiveUndoState,
  isUndone,
  matchesAfterValue,
  matchesBeforeValue,
} from "./undoState.ts";

export function recordEvent(
  ctx: CoreContext,
  onCommitted: (seq: number) => void,
  params: RecordEventParams,
): EventLogEntry {
  const id = randomUUID();
  const actor = params.options?.actor ?? DEFAULT_ACTOR;
  const batchId = params.options?.batchId ?? null;
  const threadId = params.options?.threadId ?? null;
  const createdAt = ctx.nowIso();
  const beforeJson = params.patchBefore === null ? null : JSON.stringify(params.patchBefore);
  const afterJson = params.patchAfter === null ? null : JSON.stringify(params.patchAfter);
  const undoesSeq = params.undoesSeq ?? null;

  const result = ctx.conn.db
    .prepare(
      `INSERT INTO event_log
        (id, batch_id, actor_type, actor_id, thread_id, action, entity_type, entity_id,
         summary, patch_before_json, patch_after_json, undoes_seq, schema_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      id,
      batchId,
      actor.type,
      actor.id,
      threadId,
      params.action,
      params.entityType,
      params.entityId,
      params.summary,
      beforeJson,
      afterJson,
      undoesSeq,
      createdAt,
    );

  const seq = Number(result.lastInsertRowid);

  // Broadcast strictly AFTER outermost SQLite COMMIT
  ctx.conn.afterCommit(() => onCommitted(seq));

  return {
    id,
    seq,
    batchId,
    actorType: actor.type,
    actorId: actor.id,
    threadId,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    summary: params.summary,
    patchBefore: params.patchBefore,
    patchAfter: params.patchAfter,
    undoesSeq,
    isUndone: false,
    undoable: isReversibleEvent(params.action, beforeJson),
    schemaVersion: 1,
    createdAt,
  };
}

function escapeEventLike(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function listEvents(
  ctx: CoreContext,
  options: {
    limit?: number;
    afterSeq?: number;
    beforeSeq?: number;
    actorType?: ActorType;
    entityType?: string;
    threadId?: string;
    batchId?: string;
    q?: string;
  } = {},
): EventLogEntry[] {
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.afterSeq !== undefined) {
    clauses.push("seq > ?");
    params.push(options.afterSeq);
  }
  if (options.beforeSeq !== undefined) {
    clauses.push("seq < ?");
    params.push(options.beforeSeq);
  }
  if (options.actorType) {
    clauses.push("actor_type = ?");
    params.push(options.actorType);
  }
  if (options.entityType?.trim()) {
    clauses.push("entity_type = ?");
    params.push(options.entityType.trim());
  }
  if (options.threadId?.trim()) {
    clauses.push("thread_id = ?");
    params.push(options.threadId.trim());
  }
  if (options.batchId?.trim()) {
    clauses.push("batch_id = ?");
    params.push(options.batchId.trim());
  }
  const rawQ = options.q?.trim() ?? "";
  if (rawQ) {
    const foldedQ = foldText(rawQ) || rawQ.toLowerCase();
    const pat = `%${escapeEventLike(foldedQ)}%`;
    clauses.push(
      "(fold_search(summary) LIKE ? ESCAPE '\\' OR fold_search(action) LIKE ? ESCAPE '\\')",
    );
    params.push(pat, pat);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const orderSql = options.afterSeq !== undefined ? "ORDER BY seq ASC" : "ORDER BY seq DESC";
  const rows = ctx.conn.db
    .prepare(`SELECT * FROM event_log ${whereSql} ${orderSql} LIMIT ?`)
    .all(...params, limit) as unknown as EventRow[];

  const undoneSeqs = getActiveUndoneSeqs(ctx);
  return rows.map((row) => mapEventRow(row, undoneSeqs));
}

export function listAllEventsForExport(ctx: CoreContext, limit?: number): EventLogEntry[] {
  const rows =
    limit !== undefined
      ? (ctx.conn.db
          .prepare("SELECT * FROM event_log ORDER BY seq DESC LIMIT ?")
          .all(Math.max(1, limit)) as unknown as EventRow[])
      : (ctx.conn.db
          .prepare("SELECT * FROM event_log ORDER BY seq DESC")
          .all() as unknown as EventRow[]);
  const undoneSeqs = getActiveUndoneSeqs(ctx);
  return rows.map((row) => mapEventRow(row, undoneSeqs));
}

export function getLatestEventSeq(ctx: CoreContext): number {
  const row = ctx.conn.db.prepare("SELECT MAX(seq) AS seq FROM event_log").get() as {
    seq: number | null;
  };
  return row.seq ?? 0;
}

export function listSlimEventsAfter(
  ctx: CoreContext,
  afterSeq: number,
  limit = 100,
): SlimEventNotification[] {
  const clamped = Math.max(1, Math.min(limit, 200));
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, id, action, entity_type, entity_id, summary, actor_type, created_at
       FROM event_log WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .all(afterSeq, clamped) as Array<{
    seq: number;
    id: string;
    action: string;
    entity_type: string;
    entity_id: string;
    summary: string;
    actor_type: string;
    created_at: string;
  }>;

  return rows.map((r) => ({
    seq: r.seq,
    id: r.id,
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    summary: normalizeEventSummary(r.summary, r.entity_type, r.action),
    actorType: r.actor_type as Actor["type"],
    createdAt: r.created_at,
  }));
}

/** Maximum events hydrated & returned inline per batch in `listBatches`. */
const MAX_BATCH_EVENTS_RETURNED = 100;
/** Maximum undoable events to pre-simulate inline in `listBatches`; larger batches preview on demand. */
const MAX_INLINE_BATCH_PREVIEW_EVENTS = 100;

export function listBatches(
  ctx: CoreContext,
  options: { limit?: number; actorType?: ActorType; spaceId?: string | null } = {},
): AgentBatchSummary[] {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 50));
  const scanLimit = options.spaceId ? Math.min(limit * 5, 100) : limit;
  const whereActor = options.actorType ? "AND actor_type = ?" : "";
  const params: Array<string | number> = options.actorType
    ? [options.actorType, scanLimit]
    : [scanLimit];

  const batchIdRows = ctx.conn.db
    .prepare(
      `SELECT batch_id, MAX(seq) AS max_seq
       FROM event_log
       WHERE batch_id IS NOT NULL AND action != 'event.undone' ${whereActor}
       GROUP BY batch_id
       -- A single click in the app also has a batch, so that it can be undone from its message;
       -- creating a Space also auto-creates its default General list in the same batch, which is still one action.
       HAVING (
         COUNT(*) > 1
         AND NOT (
           COUNT(*) = 2
           AND MAX(actor_type = 'user')
           AND SUM(CASE WHEN action = 'space.created' THEN 1 ELSE 0 END) = 1
           AND SUM(CASE WHEN action IN ('list.created', 'project.created') THEN 1 ELSE 0 END) = 1
         )
       )
         OR MAX(actor_type = 'agent')
         OR MAX(actor_type = 'system' AND actor_id = 'upgrade')
       ORDER BY max_seq DESC
       LIMIT ?`,
    )
    .all(...params) as Array<{ batch_id: string; max_seq: number }>;

  if (batchIdRows.length === 0) return [];

  const { undoneSeqs, activeUndoIdByTargetSeq } = getActiveUndoState(ctx);

  // Batch-load all events for candidate batches in ONE SQL query instead of 1 query per batch!
  const candidateBatchIds = batchIdRows.map((b) => b.batch_id);
  const allEventRows = ctx.conn.db
    .prepare(
      `SELECT * FROM event_log
       WHERE batch_id IN (SELECT value FROM json_each(?))
         AND action != 'event.undone'
       ORDER BY seq ASC`,
    )
    .all(JSON.stringify(candidateBatchIds)) as unknown as EventRow[];

  const eventsByBatchId = new Map<string, EventRow[]>();
  for (const row of allEventRows) {
    if (!row.batch_id) continue;
    const list = eventsByBatchId.get(row.batch_id);
    if (list) list.push(row);
    else eventsByBatchId.set(row.batch_id, [row]);
  }

  // Always resolve page -> space_id and item -> space_id in bulk (zero N+1, no SQLite var limit)
  // so clicking a page opens it in the right Space and uniform batch summaries name the Space.
  const itemSpaceById = new Map<string, string | null>();
  const pageSpaceById = new Map<string, string | null>();

  const collectIds = (type: string): string[] =>
    Array.from(new Set(allEventRows.filter((r) => r.entity_type === type).map((r) => r.entity_id)));

  const pageIds = collectIds("page");
  if (pageIds.length > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, space_id FROM pages WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(pageIds)) as Array<{ id: string; space_id: string | null }>;
    for (const r of rows) pageSpaceById.set(r.id, r.space_id);
  }
  const itemIds = collectIds("item");
  if (itemIds.length > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, space_id FROM items WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(itemIds)) as Array<{ id: string; space_id: string | null }>;
    for (const r of rows) itemSpaceById.set(r.id, r.space_id);
  }

  const spaceNameById = new Map<string, string>(
    (
      ctx.conn.db.prepare("SELECT id, name FROM spaces").all() as Array<{
        id: string;
        name: string;
      }>
    ).map((r) => [r.id, r.name]),
  );
  const statusGroupById = new Map<string, StatusGroup>(
    (
      ctx.conn.db.prepare('SELECT id, "group" FROM statuses').all() as Array<{
        id: string;
        group: StatusGroup;
      }>
    ).map((r) => [r.id, r.group]),
  );
  const habitTitleById = new Map<string, string>();
  const habitIds = collectIds("habit");
  if (habitIds.length > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, title FROM habits WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(habitIds)) as Array<{ id: string; title: string }>;
    for (const r of rows) habitTitleById.set(r.id, r.title);
  }

  // Unify Space filtering with `resolveEventSpaceIds` (SSOT) while caching per-entity DB lookups.
  const entitySpaceCache = options.spaceId ? new Map<string, Array<string | null>>() : undefined;
  if (entitySpaceCache) {
    for (const id of itemIds) {
      entitySpaceCache.set(
        stateKey("item", id),
        itemSpaceById.has(id) ? [itemSpaceById.get(id) ?? null] : [],
      );
    }
    for (const id of pageIds) {
      entitySpaceCache.set(
        stateKey("page", id),
        pageSpaceById.has(id) ? [pageSpaceById.get(id) ?? null] : [],
      );
    }
  }

  const nameOf = nameLookup(ctx);
  const subtaskNameOf = subtaskStatusLookup(ctx, nameOf);

  const selectedBatches: Array<{
    bRow: { batch_id: string; max_seq: number };
    eventRows: EventRow[];
    mapped: EventLogEntry[];
    displayedMapped: EventLogEntry[];
  }> = [];

  for (const bRow of batchIdRows) {
    if (selectedBatches.length >= limit) break;
    const eventRows = eventsByBatchId.get(bRow.batch_id) ?? [];

    if (eventRows.length === 0) continue;
    const mapped = eventRows.map((r) => mapEventRow(r, undoneSeqs));
    if (options.spaceId) {
      const targetSpaceId = options.spaceId;
      const touchesSpace = mapped.some((ev) =>
        resolveEventSpaceIds(ctx, ev, entitySpaceCache).includes(targetSpaceId),
      );
      if (!touchesSpace) continue;
    }
    selectedBatches.push({
      bRow,
      eventRows,
      mapped,
      displayedMapped: mapped.slice(0, MAX_BATCH_EVENTS_RETURNED),
    });
  }

  const parentTitles = loadHistoryParentTitles(
    ctx,
    selectedBatches.flatMap((entry) => entry.displayedMapped),
  );

  const summaries: AgentBatchSummary[] = [];
  const closingCommentRefs: Array<{ batchIndex: number; commentId: string; itemId: string }> = [];

  for (const { bRow, eventRows, mapped, displayedMapped } of selectedBatches) {
    const first = mapped[0];
    const last = mapped[mapped.length - 1];
    if (!first || !last) continue;

    const reversibleIndices = eventRows
      .map((row, idx) =>
        isReversibleEvent(row.action, row.patch_before_json, row.redacted_at) ? idx : -1,
      )
      .filter((idx) => idx !== -1);
    const reversible = reversibleIndices.map((idx) => mapped[idx] as EventLogEntry);
    const undoableCount = reversible.filter((e) => !e.isUndone).length;
    const redoableCount = reversible.filter(
      (e) => e.isUndone && activeUndoIdByTargetSeq.has(e.seq),
    ).length;
    const undoPreview =
      undoableCount > 0 && undoableCount <= MAX_INLINE_BATCH_PREVIEW_EVENTS
        ? previewUndoBatchFromRows(
            ctx,
            bRow.batch_id,
            [...eventRows].reverse(),
            undoneSeqs,
            new Set(),
          )
        : undefined;
    const effectivelyFullyUndone =
      reversible.length > 0 &&
      (undoableCount === 0 ||
        (undoPreview !== undefined &&
          undoPreview.undoableCount === 0 &&
          undoPreview.skipped.length === 0 &&
          undoPreview.keptCreated.length === 0 &&
          redoableCount > 0));
    const batchIndex = summaries.length;
    if (first.actorType === "agent") {
      const finishedItemIds = new Set<string>();
      for (const ev of mapped) {
        if (
          ev.entityType === "item" &&
          (ev.action === "item.updated" || ev.action === "item.created") &&
          ev.patchAfter &&
          typeof ev.patchAfter.completedAt === "string" &&
          ev.patchAfter.completedAt.length > 0
        ) {
          finishedItemIds.add(ev.entityId);
        }
      }
      if (finishedItemIds.size > 0) {
        for (const ev of mapped) {
          if (
            ev.entityType !== "comment" ||
            ev.action !== "comment.created" ||
            ev.redacted ||
            ev.actorType !== "agent" ||
            !ev.patchAfter ||
            typeof ev.patchAfter.itemId !== "string" ||
            !finishedItemIds.has(ev.patchAfter.itemId)
          ) {
            continue;
          }
          if (ev.patchAfter.kind === "handoff" && ev.patchAfter.body === "Started work") {
            continue;
          }
          closingCommentRefs.push({
            batchIndex,
            commentId: ev.entityId,
            itemId: ev.patchAfter.itemId,
          });
        }
      }
    }
    const events: BatchEventEntry[] = displayedMapped.map((ev) => {
      // Compute History-style field diffs BEFORE trimming large page/comment text fields!
      const changes = ev.redacted ? [] : describeEventChanges(ctx, ev, nameOf, subtaskNameOf);
      const parentTitle = parentTitles.get(ev.id);
      const undoEventId = ev.isUndone ? (activeUndoIdByTargetSeq.get(ev.seq) ?? null) : null;
      const pageSpaceId =
        ev.entityType === "page"
          ? pageSpaceById.has(ev.entityId)
            ? (pageSpaceById.get(ev.entityId) ?? null)
            : typeof ev.patchAfter?.spaceId === "string"
              ? ev.patchAfter.spaceId
              : null
          : undefined;
      const trimPatch = (p: Record<string, unknown> | null) => {
        if (!p) return p;
        if (
          ev.entityType === "page" ||
          ev.entityType === "page_template" ||
          ev.entityType === "comment"
        ) {
          return omitLargeStrings(p);
        }
        if (ev.entityType === "habit_entries" && Array.isArray(p.entries)) {
          return { present: Boolean(p.present), entryCount: p.entries.length };
        }
        return p;
      };
      return {
        ...ev,
        patchBefore: trimPatch(ev.patchBefore),
        patchAfter: trimPatch(ev.patchAfter),
        changes,
        ...(parentTitle ? { parentTitle } : {}),
        ...(pageSpaceId !== undefined ? { spaceId: pageSpaceId } : {}),
        ...(undoEventId ? { undoEventId } : {}),
      };
    });
    const eventsTruncated = mapped.length > MAX_BATCH_EVENTS_RETURNED;
    summaries.push({
      batchId: bRow.batch_id,
      actorType: first.actorType,
      actorId: first.actorId,
      threadId: mapped.find((e) => e.threadId)?.threadId ?? null,
      eventCount: mapped.length,
      undoableCount,
      redoableCount,
      isFullyUndone: effectivelyFullyUndone,
      summary: summarizeBatch(mapped, {
        itemSpaceById,
        spaceNameById,
        statusGroupById,
        habitTitleById,
      }),
      firstCreatedAt: first.createdAt,
      lastCreatedAt: last.createdAt,
      ...(eventsTruncated ? { eventsTruncated: true } : {}),
      ...(undoPreview ? { undoPreview } : {}),
      events,
    });
  }

  if (closingCommentRefs.length > 0) {
    const commentIds = Array.from(new Set(closingCommentRefs.map((ref) => ref.commentId)));
    const closingItemIds = Array.from(new Set(closingCommentRefs.map((ref) => ref.itemId)));
    const liveComments = new Map<string, { itemId: string; body: string }>();
    if (commentIds.length > 0) {
      const rows = ctx.conn.db
        .prepare(
          `SELECT id, item_id, body FROM item_comments
           WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL`,
        )
        .all(JSON.stringify(commentIds)) as Array<{ id: string; item_id: string; body: string }>;
      for (const row of rows) liveComments.set(row.id, { itemId: row.item_id, body: row.body });
    }
    const itemTitles = new Map<string, string>();
    if (closingItemIds.length > 0) {
      const rows = ctx.conn.db
        .prepare("SELECT id, title FROM items WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(closingItemIds)) as Array<{ id: string; title: string }>;
      for (const row of rows) itemTitles.set(row.id, row.title);
    }
    const byBatch = new Map<number, BatchCommentSummary[]>();
    for (const ref of closingCommentRefs) {
      const live = liveComments.get(ref.commentId);
      if (!live?.body.trim()) continue;
      const list = byBatch.get(ref.batchIndex) ?? [];
      list.push({
        commentId: ref.commentId,
        itemId: live.itemId,
        itemTitle: itemTitles.get(live.itemId) ?? "Item",
        body: live.body,
      });
      byBatch.set(ref.batchIndex, list);
    }
    for (const [idx, comments] of byBatch) {
      const batch = summaries[idx];
      if (batch && comments.length > 0) {
        batch.comments = comments;
      }
    }
  }

  return summaries;
}

export function undoEvent(
  ctx: CoreContext,
  eventId: string,
  options: MutationOptions = {},
): EventLogEntry {
  return ctx.conn.transaction(() => {
    const row = ctx.conn.db
      .prepare("SELECT * FROM event_log WHERE id = ?")
      .get(eventId) as unknown as EventRow | undefined;
    if (!row) {
      throw new B4WorkError("NOT_FOUND", "That history entry doesn't exist.");
    }
    if (options.actor?.type === "agent" && !options.humanApproved) {
      const batchRows = row.batch_id
        ? (ctx.conn.db
            .prepare(
              `SELECT * FROM event_log
               WHERE batch_id = ? AND action != 'event.undone'
               ORDER BY seq DESC`,
            )
            .all(row.batch_id) as unknown as EventRow[])
        : [row];
      assertAgentCanUndoBatchTargets(ctx, batchRows, [row], options);
    }
    return undoEventRow(ctx, row, options);
  });
}

type OriginEventRow = Pick<
  EventRow,
  | "seq"
  | "action"
  | "entity_type"
  | "entity_id"
  | "actor_type"
  | "actor_id"
  | "thread_id"
  | "batch_id"
  | "summary"
  | "undoes_seq"
>;

/** Walks `undoes_seq` links back to the original non-undo event row (or `null` if broken/cyclic). */
function resolveRootOriginEvent(ctx: CoreContext, row: EventRow): OriginEventRow | null {
  let cursor: OriginEventRow | undefined = row;
  for (let hops = 0; hops < 32 && cursor; hops += 1) {
    if (cursor.action !== "event.undone") {
      return cursor;
    }
    if (cursor.undoes_seq === null) return null;
    cursor = ctx.conn.db
      .prepare(
        `SELECT seq, action, entity_type, entity_id, actor_type, actor_id, thread_id, batch_id, summary, undoes_seq
         FROM event_log WHERE seq = ?`,
      )
      .get(cursor.undoes_seq) as OriginEventRow | undefined;
  }
  return null;
}

/** Returns the root non-undo action of an event (walking `undoes_seq` for `event.undone` rows). */
function resolveRootOriginAction(ctx: CoreContext, row: EventRow): string {
  return resolveRootOriginEvent(ctx, row)?.action ?? row.action;
}

/** Whether an event (or the root event of its undo chain) was written by `system/upgrade`. */
function isUpgradeOriginEvent(ctx: CoreContext, row: EventRow): boolean {
  const origin = resolveRootOriginEvent(ctx, row);
  return Boolean(origin && origin.actor_type === "system" && origin.actor_id === "upgrade");
}

/** Whether an event (or its root undo-chain event) is a wiki-link refactor that only rewrote text on a trashed item or page. */
function isWikiLinkTextRefactorEvent(
  ctx: CoreContext,
  row: EventRow,
  patchBefore: Record<string, unknown> | null,
): boolean {
  if (!patchBefore) return false;
  const keys = Object.keys(patchBefore);
  const allowedField =
    row.entity_type === "item" ? "description" : row.entity_type === "page" ? "contentMd" : null;
  if (!allowedField || keys.length !== 1 || keys[0] !== allowedField) return false;

  const origin = resolveRootOriginEvent(ctx, row);
  return Boolean(origin?.summary.startsWith("Updated wiki-link in "));
}

/** Whether `itemId` currently has an undone `system/upgrade` repair waiting in the redo stack. */
function hasUndoneUpgradeRepairForItem(ctx: CoreContext, itemId: string): boolean {
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq FROM event_log
       WHERE actor_type = 'system' AND actor_id = 'upgrade'
         AND entity_type = 'item' AND entity_id = ?
         AND action = 'item.updated'`,
    )
    .all(itemId) as Array<{ seq: number }>;
  return rows.some((r) => isUndone(ctx, r.seq));
}

/** Whether `itemId` has an active (non-undone) event after `afterSeq` that changed `completedAt`. */
function hasLaterActiveCompletionChange(
  ctx: CoreContext,
  itemId: string,
  afterSeq: number,
): boolean {
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, patch_after_json FROM event_log
       WHERE entity_type = 'item' AND entity_id = ? AND seq > ?
         AND action != 'event.undone'
         AND patch_after_json LIKE '%"completedAt"%'`,
    )
    .all(itemId, afterSeq) as Array<{ seq: number; patch_after_json: string | null }>;
  return rows.some((r) => {
    if (isUndone(ctx, r.seq) || !r.patch_after_json) return false;
    const after = safeJsonParse<Record<string, unknown> | null>(r.patch_after_json, null);
    return Boolean(after && "completedAt" in after);
  });
}

type PendingItemSpaceQueue = Map<string, Array<{ seq: number; spaceId: string | null }>>;

function pushPendingItemSpace(
  pending: PendingItemSpaceQueue,
  itemId: string,
  seq: number,
  spaceId: string | null,
): void {
  const list = pending.get(itemId);
  if (list) list.push({ seq, spaceId });
  else pending.set(itemId, [{ seq, spaceId }]);
}

function consumePendingItemSpace(
  pending: PendingItemSpaceQueue | undefined,
  itemId: string,
  seq: number,
): void {
  if (!pending) return;
  const list = pending.get(itemId);
  if (!list || list.length === 0) return;
  const idx = list.findIndex((entry) => entry.seq === seq);
  if (idx !== -1) list.splice(idx, 1);
  if (list.length === 0) pending.delete(itemId);
}

function nextPendingItemSpace(
  pending: PendingItemSpaceQueue | undefined,
  itemId: string,
): { hasPending: boolean; spaceId: string | null } {
  const list = pending?.get(itemId);
  if (!list || list.length === 0) return { hasPending: false, spaceId: null };
  return { hasPending: true, spaceId: list[0]?.spaceId ?? null };
}

function collectPendingItemSpaces(rows: readonly EventRow[]): PendingItemSpaceQueue {
  const pending: PendingItemSpaceQueue = new Map();
  for (const row of rows) {
    if (row.entity_type !== "item" || !row.patch_before_json) continue;
    const before = safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null);
    if (before && "spaceId" in before) {
      pushPendingItemSpace(
        pending,
        row.entity_id,
        row.seq,
        (before.spaceId as string | null) ?? null,
      );
    }
  }
  return pending;
}

function collectPendingDeletedSpaces(rows: readonly EventRow[]): Set<string> {
  const deletedSpaces = new Set<string>();
  for (const row of rows) {
    if (row.entity_type !== "space") continue;
    if (row.action === "space.created") {
      deletedSpaces.add(row.entity_id);
      continue;
    }
    if (!row.patch_before_json) continue;
    const before = safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null);
    if (before && typeof before.deletedAt === "string" && before.deletedAt.length > 0) {
      deletedSpaces.add(row.entity_id);
    }
  }
  return deletedSpaces;
}

function undoEventRow(
  ctx: CoreContext,
  row: EventRow,
  options: MutationOptions = {},
  overridePatches?: {
    patchBefore: Record<string, unknown> | null;
    patchAfter: Record<string, unknown> | null;
  },
  pendingSpaceByItemId?: PendingItemSpaceQueue,
  pendingDeletedSpaceIds?: ReadonlySet<string>,
): EventLogEntry {
  if (isUndone(ctx, row.seq)) {
    throw new B4WorkError("CONFLICT", "This change was already undone.");
  }

  if (row.redacted_at !== null) {
    throw new B4WorkError("CONFLICT", "Can't undo this: its details were removed from history.");
  }

  if (!isReversibleEvent(row.action, row.patch_before_json)) {
    throw new B4WorkError("VALIDATION", "This kind of change can't be undone.");
  }

  const patchBefore =
    overridePatches !== undefined
      ? overridePatches.patchBefore
      : row.patch_before_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
        : null;
  const patchAfter =
    overridePatches !== undefined
      ? overridePatches.patchAfter
      : row.patch_after_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
        : null;

  let reverseBefore = patchAfter;
  let reverseAfter = patchBefore;
  let mintedBatchId: string | undefined;
  let followSubtasks: {
    subtasks: ReturnType<typeof collectDescendantSubtasks>;
    targetSpaceId: string | null;
  } | null = null;

  try {
    switch (row.entity_type) {
      case "item": {
        assertUnsent(ctx, row);
        const allowLegacyCrossSpace =
          isUpgradeOriginEvent(ctx, row) || hasUndoneUpgradeRepairForItem(ctx, row.entity_id);
        const allowDeletedWikiLinkRefactor = isWikiLinkTextRefactorEvent(ctx, row, patchBefore);
        const itemRev = applyItemPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
          pendingSpaceByItemId,
          allowLegacyCrossSpace,
          pendingDeletedSpaceIds,
          row.seq,
          options.batchId,
          allowDeletedWikiLinkRefactor,
        );
        consumePendingItemSpace(pendingSpaceByItemId, row.entity_id, row.seq);
        if (itemRev.deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt: itemRev.deletedAt };
        } else {
          if (itemRev.effectiveBefore) reverseBefore = itemRev.effectiveBefore;
          if (itemRev.effectiveAfter) reverseAfter = itemRev.effectiveAfter;
          if (itemRev.hasMovedSpace) {
            const targetSpaceId = itemRev.movedToSpaceId ?? null;
            const stranded = collectDescendantSubtasks(ctx, row.entity_id).filter((sub) => {
              if (sub.spaceId === targetSpaceId) return false;
              const pendingSub = nextPendingItemSpace(pendingSpaceByItemId, sub.id);
              if (pendingSub.hasPending && pendingSub.spaceId === targetSpaceId) return false;
              return !hasUndoneUpgradeRepairForItem(ctx, sub.id);
            });
            if (stranded.length > 0) {
              if (options.actor?.type === "agent" && !options.humanApproved) {
                ctx.assertAgentsAllowedForAgent(targetSpaceId);
                for (const sub of stranded) {
                  ctx.assertAgentsAllowedForAgent(sub.spaceId);
                }
              }
              followSubtasks = { subtasks: stranded, targetSpaceId };
            }
          }
        }
        break;
      }
      case "comment": {
        assertUnsent(ctx, row);
        const commentRev = applyCommentPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
        );
        if (commentRev.noopDeletedAt) {
          reverseBefore = { deletedAt: commentRev.noopDeletedAt };
          reverseAfter = { deletedAt: commentRev.noopDeletedAt };
        } else if (commentRev.deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt: commentRev.deletedAt };
        }
        break;
      }
      case "page": {
        const allowDeletedWikiLinkRefactor = isWikiLinkTextRefactorEvent(ctx, row, patchBefore);
        const pageRev = applyPagePatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
          allowDeletedWikiLinkRefactor,
          options.actor ?? DEFAULT_ACTOR,
        );
        if (pageRev.deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt: pageRev.deletedAt };
        } else {
          if (pageRev.effectiveBefore) reverseBefore = pageRev.effectiveBefore;
          if (pageRev.effectiveAfter) reverseAfter = pageRev.effectiveAfter;
        }
        break;
      }
      case "space": {
        const deletedAt = applySpacePatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
        );
        if (deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt };
        }
        break;
      }
      case "status": {
        const statusRev = applyStatusPatchReverse(ctx, row.entity_id, patchBefore, patchAfter);
        // It can have changed since it was added, and comes back as it was last
        if (statusRev.removed) {
          reverseBefore = statusRev.removed;
        } else {
          if (statusRev.effectiveBefore) reverseBefore = statusRev.effectiveBefore;
          if (statusRev.effectiveAfter) reverseAfter = statusRev.effectiveAfter;
        }
        break;
      }
      case "field_def": {
        const deletedAt = applyFieldDefPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
        );
        if (deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt };
        }
        break;
      }
      case "habit": {
        const deletedAt = applyHabitPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
        );
        if (deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt };
        }
        break;
      }
      case "habit_entries": {
        applyHabitEntriesPatchReverse(ctx, row.entity_id, patchBefore, patchAfter);
        break;
      }
      case "habits": {
        applyHabitsReorderReverse(ctx, patchBefore, patchAfter);
        break;
      }
      case "list":
      case "project": {
        const deletedAt = applyListPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          patchBefore,
          patchAfter,
          pendingDeletedSpaceIds,
        );
        if (deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt };
        }
        break;
      }
      case "lists":
      case "projects": {
        applyListsOrderPatchReverse(ctx, patchBefore, patchAfter);
        break;
      }
      case "cycle": {
        const cycleRev = applyCyclePatchReverse(
          ctx,
          row.entity_id,
          row.action,
          resolveRootOriginAction(ctx, row),
          patchBefore,
          patchAfter,
          options,
        );
        if (cycleRev.deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt: cycleRev.deletedAt };
        }
        if (cycleRev.batchId) {
          mintedBatchId = cycleRev.batchId;
        }
        break;
      }
      case "label": {
        const labelRev = applyLabelPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          resolveRootOriginAction(ctx, row),
          patchBefore,
          patchAfter,
          options,
        );
        if (labelRev.deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt: labelRev.deletedAt };
        }
        if (labelRev.batchId) {
          mintedBatchId = labelRev.batchId;
        }
        break;
      }
      case "focus_session": {
        const deletedAt = applyFocusSessionPatchReverse(
          ctx,
          row.entity_id,
          row.action,
          resolveRootOriginAction(ctx, row),
          patchBefore,
          patchAfter,
        );
        if (deletedAt) {
          reverseBefore = { deletedAt: null };
          reverseAfter = { deletedAt };
        }
        break;
      }
      case "module":
        applyModulePatchReverse(ctx, row.entity_id as ModuleId, patchBefore, patchAfter);
        break;
      case "preset":
        applyPresetPatchReverse(ctx, patchBefore, patchAfter);
        break;
      case "smart_view":
        applySmartViewPatchReverse(ctx, row.entity_id, row.action, patchBefore, patchAfter);
        break;
      case "page_template":
        applyPageTemplatePatchReverse(ctx, row.entity_id, row.action, patchBefore, patchAfter);
        break;
      case "today":
        applyTodayPatchReverse(ctx, row.entity_id, patchBefore, patchAfter);
        break;
      case "spaces":
        applySpacesOrderPatchReverse(ctx, patchBefore, patchAfter);
        break;
      case "pin":
        if (
          row.action === "pins.reordered" ||
          row.entity_id === "pins" ||
          Array.isArray(patchBefore?.order)
        ) {
          applyPinReorderPatchReverse(ctx, patchBefore, patchAfter);
        } else {
          applyPinPatchReverse(ctx, row.entity_id, patchBefore, patchAfter);
        }
        break;
      default:
        throw new B4WorkError("VALIDATION", "This kind of change can't be undone.");
    }
  } catch (err) {
    if (err instanceof B4WorkError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const kindLabels: Record<string, string> = {
      item: "item",
      page: "page",
      space: "Space",
      list: "list",
      lists: "list order",
      project: "list",
      projects: "list order",
      status: "status",
      field_def: "custom field",
      habit: "habit",
      habits: "habit order",
      habit_entries: "habit check-ins",
      cycle: "cycle",
      label: "label",
      focus_session: "focus session",
      comment: "comment",
      page_template: "page template",
      smart_view: "view",
    };
    const kind = kindLabels[row.entity_type] ?? "entry";
    if (msg.includes("UNIQUE constraint failed")) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't put this ${kind} back because another active one already uses the same name or key. Rename or remove the other one first.`,
      );
    }
    if (msg.includes("FOREIGN KEY constraint failed")) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't put this ${kind} back because its Space, parent, or status no longer exists. Restore that first.`,
      );
    }
    throw err;
  }

  // Derive Undid vs Redid from exact undo-chain depth so repeated Undo -> Redo -> Undo labels stay accurate.
  const chainDepth = computeUndoChainDepth(ctx, row.seq, row.undoes_seq);
  const verb = chainDepth % 2 === 1 ? "Undid" : "Redid";
  const baseSummary = row.summary.replace(/^(?:Undid|Redid):\s+/, "");
  const effectiveBatchId =
    options.batchId ?? mintedBatchId ?? (followSubtasks ? randomUUID() : undefined);
  const effectiveOptions: MutationOptions = effectiveBatchId
    ? { ...options, batchId: effectiveBatchId }
    : options;
  const recorded = ctx.recordEvent({
    options: effectiveOptions,
    action: "event.undone",
    entityType: row.entity_type,
    entityId: row.entity_id,
    summary: `${verb}: ${baseSummary}`,
    patchBefore: reverseBefore,
    patchAfter: reverseAfter,
    undoesSeq: row.seq,
  });

  if (followSubtasks && followSubtasks.targetSpaceId !== null) {
    const followOpts: MutationOptions = {
      actor: { type: "system", id: "undo" },
      batchId: effectiveOptions.batchId,
      threadId: effectiveOptions.threadId,
      humanApproved: true,
    };
    for (const sub of followSubtasks.subtasks) {
      moveSubtaskWithParent(ctx, sub.id, followSubtasks.targetSpaceId, followOpts);
    }
  }

  return recorded;
}

/** What else changed in the same batch because of a change, latest first. */
function listBroughtAlong(ctx: CoreContext, change: EventRow): EventRow[] {
  if (!change.batch_id) return [];
  const { entity_id: id, patch_after_json: after } = change;
  const others = ctx.conn.db
    .prepare("SELECT * FROM event_log WHERE batch_id = ? AND seq != ? ORDER BY seq DESC")
    .all(change.batch_id, change.seq) as unknown as EventRow[];
  // An agent can use the same batch for many changes, so not all of it belongs together
  const listItemsThatLostIt = () =>
    others.filter(
      (row) =>
        row.action === "item.updated" &&
        row.patch_before_json?.includes(id) &&
        !row.patch_after_json?.includes(id),
    );
  const listItemsThatLostList = () =>
    others.filter((row) => {
      if (row.action !== "item.updated") return false;
      const beforeObj = row.patch_before_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
        : null;
      const afterObj = row.patch_after_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
        : null;
      return (
        (beforeObj?.listId === id && afterObj?.listId !== id) ||
        (beforeObj?.projectId === id && afterObj?.projectId !== id)
      );
    });

  const listItemsThatLostCycle = () =>
    others.filter((row) => {
      if (row.action !== "item.updated") return false;
      const beforeObj = row.patch_before_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
        : null;
      const afterObj = row.patch_after_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
        : null;
      return beforeObj?.cycleId === id && afterObj?.cycleId !== id;
    });

  switch (change.action) {
    case "event.undone": {
      // An undo also brought back what the change had brought along, plus any subtasks (and their
      // linked pages) that were added after a Space move and came along when the move was undone.
      const undone = ctx.conn.db
        .prepare("SELECT * FROM event_log WHERE seq = ?")
        .get(change.undoes_seq) as unknown as EventRow | undefined;
      if (!undone) return [];
      const seqs = new Set(listBroughtAlong(ctx, undone).map(({ seq }) => seq));
      let followItemIds: Set<string> | null = null;
      let followPageIds: Set<string> | null = null;
      let followCycleIds: Set<string> | null = null;
      if (change.entity_type === "item" && after?.includes('"spaceId":')) {
        const subtasks = ctx.conn.db
          .prepare(
            `WITH RECURSIVE below(id) AS (
               SELECT id FROM items WHERE parent_id = ?
               UNION SELECT i.id FROM items i JOIN below ON i.parent_id = below.id
             )
             SELECT id FROM below`,
          )
          .all(id) as Array<{ id: string }>;
        followItemIds = new Set(subtasks.map((subtask) => subtask.id));
        if (followItemIds.size > 0) {
          followPageIds = new Set(
            (
              ctx.conn.db
                .prepare(
                  `SELECT id FROM pages
                   WHERE linked_item_id IN (SELECT value FROM json_each(?))`,
                )
                .all(JSON.stringify(Array.from(followItemIds))) as Array<{ id: string }>
            ).map((p) => p.id),
          );
          followCycleIds = new Set<string>();
          for (const other of others) {
            if (
              other.actor_type === "system" &&
              other.actor_id === "undo" &&
              other.entity_type === "item" &&
              followItemIds.has(other.entity_id) &&
              other.patch_before_json
            ) {
              const beforeObj = safeJsonParse<Record<string, unknown> | null>(
                other.patch_before_json,
                null,
              );
              if (typeof beforeObj?.cycleId === "string" && beforeObj.cycleId) {
                followCycleIds.add(beforeObj.cycleId);
              }
            }
          }
        }
      }
      return others.filter((row) => {
        if (row.undoes_seq !== null && seqs.has(row.undoes_seq)) return true;
        if (row.actor_type === "system" && row.actor_id === "undo") {
          if (row.entity_type === "item" && followItemIds?.has(row.entity_id)) return true;
          if (row.entity_type === "page" && followPageIds?.has(row.entity_id)) return true;
          if (
            row.entity_type === "cycle" &&
            row.action === "cycle.updated" &&
            followCycleIds?.has(row.entity_id)
          ) {
            return true;
          }
          if (change.entity_type === "label" && row.action === "item.updated") {
            const beforeObj = row.patch_before_json
              ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
              : null;
            const afterObj = row.patch_after_json
              ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
              : null;
            if (
              Array.isArray(beforeObj?.labelIds) &&
              beforeObj.labelIds.includes(id) &&
              (!Array.isArray(afterObj?.labelIds) || !afterObj.labelIds.includes(id))
            ) {
              return true;
            }
          }
          if (change.entity_type === "cycle" && row.action === "item.updated") {
            const beforeObj = row.patch_before_json
              ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
              : null;
            const afterObj = row.patch_after_json
              ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
              : null;
            if (beforeObj?.cycleId === id && afterObj?.cycleId !== id) {
              return true;
            }
          }
        }
        return false;
      });
    }
    case "item.deleted": {
      const subtasks = ctx.conn.db
        .prepare(
          `WITH RECURSIVE below(id) AS (
             SELECT id FROM items WHERE parent_id = ?
             UNION SELECT i.id FROM items i JOIN below ON i.parent_id = below.id
           )
           SELECT id FROM below`,
        )
        .all(id) as Array<{ id: string }>;
      const ids = new Set(subtasks.map((subtask) => subtask.id));
      return others.filter(
        (row) =>
          (row.action === "item.deleted" && ids.has(row.entity_id)) ||
          (row.action === "cycle.updated" &&
            Boolean(row.patch_after_json?.includes('"status":"completed"'))),
      );
    }
    case "item.restored": {
      const subtasks = ctx.conn.db
        .prepare(
          `WITH RECURSIVE below(id) AS (
             SELECT id FROM items WHERE parent_id = ?
             UNION SELECT i.id FROM items i JOIN below ON i.parent_id = below.id
           )
           SELECT id FROM below`,
        )
        .all(id) as Array<{ id: string }>;
      const ids = new Set(subtasks.map((subtask) => subtask.id));
      return others.filter((row) => row.action === "item.restored" && ids.has(row.entity_id));
    }
    case "item.updated": {
      const parsedAfter = after ? safeJsonParse<Record<string, unknown> | null>(after, null) : null;
      if (!parsedAfter) return [];
      const movedSpace = "spaceId" in parsedAfter;
      const changedArchive = "archivedAt" in parsedAfter;
      const changedCycle = "cycleId" in parsedAfter;
      const nextStatusId = typeof parsedAfter.statusId === "string" ? parsedAfter.statusId : null;
      const changedStatus = "statusId" in parsedAfter;
      const canceled = Boolean(nextStatusId && getStatus(ctx, nextStatusId)?.group === "canceled");
      const shiftedDates = "scheduledFor" in parsedAfter || "dueAt" in parsedAfter;
      const changedCompletion = "completedAt" in parsedAfter;
      const completed = changedCompletion && parsedAfter.completedAt !== null;
      if (
        !movedSpace &&
        !changedArchive &&
        !changedCycle &&
        !changedStatus &&
        !canceled &&
        !shiftedDates &&
        !changedCompletion
      )
        return [];
      const subtasks = ctx.conn.db
        .prepare(
          `WITH RECURSIVE below(id) AS (
             SELECT id FROM items WHERE parent_id = ?
             UNION SELECT i.id FROM items i JOIN below ON i.parent_id = below.id
           )
           SELECT id FROM below`,
        )
        .all(id) as Array<{ id: string }>;
      const ids = new Set(subtasks.map((subtask) => subtask.id));
      const movedItemIds = new Set([id, ...ids]);
      const linkedPageIds = movedSpace
        ? new Set(
            (
              ctx.conn.db
                .prepare(
                  `SELECT id FROM pages
                   WHERE linked_item_id IN (SELECT value FROM json_each(?))`,
                )
                .all(JSON.stringify(Array.from(movedItemIds))) as Array<{ id: string }>
            ).map((p) => p.id),
          )
        : null;
      let spawnedRootId: string | null = null;
      const spawnedItemIds = new Set<string>();
      if (completed) {
        for (const row of others) {
          if (row.action !== "item.created" || !row.patch_after_json) continue;
          const created = safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null);
          const meta =
            created?.meta && typeof created.meta === "object"
              ? (created.meta as Record<string, unknown>)
              : null;
          if (meta?.spawnedFromItemId === id) {
            spawnedRootId = row.entity_id;
            break;
          }
        }
        if (spawnedRootId) {
          spawnedItemIds.add(spawnedRootId);
          const spawnedSubs = ctx.conn.db
            .prepare(
              `WITH RECURSIVE below(id) AS (
                 SELECT id FROM items WHERE parent_id = ?
                 UNION SELECT i.id FROM items i JOIN below ON i.parent_id = below.id
               )
               SELECT id FROM below`,
            )
            .all(spawnedRootId) as Array<{ id: string }>;
          for (const sub of spawnedSubs) spawnedItemIds.add(sub.id);
        }
      }
      return others.filter((row) => {
        if (
          spawnedRootId &&
          (row.action === "item.created" || row.action === "item.updated") &&
          spawnedItemIds.has(row.entity_id)
        ) {
          return true;
        }
        if (spawnedRootId && row.action === "today.reordered" && row.patch_after_json) {
          const reordered = safeJsonParse<Record<string, unknown> | null>(
            row.patch_after_json,
            null,
          );
          const positions =
            reordered?.positions && typeof reordered.positions === "object"
              ? (reordered.positions as Record<string, unknown>)
              : null;
          if (positions && Object.hasOwn(positions, spawnedRootId)) return true;
        }
        if (
          movedSpace &&
          row.action === "page.updated" &&
          linkedPageIds?.has(row.entity_id) &&
          row.patch_after_json?.includes('"spaceId":')
        ) {
          return true;
        }
        if (
          (changedCompletion || changedStatus || changedArchive || changedCycle || movedSpace) &&
          row.action === "cycle.updated" &&
          row.patch_after_json?.includes('"status":"completed"')
        ) {
          return true;
        }
        if (row.action !== "item.updated" || !ids.has(row.entity_id) || !row.patch_after_json) {
          return false;
        }
        if (movedSpace && row.patch_after_json.includes('"spaceId":')) return true;
        if (changedArchive && row.patch_after_json.includes('"archivedAt":')) return true;
        if (
          canceled &&
          (row.patch_after_json.includes('"statusId":') ||
            row.patch_after_json.includes('"archivedAt":'))
        ) {
          return true;
        }
        if (
          shiftedDates &&
          (row.patch_after_json.includes('"scheduledFor":') ||
            row.patch_after_json.includes('"dueAt":'))
        ) {
          return true;
        }
        return false;
      });
    }
    case "label.deleted":
      if (change.actor_type === "user" && change.summary.startsWith("Merged ")) {
        return others;
      }
      return listItemsThatLostIt();
    case "space.created":
      return others.filter((row) => {
        if (row.action !== "list.created" && row.action !== "project.created") return false;
        const afterObj = row.patch_after_json
          ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
          : null;
        return afterObj?.spaceId === id;
      });
    case "list.deleted":
    case "project.deleted": {
      const deletedItems = others.filter((row) => row.action === "item.deleted");
      return deletedItems.length > 0 ? deletedItems : listItemsThatLostList();
    }
    case "list.restored":
    case "project.restored":
      return others.filter((row) => {
        if (row.action === "item.restored") return true;
        if (row.action !== "item.updated") return false;
        const beforeObj = row.patch_before_json
          ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
          : null;
        const afterObj = row.patch_after_json
          ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
          : null;
        return (
          (afterObj?.listId === id && beforeObj?.listId !== id) ||
          (afterObj?.projectId === id && beforeObj?.projectId !== id)
        );
      });
    case "cycle.deleted":
      return listItemsThatLostCycle();
    case "cycle.restored":
      return others.filter((row) => {
        if (row.action !== "item.updated") return false;
        const beforeObj = row.patch_before_json
          ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
          : null;
        const afterObj = row.patch_after_json
          ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
          : null;
        return afterObj?.cycleId === id && beforeObj?.cycleId !== id;
      });
    case "cycle.updated":
      // Finishing a cycle moves its open items
      return after?.includes('"status":"completed"') ? listItemsThatLostCycle() : [];
    case "space.restored":
      return others.filter((row) => row.action === "item.updated");
    case "status.deleted":
      // Only people do this. Finishing its items can also have made the next one of those that repeat.
      return others;
    case "page.updated": {
      // Renaming a page brings along only the contiguous wiki-link updates recorded immediately
      // after it in the same batch, never unrelated work or other page renames sharing the batch.
      if (change.summary.startsWith("Updated wiki-link in ")) return [];
      const parsedAfter = after ? safeJsonParse<Record<string, unknown> | null>(after, null) : null;
      if (!parsedAfter || !("title" in parsedAfter)) return [];
      const following = others.filter((row) => row.seq > change.seq).reverse();
      const linked: EventRow[] = [];
      for (const row of following) {
        if (!row.summary.startsWith("Updated wiki-link in ")) break;
        linked.push(row);
      }
      return linked.reverse();
    }
    default:
      return [];
  }
}

/**
 * Undoes a change together with what it brought along, such as the subtasks of a deleted item. What
 * has changed again since then stays as it is, and is only counted.
 */
export function undoChange(
  ctx: CoreContext,
  eventId: string,
  options: MutationOptions = {},
): { event: EventLogEntry; keptCount: number } {
  return ctx.conn.transaction(() => {
    const change = ctx.conn.db
      .prepare("SELECT * FROM event_log WHERE id = ?")
      .get(eventId) as unknown as EventRow | undefined;
    const others = (change ? listBroughtAlong(ctx, change) : []).filter(
      (row) =>
        isReversibleEvent(row.action, row.patch_before_json, row.redacted_at) &&
        !isUndone(ctx, row.seq),
    );
    if (!change || others.length === 0) {
      return { event: undoEvent(ctx, eventId, options), keptCount: 0 };
    }

    // Backwards, so a label is there again before its items get it back
    const batchId =
      options.batchId && options.batchId !== change.batch_id ? options.batchId : randomUUID();
    const batch = { ...options, batchId };
    const ordered = [change, ...others].sort((a, b) => b.seq - a.seq);
    const pendingSpaceByItemId = collectPendingItemSpaces(ordered);
    const pendingDeletedSpaceIds = collectPendingDeletedSpaces(ordered);
    let event: EventLogEntry | undefined;
    let keptCount = 0;
    for (const row of ordered) {
      if (row.seq === change.seq) {
        event = undoEventRow(
          ctx,
          row,
          batch,
          undefined,
          pendingSpaceByItemId,
          pendingDeletedSpaceIds,
        );
        continue;
      }
      try {
        ctx.conn.transaction(() =>
          undoEventRow(ctx, row, batch, undefined, pendingSpaceByItemId, pendingDeletedSpaceIds),
        );
      } catch (error) {
        if (!(error instanceof B4WorkError)) throw error;
        if (row.entity_type === "item") {
          consumePendingItemSpace(pendingSpaceByItemId, row.entity_id, row.seq);
        }
        keptCount += 1;
      }
    }
    return { event: event as EventLogEntry, keptCount };
  });
}

function computeUndoChainDepth(
  ctx: CoreContext,
  startSeq: number,
  firstUndoesSeq: number | null,
): number {
  let depth = 1;
  let cursor = firstUndoesSeq;
  const visited = new Set<number>([startSeq]);
  while (cursor !== null && !visited.has(cursor)) {
    visited.add(cursor);
    const parent = ctx.conn.db
      .prepare("SELECT seq, undoes_seq FROM event_log WHERE seq = ?")
      .get(cursor) as { seq: number; undoes_seq: number | null } | undefined;
    if (!parent) break;
    depth += 1;
    cursor = parent.undoes_seq;
  }
  return depth;
}

export interface GlobalUndoNotUndoableResult {
  status: "not_undoable";
  kind: "not_undoable";
  targetKey: string;
  eventId: string;
  action: string;
  eventSummary: string;
  summary: string;
  linkPath: string;
  linkLabel: string;
  batchId: null;
  undoBatchId: null;
  undoEventId: null;
  events: EventLogEntry[];
}

export interface GlobalUndoAppliedResult {
  status: "undone" | "redone";
  kind: "batch" | "event";
  targetKey: string;
  summary: string;
  batchId: string | null;
  /** The newly created undo-batch ID written by `undoBatch`, used by Redo buttons to redo ONLY this exact undo operation! */
  undoBatchId: string | null;
  undoEventId: string | null;
  events: EventLogEntry[];
  totalCount?: number;
  undoneCount?: number;
  alreadyRevertedCount?: number;
  skipped?: BatchUndoSkippedItem[];
  keptCreated?: BatchUndoSkippedItem[];
}

export type GlobalUndoRedoResult = GlobalUndoAppliedResult | GlobalUndoNotUndoableResult;

interface SlimUndoRow {
  seq: number;
  id: string;
  batch_id: string | null;
  action: string;
  summary: string;
  undoes_seq: number | null;
  redacted_at: string | null;
}

interface LatestUndoRow extends SlimUndoRow {
  entity_type: string;
  entity_id: string;
  patch_before_json: string | null;
}

function resolveNonUndoableMeta(row: { action: string; entity_id: string }): NonUndoableActionMeta {
  if (row.action === "routine.updated" || row.action === "routine.ran") {
    if (row.entity_id === "routine-daily-backup") {
      return {
        label: row.action === "routine.updated" ? "Routine setting" : "Routine run",
        linkPath: "/settings/backups",
        linkLabel: "Open Backups",
      };
    }
    if (row.entity_id === "routine-github-sync") {
      return {
        label: row.action === "routine.updated" ? "Routine setting" : "Routine run",
        linkPath: "/settings/connections",
        linkLabel: "Open Connections",
      };
    }
    return {
      label: row.action === "routine.updated" ? "Routine setting" : "Routine run",
      linkPath: "/settings/general",
      linkLabel: "Open Settings",
    };
  }
  const known = NON_UNDOABLE_USER_ACTIONS[row.action];
  if (known) return known;
  if (row.action === "today.reordered") {
    return { label: "Today order", linkPath: "/today", linkLabel: "Open Today" };
  }
  if (row.action === "spaces.reordered") {
    return { label: "Space order", linkPath: "/today", linkLabel: "Open Today" };
  }
  return { label: "Change", linkPath: "/activity", linkLabel: "Open History" };
}

function formatNonUndoableSummary(eventSummary: string): string {
  const cleaned = eventSummary.replaceAll('"', "").trim();
  return `“${cleaned}” can’t be undone with ⌘Z`;
}

type BatchSummaryBucket =
  | "deleted"
  | "canceled"
  | "finished"
  | "archived"
  | "added"
  | "restored"
  | "reopened"
  | "changed"
  | "commented";

const BATCH_SUMMARY_ORDER: ReadonlyArray<{ bucket: BatchSummaryBucket; verb: string }> = [
  { bucket: "deleted", verb: "deleted" },
  { bucket: "canceled", verb: "canceled" },
  { bucket: "finished", verb: "finished" },
  { bucket: "archived", verb: "archived" },
  { bucket: "added", verb: "added" },
  { bucket: "restored", verb: "restored" },
  { bucket: "reopened", verb: "reopened" },
  { bucket: "changed", verb: "changed" },
  { bucket: "commented", verb: "commented on" },
];

interface BatchSummaryRow {
  summary: string;
  actorType?: string;
  actorId?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  patchBefore?: Record<string, unknown> | null;
  patchAfter?: Record<string, unknown> | null;
}

interface BatchSummaryLookup {
  itemSpaceById?: ReadonlyMap<string, string | null>;
  spaceNameById?: ReadonlyMap<string, string>;
  statusGroupById?: ReadonlyMap<string, StatusGroup>;
  habitTitleById?: ReadonlyMap<string, string>;
}

type UniformItemUpdateKind =
  "archive" | "unarchive" | "complete" | "reopen" | "cancel" | "later" | "move" | "schedule";

function classifyUniformItemUpdate(
  row: BatchSummaryRow,
  statusGroupById?: ReadonlyMap<string, StatusGroup>,
): UniformItemUpdateKind | null {
  if (row.entityType !== "item" || row.action !== "item.updated" || !row.patchAfter) return null;
  const before = row.patchBefore;
  const after = row.patchAfter;
  if (typeof after.archivedAt === "string" && after.archivedAt.length > 0 && !before?.archivedAt) {
    return "archive";
  }
  if (after.archivedAt === null && typeof before?.archivedAt === "string") {
    return "unarchive";
  }
  if (
    typeof after.completedAt === "string" &&
    after.completedAt.length > 0 &&
    !before?.completedAt
  ) {
    return "complete";
  }
  if (after.completedAt === null && typeof before?.completedAt === "string") {
    return "reopen";
  }
  if (typeof after.statusId === "string" && statusGroupById?.get(after.statusId) === "canceled") {
    return "cancel";
  }
  if (after.waitingOn === "date" && before?.waitingOn !== "date") {
    return "later";
  }
  if (
    "spaceId" in after &&
    (typeof after.spaceId === "string" || after.spaceId === null) &&
    after.spaceId !== before?.spaceId
  ) {
    return "move";
  }
  if (typeof after.scheduledFor === "string" && after.scheduledFor.length > 0) {
    return "schedule";
  }
  return null;
}

function classifyBatchSummaryRow(
  row: BatchSummaryRow,
  statusGroupById?: ReadonlyMap<string, StatusGroup>,
): BatchSummaryBucket {
  const { action, entityType, summary, patchBefore, patchAfter } = row;
  if (action?.endsWith(".deleted") || summary.startsWith("Deleted ")) {
    return "deleted";
  }
  if (entityType === "comment" || action?.startsWith("comment.")) {
    return "commented";
  }
  if (
    /^(Commented on |Asked on |Handed off |Replied on |Approved |Edited comment on )/.test(summary)
  ) {
    return "commented";
  }
  if (
    summary.startsWith("Canceled ") ||
    (entityType === "item" &&
      action === "item.updated" &&
      typeof patchAfter?.statusId === "string" &&
      statusGroupById?.get(patchAfter.statusId) === "canceled")
  ) {
    return "canceled";
  }
  if (
    summary.startsWith("Archived ") ||
    (entityType === "item" &&
      action === "item.updated" &&
      typeof patchAfter?.archivedAt === "string" &&
      patchAfter.archivedAt.length > 0 &&
      !patchBefore?.archivedAt)
  ) {
    return "archived";
  }
  if (
    summary.startsWith("Finished ") ||
    (entityType === "item" &&
      action === "item.updated" &&
      typeof patchAfter?.completedAt === "string" &&
      patchAfter.completedAt.length > 0 &&
      !patchBefore?.completedAt) ||
    (entityType === "cycle" && patchAfter?.status === "completed")
  ) {
    return "finished";
  }
  if (
    (action?.endsWith(".created") && entityType !== "proposal") ||
    /^(Created |Added )/.test(summary)
  ) {
    return "added";
  }
  if (
    action?.endsWith(".restored") ||
    summary.startsWith("Restored ") ||
    summary.startsWith("Brought ") ||
    (entityType === "item" &&
      action === "item.updated" &&
      patchAfter?.archivedAt === null &&
      typeof patchBefore?.archivedAt === "string")
  ) {
    return "restored";
  }
  if (
    summary.startsWith("Reopened ") ||
    (entityType === "item" &&
      action === "item.updated" &&
      patchAfter?.completedAt === null &&
      typeof patchBefore?.completedAt === "string")
  ) {
    return "reopened";
  }
  return "changed";
}

function uniformSpaceSuffix(
  rows: readonly BatchSummaryRow[],
  lookup: BatchSummaryLookup | undefined,
): string {
  if (!lookup?.spaceNameById) return "";
  const spaceIds = new Set<string | null>();
  for (const row of rows) {
    let spaceId: string | null | undefined;
    if (row.patchAfter && "spaceId" in row.patchAfter) {
      const raw = row.patchAfter.spaceId;
      if (typeof raw === "string" || raw === null) spaceId = raw;
    }
    if (spaceId === undefined && row.entityId && lookup.itemSpaceById?.has(row.entityId)) {
      spaceId = lookup.itemSpaceById.get(row.entityId);
    }
    if (spaceId === undefined) return "";
    spaceIds.add(spaceId);
    if (spaceIds.size > 1) return "";
  }
  const [onlySpaceId] = spaceIds;
  if (!onlySpaceId) return "";
  const name = lookup.spaceNameById.get(onlySpaceId);
  return name ? ` in ${name}` : "";
}

/** What a batch did, in the words of the change that the others go with. */
function summarizeBatch(
  rawRows: ReadonlyArray<BatchSummaryRow>,
  lookup?: BatchSummaryLookup,
): string {
  const rows = rawRows.map((row) => ({
    ...row,
    summary: normalizeEventSummary(row.summary, row.entityType ?? "", row.action ?? ""),
  }));
  const [first] = rows;
  const last = rows.at(-1);
  if (!first || !last) return "batch";
  if (first.actorType === "system" && first.actorId === "upgrade") {
    const moved = rows.filter(
      (r) => r.summary.startsWith("Moved subtask ") || r.summary.startsWith("Took subtask "),
    ).length;
    const detached = rows.filter((r) => r.summary.startsWith("Detached subtask ")).length;
    if (moved > 0 && detached > 0) {
      return `Moved ${countOf(moved, "subtask")} to the Space of their parent and detached ${detached}`;
    }
    if (moved > 0 && moved === rows.length) {
      return `Moved ${countOf(moved, "subtask")} to the Space of their parent`;
    }
    if (detached > 0 && detached === rows.length) {
      return `Detached ${countOf(detached, "subtask")} that moved to another Space`;
    }
  }
  // An item is deleted after its subtasks, and a label, status, cycle, list, or project after its items
  const isLast =
    first.summary.startsWith("Deleted subtask") ||
    /^(Deleted (the )?(label|status|cycle|list|project) |Merged )/.test(last.summary);
  if (isLast) return last.summary;

  // Exclude approval audit rows when real entity changes are present in the same batch
  const entityRows = rows.filter(
    (r) => r.entityType !== "proposal" && !r.action?.startsWith("proposal."),
  );
  if (entityRows.length === 0) {
    return rows.length === 1 ? first.summary : `${first.summary} (+${rows.length - 1} more)`;
  }
  if (entityRows.length === 1) {
    return entityRows[0]?.summary ?? first.summary;
  }

  const firstEntity = entityRows[0];
  const secondEntity = entityRows[1];
  if (!firstEntity || !secondEntity) return first.summary;

  // Creating a Space auto-creates its default General list in the same batch
  if (
    firstEntity.action === "space.created" &&
    entityRows.length === 2 &&
    (secondEntity.action === "list.created" || secondEntity.action === "project.created")
  ) {
    return firstEntity.summary;
  }

  // Replying, approving, or handing off updates the item first, then adds the comment that says what happened
  if (
    entityRows.length === 2 &&
    (firstEntity.action === "item.updated" ||
      /^(Updated|Changed|Finished|Reopened|Moved|Planned|Put off|Renamed|Archived|Canceled|Brought) /.test(
        firstEntity.summary,
      )) &&
    /^(Replied on |Approved |Handed off )/.test(secondEntity.summary)
  ) {
    return secondEntity.summary;
  }

  // Completing a repeating item creates the next occurrence (and its subtasks) in the same batch
  const completedMatch = /^(?:Finished|Updated) "(.+)"$/.exec(firstEntity.summary);
  if (
    completedMatch &&
    (secondEntity.summary === `Added "${completedMatch[1]}"` ||
      secondEntity.summary === `Created task "${completedMatch[1]}"`)
  ) {
    const extraSubtasks = entityRows.filter(
      (r, index) => index >= 2 && r.action !== "today.reordered",
    ).length;
    return extraSubtasks > 0
      ? `Completed "${completedMatch[1]}" and its next occurrence (${countOf(extraSubtasks, "subtask")})`
      : `Completed "${completedMatch[1]}" and its next occurrence`;
  }
  // First check uniform batches (every entity change of one kind) so we can state what happened
  // and name the Space/habit plainly ("Archived 60 items in Workshop", "Checked off ... for 3 days").
  const kinds = entityRows.map((row) => classifyUniformItemUpdate(row, lookup?.statusGroupById));
  const firstKind = kinds[0];
  if (firstKind !== null && kinds.every((k) => k === firstKind)) {
    const count = countOf(entityRows.length, "item");
    const inSpace = uniformSpaceSuffix(entityRows, lookup);
    switch (firstKind) {
      case "archive":
        return `Archived ${count}${inSpace}`;
      case "unarchive":
        return `Brought ${count} back from the archive${inSpace}`;
      case "complete":
        return `Finished ${count}${inSpace}`;
      case "reopen":
        return `Reopened ${count}${inSpace}`;
      case "cancel":
        return `Canceled ${count}${inSpace}`;
      case "later":
        return `Put ${count} off to Later${inSpace}`;
      case "schedule":
        return `Planned ${count}${inSpace}`;
      case "move": {
        const dests = new Set(
          entityRows.map((r) => (r.patchAfter?.spaceId as string | null | undefined) ?? null),
        );
        if (dests.size === 1) {
          const [destId] = dests;
          if (destId === null) return `Took ${count} out of their Space`;
          if (destId) {
            const destName = lookup?.spaceNameById?.get(destId);
            if (destName) return `Moved ${count} to ${destName}`;
          }
        }
        return `Moved ${count}`;
      }
    }
  }

  // Redo summaries only carry summary strings (without patches); keep uniform archives plain.
  if (entityRows.every((r) => r.summary.startsWith('Archived "'))) {
    return `Archived ${countOf(entityRows.length, "item")}${uniformSpaceSuffix(entityRows, lookup)}`;
  }

  if (entityRows.every((r) => r.entityType === "item" && r.action === "item.deleted")) {
    return `Deleted ${countOf(entityRows.length, "item")}${uniformSpaceSuffix(entityRows, lookup)}`;
  }
  if (
    entityRows.every(
      (r) => r.entityType === "item" && r.action === "item.created" && !r.patchAfter?.parentId,
    )
  ) {
    return `Added ${countOf(entityRows.length, "item")}${uniformSpaceSuffix(entityRows, lookup)}`;
  }
  if (entityRows.every((r) => r.entityType === "habit" && r.action === "habit.logged")) {
    const habitIds = new Set(entityRows.map((r) => r.entityId));
    const states = new Set(entityRows.map((r) => Boolean(r.patchAfter?.completed)));
    if (habitIds.size === 1 && states.size === 1) {
      const [habitId] = habitIds;
      const [done] = states;
      const title = habitId ? lookup?.habitTitleById?.get(habitId) : undefined;
      if (title) {
        return `${done ? "Checked off" : "Unchecked"} "${title}" for ${countOf(entityRows.length, "day")}`;
      }
    }
  }

  // Otherwise summarize mixed batches in disappearance-first order (#144).
  const counts: Record<BatchSummaryBucket, number> = {
    deleted: 0,
    canceled: 0,
    finished: 0,
    archived: 0,
    added: 0,
    restored: 0,
    reopened: 0,
    changed: 0,
    commented: 0,
  };
  for (const row of entityRows) {
    counts[classifyBatchSummaryRow(row, lookup?.statusGroupById)] += 1;
  }

  const parts = BATCH_SUMMARY_ORDER.filter(({ bucket }) => counts[bucket] > 0).map(
    ({ bucket, verb }) => `${verb} ${counts[bucket]}`,
  );
  if (parts.length === 0) {
    return `${firstEntity.summary} (+${entityRows.length - 1} more)`;
  }
  return capitalize(parts.join(", "));
}

/**
 * Server-side SQL-backed global Undo for the human user:
 * - Inspects the actual latest un-undone user action first and NEVER silently skips past a
 *   non-undoable user action (such as turning a routine on, rejecting a proposal, or editing
 *   standing orders) unless the caller explicitly passes `skipEventIds` / `skipKeys`.
 * - Counts approving a proposal as the user's action. Its changes are logged as the agent's, in the
 *   approval's batch.
 * - Uses partial batch undo when a batch has items changed since, leaving newer edits intact.
 * - Attaches `details.targetKey` on ANY B4WorkError (CONFLICT, NOT_FOUND, VALIDATION, etc.)
 *   so `skipKeys` can always unblock older undos.
 */
export function undoLatestUserAction(
  ctx: CoreContext,
  params: { skipKeys?: readonly string[]; skipEventIds?: readonly string[] } = {},
  options: MutationOptions = {},
): GlobalUndoRedoResult | null {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may invoke global undo");
  }
  const skipSet = new Set(params.skipKeys ?? []);
  const skipEventIdSet = new Set(params.skipEventIds ?? []);
  const { undoneSeqs } = getActiveUndoState(ctx);
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, id, batch_id, action, entity_type, entity_id, summary, patch_before_json, undoes_seq, redacted_at
       FROM event_log
       WHERE (actor_type = 'user' OR (actor_type = 'system' AND actor_id = 'upgrade'))
         AND action != 'event.undone'
       ORDER BY seq DESC`,
    )
    .all() as unknown as LatestUndoRow[];

  const canUndo = (r: {
    seq: number;
    action: string;
    patch_before_json: string | null;
    redacted_at: string | null;
  }) => isReversibleEvent(r.action, r.patch_before_json, r.redacted_at) && !undoneSeqs.has(r.seq);
  const seenSkippedBatches = new Set<string>();

  for (const row of rows) {
    if (undoneSeqs.has(row.seq)) continue;
    if (row.redacted_at !== null) continue;

    const isApproval = row.action === "proposal.executed" && row.batch_id !== null;
    const rowReversible = isReversibleEvent(row.action, row.patch_before_json, row.redacted_at);

    if ((isApproval || rowReversible) && row.batch_id) {
      const targetKey = `batch:${row.batch_id}`;
      if (
        skipSet.has(targetKey) ||
        skipEventIdSet.has(row.id) ||
        seenSkippedBatches.has(row.batch_id)
      ) {
        seenSkippedBatches.add(row.batch_id);
        continue;
      }
      const batchRows = ctx.conn.db
        .prepare(
          `SELECT * FROM event_log
           WHERE batch_id = ? AND action != 'event.undone'
           ORDER BY seq ASC`,
        )
        .all(row.batch_id) as unknown as EventRow[];
      const reversibleRows = batchRows.filter((r) =>
        isReversibleEvent(r.action, r.patch_before_json, r.redacted_at),
      );
      if (reversibleRows.length === 0) {
        if (!isApproval || batchRows.some((r) => r.redacted_at !== null)) continue;
        // Approval batch had zero reversible events: fall through to non-undoable stop
      } else {
        const remainingRows = reversibleRows.filter((r) => !undoneSeqs.has(r.seq));
        if (remainingRows.length === 0) continue;

        // Skip batches already back as before (nothing undoable, nothing skipped or kept)
        // or where a prior partial undo already reverted everything undoable.
        const preview = previewUndoBatchFromRows(
          ctx,
          row.batch_id,
          [...batchRows].reverse(),
          undoneSeqs,
          new Set(),
        );
        if (
          preview.undoableCount === 0 &&
          (remainingRows.length < reversibleRows.length ||
            (preview.skipped.length === 0 && preview.keptCreated.length === 0))
        ) {
          seenSkippedBatches.add(row.batch_id);
          continue;
        }

        const summaryRows = (
          isApproval ? batchRows.filter((r) => r.action === row.action) : batchRows
        ).map((r) => ({
          summary: normalizeEventSummary(r.summary, r.entity_type, r.action),
          action: r.action,
          entityType: r.entity_type,
          actorType: r.actor_type,
          actorId: r.actor_id,
          patchBefore: r.patch_before_json
            ? safeJsonParse<Record<string, unknown> | null>(r.patch_before_json, null)
            : null,
          patchAfter: r.patch_after_json
            ? safeJsonParse<Record<string, unknown> | null>(r.patch_after_json, null)
            : null,
        }));
        const summary = summarizeBatch(summaryRows);
        try {
          const res = undoBatch(ctx, row.batch_id, options);
          return {
            status: "undone",
            kind: "batch",
            targetKey,
            summary,
            batchId: row.batch_id,
            undoBatchId: res.undoBatchId,
            undoEventId: null,
            events: res.events,
            totalCount: res.totalCount,
            undoneCount: res.undoneCount,
            alreadyRevertedCount: res.alreadyRevertedCount,
            skipped: res.skipped,
            keptCreated: res.keptCreated,
          };
        } catch (err) {
          if (err instanceof B4WorkError) {
            throw new B4WorkError(err.code, err.message, {
              ...(err.details ?? {}),
              targetKey,
              summary,
            });
          }
          throw err;
        }
      }
    }

    if (rowReversible && !row.batch_id) {
      const targetKey = `event:${row.id}`;
      if (skipSet.has(targetKey) || skipEventIdSet.has(row.id)) continue;
      try {
        const undoEv = undoEvent(ctx, row.id, options);
        return {
          status: "undone",
          kind: undoEv.batchId ? "batch" : "event",
          targetKey,
          summary: row.summary,
          batchId: null,
          undoBatchId: undoEv.batchId ?? null,
          undoEventId: undoEv.batchId ? null : undoEv.id,
          events: [undoEv],
        };
      } catch (err) {
        if (err instanceof B4WorkError) {
          throw new B4WorkError(err.code, err.message, {
            ...(err.details ?? {}),
            targetKey,
            summary: row.summary,
          });
        }
        throw err;
      }
    }

    // Latest un-undone user action is NOT reversible: STOP here instead of silently skipping!
    const targetKey = `event:${row.id}`;
    if (skipSet.has(targetKey) || skipEventIdSet.has(row.id)) continue;
    if (canUndo(row)) continue;
    const meta = resolveNonUndoableMeta(row);
    return {
      status: "not_undoable",
      kind: "not_undoable",
      targetKey,
      eventId: row.id,
      action: row.action,
      eventSummary: row.summary,
      summary: formatNonUndoableSummary(row.summary),
      linkPath: meta.linkPath,
      linkLabel: meta.linkLabel,
      batchId: null,
      undoBatchId: null,
      undoEventId: null,
      events: [],
    };
  }

  return null;
}

/**
 * Atomically redoes ONLY the exact active odd-depth `event.undone` events written under a specific
 * `undoBatchId` (never resurrecting items the user had already undone separately before that undo batch!).
 */
export function redoUndoBatch(
  ctx: CoreContext,
  undoBatchId: string,
  options: MutationOptions = {},
): EventLogEntry[] {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may redo reverted batches");
  }
  return ctx.conn.transaction(() => {
    const { undoneSeqs } = getActiveUndoState(ctx);
    const undoBatchRows = ctx.conn.db
      .prepare(
        `SELECT *
         FROM event_log
         WHERE batch_id = ?
           AND (action = 'event.undone' OR (actor_type = 'system' AND actor_id = 'undo'))
         ORDER BY seq DESC`,
      )
      .all(undoBatchId) as unknown as EventRow[];

    if (undoBatchRows.length === 0) {
      throw new B4WorkError(
        "NOT_FOUND",
        "Those undone changes weren't found, so there is nothing to redo.",
      );
    }

    const activeUndoRows = undoBatchRows.filter((u) => {
      if (u.redacted_at !== null || undoneSeqs.has(u.seq)) return false;
      if (u.action === "event.undone") {
        return (
          u.undoes_seq !== null && (computeUndoChainDepth(ctx, u.seq, u.undoes_seq) - 1) % 2 === 1
        );
      }
      return isReversibleEvent(u.action, u.patch_before_json, u.redacted_at);
    });
    if (!activeUndoRows.some((u) => u.action === "event.undone")) {
      throw new B4WorkError("CONFLICT", "Everything in this group was already redone.");
    }

    const redoBatchId =
      options.batchId && options.batchId !== undoBatchId ? options.batchId : randomUUID();
    const pendingSpaceByItemId = collectPendingItemSpaces(activeUndoRows);
    const out: EventLogEntry[] = [];
    for (const u of activeUndoRows) {
      out.push(
        undoEventRow(ctx, u, { ...options, batchId: redoBatchId }, undefined, pendingSpaceByItemId),
      );
    }
    return out;
  });
}

/**
 * Server-side SQL-backed global Redo for the human user:
 * - Scans lightweight metadata columns only (no patch blobs in RAM).
 * - Stops at the first active original (non-undo) user action so new edits invalidate the redo frontier
 *   and pressing Redo twice NEVER toggles back to Undo.
 * - Only redoes active odd-depth `event.undone` entries (genuine Undos, never completed Redos).
 * - If the undo operation wrote a shared `batch_id`, atomically redoes ONLY the exact undo events
 *   in that undo batch (never resurrecting an item the user had undone separately earlier!).
 * - Supports `skipKeys` and attaches `details.targetKey` on any B4WorkError so conflicted redos never wedge older ones.
 */
export function redoLatestUserAction(
  ctx: CoreContext,
  params: { skipKeys?: readonly string[] } = {},
  options: MutationOptions = {},
): GlobalUndoRedoResult | null {
  if (options.actor?.type === "agent") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may invoke global redo");
  }
  const skipSet = new Set(params.skipKeys ?? []);
  const { undoneSeqs } = getActiveUndoState(ctx);
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, id, batch_id, action, summary, undoes_seq, redacted_at
       FROM event_log
       WHERE actor_type = 'user'
       ORDER BY seq DESC`,
    )
    .all() as unknown as SlimUndoRow[];

  const seenSkippedUndoBatches = new Set<string>();
  for (const row of rows) {
    if (undoneSeqs.has(row.seq)) continue;

    // Any active non-undo user action establishes a new edit frontier: nothing older can be redone.
    if (row.action !== "event.undone") {
      return null;
    }

    if (row.undoes_seq === null || row.redacted_at !== null) continue;
    // Depth of this `event.undone` row itself: odd (1, 3, ...) = an active UNDO we can redo;
    // even (2, 4, ...) = a completed REDO, so skip it to look for earlier undone steps in the same undo streak.
    const rowDepth = computeUndoChainDepth(ctx, row.seq, row.undoes_seq) - 1;
    if (rowDepth % 2 === 0) continue;

    // If this undo was produced as part of an atomic undo batch (`row.batch_id`), redo ONLY the
    // exact active undo events sharing `row.batch_id` in reverse seq order (restoring original forward order!).
    if (row.batch_id) {
      const targetKey = `undo_batch:${row.batch_id}`;
      if (skipSet.has(targetKey) || seenSkippedUndoBatches.has(row.batch_id)) {
        seenSkippedUndoBatches.add(row.batch_id);
        continue;
      }
      const undoBatchRows = ctx.conn.db
        .prepare(
          `SELECT seq, id, batch_id, action, summary, undoes_seq, redacted_at
           FROM event_log
           WHERE batch_id = ? AND action = 'event.undone'
           ORDER BY seq DESC`,
        )
        .all(row.batch_id) as unknown as SlimUndoRow[];
      const activeUndoRows = undoBatchRows.filter(
        (u) =>
          u.redacted_at === null &&
          !undoneSeqs.has(u.seq) &&
          u.undoes_seq !== null &&
          (computeUndoChainDepth(ctx, u.seq, u.undoes_seq) - 1) % 2 === 1,
      );
      if (activeUndoRows.length === 0) continue;

      const cleanSummaries = activeUndoRows.map((u) => ({
        summary: u.summary.replace(/^(?:Undid|Redid):\s+/, ""),
      }));
      const summary = summarizeBatch(cleanSummaries);
      try {
        const events = redoUndoBatch(ctx, row.batch_id, options);
        return {
          status: "redone",
          kind: "batch",
          targetKey,
          summary,
          batchId: row.batch_id,
          undoBatchId: row.batch_id,
          undoEventId: null,
          events,
        };
      } catch (err) {
        if (err instanceof B4WorkError) {
          throw new B4WorkError(err.code, err.message, {
            ...(err.details ?? {}),
            targetKey,
            summary,
          });
        }
        throw err;
      }
    }

    const targetKey = `redo_event:${row.id}`;
    if (skipSet.has(targetKey)) continue;
    const baseSummary = row.summary.replace(/^(?:Undid|Redid):\s+/, "");
    try {
      const redone = undoEvent(ctx, row.id, options);
      return {
        status: "redone",
        kind: "event",
        targetKey,
        summary: baseSummary,
        batchId: null,
        undoBatchId: null,
        undoEventId: redone.id,
        events: [redone],
      };
    } catch (err) {
      if (err instanceof B4WorkError) {
        throw new B4WorkError(err.code, err.message, {
          ...(err.details ?? {}),
          targetKey,
          summary: baseSummary,
        });
      }
      throw err;
    }
  }

  return null;
}

const GLOBAL_ONLY_ENTITY_TYPES = new Set([
  "preset",
  "page_template",
  "routine",
  "backup",
  "workspace",
]);

interface EventPatches {
  patchBefore?: Record<string, unknown> | null;
  patchAfter?: Record<string, unknown> | null;
}

const CACHEABLE_SPACE_ENTITY_TYPES = new Set([
  "item",
  "comment",
  "page",
  "habit",
  "habit_entries",
  "list",
  "project",
  "cycle",
  "label",
  "field_def",
  "status",
  "focus_session",
  "proposal",
  "standing_order",
  "smart_view",
]);

function resolveSmartViewFilterSpaceIds(
  ctx: CoreContext,
  filter: Record<string, unknown>,
): Array<string | null> {
  const ids = new Set<string | null>();
  if (Array.isArray(filter.spaceIds)) {
    for (const sid of filter.spaceIds) {
      if (typeof sid === "string" || sid === null) ids.add(sid);
    }
  }
  if ("spaceId" in filter && (typeof filter.spaceId === "string" || filter.spaceId === null)) {
    ids.add(filter.spaceId);
  }
  if (Array.isArray(filter.labelIds) && filter.labelIds.length > 0) {
    const labelIds = filter.labelIds.filter(
      (lid): lid is string => typeof lid === "string" && lid.length > 0,
    );
    if (labelIds.length > 0) {
      const rows = ctx.conn.db
        .prepare(
          "SELECT DISTINCT space_id FROM labels WHERE id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(labelIds)) as Array<{ space_id: string | null }>;
      for (const row of rows) {
        if (row.space_id !== null) ids.add(row.space_id);
      }
    }
  }
  return ids.size > 0 ? Array.from(ids) : [null];
}

function readPatchSpaceIds(
  ctx: CoreContext,
  entityType: string,
  patch: Record<string, unknown> | null | undefined,
): Array<string | null> {
  if (!patch) return [];
  const out: Array<string | null> = [];
  if ("spaceId" in patch && (typeof patch.spaceId === "string" || patch.spaceId === null)) {
    out.push(patch.spaceId);
  }
  if (
    entityType === "smart_view" &&
    patch.filter &&
    typeof patch.filter === "object" &&
    !Array.isArray(patch.filter)
  ) {
    out.push(...resolveSmartViewFilterSpaceIds(ctx, patch.filter as Record<string, unknown>));
  }
  return out;
}

/**
 * Resolves the Space ID(s) that an entity belongs to.
 * Returns `[]` (fail-closed) when a Space-scoped entity cannot be found or the entityType is unknown.
 */
export function resolveEntitySpaceIds(
  ctx: CoreContext,
  entityType: string,
  entityId: string,
  patches?: EventPatches,
  cache?: Map<string, Array<string | null>>,
): Array<string | null> {
  const cacheKey =
    cache && CACHEABLE_SPACE_ENTITY_TYPES.has(entityType)
      ? stateKey(entityType, entityId)
      : undefined;
  if (cacheKey && cache?.has(cacheKey)) {
    return cache.get(cacheKey) ?? [];
  }
  const store = (result: Array<string | null>): Array<string | null> => {
    if (cacheKey && cache) cache.set(cacheKey, result);
    return result;
  };

  switch (entityType) {
    case "space":
      return [entityId];
    case "item": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM items WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "comment": {
      const row = ctx.conn.db
        .prepare(
          `SELECT i.space_id FROM item_comments c
           INNER JOIN items i ON i.id = c.item_id
           WHERE c.id = ?`,
        )
        .get(entityId) as { space_id: string | null } | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "page": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM pages WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "habit":
    case "habit_entries": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM habits WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "habits": {
      if (entityId && entityId !== "all") return [entityId];
      const habitIds = new Set<string>();
      for (const patch of [patches?.patchBefore, patches?.patchAfter]) {
        const positions = patch?.positions;
        if (positions && typeof positions === "object" && !Array.isArray(positions)) {
          for (const key of Object.keys(positions as Record<string, unknown>)) {
            habitIds.add(key);
          }
        }
      }
      if (habitIds.size > 0) {
        const rows = ctx.conn.db
          .prepare(
            "SELECT DISTINCT space_id FROM habits WHERE id IN (SELECT value FROM json_each(?))",
          )
          .all(JSON.stringify(Array.from(habitIds))) as Array<{ space_id: string | null }>;
        if (rows.length > 0) return rows.map((r) => r.space_id);
      }
      return [null];
    }
    case "list":
    case "project": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM lists WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "lists":
    case "projects": {
      return entityId ? [entityId] : [];
    }
    case "cycle": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM cycles WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "label": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM labels WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "field_def": {
      const row = ctx.conn.db
        .prepare("SELECT space_id FROM field_definitions WHERE id = ?")
        .get(entityId) as { space_id: string | null } | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "status": {
      const row = ctx.conn.db.prepare("SELECT space_id FROM statuses WHERE id = ?").get(entityId) as
        | { space_id: string | null }
        | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "focus_session": {
      const row = ctx.conn.db
        .prepare("SELECT space_id, item_id FROM focus_sessions WHERE id = ?")
        .get(entityId) as { space_id: string | null; item_id: string | null } | undefined;
      if (!row) return store([]);
      const ids = new Set<string | null>([row.space_id]);
      if (row.item_id) {
        const itemSpaces = resolveEntitySpaceIds(ctx, "item", row.item_id, undefined, cache);
        for (const sid of itemSpaces) ids.add(sid);
      }
      return store(Array.from(ids));
    }
    case "proposal": {
      const row = ctx.conn.db
        .prepare("SELECT space_id FROM proposals WHERE id = ?")
        .get(entityId) as { space_id: string | null } | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "standing_order": {
      const row = ctx.conn.db
        .prepare("SELECT space_id FROM standing_orders WHERE id = ?")
        .get(entityId) as { space_id: string | null } | undefined;
      return store(row ? [row.space_id] : []);
    }
    case "smart_view": {
      if (BUILTIN_SMART_VIEW_BY_ID.has(entityId)) return store([null]);
      const view = getSmartViewRaw(ctx, entityId);
      if (!view) return store([]);
      return store(
        resolveSmartViewFilterSpaceIds(ctx, view.filter as unknown as Record<string, unknown>),
      );
    }
    case "pin": {
      if (entityId === "pins") {
        const order =
          (patches?.patchAfter?.order as unknown) ?? (patches?.patchBefore?.order as unknown);
        if (Array.isArray(order) && order.length > 0) {
          const spaceIds = new Set<string | null>();
          for (const entry of order) {
            if (!entry || typeof entry !== "object") continue;
            const obj = entry as Record<string, unknown>;
            const t = obj.entityType;
            const id = obj.id;
            if ((t === "item" || t === "page" || t === "smart_view") && typeof id === "string") {
              for (const sid of resolveEntitySpaceIds(ctx, t, id, undefined, cache)) {
                spaceIds.add(sid);
              }
            }
          }
          if (spaceIds.size > 0) return Array.from(spaceIds);
        }
        return [null];
      }
      const rawTargetType =
        (patches?.patchAfter?.entityType as unknown) ??
        (patches?.patchBefore?.entityType as unknown);
      if (rawTargetType === "item" || rawTargetType === "page" || rawTargetType === "smart_view") {
        return resolveEntitySpaceIds(ctx, rawTargetType, entityId, undefined, cache);
      }
      if (BUILTIN_SMART_VIEW_BY_ID.has(entityId)) return [null];
      for (const candidate of ["item", "page", "smart_view"] as const) {
        const found = resolveEntitySpaceIds(ctx, candidate, entityId, undefined, cache);
        if (found.length > 0) return found;
      }
      return [];
    }
    case "module": {
      const patchSpaces = [
        ...readPatchSpaceIds(ctx, "module", patches?.patchBefore),
        ...readPatchSpaceIds(ctx, "module", patches?.patchAfter),
      ];
      return patchSpaces.length > 0 ? Array.from(new Set(patchSpaces)) : [null];
    }
    case "today": {
      const patchSpaces = [
        ...readPatchSpaceIds(ctx, "today", patches?.patchBefore),
        ...readPatchSpaceIds(ctx, "today", patches?.patchAfter),
      ];
      return patchSpaces.length > 0 ? Array.from(new Set(patchSpaces)) : [null];
    }
    case "spaces": {
      const ids = new Set<string>();
      for (const patch of [patches?.patchBefore, patches?.patchAfter]) {
        const positions = patch?.positions;
        if (positions && typeof positions === "object" && !Array.isArray(positions)) {
          for (const key of Object.keys(positions as Record<string, unknown>)) {
            ids.add(key);
          }
        }
      }
      return ids.size > 0 ? Array.from(ids) : [null];
    }
    default:
      return GLOBAL_ONLY_ENTITY_TYPES.has(entityType) ? [null] : [];
  }
}

/**
 * Resolves every Space ID touched by an event (current entity row plus `patchBefore`/`patchAfter`,
 * loading patches from `event_log` by `seq` for slim SSE notifications). Returns `[]` (fail-closed)
 * if the entity cannot be resolved.
 */
export function resolveEventSpaceIds(
  ctx: CoreContext,
  event: {
    seq?: number;
    entityType: string;
    entityId: string;
    patchBefore?: Record<string, unknown> | null;
    patchAfter?: Record<string, unknown> | null;
  },
  cache?: Map<string, Array<string | null>>,
): Array<string | null> {
  let patchBefore = event.patchBefore;
  let patchAfter = event.patchAfter;
  if (patchBefore === undefined && patchAfter === undefined && event.seq !== undefined) {
    const row = ctx.conn.db
      .prepare("SELECT patch_before_json, patch_after_json FROM event_log WHERE seq = ?")
      .get(event.seq) as
      | { patch_before_json: string | null; patch_after_json: string | null }
      | undefined;
    if (row) {
      patchBefore = row.patch_before_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
        : null;
      patchAfter = row.patch_after_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
        : null;
    }
  }

  const spaceIds = new Set<string | null>(
    resolveEntitySpaceIds(
      ctx,
      event.entityType,
      event.entityId,
      { patchBefore, patchAfter },
      cache,
    ),
  );
  for (const spaceId of [
    ...readPatchSpaceIds(ctx, event.entityType, patchBefore),
    ...readPatchSpaceIds(ctx, event.entityType, patchAfter),
  ]) {
    spaceIds.add(spaceId);
  }
  return Array.from(spaceIds);
}

function resolveEventRowSpaceIds(ctx: CoreContext, row: EventRow): Array<string | null> {
  const patchBefore = row.patch_before_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
    : null;
  const patchAfter = row.patch_after_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
    : null;
  return resolveEventSpaceIds(ctx, {
    seq: row.seq,
    entityType: row.entity_type,
    entityId: row.entity_id,
    patchBefore,
    patchAfter,
  });
}

export interface UndoBatchOptions extends MutationOptions {
  /** Entity IDs of user-edited creations to delete anyway ("Delete it too"). Human-only. */
  forceDeleteIds?: readonly string[];
}

interface VirtualUndoState {
  states: Map<string, Record<string, unknown> | null>;
  deletedIds: Set<string>;
}

type BatchEventPlan =
  | { kind: "already_reverted" }
  | { kind: "kept_created"; item: BatchUndoSkippedItem }
  | { kind: "skipped"; item: BatchUndoSkippedItem }
  | { kind: "revert_full" }
  | {
      kind: "revert_partial";
      patchBefore: Record<string, unknown>;
      patchAfter: Record<string, unknown>;
      skippedItem?: BatchUndoSkippedItem;
    };

function stateKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

function loadEntityRecordRaw(
  ctx: CoreContext,
  entityType: string,
  entityId: string,
): Record<string, unknown> | null {
  switch (entityType) {
    case "item":
      return (getItemRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "page":
      return (getPageRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "space":
      return (getSpaceRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "list":
    case "project":
      return (getListRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "habit":
      return (getHabitRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "cycle":
      return (getCycleRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "label":
      return (getLabelRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "field_def": {
      const fd = getFieldDefinitionRaw(ctx, entityId);
      if (!fd) return null;
      return {
        ...(fd as unknown as Record<string, unknown>),
        position: placeInList(ctx, "field_definitions", fd.spaceId, entityId),
      };
    }
    case "focus_session":
      return (
        (getFocusSessionRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null
      );
    case "comment":
      return (
        (getItemCommentRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null
      );
    case "status": {
      const status = getStatus(ctx, entityId);
      return status ? { ...describeStatus(ctx, status), spaceId: status.spaceId } : null;
    }
    case "smart_view":
      return (getSmartViewRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null;
    case "page_template":
      return (
        (getUserPageTemplateRaw(ctx, entityId) as unknown as Record<string, unknown> | null) ?? null
      );
    default:
      return null;
  }
}

function getEntityStateForPlan(
  ctx: CoreContext,
  entityType: string,
  entityId: string,
  virtual?: VirtualUndoState,
): Record<string, unknown> | null {
  const key = stateKey(entityType, entityId);
  if (virtual?.states.has(key)) {
    return virtual.states.get(key) ?? null;
  }
  const raw = loadEntityRecordRaw(ctx, entityType, entityId);
  if (virtual) {
    virtual.states.set(key, raw ? { ...raw } : null);
    return virtual.states.get(key) ?? null;
  }
  return raw;
}

function resolveEventEntityMeta(
  ctx: CoreContext,
  row: EventRow,
  current: Record<string, unknown> | null,
): { title: string; spaceId?: string | null } {
  const titleFromRecord = (rec: Record<string, unknown> | null): string | null => {
    if (!rec) return null;
    for (const k of ["title", "name", "label"] as const) {
      const v = rec[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return null;
  };

  if (row.entity_type === "comment") {
    const itemId = typeof current?.itemId === "string" ? current.itemId : null;
    if (itemId) {
      const parent = getItemRaw(ctx, itemId);
      if (parent) return { title: parent.title, spaceId: parent.spaceId };
    }
  }
  if (row.entity_type === "pin") {
    if (row.entity_id === "pins") {
      return { title: "Sidebar" };
    }
    const patch = safeJsonParse<Record<string, unknown> | null>(
      row.patch_after_json ?? row.patch_before_json ?? "null",
      null,
    );
    const rawType = patch?.entityType;
    if (rawType === "item" || rawType === "page" || rawType === "smart_view") {
      return { title: resolvePinTitle(ctx, rawType as PinEntityType, row.entity_id) };
    }
  }
  if (row.entity_type === "today") {
    return { title: "Today" };
  }

  const fromCurrent = titleFromRecord(current);
  const spaceId =
    current &&
    "spaceId" in current &&
    (typeof current.spaceId === "string" || current.spaceId === null)
      ? current.spaceId
      : undefined;
  if (fromCurrent) return { title: fromCurrent, spaceId };

  const after = row.patch_after_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
    : null;
  const before = row.patch_before_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
    : null;
  const fallbackTitle =
    titleFromRecord(after) ??
    titleFromRecord(before) ??
    row.summary.match(/"([^"]+)"/)?.[1] ??
    row.summary;
  return { title: fallbackTitle, spaceId };
}

function formatChangedSinceReason(
  title: string,
  conflictedKeys: readonly string[],
  partiallyReverted: boolean,
): string {
  if (partiallyReverted && conflictedKeys.length > 0) {
    const labels = Array.from(new Set(conflictedKeys.map((k) => FIELD_LABELS[k] ?? k)));
    const verb = labels.length === 1 ? "it stays as it is" : "they stay as they are";
    return `You have changed ${labels.join(", ")} on “${title}” since, so ${verb}`;
  }
  return `You have changed “${title}” since, so it stays as it is`;
}

/**
 * Checks whether an entity created by a batch has since been edited or kept alive by the user
 * (or still holds user-kept items/subtasks), so batch undo leaves it intact unless force-deleted.
 */
function findUserCreationProtection(
  ctx: CoreContext,
  row: EventRow,
  batchId: string,
  undoneSeqs: ReadonlySet<number>,
  virtual?: VirtualUndoState,
): BatchUndoSkippedItem | null {
  if (row.action === "item.created") {
    const current = getEntityStateForPlan(ctx, "item", row.entity_id, virtual);
    if (!current || current.deletedAt !== null) return null;
    const title = String(current.title ?? row.entity_id);
    const spaceId = (current.spaceId as string | null | undefined) ?? null;

    const laterUpdates = ctx.conn.db
      .prepare(
        `SELECT seq, patch_after_json FROM event_log
         WHERE entity_type = 'item' AND entity_id = ? AND seq > ?
           AND actor_type = 'user' AND action = 'item.updated'
           AND (batch_id IS NULL OR batch_id != ?)
         ORDER BY seq ASC`,
      )
      .all(row.entity_id, row.seq, batchId) as Array<{
      seq: number;
      patch_after_json: string | null;
    }>;
    const activeUpdates = laterUpdates.filter((u) => !undoneSeqs.has(u.seq));
    if (activeUpdates.length > 0) {
      const wroteText = activeUpdates.some((u) => {
        const after = u.patch_after_json
          ? safeJsonParse<Record<string, unknown> | null>(u.patch_after_json, null)
          : null;
        return Boolean(after && ("description" in after || "title" in after));
      });
      return {
        id: row.entity_id,
        entityType: "item",
        title,
        spaceId,
        reason: wroteText
          ? `“${title}” stays, because you have written on it`
          : `“${title}” stays, because you have changed it since`,
      };
    }

    const laterComments = ctx.conn.db
      .prepare(
        `SELECT e.seq FROM event_log e
         INNER JOIN item_comments c ON c.id = e.entity_id
         WHERE e.entity_type = 'comment' AND e.action = 'comment.created'
           AND c.item_id = ? AND c.deleted_at IS NULL
           AND e.actor_type = 'user' AND e.seq > ?
           AND (e.batch_id IS NULL OR e.batch_id != ?)`,
      )
      .all(row.entity_id, row.seq, batchId) as Array<{ seq: number }>;
    if (laterComments.some((c) => !undoneSeqs.has(c.seq))) {
      return {
        id: row.entity_id,
        entityType: "item",
        title,
        spaceId,
        reason: `“${title}” stays, because you have written on it`,
      };
    }

    const activeSubtasks = ctx.conn.db
      .prepare("SELECT id FROM items WHERE parent_id = ? AND deleted_at IS NULL")
      .all(row.entity_id) as Array<{ id: string }>;
    const remainingSubtasks = activeSubtasks.filter(
      (s) => !virtual?.deletedIds.has(stateKey("item", s.id)),
    );
    if (remainingSubtasks.length > 0) {
      return {
        id: row.entity_id,
        entityType: "item",
        title,
        spaceId,
        reason: `“${title}” stays, because it has subtasks you kept or added`,
      };
    }
    return null;
  }

  if (row.action === "page.created") {
    const current = getEntityStateForPlan(ctx, "page", row.entity_id, virtual);
    if (!current || current.deletedAt !== null) return null;
    const title = String(current.title ?? row.entity_id);
    const spaceId = (current.spaceId as string | null | undefined) ?? null;

    const laterUpdates = ctx.conn.db
      .prepare(
        `SELECT seq FROM event_log
         WHERE entity_type = 'page' AND entity_id = ? AND seq > ?
           AND actor_type = 'user' AND action = 'page.updated'
           AND (batch_id IS NULL OR batch_id != ?)`,
      )
      .all(row.entity_id, row.seq, batchId) as Array<{ seq: number }>;
    if (laterUpdates.some((u) => !undoneSeqs.has(u.seq))) {
      return {
        id: row.entity_id,
        entityType: "page",
        title,
        spaceId,
        reason: `“${title}” stays, because you have written on it`,
      };
    }
    return null;
  }

  if (row.action === "cycle.created") {
    const current = getEntityStateForPlan(ctx, "cycle", row.entity_id, virtual);
    if (!current || current.deletedAt !== null) return null;
    const title = String(current.name ?? row.entity_id);
    const spaceId = (current.spaceId as string | null | undefined) ?? null;

    const activeItems = ctx.conn.db
      .prepare(
        `SELECT i.id FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.cycle_id = ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)`,
      )
      .all(row.entity_id) as Array<{ id: string }>;
    const remainingIds = new Set<string>();
    for (const itemRow of activeItems) {
      const key = stateKey("item", itemRow.id);
      if (virtual?.deletedIds.has(key)) continue;
      if (virtual?.states.has(key)) {
        const v = virtual.states.get(key);
        if (!v || v.deletedAt !== null || v.cycleId !== row.entity_id) continue;
      }
      remainingIds.add(itemRow.id);
    }
    if (virtual) {
      for (const [key, state] of virtual.states) {
        if (!key.startsWith("item:") || virtual.deletedIds.has(key)) continue;
        if (state && state.deletedAt === null && state.cycleId === row.entity_id) {
          remainingIds.add(key.slice("item:".length));
        }
      }
    }
    if (remainingIds.size > 0) {
      return {
        id: row.entity_id,
        entityType: "cycle",
        title,
        spaceId,
        reason: `“${title}” stays, because it still has items you kept or added`,
      };
    }
    return null;
  }

  if (row.action === "list.created" || row.action === "project.created") {
    const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
    if (!current || current.deletedAt !== null) return null;
    const title = String(current.name ?? row.entity_id);
    const spaceId = (current.spaceId as string | null | undefined) ?? null;

    const activeItems = ctx.conn.db
      .prepare(
        `SELECT i.id FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.list_id = ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)`,
      )
      .all(row.entity_id) as Array<{ id: string }>;
    const remainingIds = new Set<string>();
    for (const itemRow of activeItems) {
      const key = stateKey("item", itemRow.id);
      if (virtual?.deletedIds.has(key)) continue;
      if (virtual?.states.has(key)) {
        const v = virtual.states.get(key);
        if (!v || v.deletedAt !== null || (v.listId ?? v.projectId) !== row.entity_id) continue;
      }
      remainingIds.add(itemRow.id);
    }
    if (virtual) {
      for (const [key, state] of virtual.states) {
        if (!key.startsWith("item:") || virtual.deletedIds.has(key)) continue;
        if (
          state &&
          state.deletedAt === null &&
          (state.listId ?? state.projectId) === row.entity_id
        ) {
          remainingIds.add(key.slice("item:".length));
        }
      }
    }
    if (remainingIds.size > 0) {
      return {
        id: row.entity_id,
        entityType: "list",
        title,
        spaceId,
        reason: `“${title}” stays, because it still has items you kept or added`,
      };
    }
    return null;
  }

  if (row.action === "space.created") {
    const current = getEntityStateForPlan(ctx, "space", row.entity_id, virtual);
    if (!current || current.deletedAt !== null) return null;
    const title = String(current.name ?? row.entity_id);

    const hasRemaining = (table: string, entityType: string): boolean => {
      const ids = ctx.conn.db
        .prepare(`SELECT id FROM ${table} WHERE space_id = ? AND deleted_at IS NULL`)
        .all(row.entity_id) as Array<{ id: string }>;
      return ids.some(
        (r) =>
          !virtual?.deletedIds.has(stateKey(entityType, r.id)) &&
          !(entityType === "list" && virtual?.deletedIds.has(stateKey("project", r.id))),
      );
    };
    if (
      hasRemaining("items", "item") ||
      hasRemaining("pages", "page") ||
      hasRemaining("lists", "list") ||
      hasRemaining("habits", "habit") ||
      hasRemaining("cycles", "cycle")
    ) {
      return {
        id: row.entity_id,
        entityType: "space",
        title,
        spaceId: row.entity_id,
        reason: `“${title}” stays, because it still has items or pages you kept`,
      };
    }
    return null;
  }

  return null;
}

const SOFT_DELETE_CREATE_ACTIONS = new Set([
  "item.created",
  "page.created",
  "space.created",
  "list.created",
  "project.created",
  "habit.created",
  "cycle.created",
  "label.created",
  "field_def.created",
  "comment.created",
  "focus.started",
  "focus.logged_manual",
  "focus.imported",
]);

const HARD_DELETE_CREATE_ACTIONS = new Set([
  "status.created",
  "smart_view.created",
  "page_template.created",
]);

const SOFT_DELETE_ACTIONS = new Set([
  "item.deleted",
  "page.deleted",
  "space.deleted",
  "list.deleted",
  "project.deleted",
  "habit.deleted",
  "cycle.deleted",
  "label.deleted",
  "field_def.deleted",
  "comment.deleted",
  "focus.deleted",
]);

const HARD_DELETE_ACTIONS = new Set([
  "status.deleted",
  "smart_view.deleted",
  "page_template.deleted",
]);

const ATOMIC_FOCUS_LIFECYCLE_ACTIONS = new Set([
  "focus.paused",
  "focus.resumed",
  "focus.checked_in",
  "focus.extended",
  "focus.completed",
  "focus.canceled",
]);

const FIELD_PATCH_UPDATE_ACTIONS = new Set([
  "item.updated",
  "page.updated",
  "space.updated",
  "list.updated",
  "project.updated",
  "habit.updated",
  "cycle.updated",
  "label.updated",
  "field_def.updated",
  "comment.updated",
  "status.updated",
  "smart_view.updated",
  "page_template.updated",
  "focus.paused",
  "focus.resumed",
  "focus.checked_in",
  "focus.extended",
  "focus.updated",
  "focus.completed",
  "focus.canceled",
  "item.restored",
  "page.restored",
  "space.restored",
  "list.restored",
  "project.restored",
  "habit.restored",
  "cycle.restored",
]);

function hasOtherActiveFocusSession(
  ctx: CoreContext,
  excludeId: string,
  virtual?: VirtualUndoState,
): boolean {
  const isActiveRecord = (rec: Record<string, unknown> | null | undefined): boolean =>
    Boolean(rec && rec.deletedAt === null && (rec.status === "running" || rec.status === "paused"));

  const liveRows = ctx.conn.db
    .prepare(
      `SELECT id FROM focus_sessions
       WHERE status IN ('running', 'paused') AND deleted_at IS NULL AND id != ?`,
    )
    .all(excludeId) as Array<{ id: string }>;
  for (const r of liveRows) {
    const key = stateKey("focus_session", r.id);
    if (virtual?.states.has(key)) {
      if (isActiveRecord(virtual.states.get(key))) return true;
      continue;
    }
    return true;
  }
  if (virtual) {
    for (const [key, rec] of virtual.states) {
      if (!key.startsWith("focus_session:")) continue;
      const otherId = key.slice("focus_session:".length);
      if (otherId === excludeId) continue;
      if (isActiveRecord(rec)) return true;
    }
  }
  return false;
}

function applyVirtualPatch(
  virtual: VirtualUndoState | undefined,
  entityType: string,
  entityId: string,
  patch: Record<string, unknown>,
  markDeleted?: boolean,
): void {
  if (!virtual) return;
  const key = stateKey(entityType, entityId);
  const prev = virtual.states.get(key);
  if (prev) {
    virtual.states.set(key, { ...prev, ...patch });
    if (entityType === "status" && "defaultStatusId" in patch && typeof prev.spaceId === "string") {
      for (const [otherKey, otherState] of virtual.states) {
        if (
          otherKey !== key &&
          otherKey.startsWith("status:") &&
          otherState &&
          otherState.spaceId === prev.spaceId
        ) {
          virtual.states.set(otherKey, {
            ...otherState,
            defaultStatusId: patch.defaultStatusId,
          });
        }
      }
    }
  }
  if (markDeleted) {
    virtual.deletedIds.add(key);
  } else if (patch.deletedAt === null) {
    virtual.deletedIds.delete(key);
  }
}

interface BatchPlanContext {
  targets: readonly EventRow[];
  skippedKeys: Set<string>;
}

function getModuleConfigStateForPlan(
  ctx: CoreContext,
  moduleId: ModuleId,
  spaceId: string | null,
  virtual?: VirtualUndoState,
): Record<string, unknown> {
  const key = `module:${moduleId}:${spaceId ?? ""}`;
  if (virtual?.states.has(key)) {
    const cached = virtual.states.get(key);
    if (cached) return cached;
  }
  const existing = getRawModuleConfigRow(ctx, moduleId, spaceId);
  const state: Record<string, unknown> = {
    existed: Boolean(existing),
    spaceId,
    globalMode: existing ? (existing.global_mode as GlobalModuleMode | null) : null,
    spaceEnabled:
      existing && existing.space_enabled !== null ? Boolean(existing.space_enabled) : null,
    settings: existing ? safeJsonParse<Record<string, unknown>>(existing.settings_json, {}) : {},
  };
  if (virtual) virtual.states.set(key, { ...state });
  return state;
}

function checkDirectRestoredConflict(
  ctx: CoreContext,
  row: EventRow,
  virtual?: VirtualUndoState,
):
  | { status: "ok" }
  | { status: "already_reverted" }
  | { status: "skipped"; item: BatchUndoSkippedItem } {
  const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
  const meta = resolveEventEntityMeta(ctx, row, current);
  if (!current) {
    return {
      status: "skipped",
      item: {
        id: row.entity_id,
        entityType: row.entity_type,
        title: meta.title,
        spaceId: meta.spaceId,
        reason: `“${meta.title}” no longer exists`,
      },
    };
  }
  if (current.deletedAt !== null) {
    return { status: "already_reverted" };
  }
  if (row.entity_type === "item") {
    try {
      assertUnsent(ctx, row);
    } catch (err) {
      if (err instanceof B4WorkError) {
        return {
          status: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            reason: err.message,
          },
        };
      }
      throw err;
    }
  }
  const patchAfter = row.patch_after_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
    : null;
  if (patchAfter) {
    const conflicted: string[] = [];
    for (const [k, expAfter] of Object.entries(patchAfter)) {
      if (k === "deletedAt") continue;
      if (row.entity_type === "item" && k === "position") continue;
      if (!matchesAfterValue(current[k] ?? null, expAfter, k)) {
        conflicted.push(k);
      }
    }
    if (conflicted.length > 0) {
      return {
        status: "skipped",
        item: {
          id: row.entity_id,
          entityType: row.entity_type,
          title: meta.title,
          spaceId: meta.spaceId,
          fields: conflicted,
          partiallyReverted: false,
          reason: formatChangedSinceReason(meta.title, conflicted, false),
        },
      };
    }
  }
  return { status: "ok" };
}

function planBatchEvent(
  ctx: CoreContext,
  row: EventRow,
  batchId: string,
  undoneSeqs: ReadonlySet<number>,
  forceDeleteSet: ReadonlySet<string>,
  virtual?: VirtualUndoState,
  batchCtx?: BatchPlanContext,
): BatchEventPlan {
  const patchBefore = row.patch_before_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
    : null;
  const patchAfter = row.patch_after_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
    : null;
  const isSpaceActiveForPlan = (spaceId: string): boolean => {
    const sp = getEntityStateForPlan(ctx, "space", spaceId, virtual);
    return Boolean(sp && sp.deletedAt === null);
  };

  // 1. Creation events (soft-delete on undo)
  if (SOFT_DELETE_CREATE_ACTIONS.has(row.action)) {
    const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
    if (!current || current.deletedAt !== null) {
      return { kind: "already_reverted" };
    }
    if (row.entity_type === "comment") {
      try {
        assertUnsent(ctx, row);
      } catch (err) {
        if (err instanceof B4WorkError) {
          const meta = resolveEventEntityMeta(ctx, row, current);
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              reason: err.message,
            },
          };
        }
        throw err;
      }
    }
    if (
      row.action === "focus.started" &&
      current.status !== "running" &&
      current.status !== "paused"
    ) {
      const meta = resolveEventEntityMeta(ctx, row, current);
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: row.entity_type,
          title: meta.title,
          spaceId: meta.spaceId,
          reason: `Focus session “${meta.title}” has already ended, so it stays as it is`,
        },
      };
    }
    if (!forceDeleteSet.has(row.entity_id)) {
      const kept = findUserCreationProtection(ctx, row, batchId, undoneSeqs, virtual);
      if (kept) return { kind: "kept_created", item: kept };
    }
    applyVirtualPatch(virtual, row.entity_type, row.entity_id, { deletedAt: "VIRTUAL" }, true);
    return { kind: "revert_full" };
  }

  // 2. Hard-delete creation events (status, smart_view, page_template)
  if (HARD_DELETE_CREATE_ACTIONS.has(row.action)) {
    const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
    if (!current) return { kind: "already_reverted" };
    if (row.action === "status.created") {
      const meta = resolveEventEntityMeta(ctx, row, current);
      const activeItems = ctx.conn.db
        .prepare("SELECT id FROM items WHERE status_id = ? AND deleted_at IS NULL")
        .all(row.entity_id) as Array<{ id: string }>;
      const remainingIds = new Set<string>();
      for (const itemRow of activeItems) {
        const key = stateKey("item", itemRow.id);
        if (virtual?.deletedIds.has(key)) continue;
        if (virtual?.states.has(key)) {
          const v = virtual.states.get(key);
          if (!v || v.deletedAt !== null || v.statusId !== row.entity_id) continue;
        }
        remainingIds.add(itemRow.id);
      }
      if (virtual) {
        for (const [key, state] of virtual.states) {
          if (!key.startsWith("item:") || virtual.deletedIds.has(key)) continue;
          if (state && state.deletedAt === null && state.statusId === row.entity_id) {
            remainingIds.add(key.slice("item:".length));
          }
        }
      }
      if (remainingIds.size > 0) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "status",
            title: meta.title,
            spaceId: meta.spaceId,
            reason: `Can't undo this: ${countOf(remainingIds.size, "item")} ${remainingIds.size === 1 ? "has" : "have"} the status "${meta.title}" now.`,
          },
        };
      }
      if (current.defaultStatusId === row.entity_id) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "status",
            title: meta.title,
            spaceId: meta.spaceId,
            reason: `Can't undo this: new items start with "${meta.title}". Choose another open status for that first.`,
          },
        };
      }
    }
    if (row.action === "smart_view.created" && patchAfter) {
      const normalizedAfter = normalizeSmartViewPatch(patchAfter);
      const conflicted: string[] = [];
      for (const key of SMART_VIEW_PATCH_KEYS) {
        if (
          key in normalizedAfter &&
          !deepEqual(current[key] ?? null, normalizedAfter[key] ?? null)
        ) {
          conflicted.push(key);
        }
      }
      if (conflicted.length > 0) {
        const meta = resolveEventEntityMeta(ctx, row, current);
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            fields: conflicted,
            partiallyReverted: false,
            reason: formatChangedSinceReason(meta.title, conflicted, false),
          },
        };
      }
    }
    if (row.action === "page_template.created" && patchAfter) {
      const conflicted: string[] = [];
      for (const key of PAGE_TEMPLATE_PATCH_KEYS) {
        if (key in patchAfter && !deepEqual(current[key] ?? null, patchAfter[key] ?? null)) {
          conflicted.push(key);
        }
      }
      if (conflicted.length > 0) {
        const meta = resolveEventEntityMeta(ctx, row, current);
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            fields: conflicted,
            partiallyReverted: false,
            reason: formatChangedSinceReason(meta.title, conflicted, false),
          },
        };
      }
    }
    if (virtual) {
      virtual.states.set(stateKey(row.entity_type, row.entity_id), null);
      virtual.deletedIds.add(stateKey(row.entity_type, row.entity_id));
    }
    return { kind: "revert_full" };
  }

  // 3. Soft-delete events (restore on undo)
  if (SOFT_DELETE_ACTIONS.has(row.action)) {
    const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
    const meta = resolveEventEntityMeta(ctx, row, current);
    if (!current) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: row.entity_type,
          title: meta.title,
          reason: `“${meta.title}” no longer exists`,
        },
      };
    }
    if (current.deletedAt === null) {
      return { kind: "already_reverted" };
    }
    if (patchAfter) {
      if (
        "deletedAt" in patchAfter &&
        patchAfter.deletedAt !== "NON_NULL" &&
        !matchesAfterValue(current.deletedAt ?? null, patchAfter.deletedAt, "deletedAt")
      ) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            fields: ["deletedAt"],
            partiallyReverted: false,
            reason: `Can't undo this: "${meta.title}" was deleted again later. Undo that first.`,
          },
        };
      }
      const conflicted: string[] = [];
      for (const [k, expAfter] of Object.entries(patchAfter)) {
        if (k === "deletedAt") continue;
        if (row.entity_type === "item" && k === "position") continue;
        if (!matchesAfterValue(current[k] ?? null, expAfter, k)) {
          conflicted.push(k);
        }
      }
      if (conflicted.length > 0) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            fields: conflicted,
            partiallyReverted: false,
            reason: formatChangedSinceReason(meta.title, conflicted, false),
          },
        };
      }
    }

    if (row.entity_type === "item") {
      const targetSpaceId: string | null =
        patchBefore && "spaceId" in patchBefore
          ? ((patchBefore.spaceId as string | null) ?? null)
          : ((current.spaceId as string | null) ?? null);
      if (targetSpaceId !== null && !isSpaceActiveForPlan(targetSpaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "item",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this item back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }

      // Refuse restoring a subtask whose batch-paired parent was skipped so subtasks are never orphaned top-level.
      let parentCursor: string | null =
        patchBefore && "parentId" in patchBefore
          ? ((patchBefore.parentId as string | null) ?? null)
          : ((current.parentId as string | null) ?? null);
      const seenAnc = new Set<string>([row.entity_id]);
      for (let hops = 0; hops < 32 && parentCursor && !seenAnc.has(parentCursor); hops += 1) {
        seenAnc.add(parentCursor);
        const ancKey = stateKey("item", parentCursor);
        const ancState = getEntityStateForPlan(ctx, "item", parentCursor, virtual);
        const ancRow = batchCtx?.targets.find(
          (t) => t.action === "item.deleted" && t.entity_id === parentCursor,
        );
        const parentSkippedInBatch =
          Boolean(batchCtx?.skippedKeys.has(ancKey)) ||
          Boolean(ancRow && ancRow.seq > row.seq && ancState && ancState.deletedAt !== null);
        if (parentSkippedInBatch) {
          const ancTitle =
            typeof ancState?.title === "string" && ancState.title.trim()
              ? ancState.title.trim()
              : "its parent";
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "item",
              title: meta.title,
              spaceId: meta.spaceId,
              reason: `Can't put “${meta.title}” back because its parent “${ancTitle}” couldn't be restored.`,
            },
          };
        }
        parentCursor = typeof ancState?.parentId === "string" ? ancState.parentId : null;
      }

      if (typeof current.externalRef === "string" && current.externalRef.length > 0) {
        const dupRows = ctx.conn.db
          .prepare(
            "SELECT id FROM items WHERE source = ? AND external_ref = ? AND deleted_at IS NULL AND id != ?",
          )
          .all(String(current.source ?? "manual"), current.externalRef, row.entity_id) as Array<{
          id: string;
        }>;
        const hasDup = dupRows.some((r) => !virtual?.deletedIds.has(stateKey("item", r.id)));
        if (hasDup) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "item",
              title: meta.title,
              spaceId: meta.spaceId,
              reason: `Can't put this item back because another active one already uses the same name or key. Rename or remove the other one first.`,
            },
          };
        }
      }

      const rawItem = getItemRaw(ctx, row.entity_id);
      if (rawItem) {
        try {
          assertNoRecurringOccurrenceConflict(ctx, rawItem, {
            deletedSeq: row.seq,
            ignoreBatchId: batchId,
          });
        } catch (err) {
          if (err instanceof B4WorkError) {
            return {
              kind: "skipped",
              item: {
                id: row.entity_id,
                entityType: "item",
                title: meta.title,
                spaceId: meta.spaceId,
                reason: err.message,
              },
            };
          }
          throw err;
        }
      }

      if (Array.isArray(current.blockedByIds) && current.blockedByIds.length > 0) {
        try {
          assertNoDependencyCycle(ctx, row.entity_id, current.blockedByIds as string[]);
        } catch (err) {
          if (err instanceof B4WorkError) {
            return {
              kind: "skipped",
              item: {
                id: row.entity_id,
                entityType: "item",
                title: meta.title,
                spaceId: meta.spaceId,
                reason: err.message,
              },
            };
          }
          throw err;
        }
      }
    } else if (row.entity_type === "page") {
      const targetSpaceId: string | null =
        patchBefore && "spaceId" in patchBefore
          ? ((patchBefore.spaceId as string | null) ?? null)
          : ((current.spaceId as string | null) ?? null);
      if (targetSpaceId !== null && !isSpaceActiveForPlan(targetSpaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "page",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this page back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
      if (current.kind === "daily_log" && typeof current.dateKey === "string") {
        const dupLogs = ctx.conn.db
          .prepare(
            `SELECT id FROM pages
             WHERE kind = 'daily_log'
               AND COALESCE(space_id, '') = COALESCE(?, '')
               AND date_key = ?
               AND deleted_at IS NULL
               AND id != ?`,
          )
          .all(targetSpaceId, current.dateKey, row.entity_id) as Array<{ id: string }>;
        if (dupLogs.some((r) => !virtual?.deletedIds.has(stateKey("page", r.id)))) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "page",
              title: meta.title,
              spaceId: meta.spaceId,
              reason:
                "Can't put this page back because another active one already uses the same name or key. Rename or remove the other one first.",
            },
          };
        }
      }
    } else if (row.entity_type === "space") {
      if (typeof current.slug === "string" && current.slug) {
        const dupSpaces = ctx.conn.db
          .prepare("SELECT id FROM spaces WHERE slug = ? AND deleted_at IS NULL AND id != ?")
          .all(current.slug, row.entity_id) as Array<{ id: string }>;
        const hasDupInDb = dupSpaces.some((r) => !virtual?.deletedIds.has(stateKey("space", r.id)));
        let hasDupInVirtual = false;
        if (!hasDupInDb && virtual) {
          for (const [k, st] of virtual.states) {
            if (!k.startsWith("space:") || k === stateKey("space", row.entity_id)) continue;
            if (st && st.deletedAt === null && st.slug === current.slug) {
              hasDupInVirtual = true;
              break;
            }
          }
        }
        if (hasDupInDb || hasDupInVirtual) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "space",
              title: meta.title,
              spaceId: row.entity_id,
              reason:
                "Can't put this Space back because another active one already uses the same name or key. Rename or remove the other one first.",
            },
          };
        }
      }
    } else if (row.entity_type === "list" || row.entity_type === "project") {
      if (typeof current.spaceId === "string" && !isSpaceActiveForPlan(current.spaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "list",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this list back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
      if (typeof current.spaceId === "string" && typeof current.slug === "string") {
        const dupLists = ctx.conn.db
          .prepare(
            "SELECT id FROM lists WHERE space_id = ? AND slug = ? AND deleted_at IS NULL AND id != ?",
          )
          .all(current.spaceId, current.slug, row.entity_id) as Array<{ id: string }>;
        if (
          dupLists.some(
            (r) =>
              !virtual?.deletedIds.has(stateKey("list", r.id)) &&
              !virtual?.deletedIds.has(stateKey("project", r.id)),
          )
        ) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "list",
              title: meta.title,
              spaceId: meta.spaceId,
              reason: `Can't put "${meta.title}" back because another list in this Space already uses that address.`,
            },
          };
        }
      }
    } else if (row.entity_type === "habit") {
      const targetSpaceId: string | null =
        patchBefore && "spaceId" in patchBefore
          ? ((patchBefore.spaceId as string | null) ?? null)
          : ((current.spaceId as string | null) ?? null);
      if (targetSpaceId !== null && !isSpaceActiveForPlan(targetSpaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "habit",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this habit back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
    } else if (row.entity_type === "cycle") {
      if (typeof current.spaceId === "string" && !isSpaceActiveForPlan(current.spaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "cycle",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this cycle back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
    } else if (row.entity_type === "label") {
      const nextSpaceId: string | null =
        patchBefore && "spaceId" in patchBefore
          ? ((patchBefore.spaceId as string | null) ?? null)
          : ((current.spaceId as string | null) ?? null);
      if (nextSpaceId !== null && !isSpaceActiveForPlan(nextSpaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "label",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this label back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
      const nextName =
        patchBefore && typeof patchBefore.name === "string"
          ? patchBefore.name
          : String(current.name ?? "");
      if (nextName) {
        const activeLabels = ctx.conn.db
          .prepare(
            `SELECT id, name FROM labels
             WHERE COALESCE(space_id, '') = COALESCE(?, '')
               AND deleted_at IS NULL
               AND id != ?`,
          )
          .all(nextSpaceId, row.entity_id) as Array<{ id: string; name: string }>;
        const wanted = normalizeLabelName(nextName);
        const sameName = activeLabels.find(
          (other) =>
            !virtual?.deletedIds.has(stateKey("label", other.id)) &&
            normalizeLabelName(other.name) === wanted,
        );
        if (sameName) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "label",
              title: meta.title,
              spaceId: meta.spaceId,
              reason: `Can't undo this: there is already a label “${sameName.name}”. Rename it, and try again.`,
            },
          };
        }
      }
    } else if (row.entity_type === "field_def") {
      if (typeof current.spaceId === "string" && !isSpaceActiveForPlan(current.spaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "field_def",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this custom field back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
      const nextLabel =
        patchBefore && typeof patchBefore.label === "string"
          ? patchBefore.label
          : String(current.label ?? "");
      if (typeof current.spaceId === "string" && nextLabel) {
        const activeFields = listFieldDefinitions(ctx, current.spaceId).filter(
          (other) =>
            other.id !== row.entity_id && !virtual?.deletedIds.has(stateKey("field_def", other.id)),
        );
        const sameName = activeFields.find(
          (other) => other.label.toLowerCase() === nextLabel.toLowerCase(),
        );
        if (sameName) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: "field_def",
              title: meta.title,
              spaceId: meta.spaceId,
              reason: `Can't undo this: there is already a field “${sameName.label}”. Rename it, and try again.`,
            },
          };
        }
      }
    } else if (row.entity_type === "comment") {
      const parentItemId = typeof current.itemId === "string" ? current.itemId : null;
      const parentItem = parentItemId
        ? getEntityStateForPlan(ctx, "item", parentItemId, virtual)
        : null;
      const parentActive = Boolean(
        parentItem &&
          parentItem.deletedAt === null &&
          (typeof parentItem.spaceId !== "string" || isSpaceActiveForPlan(parentItem.spaceId)),
      );
      if (!parentActive) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "comment",
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this comment back because its item or Space is in the Trash. Restore that first.",
          },
        };
      }
    } else if (row.entity_type === "focus_session") {
      if (
        (current.status === "running" || current.status === "paused") &&
        hasOtherActiveFocusSession(ctx, row.entity_id, virtual)
      ) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            reason: "Can't reopen this focus timer because another focus timer is already active.",
          },
        };
      }
      if (typeof current.spaceId === "string" && !isSpaceActiveForPlan(current.spaceId)) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't put this focus session back because its Space is in the Trash. Restore the Space first.",
          },
        };
      }
      if (typeof current.itemId === "string") {
        const itemState = getEntityStateForPlan(ctx, "item", current.itemId, virtual);
        if (!itemState) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              reason: "Can't put this focus session back because its item is no longer in B4Work.",
            },
          };
        }
        if (typeof itemState.spaceId === "string" && !isSpaceActiveForPlan(itemState.spaceId)) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              reason:
                "Can't put this focus session back because its Space is in the Trash. Restore the Space first.",
            },
          };
        }
      }
    }
    applyVirtualPatch(virtual, row.entity_type, row.entity_id, { deletedAt: null }, false);
    return { kind: "revert_full" };
  }

  // 4. Hard-delete events (status, smart_view, page_template)
  if (HARD_DELETE_ACTIONS.has(row.action)) {
    const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
    if (current) return { kind: "already_reverted" };
    if (virtual && patchBefore) {
      const key = stateKey(row.entity_type, row.entity_id);
      virtual.states.set(key, { ...patchBefore });
      virtual.deletedIds.delete(key);
    }
    return { kind: "revert_full" };
  }

  // 5. Today reorder
  if (row.action === "today.reordered" && patchBefore && patchAfter) {
    const dateKey = typeof patchBefore.dateKey === "string" ? patchBefore.dateKey : row.entity_id;
    const beforePos =
      patchBefore.positions && typeof patchBefore.positions === "object"
        ? (patchBefore.positions as Record<string, unknown>)
        : null;
    const afterPos =
      patchAfter.positions && typeof patchAfter.positions === "object"
        ? (patchAfter.positions as Record<string, unknown>)
        : null;
    if (beforePos && afterPos) {
      const bucket = getTodayOrderBucket(ctx, dateKey);
      let anyRevert = false;
      let anyConflict = false;
      for (const [id, expectedAfter] of Object.entries(afterPos)) {
        const actual = bucket[id] ?? null;
        const expAfter = typeof expectedAfter === "string" ? expectedAfter : null;
        const expBefore = typeof beforePos[id] === "string" ? (beforePos[id] as string) : null;
        if (actual === expAfter) anyRevert = true;
        else if (actual !== expBefore) anyConflict = true;
      }
      if (anyConflict) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "today",
            title: "Today",
            reason: "You have changed the order of Today since, so it stays as it is",
          },
        };
      }
      if (!anyRevert) return { kind: "already_reverted" };
    }
    return { kind: "revert_full" };
  }

  // 5b. Space reorder
  if (row.action === "spaces.reordered" && patchBefore && patchAfter) {
    const beforePos =
      patchBefore.positions && typeof patchBefore.positions === "object"
        ? (patchBefore.positions as Record<string, unknown>)
        : null;
    const afterPos =
      patchAfter.positions && typeof patchAfter.positions === "object"
        ? (patchAfter.positions as Record<string, unknown>)
        : null;
    if (beforePos && afterPos) {
      let anyRevert = false;
      let anyConflict = false;
      for (const [id, expectedAfter] of Object.entries(afterPos)) {
        const current = getSpaceRaw(ctx, id);
        if (!current || current.deletedAt !== null) {
          anyConflict = true;
          break;
        }
        const expAfter = typeof expectedAfter === "number" ? expectedAfter : null;
        const expBefore = typeof beforePos[id] === "number" ? (beforePos[id] as number) : null;
        if (expAfter !== null && current.position === expAfter) anyRevert = true;
        else if (expBefore === null || current.position !== expBefore) anyConflict = true;
      }
      if (anyConflict) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "spaces",
            title: "Spaces",
            reason: "You have changed the order of Spaces since, so it stays as it is",
          },
        };
      }
      if (!anyRevert) return { kind: "already_reverted" };
    }
    return { kind: "revert_full" };
  }

  // 6. Sidebar pins
  if (
    (row.action === "pins.reordered" ||
      (row.entity_type === "pin" &&
        (row.entity_id === "pins" || Array.isArray(patchBefore?.order)))) &&
    patchBefore &&
    patchAfter
  ) {
    const state = getPinOrderConflictState(ctx, patchBefore, patchAfter);
    if (state === "already_reverted") return { kind: "already_reverted" };
    if (state === "conflict") {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: "pin",
          title: "Sidebar",
          reason: "You have changed the order in the sidebar since, so it stays as it is",
        },
      };
    }
    return { kind: "revert_full" };
  }
  if ((row.action === "pin.added" || row.action === "pin.removed") && patchBefore) {
    const rawType = patchBefore.entityType ?? patchAfter?.entityType;
    if (rawType === "item" || rawType === "page" || rawType === "smart_view") {
      const id = typeof patchBefore.id === "string" ? patchBefore.id : row.entity_id;
      const targetPinned = Boolean(patchBefore.pinned);
      const expectedPinned =
        patchAfter && typeof patchAfter.pinned === "boolean" ? patchAfter.pinned : !targetPinned;
      const currentlyPinned = isEntityPinned(ctx, rawType, id);
      if (currentlyPinned === targetPinned) return { kind: "already_reverted" };
      if (currentlyPinned !== expectedPinned) {
        const title = resolvePinTitle(ctx, rawType, id);
        return {
          kind: "skipped",
          item: {
            id,
            entityType: "pin",
            title,
            reason: `You have changed “${title}” in the sidebar since, so it stays as it is`,
          },
        };
      }
    }
    return { kind: "revert_full" };
  }

  // 7. Field-patch updates & restores
  if (FIELD_PATCH_UPDATE_ACTIONS.has(row.action) && patchBefore && patchAfter) {
    const current = getEntityStateForPlan(ctx, row.entity_type, row.entity_id, virtual);
    const meta = resolveEventEntityMeta(ctx, row, current);
    if (!current) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: row.entity_type,
          title: meta.title,
          spaceId: meta.spaceId,
          reason: `“${meta.title}” no longer exists`,
        },
      };
    }

    if (row.entity_type === "item") {
      try {
        assertUnsent(ctx, row);
      } catch (err) {
        if (err instanceof B4WorkError) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              reason: err.message,
            },
          };
        }
        throw err;
      }
    }

    // Restoring an entity: validate non-deletedAt healed fields (e.g. labelIds, statusId,
    // cycleId, parentId, waitingOn, meta, linkedItemId) and keep batch-paired parent/subtask
    // restores atomic so an edited parent never re-trashes its subtask (or vice versa).
    if (row.action.endsWith(".restored")) {
      const direct = checkDirectRestoredConflict(ctx, row, virtual);
      if (direct.status === "already_reverted") return { kind: "already_reverted" };
      if (direct.status === "skipped") return { kind: "skipped", item: direct.item };

      if (row.action === "item.restored" && batchCtx) {
        let parentCursor = typeof current.parentId === "string" ? current.parentId : null;
        const seenAnc = new Set<string>([row.entity_id]);
        for (let hops = 0; hops < 32 && parentCursor && !seenAnc.has(parentCursor); hops += 1) {
          seenAnc.add(parentCursor);
          const ancState = getEntityStateForPlan(ctx, "item", parentCursor, virtual);
          const ancRow = batchCtx.targets.find(
            (t) => t.action === "item.restored" && t.entity_id === parentCursor,
          );
          if (ancRow) {
            const ancSkipped =
              batchCtx.skippedKeys.has(stateKey("item", parentCursor)) ||
              checkDirectRestoredConflict(ctx, ancRow, virtual).status === "skipped";
            if (ancSkipped) {
              const ancTitle =
                typeof ancState?.title === "string" && ancState.title.trim()
                  ? ancState.title.trim()
                  : "its parent";
              return {
                kind: "skipped",
                item: {
                  id: row.entity_id,
                  entityType: "item",
                  title: meta.title,
                  spaceId: meta.spaceId,
                  reason: `Can't put “${meta.title}” back in Trash because its parent “${ancTitle}” changed since and stays active.`,
                },
              };
            }
          }
          parentCursor = typeof ancState?.parentId === "string" ? ancState.parentId : null;
        }

        if (batchCtx.skippedKeys.size > 0) {
          for (const skippedKey of batchCtx.skippedKeys) {
            if (!skippedKey.startsWith("item:")) continue;
            const skippedId = skippedKey.slice("item:".length);
            if (skippedId === row.entity_id) continue;
            const skippedState = getEntityStateForPlan(ctx, "item", skippedId, virtual);
            if (!skippedState || skippedState.deletedAt !== null) continue;
            let cursor = typeof skippedState.parentId === "string" ? skippedState.parentId : null;
            const seenDesc = new Set<string>([skippedId]);
            for (let hops = 0; hops < 32 && cursor && !seenDesc.has(cursor); hops += 1) {
              if (cursor === row.entity_id) {
                return {
                  kind: "skipped",
                  item: {
                    id: row.entity_id,
                    entityType: "item",
                    title: meta.title,
                    spaceId: meta.spaceId,
                    reason: `Can't put “${meta.title}” back in Trash because a subtask changed since and stays active.`,
                  },
                };
              }
              seenDesc.add(cursor);
              const stepState = getEntityStateForPlan(ctx, "item", cursor, virtual);
              cursor = typeof stepState?.parentId === "string" ? stepState.parentId : null;
            }
          }
        }
      }

      applyVirtualPatch(
        virtual,
        row.entity_type,
        row.entity_id,
        { ...patchBefore, deletedAt: patchBefore.deletedAt ?? "VIRTUAL" },
        true,
      );
      return { kind: "revert_full" };
    }

    const isDeleted = typeof current.deletedAt === "string" && current.deletedAt.length > 0;
    const isRestoringDeleted =
      isDeleted && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
    if (isDeleted && !isRestoringDeleted && !isWikiLinkTextRefactorEvent(ctx, row, patchBefore)) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: row.entity_type,
          title: meta.title,
          spaceId: meta.spaceId,
          reason: `“${meta.title}” is in the Trash, so it stays as it is`,
        },
      };
    }

    // Space and List settings are compared key-by-key so unrelated settings changes never conflict
    if (
      row.entity_type === "space" ||
      row.entity_type === "list" ||
      row.entity_type === "project"
    ) {
      const { settings: settingsBefore, ...beforeTop } = patchBefore;
      const { settings: settingsAfter, ...afterTop } = patchAfter;
      const settingsDiff = changedSettings(
        (settingsBefore ?? {}) as Record<string, unknown>,
        (settingsAfter ?? {}) as Record<string, unknown>,
      );
      if (row.entity_type === "space") {
        if (settingsDiff?.after.savedViews) {
          settingsDiff.after.savedViews = readSavedViews(settingsDiff.after);
        }
        if (settingsDiff?.before.savedViews) {
          settingsDiff.before.savedViews = readSavedViews(settingsDiff.before);
        }
      }
      const revertableBefore: Record<string, unknown> = {};
      const revertableAfter: Record<string, unknown> = {};
      const conflictedKeys: string[] = [];
      let alreadyRevertedFieldCount = 0;

      for (const [k, expAfter] of Object.entries(afterTop)) {
        const actual = current[k] ?? null;
        const expBefore = beforeTop[k] ?? null;
        if (matchesAfterValue(actual, expAfter)) {
          revertableBefore[k] = beforeTop[k];
          revertableAfter[k] = expAfter;
        } else if (matchesBeforeValue(k, actual, expBefore)) {
          alreadyRevertedFieldCount += 1;
        } else {
          conflictedKeys.push(k);
        }
      }

      if (settingsDiff) {
        const curSettings = (current.settings ?? {}) as Record<string, unknown>;
        const revSetBefore: Record<string, unknown> = {};
        const revSetAfter: Record<string, unknown> = {};
        for (const [sk, expAfter] of Object.entries(settingsDiff.after)) {
          const actual = curSettings[sk] ?? null;
          const expBefore = settingsDiff.before[sk] ?? null;
          if (matchesAfterValue(actual, expAfter)) {
            revSetBefore[sk] = settingsDiff.before[sk];
            revSetAfter[sk] = expAfter;
          } else if (matchesBeforeValue(sk, actual, expBefore)) {
            alreadyRevertedFieldCount += 1;
          } else {
            conflictedKeys.push(sk);
          }
        }
        if (Object.keys(revSetAfter).length > 0) {
          revertableBefore.settings = revSetBefore;
          revertableAfter.settings = revSetAfter;
        }
      }

      const entitySpaceId = row.entity_type === "space" ? row.entity_id : meta.spaceId;
      const revCount = Object.keys(revertableAfter).length;
      if (revCount === 0 && conflictedKeys.length === 0) {
        return { kind: "already_reverted" };
      }
      if (revCount === 0) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: entitySpaceId,
            fields: conflictedKeys,
            partiallyReverted: false,
            reason: formatChangedSinceReason(meta.title, conflictedKeys, false),
          },
        };
      }
      const nextVirtualPatch = (
        top: Record<string, unknown>,
        settingsPatch: unknown,
      ): Record<string, unknown> => {
        if (!settingsPatch || typeof settingsPatch !== "object") return top;
        const mergedSettings: Record<string, unknown> = {
          ...((current.settings ?? {}) as Record<string, unknown>),
        };
        for (const [sk, sv] of Object.entries(settingsPatch as Record<string, unknown>)) {
          if (sv === null || sv === undefined) delete mergedSettings[sk];
          else mergedSettings[sk] = sv;
        }
        return { ...top, settings: mergedSettings };
      };
      if (conflictedKeys.length === 0 && alreadyRevertedFieldCount === 0) {
        applyVirtualPatch(
          virtual,
          row.entity_type,
          row.entity_id,
          nextVirtualPatch(beforeTop, settingsDiff?.before),
        );
        return { kind: "revert_full" };
      }
      applyVirtualPatch(
        virtual,
        row.entity_type,
        row.entity_id,
        nextVirtualPatch(revertableBefore, revertableBefore.settings),
      );
      return {
        kind: "revert_partial",
        patchBefore: revertableBefore,
        patchAfter: revertableAfter,
        ...(conflictedKeys.length > 0
          ? {
              skippedItem: {
                id: row.entity_id,
                entityType: row.entity_type,
                title: meta.title,
                spaceId: entitySpaceId,
                fields: conflictedKeys,
                partiallyReverted: true,
                reason: formatChangedSinceReason(meta.title, conflictedKeys, true),
              },
            }
          : {}),
      };
    }

    // General field-by-field analysis for item, page, habit, cycle, label, field_def, comment, focus_session, status, smart_view, page_template
    const effectivePatchBefore =
      row.entity_type === "smart_view" ? normalizeSmartViewPatch(patchBefore) : patchBefore;
    const effectivePatchAfter =
      row.entity_type === "smart_view" ? normalizeSmartViewPatch(patchAfter) : patchAfter;
    const revertableKeys = new Set<string>();
    const alreadyRevertedKeys = new Set<string>();
    const conflictedKeys = new Set<string>();
    let itemPositionTolerated = false;
    let specialConflictReason: string | null = null;

    if (row.entity_type === "smart_view") {
      // Smart view update events store full snapshots; compare only mutable fields that actually changed.
      for (const k of SMART_VIEW_PATCH_KEYS) {
        const expBefore = effectivePatchBefore[k] ?? null;
        const expAfter = effectivePatchAfter[k] ?? null;
        if (deepEqual(expBefore, expAfter)) continue;
        const actual = current[k] ?? null;
        if (matchesAfterValue(actual, expAfter, k)) {
          revertableKeys.add(k);
        } else if (matchesBeforeValue(k, actual, expBefore)) {
          alreadyRevertedKeys.add(k);
        } else {
          conflictedKeys.add(k);
        }
      }
    } else if (row.entity_type === "page_template") {
      // Page template update events store full snapshots; compare only mutable fields that actually changed.
      for (const k of PAGE_TEMPLATE_PATCH_KEYS) {
        const expBefore = effectivePatchBefore[k] ?? null;
        const expAfter = effectivePatchAfter[k] ?? null;
        if (deepEqual(expBefore, expAfter)) continue;
        const actual = current[k] ?? null;
        if (matchesAfterValue(actual, expAfter, k)) {
          revertableKeys.add(k);
        } else if (matchesBeforeValue(k, actual, expBefore)) {
          alreadyRevertedKeys.add(k);
        } else {
          conflictedKeys.add(k);
        }
      }
    } else {
      for (const [k, expAfter] of Object.entries(effectivePatchAfter)) {
        if (row.entity_type === "status" && k === "trashedItems") continue;
        if (k === "deletedAt" && expAfter === "NON_NULL") {
          if (current.deletedAt !== null) revertableKeys.add(k);
          else alreadyRevertedKeys.add(k);
          continue;
        }
        const actual = current[k] ?? null;
        const expBefore = effectivePatchBefore[k] ?? null;
        if (matchesAfterValue(actual, expAfter, k)) {
          revertableKeys.add(k);
        } else if (matchesBeforeValue(k, actual, expBefore)) {
          alreadyRevertedKeys.add(k);
        } else if (row.entity_type === "item" && k === "position") {
          // Position-only drift (e.g. key compaction or later drags) never blocks item Undo (#143).
          itemPositionTolerated = true;
        } else {
          conflictedKeys.add(k);
        }
      }
    }

    // Focus session lifecycle transitions are atomic and enforce the same active-session guards as
    // applyFocusSessionPatchReverse; standalone metadata edits (`focus.updated`) still support partial revert.
    if (row.entity_type === "focus_session") {
      const isActiveStatus = current.status === "running" || current.status === "paused";
      if (row.action === "focus.extended" && !isActiveStatus) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't undo or redo extending this focus timer because it has already ended. Undo finishing or stopping it first.",
          },
        };
      }
      if (
        (row.action === "focus.paused" ||
          row.action === "focus.resumed" ||
          row.action === "focus.checked_in") &&
        !isActiveStatus
      ) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: row.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            reason:
              "Can't undo or redo a change on this focus timer because it has already ended. Undo finishing or stopping it first.",
          },
        };
      }

      if (ATOMIC_FOCUS_LIFECYCLE_ACTIONS.has(row.action)) {
        const changedKeys = Object.keys(effectivePatchAfter).filter(
          (k) => !deepEqual(effectivePatchBefore[k] ?? null, effectivePatchAfter[k] ?? null),
        );
        if (conflictedKeys.size > 0) {
          const conflictedList = Array.from(conflictedKeys);
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              fields: conflictedList,
              partiallyReverted: false,
              reason: formatChangedSinceReason(meta.title, conflictedList, false),
            },
          };
        }
        const anyChangedRevertable = changedKeys.some((k) => revertableKeys.has(k));
        if (!anyChangedRevertable) {
          return { kind: "already_reverted" };
        }
        if (alreadyRevertedKeys.size > 0) {
          const partialConflictFields = Array.from(alreadyRevertedKeys);
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              fields: partialConflictFields,
              partiallyReverted: false,
              reason: formatChangedSinceReason(meta.title, partialConflictFields, false),
            },
          };
        }
        const targetStatus =
          typeof effectivePatchBefore.status === "string"
            ? effectivePatchBefore.status
            : current.status;
        const targetWillBeActive =
          (targetStatus === "running" || targetStatus === "paused") && !isActiveStatus;
        if (targetWillBeActive && hasOtherActiveFocusSession(ctx, row.entity_id, virtual)) {
          return {
            kind: "skipped",
            item: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              reason:
                "Can't reopen this focus timer because another focus timer is already active.",
            },
          };
        }
        const virtualBefore: Record<string, unknown> = {};
        for (const k of revertableKeys) virtualBefore[k] = effectivePatchBefore[k];
        applyVirtualPatch(virtual, row.entity_type, row.entity_id, virtualBefore);
        return { kind: "revert_full" };
      }

      // Standalone `focus.updated`: keep timing fields coherent when partially reverting
      const timingFields = ["dateKey", "startedAt", "endedAt", "actualMinutes"] as const;
      if (timingFields.some((f) => conflictedKeys.has(f))) {
        for (const f of timingFields) {
          if (revertableKeys.delete(f)) conflictedKeys.add(f);
        }
      }
      if (conflictedKeys.has("itemId") && revertableKeys.delete("spaceId")) {
        conflictedKeys.add("spaceId");
      }
    }

    // Preserve Space <-> Status/Cycle/Label/List/Fields/Parent/Type, Status <-> completedAt,
    // scheduledFor <-> waitingOn="date", and Intake invariants on items via a fixed-point loop.
    if (row.entity_type === "item") {
      const blockItemField = (field: string): boolean => {
        if (!revertableKeys.delete(field)) return false;
        conflictedKeys.add(field);
        return true;
      };
      const runItemCouplingFixedPoint = () => {
        let changed = true;
        while (changed) {
          changed = false;
          if (conflictedKeys.has("statusId") && blockItemField("spaceId")) changed = true;
          if (
            (conflictedKeys.has("listId") || conflictedKeys.has("projectId")) &&
            blockItemField("spaceId")
          ) {
            changed = true;
          }
          if (
            conflictedKeys.has("parentId") &&
            current.parentId !== null &&
            blockItemField("spaceId")
          ) {
            changed = true;
          }
          if (conflictedKeys.has("statusId") && blockItemField("completedAt")) changed = true;
          if (conflictedKeys.has("completedAt") && blockItemField("statusId")) changed = true;
          if (conflictedKeys.has("spaceId")) {
            for (const coupled of [
              "statusId",
              "listId",
              "projectId",
              "cycleId",
              "labelIds",
              "fields",
              "parentId",
              "type",
            ] as const) {
              if (blockItemField(coupled)) changed = true;
            }
          }
          // Preserve scheduledFor <-> waitingOn="date" mutual exclusion during partial batch undo
          const nextScheduledFor = revertableKeys.has("scheduledFor")
            ? (effectivePatchBefore.scheduledFor ?? null)
            : (current.scheduledFor ?? null);
          const nextWaitingOn = revertableKeys.has("waitingOn")
            ? (effectivePatchBefore.waitingOn ?? null)
            : (current.waitingOn ?? null);
          if (nextScheduledFor !== null && nextWaitingOn === "date") {
            if (conflictedKeys.has("scheduledFor") && blockItemField("waitingOn")) {
              changed = true;
            } else if (conflictedKeys.has("waitingOn") && blockItemField("scheduledFor")) {
              changed = true;
            } else if (blockItemField("waitingOn") || blockItemField("scheduledFor")) {
              changed = true;
            }
          }
          // Preserve Intake invariant: never revert `type` back to "intake" if decided or decision fields conflicted
          if (revertableKeys.has("type") && effectivePatchBefore.type === "intake") {
            const nextSpaceId = revertableKeys.has("spaceId")
              ? (effectivePatchBefore.spaceId ?? null)
              : (current.spaceId ?? null);
            const nextIsDecided =
              nextSpaceId !== null || nextScheduledFor !== null || nextWaitingOn === "date";
            if (
              nextIsDecided ||
              conflictedKeys.has("spaceId") ||
              conflictedKeys.has("scheduledFor") ||
              conflictedKeys.has("waitingOn")
            ) {
              if (blockItemField("type")) changed = true;
            }
          }
        }
      };

      runItemCouplingFixedPoint();

      // Mirror active `cycleId` validation from applyItemPatchReverse so previewUndoBatch matches undoBatch
      const willBeDeleted =
        revertableKeys.has("deletedAt") &&
        typeof effectivePatchBefore.deletedAt === "string" &&
        effectivePatchBefore.deletedAt.length > 0;
      if (!willBeDeleted && !isRestoringDeleted) {
        const nextSpaceId: string | null = revertableKeys.has("spaceId")
          ? ((effectivePatchBefore.spaceId as string | null) ?? null)
          : ((current.spaceId as string | null) ?? null);
        const validateCycleForPlan = (cycleId: string, spaceId: string | null): string | null => {
          if (spaceId === null || !ctx.isModuleEnabled("cycles", spaceId)) {
            return "Can't undo this: Cycles is turned off for this Space. Turn it back on first.";
          }
          const cycleState = getEntityStateForPlan(ctx, "cycle", cycleId, virtual);
          if (!cycleState) {
            return "Can't undo this: the cycle it was in no longer exists.";
          }
          if (cycleState.deletedAt !== null) {
            return "Can't undo this: that cycle is in the Trash. Restore the cycle first.";
          }
          if (cycleState.spaceId !== spaceId) {
            return "Can't undo this: that cycle belongs to another Space.";
          }
          return null;
        };

        if (
          revertableKeys.has("cycleId") &&
          typeof effectivePatchBefore.cycleId === "string" &&
          effectivePatchBefore.cycleId
        ) {
          const cycleReason = validateCycleForPlan(effectivePatchBefore.cycleId, nextSpaceId);
          if (cycleReason) {
            blockItemField("cycleId");
            specialConflictReason = cycleReason;
          }
        } else if (
          !revertableKeys.has("cycleId") &&
          revertableKeys.has("spaceId") &&
          nextSpaceId !== current.spaceId &&
          typeof current.cycleId === "string" &&
          current.cycleId
        ) {
          const cycleReason = validateCycleForPlan(current.cycleId, nextSpaceId);
          if (cycleReason) {
            blockItemField("spaceId");
            specialConflictReason = cycleReason;
            runItemCouplingFixedPoint();
          }
        }
      }

      if (
        (conflictedKeys.has("spaceId") || conflictedKeys.has("statusId")) &&
        revertableKeys.delete("position")
      ) {
        alreadyRevertedKeys.add("position");
      }
    }

    // Preserve startDate <= endDate and status <-> finishedSummary invariants on cycles
    if (row.entity_type === "cycle") {
      if (conflictedKeys.has("status") && revertableKeys.delete("finishedSummary")) {
        conflictedKeys.add("finishedSummary");
      }
      if (conflictedKeys.has("finishedSummary") && revertableKeys.delete("status")) {
        conflictedKeys.add("status");
      }
      const nextStatus = revertableKeys.has("status")
        ? effectivePatchBefore.status
        : current.status;
      const nextFinishedSummary = revertableKeys.has("finishedSummary")
        ? (effectivePatchBefore.finishedSummary ?? null)
        : (current.finishedSummary ?? null);
      if (nextStatus !== "completed" && nextFinishedSummary !== null) {
        if (revertableKeys.delete("status")) conflictedKeys.add("status");
        if (revertableKeys.delete("finishedSummary")) conflictedKeys.add("finishedSummary");
      }

      const nextStartDate =
        revertableKeys.has("startDate") && typeof effectivePatchBefore.startDate === "string"
          ? effectivePatchBefore.startDate
          : typeof current.startDate === "string"
            ? current.startDate
            : "";
      const nextEndDate =
        revertableKeys.has("endDate") && typeof effectivePatchBefore.endDate === "string"
          ? effectivePatchBefore.endDate
          : typeof current.endDate === "string"
            ? current.endDate
            : "";
      if (nextStartDate && nextEndDate && nextEndDate < nextStartDate) {
        if (conflictedKeys.has("startDate") && revertableKeys.delete("endDate")) {
          conflictedKeys.add("endDate");
        } else if (conflictedKeys.has("endDate") && revertableKeys.delete("startDate")) {
          conflictedKeys.add("startDate");
        } else {
          if (revertableKeys.delete("startDate")) conflictedKeys.add("startDate");
          if (revertableKeys.delete("endDate")) conflictedKeys.add("endDate");
        }
      }
    }

    // Preserve targetPerWeek <-> targetHistory and dailyTarget <-> unit invariants on habits
    if (row.entity_type === "habit") {
      if (conflictedKeys.has("targetPerWeek") && revertableKeys.delete("targetHistory")) {
        conflictedKeys.add("targetHistory");
      }
      if (conflictedKeys.has("targetHistory") && revertableKeys.delete("targetPerWeek")) {
        conflictedKeys.add("targetPerWeek");
      }
      if (conflictedKeys.has("dailyTarget") && revertableKeys.delete("unit")) {
        conflictedKeys.add("unit");
      }
      if (conflictedKeys.has("unit") && revertableKeys.delete("dailyTarget")) {
        conflictedKeys.add("dailyTarget");
      }
      const nextDailyTarget = revertableKeys.has("dailyTarget")
        ? (effectivePatchBefore.dailyTarget ?? null)
        : (current.dailyTarget ?? null);
      const nextUnit = revertableKeys.has("unit")
        ? String(effectivePatchBefore.unit ?? "")
        : String(current.unit ?? "");
      if (nextDailyTarget === null && nextUnit.trim() !== "") {
        if (revertableKeys.delete("dailyTarget")) conflictedKeys.add("dailyTarget");
        if (revertableKeys.delete("unit")) conflictedKeys.add("unit");
      }
    }

    if (itemPositionTolerated) {
      const hasNonPositionAfterFields = Object.keys(patchAfter).some((k) => k !== "position");
      if (!hasNonPositionAfterFields || revertableKeys.size > 0) {
        revertableKeys.add("position");
      } else {
        alreadyRevertedKeys.add("position");
      }
    }

    if (revertableKeys.size === 0 && conflictedKeys.size === 0) {
      return { kind: "already_reverted" };
    }

    const conflictedList = Array.from(conflictedKeys);
    if (revertableKeys.size === 0) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: row.entity_type,
          title: meta.title,
          spaceId: meta.spaceId,
          fields: conflictedList,
          partiallyReverted: false,
          reason:
            specialConflictReason ?? formatChangedSinceReason(meta.title, conflictedList, false),
        },
      };
    }

    const buildVirtualAfterRevert = (keys: Iterable<string>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        const beforeVal = effectivePatchBefore[k];
        if (
          row.entity_type === "page" &&
          k === "contentMd" &&
          isTextEdit(beforeVal) &&
          isTextEdit(effectivePatchAfter.contentMd) &&
          typeof current.contentMd === "string"
        ) {
          out[k] = revertText(current.contentMd, beforeVal, effectivePatchAfter.contentMd);
        } else {
          out[k] = beforeVal;
        }
      }
      return out;
    };

    if (
      conflictedKeys.size === 0 &&
      alreadyRevertedKeys.size === 0 &&
      row.entity_type !== "smart_view" &&
      row.entity_type !== "page_template"
    ) {
      applyVirtualPatch(
        virtual,
        row.entity_type,
        row.entity_id,
        buildVirtualAfterRevert(revertableKeys),
      );
      return { kind: "revert_full" };
    }

    const filteredBefore: Record<string, unknown> = {};
    const filteredAfter: Record<string, unknown> = {};
    for (const k of revertableKeys) {
      filteredBefore[k] =
        row.entity_type === "smart_view"
          ? (effectivePatchBefore[k] ?? null)
          : effectivePatchBefore[k];
      filteredAfter[k] =
        row.entity_type === "smart_view"
          ? (effectivePatchAfter[k] ?? null)
          : effectivePatchAfter[k];
    }
    if (
      row.entity_type === "status" &&
      revertableKeys.has("group") &&
      "trashedItems" in effectivePatchBefore
    ) {
      filteredBefore.trashedItems = effectivePatchBefore.trashedItems;
      if ("trashedItems" in effectivePatchAfter) {
        filteredAfter.trashedItems = effectivePatchAfter.trashedItems;
      }
    }
    applyVirtualPatch(
      virtual,
      row.entity_type,
      row.entity_id,
      buildVirtualAfterRevert(revertableKeys),
    );
    return {
      kind: "revert_partial",
      patchBefore: filteredBefore,
      patchAfter: filteredAfter,
      ...(conflictedList.length > 0
        ? {
            skippedItem: {
              id: row.entity_id,
              entityType: row.entity_type,
              title: meta.title,
              spaceId: meta.spaceId,
              fields: conflictedList,
              partiallyReverted: true,
              reason:
                specialConflictReason && conflictedList.length === 1
                  ? specialConflictReason
                  : formatChangedSinceReason(meta.title, conflictedList, true),
            },
          }
        : {}),
    };
  }

  // 8. Habit log entry
  if (row.action === "habit.logged" && patchBefore && patchAfter) {
    const currentHabit = getHabitRaw(ctx, row.entity_id);
    const meta = resolveEventEntityMeta(
      ctx,
      row,
      currentHabit as unknown as Record<string, unknown> | null,
    );
    const dateKey = String(patchBefore.dateKey ?? patchAfter.dateKey ?? "");
    if (!currentHabit || currentHabit.deletedAt !== null || currentHabit.archivedAt !== null) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: "habit",
          title: meta.title,
          spaceId: meta.spaceId,
          reason: `Habit “${meta.title}” is archived or deleted, so it stays as it is`,
        },
      };
    }
    if (dateKey) {
      const entryRow = ctx.conn.db
        .prepare(
          "SELECT completed, value, note FROM habit_entries WHERE habit_id = ? AND date_key = ?",
        )
        .get(row.entity_id, dateKey) as
        | { completed: number; value: number | null; note: string }
        | undefined;
      const curState: Record<string, unknown> = {
        dateKey,
        existed: Boolean(entryRow),
        completed: entryRow ? Boolean(entryRow.completed) : false,
        value: entryRow?.value ?? null,
        note: entryRow?.note ?? "",
      };
      const effectiveAfter = "value" in patchAfter ? patchAfter : { ...patchAfter, value: null };
      const effectiveBefore =
        "value" in patchBefore ? patchBefore : { ...patchBefore, value: null };
      const matchesAfter = Object.entries(effectiveAfter).every(([k, v]) =>
        deepEqual(curState[k], v),
      );
      if (matchesAfter) return { kind: "revert_full" };
      const matchesBefore = Object.entries(effectiveBefore).every(([k, v]) =>
        deepEqual(curState[k], v),
      );
      if (matchesBefore) return { kind: "already_reverted" };
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: "habit",
          title: meta.title,
          spaceId: meta.spaceId,
          reason: `You have changed “${meta.title}” since, so it stays as it is`,
        },
      };
    }
  }

  // 8b. Habit reorder
  if (row.action === "habit.reordered" && patchBefore && patchAfter) {
    const beforePos =
      patchBefore.positions && typeof patchBefore.positions === "object"
        ? (patchBefore.positions as Record<string, unknown>)
        : null;
    const afterPos =
      patchAfter.positions && typeof patchAfter.positions === "object"
        ? (patchAfter.positions as Record<string, unknown>)
        : null;
    if (beforePos && afterPos) {
      let anyRevert = false;
      let anyConflict = false;
      for (const [habitId, expectedAfter] of Object.entries(afterPos)) {
        const habit = getHabitRaw(ctx, habitId);
        if (!habit || habit.deletedAt !== null) {
          anyConflict = true;
          continue;
        }
        const expectedBefore = beforePos[habitId];
        if (habit.position === expectedAfter) {
          if (habit.position !== expectedBefore) anyRevert = true;
        } else if (habit.position !== expectedBefore) {
          anyConflict = true;
        }
      }
      if (anyConflict) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "habits",
            title: "Habit order",
            spaceId: row.entity_id === "all" ? null : row.entity_id,
            reason: "Habit order changed again later, so it stays as it is",
          },
        };
      }
      return anyRevert ? { kind: "revert_full" } : { kind: "already_reverted" };
    }
  }

  // 8c. List reorder
  if (
    (row.action === "lists.reordered" || row.action === "projects.reordered") &&
    patchBefore &&
    patchAfter
  ) {
    const beforePos =
      patchBefore.positions && typeof patchBefore.positions === "object"
        ? (patchBefore.positions as Record<string, unknown>)
        : null;
    const afterPos =
      patchAfter.positions && typeof patchAfter.positions === "object"
        ? (patchAfter.positions as Record<string, unknown>)
        : null;
    if (beforePos && afterPos) {
      let anyRevert = false;
      let anyConflict = false;
      for (const [listId, expectedAfter] of Object.entries(afterPos)) {
        const list = getListRaw(ctx, listId);
        if (!list || list.deletedAt !== null) {
          anyConflict = true;
          continue;
        }
        const expectedBefore = beforePos[listId];
        if (list.position === expectedAfter) {
          if (list.position !== expectedBefore) anyRevert = true;
        } else if (list.position !== expectedBefore) {
          anyConflict = true;
        }
      }
      if (anyConflict) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "lists",
            title: "List order",
            spaceId: row.entity_id,
            reason: "List order changed again later, so it stays as it is",
          },
        };
      }
      return anyRevert ? { kind: "revert_full" } : { kind: "already_reverted" };
    }
  }

  // 8d. Module config updates
  if (row.action === "module.updated" && patchBefore && patchAfter) {
    const moduleId = row.entity_id as ModuleId;
    const spaceId = (patchBefore.spaceId as string | null | undefined) ?? null;
    const curState = getModuleConfigStateForPlan(ctx, moduleId, spaceId, virtual);
    const matchesAfter = Object.entries(patchAfter).every(([k, v]) => deepEqual(curState[k], v));
    if (matchesAfter) {
      if (virtual) {
        virtual.states.set(`module:${moduleId}:${spaceId ?? ""}`, {
          existed: Boolean(patchBefore.existed),
          spaceId,
          globalMode: (patchBefore.globalMode as GlobalModuleMode | null | undefined) ?? null,
          spaceEnabled: (patchBefore.spaceEnabled as boolean | null | undefined) ?? null,
          settings: (patchBefore.settings as Record<string, unknown> | undefined) ?? {},
        });
      }
      return { kind: "revert_full" };
    }
    const matchesBefore = Object.entries(patchBefore).every(([k, v]) => deepEqual(curState[k], v));
    if (matchesBefore) return { kind: "already_reverted" };
    const modName = MODULE_MAP.get(moduleId)?.name ?? moduleId;
    return {
      kind: "skipped",
      item: {
        id: row.entity_id,
        entityType: "module",
        title: modName,
        spaceId,
        reason: `Can't undo this: ${modName} was changed again later. Undo that first.`,
      },
    };
  }

  // 8e. Onboarding preset application
  if (row.action === "preset.applied" && patchBefore && patchAfter) {
    const beforeModes = patchBefore.globalModes as
      | Record<string, GlobalModuleMode | null>
      | undefined;
    const afterModes = patchAfter.globalModes as
      | Record<string, GlobalModuleMode | null>
      | undefined;
    if (beforeModes && afterModes) {
      let allMatchAfter = true;
      let allMatchBefore = true;
      let firstConflictModId: string | null = null;
      for (const [modId, expectedAfterMode] of Object.entries(afterModes)) {
        const curState = getModuleConfigStateForPlan(ctx, modId as ModuleId, null, virtual);
        const actualMode = (curState.globalMode as GlobalModuleMode | null) ?? null;
        if (actualMode !== expectedAfterMode) {
          allMatchAfter = false;
          if (!firstConflictModId) firstConflictModId = modId;
        }
        const expectedBeforeMode = beforeModes[modId] ?? null;
        if (actualMode !== expectedBeforeMode) {
          allMatchBefore = false;
        }
      }
      if (allMatchAfter) {
        if (virtual) {
          for (const [modId, prevMode] of Object.entries(beforeModes)) {
            const curState = getModuleConfigStateForPlan(ctx, modId as ModuleId, null, virtual);
            virtual.states.set(`module:${modId}:`, {
              ...curState,
              existed: prevMode !== null ? true : Boolean(curState.existed),
              globalMode: prevMode,
            });
          }
        }
        return { kind: "revert_full" };
      }
      if (allMatchBefore) return { kind: "already_reverted" };
      const modName =
        (firstConflictModId ? MODULE_MAP.get(firstConflictModId as ModuleId)?.name : undefined) ??
        firstConflictModId ??
        "Modules";
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: "preset",
          title: resolveEventEntityMeta(ctx, row, null).title,
          reason: `Can't undo this: ${modName} was changed again later. Undo that first.`,
        },
      };
    }
  }

  // 8f. Bulk imported habit check-ins
  if (row.action === "habit_entries.imported" && patchBefore && patchAfter) {
    const currentHabit = getEntityStateForPlan(ctx, "habit", row.entity_id, virtual);
    const meta = resolveEventEntityMeta(ctx, row, currentHabit);
    if (!currentHabit) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: "habit_entries",
          title: meta.title,
          reason: "That habit no longer exists.",
        },
      };
    }
    const habitSpaceId = typeof currentHabit.spaceId === "string" ? currentHabit.spaceId : null;
    if (
      currentHabit.deletedAt !== null ||
      (habitSpaceId !== null && !isSpaceActiveForPlan(habitSpaceId))
    ) {
      return {
        kind: "skipped",
        item: {
          id: row.entity_id,
          entityType: "habit_entries",
          title: meta.title,
          spaceId: habitSpaceId,
          reason:
            "Can't undo these habit check-ins because the habit or its Space is in the Trash. Restore it first.",
        },
      };
    }
    const rawEntries = (patchBefore.entries ?? patchAfter.entries) as Array<{
      id: string;
      dateKey: string;
      completed: boolean;
      value?: number | null;
      note: string;
    }>;
    if (Array.isArray(rawEntries)) {
      if (rawEntries.length === 0) return { kind: "already_reverted" };
      const existingRows = ctx.conn.db
        .prepare(
          "SELECT id, completed, value, note FROM habit_entries WHERE id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(rawEntries.map((e) => e.id))) as Array<{
        id: string;
        completed: number;
        value: number | null;
        note: string;
      }>;
      const byId = new Map(existingRows.map((r) => [r.id, r]));
      let allGone = true;
      let firstConflictDateKey: string | null = null;
      for (const entry of rawEntries) {
        const live = byId.get(entry.id);
        if (live) allGone = false;
        if (
          !live ||
          Boolean(live.completed) !== entry.completed ||
          (live.value ?? null) !== (entry.value ?? null) ||
          live.note !== entry.note
        ) {
          if (!firstConflictDateKey) firstConflictDateKey = entry.dateKey;
        }
      }
      if (allGone) return { kind: "already_reverted" };
      if (firstConflictDateKey) {
        return {
          kind: "skipped",
          item: {
            id: row.entity_id,
            entityType: "habit_entries",
            title: meta.title,
            spaceId: habitSpaceId,
            reason: `Can't undo this: the habit check-in on ${formatHumanDateKey(firstConflictDateKey)} was changed later. Undo that first.`,
          },
        };
      }
      return { kind: "revert_full" };
    }
  }

  return { kind: "revert_full" };
}

function addDedupedSkippedItem(list: BatchUndoSkippedItem[], next: BatchUndoSkippedItem): void {
  const existing = list.find((s) => s.entityType === next.entityType && s.id === next.id);
  if (!existing) {
    list.push(next);
    return;
  }
  if (next.fields && next.fields.length > 0) {
    const merged = Array.from(new Set([...(existing.fields ?? []), ...next.fields]));
    existing.fields = merged;
  }
  if (existing.partiallyReverted && !next.partiallyReverted) {
    existing.partiallyReverted = false;
    existing.reason = next.reason;
  }
}

function buildBatchRefusalMessage(skipped: readonly BatchUndoSkippedItem[]): string {
  const [first] = skipped;
  if (!first) return "Can't undo this batch because nothing in it can be reverted.";
  const allSameReason = skipped.every((s) => s.reason === first.reason);
  if (skipped.length === 1 || allSameReason) {
    if (
      first.reason.startsWith("Can't ") ||
      first.reason.startsWith("Cannot ") ||
      first.reason.startsWith("The agent ") ||
      first.reason.startsWith("An agent ")
    ) {
      return first.reason;
    }
    if (first.fields && first.fields.length === 1) {
      const fieldKey = first.fields[0] as string;
      const fieldName = FIELD_LABELS[fieldKey] ?? fieldKey;
      return `Can't undo this: "${fieldName}" on "${first.title}" was changed again later. Undo that first.`;
    }
    return `Can't undo this: "${first.title}" was changed again later. Undo that first.`;
  }
  const rest = skipped.length - 1;
  return `Can't undo this batch: "${first.title}" and ${rest} ${rest === 1 ? "other" : "others"} were changed again later.`;
}

const FORBIDDEN_AGENT_UNDO_ENTITY_TYPES = new Set([
  "module",
  "preset",
  "page_template",
  "status",
  "label",
  "cycle",
  "field_def",
  "smart_view",
  "focus_session",
  "habit_entries",
  "habits",
  "spaces",
  "lists",
  "projects",
  "pin",
  "standing_order",
  "routine",
  "backup",
]);

const ASK_FREE_HANDOFF_ITEM_KEYS = new Set([
  "waitingOn",
  "waitingNote",
  "agentRef",
  "meta",
  "statusId",
]);

const ASK_FREE_QUESTION_ITEM_KEYS = new Set([
  "priority",
  "waitingOn",
  "waitingNote",
  "agentRef",
  "meta",
]);

function isStandingOrderExecutedRow(row: EventRow): boolean {
  return (
    row.action === "proposal.executed" &&
    row.actor_type === "system" &&
    row.actor_id.startsWith("standing_order:")
  );
}

function isAllowedAgentSpaceWikiLinkRefactor(
  row: EventRow,
  allBatchRows: readonly EventRow[],
): boolean {
  if (row.entity_type !== "space" || row.action !== "space.updated") return false;
  if (!row.summary.startsWith("Updated wiki-link in Space ")) return false;
  if (
    !allBatchRows.some((other) => other.entity_type === "page" && other.action === "page.updated")
  ) {
    return false;
  }
  const before = row.patch_before_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
    : null;
  const after = row.patch_after_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
    : null;
  if (!before || !after) return false;
  const beforeKeys = Object.keys(before);
  const afterKeys = Object.keys(after);
  return (
    beforeKeys.length === 1 &&
    beforeKeys[0] === "settings" &&
    afterKeys.length === 1 &&
    afterKeys[0] === "settings"
  );
}

function hasActiveStandingOrderApproval(
  ctx: CoreContext,
  allBatchRows: readonly EventRow[],
): boolean {
  const execRow = allBatchRows.find(isStandingOrderExecutedRow);
  if (!execRow) return false;
  const orderId = execRow.actor_id.slice("standing_order:".length);
  if (!orderId) return false;
  const active = ctx.conn.db
    .prepare("SELECT 1 FROM standing_orders WHERE id = ? AND enabled = 1 LIMIT 1")
    .get(orderId);
  return Boolean(active);
}

function isAskFreeAgentEvent(row: EventRow, allBatchRows: readonly EventRow[]): boolean {
  if (row.entity_type === "comment" && row.action === "comment.created") {
    return true;
  }
  if (row.entity_type !== "item") return false;

  const patchBefore = row.patch_before_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
    : null;
  const patchAfter = row.patch_after_json
    ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
    : null;

  let hasQuestionCompanion = false;
  let hasHandoffCompanion = false;
  for (const other of allBatchRows) {
    if (other.entity_type !== "comment" || other.action !== "comment.created") continue;
    const otherAfter = other.patch_after_json
      ? safeJsonParse<Record<string, unknown> | null>(other.patch_after_json, null)
      : null;
    if (otherAfter?.itemId !== row.entity_id) continue;
    if (otherAfter.kind === "question") hasQuestionCompanion = true;
    if (otherAfter.kind === "handoff") hasHandoffCompanion = true;
  }

  if (row.action === "item.created") {
    return hasQuestionCompanion && patchAfter?.waitingOn === "me";
  }

  if (row.action === "item.updated" && patchAfter) {
    const allKeys = new Set([...Object.keys(patchBefore ?? {}), ...Object.keys(patchAfter)]);
    if (allKeys.size === 0) return false;
    if (allKeys.has("completedAt") || allKeys.has("archivedAt") || allKeys.has("deletedAt")) {
      return false;
    }
    if (
      hasQuestionCompanion &&
      patchAfter.waitingOn === "me" &&
      [...allKeys].every((k) => ASK_FREE_QUESTION_ITEM_KEYS.has(k))
    ) {
      return true;
    }
    const isHandoffFieldSet = [...allKeys].every((k) => ASK_FREE_HANDOFF_ITEM_KEYS.has(k));
    if (!isHandoffFieldSet) return false;
    if (hasHandoffCompanion) {
      return (
        patchAfter.waitingOn === "agent" ||
        patchAfter.waitingOn === "me" ||
        (isPlainRecord(patchAfter.meta) && typeof patchAfter.meta.agentLastSignAt === "string")
      );
    }
    // Same-session start_work refreshes waitingOn/agentLastSignAt without duplicating the handoff comment
    return (
      patchAfter.waitingOn === "agent" ||
      (isPlainRecord(patchAfter.meta) && typeof patchAfter.meta.agentLastSignAt === "string")
    );
  }

  return false;
}

function assertAgentCanUndoBatchTargets(
  ctx: CoreContext,
  allRows: readonly EventRow[],
  targets: readonly EventRow[],
  options: UndoBatchOptions,
): void {
  if (
    options.actor?.type === "agent" &&
    options.forceDeleteIds &&
    options.forceDeleteIds.length > 0
  ) {
    throw new B4WorkError("FORBIDDEN", "Agents may not force-delete user-edited items");
  }
  if (options.actor?.type === "agent" && !options.humanApproved) {
    // 1. Inspect the FULL batch BEFORE `isReversibleEvent` filtering so human-approved
    //    `proposal.executed` rows and non-agent actors can never be bypassed.
    for (const r of allRows) {
      const standingOrderExec = isStandingOrderExecutedRow(r);
      if (r.action === "proposal.executed" && !standingOrderExec) {
        throw new B4WorkError("FORBIDDEN", "Agents cannot undo a change that a human approved.");
      }
      if (!standingOrderExec && r.actor_type !== "agent") {
        throw new B4WorkError(
          "FORBIDDEN",
          "Agents may only undo agent-authored non-administrative batches",
        );
      }
    }

    const rowsToInspect =
      targets.length > 0 ? targets : allRows.filter((r) => !isStandingOrderExecutedRow(r));

    // 2. Block human-only entity types and Trash restores (`*.deleted` / `*.restored`).
    for (const r of rowsToInspect) {
      if (r.action.endsWith(".deleted") || r.action.endsWith(".restored")) {
        throw new B4WorkError(
          "FORBIDDEN",
          "Agents cannot undo deletions or restore records from Trash.",
        );
      }
      if (FORBIDDEN_AGENT_UNDO_ENTITY_TYPES.has(r.entity_type)) {
        throw new B4WorkError(
          "FORBIDDEN",
          "Agents may only undo agent-authored non-administrative batches",
        );
      }
      if (r.entity_type === "habit" && r.action !== "habit.logged") {
        throw new B4WorkError(
          "FORBIDDEN",
          "Agents may only undo agent-authored non-administrative batches",
        );
      }
      if (r.entity_type === "space" && !isAllowedAgentSpaceWikiLinkRefactor(r, allRows)) {
        throw new B4WorkError(
          "FORBIDDEN",
          "Agents may only undo agent-authored non-administrative batches",
        );
      }
      if (
        (r.entity_type === "list" && r.action === "list.updated") ||
        (r.entity_type === "project" && r.action === "project.updated")
      ) {
        const before = r.patch_before_json
          ? safeJsonParse<Record<string, unknown> | null>(r.patch_before_json, null)
          : null;
        const after = r.patch_after_json
          ? safeJsonParse<Record<string, unknown> | null>(r.patch_after_json, null)
          : null;
        if ((before && "archivedAt" in before) || (after && "archivedAt" in after)) {
          throw new B4WorkError(
            "FORBIDDEN",
            "Agents cannot undo list archive changes without approval.",
          );
        }
      }
    }

    // 3. Enforce agents module gating, archived-Space protection, and "ask" Space limits
    //    for every target in the batch (including Spaces switched off, archived, or downgraded later).
    const access = getAgentAccess(ctx);
    const standingOrderStillActive = hasActiveStandingOrderApproval(ctx, allRows);
    for (const t of rowsToInspect) {
      const spaceIds = resolveEventRowSpaceIds(ctx, t);
      if (spaceIds.length === 0) {
        throw new B4WorkError(
          "MODULE_DISABLED",
          "Agents cannot undo a batch whose target Space can no longer be verified.",
          { moduleId: "agents", spaceId: null },
        );
      }
      for (const spaceId of spaceIds) {
        ctx.assertAgentsAllowedForAgent(spaceId);
        assertSpaceNotArchivedForAgent(ctx, spaceId, options);
        if (
          access.requiresApprovalFor(spaceId) &&
          !isAskFreeAgentEvent(t, allRows) &&
          !standingOrderStillActive
        ) {
          throw new B4WorkError(
            "FORBIDDEN",
            "Agents cannot undo this change directly while this Space is set to ask before changing.",
          );
        }
      }
    }

    // 4. Protect answered/approved threads: once a human has posted an `answer` or `approved` AFTER
    //    an agent's question/handoff, an agent cannot erase that question/handoff via undo_batch!
    for (const t of targets) {
      if (t.entity_type === "comment" && t.action === "comment.created") {
        const comment = getItemCommentRaw(ctx, t.entity_id);
        if (comment && (comment.kind === "question" || comment.kind === "handoff")) {
          const laterHumanAnswer = ctx.conn.db
            .prepare(
              `SELECT 1 FROM item_comments
               WHERE item_id = ? AND deleted_at IS NULL AND actor_type = 'user' AND kind IN ('answer', 'approved')
                 AND rowid > (SELECT rowid FROM item_comments WHERE id = ?)
               LIMIT 1`,
            )
            .get(comment.itemId, comment.id);
          if (laterHumanAnswer) {
            throw new B4WorkError(
              "FORBIDDEN",
              "Agents cannot undo a thread question or handoff after a human has already replied to it",
            );
          }
        }
      }
    }
  }
}

function previewUndoBatchFromRows(
  ctx: CoreContext,
  batchId: string,
  rowsDesc: readonly EventRow[],
  undoneSeqs: ReadonlySet<number>,
  forceDeleteSet: ReadonlySet<string>,
): UndoBatchPreview {
  const targets = rowsDesc.filter(
    (r) =>
      isReversibleEvent(r.action, r.patch_before_json, r.redacted_at) && !undoneSeqs.has(r.seq),
  );
  const virtual: VirtualUndoState = { states: new Map(), deletedIds: new Set() };
  const batchCtx: BatchPlanContext = { targets, skippedKeys: new Set() };
  let undoableCount = 0;
  let alreadyRevertedCount = 0;
  const skipped: BatchUndoSkippedItem[] = [];
  const keptCreated: BatchUndoSkippedItem[] = [];

  for (const target of targets) {
    const plan = planBatchEvent(
      ctx,
      target,
      batchId,
      undoneSeqs,
      forceDeleteSet,
      virtual,
      batchCtx,
    );
    switch (plan.kind) {
      case "already_reverted":
        alreadyRevertedCount += 1;
        break;
      case "kept_created":
        batchCtx.skippedKeys.add(stateKey(target.entity_type, target.entity_id));
        addDedupedSkippedItem(keptCreated, plan.item);
        break;
      case "skipped":
        batchCtx.skippedKeys.add(stateKey(target.entity_type, target.entity_id));
        addDedupedSkippedItem(skipped, plan.item);
        break;
      case "revert_full":
        undoableCount += 1;
        break;
      case "revert_partial":
        undoableCount += 1;
        if (plan.skippedItem) addDedupedSkippedItem(skipped, plan.skippedItem);
        break;
    }
  }

  return {
    batchId,
    totalCount: targets.length,
    undoableCount,
    alreadyRevertedCount,
    skipped,
    keptCreated,
  };
}

export function previewUndoBatch(
  ctx: CoreContext,
  batchId: string,
  options: UndoBatchOptions = {},
): UndoBatchPreview {
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM event_log
       WHERE batch_id = ? AND action != 'event.undone'
       ORDER BY seq DESC`,
    )
    .all(batchId) as unknown as EventRow[];

  if (rows.length === 0) {
    throw new B4WorkError("NOT_FOUND", "That group of changes wasn't found.");
  }

  const undoneSeqs = getActiveUndoneSeqs(ctx);
  const targets = rows.filter(
    (r) =>
      isReversibleEvent(r.action, r.patch_before_json, r.redacted_at) && !undoneSeqs.has(r.seq),
  );
  assertAgentCanUndoBatchTargets(ctx, rows, targets, options);
  const forceDeleteSet = new Set(options.forceDeleteIds ?? []);
  return previewUndoBatchFromRows(ctx, batchId, rows, undoneSeqs, forceDeleteSet);
}

export function undoBatch(
  ctx: CoreContext,
  batchId: string,
  options: UndoBatchOptions = {},
): UndoBatchResult {
  return ctx.conn.transaction(() => {
    const rows = ctx.conn.db
      .prepare(
        `SELECT * FROM event_log
         WHERE batch_id = ? AND action != 'event.undone'
         ORDER BY seq DESC`,
      )
      .all(batchId) as unknown as EventRow[];

    if (rows.length === 0) {
      throw new B4WorkError("NOT_FOUND", "That group of changes wasn't found.");
    }

    const undoneSeqs = getActiveUndoneSeqs(ctx);
    const targets = rows.filter(
      (r) =>
        isReversibleEvent(r.action, r.patch_before_json, r.redacted_at) && !undoneSeqs.has(r.seq),
    );
    assertAgentCanUndoBatchTargets(ctx, rows, targets, options);
    if (targets.length === 0) {
      throw new B4WorkError("CONFLICT", "Everything in this group was already undone.");
    }

    const forceDeleteSet = new Set(options.forceDeleteIds ?? []);
    const undoBatchId =
      options.batchId && options.batchId !== batchId ? options.batchId : randomUUID();
    const { forceDeleteIds: _ignored, ...mutationOptions } = options;
    const undoOpts: MutationOptions = { ...mutationOptions, batchId: undoBatchId };

    // Pre-plan space reverts as an ordered queue per item so multi-hop parent+subtask Space moves
    // within one batch never overwrite intermediate Spaces (and refuse to strand a subtask if its
    // parent is skipped due to a conflict!).
    const pendingSpaceByItemId: PendingItemSpaceQueue = new Map();
    const pendingDeletedSpaceIds = new Set<string>();
    const virtualForSpaces: VirtualUndoState = { states: new Map(), deletedIds: new Set() };
    const preBatchCtx: BatchPlanContext = { targets, skippedKeys: new Set() };
    for (const target of targets) {
      const prePlan = planBatchEvent(
        ctx,
        target,
        batchId,
        undoneSeqs,
        forceDeleteSet,
        virtualForSpaces,
        preBatchCtx,
      );
      if (prePlan.kind === "skipped" || prePlan.kind === "kept_created") {
        preBatchCtx.skippedKeys.add(stateKey(target.entity_type, target.entity_id));
      }
      if (
        target.entity_type === "space" &&
        prePlan.kind === "revert_full" &&
        (target.action === "space.created" ||
          (target.patch_before_json &&
            typeof safeJsonParse<Record<string, unknown> | null>(target.patch_before_json, null)
              ?.deletedAt === "string"))
      ) {
        pendingDeletedSpaceIds.add(target.entity_id);
      }
      if (target.entity_type !== "item") continue;
      if (prePlan.kind === "revert_full" && target.patch_before_json) {
        const before = safeJsonParse<Record<string, unknown> | null>(
          target.patch_before_json,
          null,
        );
        if (before && "spaceId" in before) {
          pushPendingItemSpace(
            pendingSpaceByItemId,
            target.entity_id,
            target.seq,
            (before.spaceId as string | null) ?? null,
          );
        }
      } else if (prePlan.kind === "revert_partial" && "spaceId" in prePlan.patchBefore) {
        pushPendingItemSpace(
          pendingSpaceByItemId,
          target.entity_id,
          target.seq,
          (prePlan.patchBefore.spaceId as string | null) ?? null,
        );
      }
    }

    const undoneEvents: EventLogEntry[] = [];
    const skipped: BatchUndoSkippedItem[] = [];
    const keptCreated: BatchUndoSkippedItem[] = [];
    const execBatchCtx: BatchPlanContext = { targets, skippedKeys: new Set() };
    let alreadyRevertedCount = 0;

    for (const target of targets) {
      const plan = planBatchEvent(
        ctx,
        target,
        batchId,
        undoneSeqs,
        forceDeleteSet,
        undefined,
        execBatchCtx,
      );
      if (plan.kind === "already_reverted") {
        if (target.entity_type === "item") {
          consumePendingItemSpace(pendingSpaceByItemId, target.entity_id, target.seq);
        }
        alreadyRevertedCount += 1;
        continue;
      }
      if (plan.kind === "kept_created") {
        execBatchCtx.skippedKeys.add(stateKey(target.entity_type, target.entity_id));
        if (target.entity_type === "item") {
          consumePendingItemSpace(pendingSpaceByItemId, target.entity_id, target.seq);
        }
        addDedupedSkippedItem(keptCreated, plan.item);
        continue;
      }
      if (plan.kind === "skipped") {
        execBatchCtx.skippedKeys.add(stateKey(target.entity_type, target.entity_id));
        if (target.entity_type === "item") {
          consumePendingItemSpace(pendingSpaceByItemId, target.entity_id, target.seq);
        }
        addDedupedSkippedItem(skipped, plan.item);
        continue;
      }

      try {
        const undone = ctx.conn.transaction(() =>
          plan.kind === "revert_partial"
            ? undoEventRow(
                ctx,
                target,
                undoOpts,
                {
                  patchBefore: plan.patchBefore,
                  patchAfter: plan.patchAfter,
                },
                pendingSpaceByItemId,
                pendingDeletedSpaceIds,
              )
            : undoEventRow(
                ctx,
                target,
                undoOpts,
                undefined,
                pendingSpaceByItemId,
                pendingDeletedSpaceIds,
              ),
        );
        undoneEvents.push(undone);
        if (plan.kind === "revert_partial" && plan.skippedItem) {
          addDedupedSkippedItem(skipped, plan.skippedItem);
        }
      } catch (err) {
        if (err instanceof B4WorkError) {
          execBatchCtx.skippedKeys.add(stateKey(target.entity_type, target.entity_id));
          if (target.entity_type === "item") {
            consumePendingItemSpace(pendingSpaceByItemId, target.entity_id, target.seq);
          }
          const current = loadEntityRecordRaw(ctx, target.entity_type, target.entity_id);
          const meta = resolveEventEntityMeta(ctx, target, current);
          addDedupedSkippedItem(skipped, {
            id: target.entity_id,
            entityType: target.entity_type,
            title: meta.title,
            spaceId: meta.spaceId,
            reason: err.message,
          });
          continue;
        }
        // Real DB/IO errors roll back the entire outer transaction atomically!
        throw err;
      }
    }

    if (undoneEvents.length === 0 && keptCreated.length === 0 && skipped.length > 0) {
      throw new B4WorkError("CONFLICT", buildBatchRefusalMessage(skipped), {
        skipped,
        keptCreated,
        alreadyRevertedCount,
      });
    }

    return {
      batchId,
      undoBatchId: undoneEvents[0]?.batchId ?? null,
      totalCount: targets.length,
      undoableCount: undoneEvents.length,
      undoneCount: undoneEvents.length,
      alreadyRevertedCount,
      skipped,
      keptCreated,
      events: undoneEvents,
    };
  });
}

function collectRedoRowsWithSystemFollowUps(
  ctx: CoreContext,
  orderedUndoRows: readonly EventRow[],
  undoneSeqs: ReadonlySet<number>,
): EventRow[] {
  const undoBatchIds = Array.from(
    new Set(orderedUndoRows.map((r) => r.batch_id).filter((b): b is string => Boolean(b))),
  );
  if (undoBatchIds.length === 0) return [...orderedUndoRows];

  const systemCandidates = (
    ctx.conn.db
      .prepare(
        `SELECT * FROM event_log
         WHERE batch_id IN (SELECT value FROM json_each(?))
           AND actor_type = 'system'
           AND actor_id = 'undo'
         ORDER BY seq DESC`,
      )
      .all(JSON.stringify(undoBatchIds)) as unknown as EventRow[]
  ).filter(
    (r) =>
      r.redacted_at === null &&
      !undoneSeqs.has(r.seq) &&
      isReversibleEvent(r.action, r.patch_before_json, r.redacted_at),
  );

  if (systemCandidates.length === 0) {
    return [...orderedUndoRows].sort((a, b) => b.seq - a.seq);
  }

  const movedParentIds = Array.from(
    new Set(
      orderedUndoRows
        .filter(
          (u) =>
            u.entity_type === "item" &&
            (u.patch_after_json?.includes('"spaceId":') ||
              u.patch_before_json?.includes('"spaceId":')),
        )
        .map((u) => u.entity_id),
    ),
  );
  const followItemIds = new Set<string>();
  if (movedParentIds.length > 0) {
    const subtasks = ctx.conn.db
      .prepare(
        `WITH RECURSIVE below(id) AS (
           SELECT id FROM items WHERE parent_id IN (SELECT value FROM json_each(?))
           UNION SELECT i.id FROM items i JOIN below ON i.parent_id = below.id
         )
         SELECT id FROM below`,
      )
      .all(JSON.stringify(movedParentIds)) as Array<{ id: string }>;
    for (const sub of subtasks) followItemIds.add(sub.id);
  }

  const followPageIds = new Set<string>();
  const followCycleIds = new Set<string>();
  if (followItemIds.size > 0) {
    const pages = ctx.conn.db
      .prepare(
        `SELECT id FROM pages
         WHERE linked_item_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(Array.from(followItemIds))) as Array<{ id: string }>;
    for (const p of pages) followPageIds.add(p.id);

    for (const candidate of systemCandidates) {
      if (
        candidate.entity_type === "item" &&
        followItemIds.has(candidate.entity_id) &&
        candidate.patch_before_json
      ) {
        const beforeObj = safeJsonParse<Record<string, unknown> | null>(
          candidate.patch_before_json,
          null,
        );
        if (typeof beforeObj?.cycleId === "string" && beforeObj.cycleId) {
          followCycleIds.add(beforeObj.cycleId);
        }
      }
    }
  }

  const undoneLabelIds = new Set(
    orderedUndoRows.filter((u) => u.entity_type === "label").map((u) => u.entity_id),
  );
  const undoneCycleIds = new Set(
    orderedUndoRows.filter((u) => u.entity_type === "cycle").map((u) => u.entity_id),
  );

  const matchedSystemRows = systemCandidates.filter((row) => {
    if (row.entity_type === "item" && followItemIds.has(row.entity_id)) return true;
    if (row.entity_type === "page" && followPageIds.has(row.entity_id)) return true;
    if (
      row.entity_type === "cycle" &&
      row.action === "cycle.updated" &&
      followCycleIds.has(row.entity_id)
    ) {
      return true;
    }
    if (row.action === "item.updated" && (undoneLabelIds.size > 0 || undoneCycleIds.size > 0)) {
      const beforeObj = row.patch_before_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
        : null;
      const afterObj = row.patch_after_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
        : null;
      if (undoneLabelIds.size > 0 && Array.isArray(beforeObj?.labelIds)) {
        const afterSet = new Set(Array.isArray(afterObj?.labelIds) ? afterObj.labelIds : []);
        if (
          beforeObj.labelIds.some(
            (lid) => typeof lid === "string" && undoneLabelIds.has(lid) && !afterSet.has(lid),
          )
        ) {
          return true;
        }
      }
      if (
        undoneCycleIds.size > 0 &&
        typeof beforeObj?.cycleId === "string" &&
        undoneCycleIds.has(beforeObj.cycleId) &&
        afterObj?.cycleId !== beforeObj.cycleId
      ) {
        return true;
      }
    }
    return false;
  });

  const bySeq = new Map<number, EventRow>();
  for (const r of orderedUndoRows) bySeq.set(r.seq, r);
  for (const r of matchedSystemRows) bySeq.set(r.seq, r);
  return Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq);
}

export function redoBatch(
  ctx: CoreContext,
  batchId: string,
  options: MutationOptions = {},
): EventLogEntry[] {
  return ctx.conn.transaction(() => {
    const rows = ctx.conn.db
      .prepare(
        `SELECT * FROM event_log
         WHERE batch_id = ? AND action != 'event.undone'
         ORDER BY seq ASC`,
      )
      .all(batchId) as unknown as EventRow[];

    if (rows.length === 0) {
      throw new B4WorkError("NOT_FOUND", "That group of changes wasn't found.");
    }

    const { undoneSeqs, activeUndoIdByTargetSeq } = getActiveUndoState(ctx);
    const undoTargetIds: string[] = [];
    for (const r of rows) {
      if (!isReversibleEvent(r.action, r.patch_before_json, r.redacted_at)) continue;
      const undoId = activeUndoIdByTargetSeq.get(r.seq);
      if (undoId) undoTargetIds.push(undoId);
    }

    if (undoTargetIds.length === 0) {
      throw new B4WorkError(
        "CONFLICT",
        "Nothing in this group is undone, so there is nothing to redo.",
      );
    }

    if (options.actor?.type === "agent") {
      throw new B4WorkError("FORBIDDEN", "Only a human user may redo reverted batches");
    }

    const redoBatchId =
      options.batchId && options.batchId !== batchId ? options.batchId : randomUUID();
    const undoRowsById = new Map(
      (
        ctx.conn.db
          .prepare("SELECT * FROM event_log WHERE id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify(undoTargetIds)) as unknown as EventRow[]
      ).map((r) => [r.id, r]),
    );
    const orderedUndoRows = undoTargetIds
      .map((uid) => undoRowsById.get(uid))
      .filter((r): r is EventRow => Boolean(r));
    const redoRows = collectRedoRowsWithSystemFollowUps(ctx, orderedUndoRows, undoneSeqs);
    const pendingSpaceByItemId = collectPendingItemSpaces(redoRows);
    const redoneEvents: EventLogEntry[] = [];
    for (const undoRow of redoRows) {
      redoneEvents.push(
        undoEventRow(
          ctx,
          undoRow,
          { ...options, batchId: redoBatchId },
          undefined,
          pendingSpaceByItemId,
        ),
      );
    }
    return redoneEvents;
  });
}

// ---------------------------------------------------------------------------
// Reverse-Patch Helpers
// ---------------------------------------------------------------------------

function applyItemPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
  pendingSpaceByItemId?: PendingItemSpaceQueue,
  allowLegacyCrossSpace = false,
  pendingDeletedSpaceIds?: ReadonlySet<string>,
  eventSeq = Number.MAX_SAFE_INTEGER,
  undoBatchId?: string | null,
  allowDeletedWikiLinkRefactor = false,
): {
  deletedAt: string | null;
  effectiveBefore?: Record<string, unknown>;
  effectiveAfter?: Record<string, unknown>;
  hasMovedSpace?: boolean;
  movedToSpaceId?: string | null;
} {
  const current = getItemRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That item no longer exists.");
  }

  if (action === "item.created") {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That item is already in the Trash.");
    }
    const deletedAt = ctx.nowIso();
    applyItemFieldMap(ctx, current, { deletedAt });
    return { deletedAt };
  }

  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the item wasn't saved.",
    );
  }

  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted && !allowDeletedWikiLinkRefactor) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted item. Restore it from Trash first.",
    );
  }
  // When re-soft-deleting an item (or putting its Space back into Trash in the same undo batch),
  // skip active-item label/relation pruning so restored state survives re-hiding cleanly.
  const willBeDeleted =
    typeof patchBefore.deletedAt === "string" && patchBefore.deletedAt.length > 0;
  const targetSpaceId: string | null =
    "spaceId" in patchBefore ? ((patchBefore.spaceId as string | null) ?? null) : current.spaceId;
  if (!willBeDeleted && targetSpaceId === null) {
    throw new B4WorkError("CONFLICT", "Can't undo this because every item now belongs to a Space.");
  }
  const willBeHiddenInDeletedSpace =
    willBeDeleted ||
    (targetSpaceId !== null && Boolean(pendingDeletedSpaceIds?.has(targetSpaceId)));
  if (isRestoringDeleted && targetSpaceId !== null && !ctx.getSpace(targetSpaceId)) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't put this item back because its Space is in the Trash. Restore the Space first.",
    );
  }
  if (
    !isRestoringDeleted &&
    !willBeHiddenInDeletedSpace &&
    targetSpaceId !== null &&
    targetSpaceId !== current.spaceId &&
    !ctx.getSpace(targetSpaceId)
  ) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't move this item back because that Space is in the Trash. Restore the Space first.",
    );
  }
  if (isRestoringDeleted) {
    assertNoRecurringOccurrenceConflict(ctx, current, {
      deletedSeq: eventSeq < Number.MAX_SAFE_INTEGER ? eventSeq : null,
      ignoreBatchId: undoBatchId ?? null,
    });
  }

  const normalizeLegacyItemPatch = (
    patch: Record<string, unknown> | null,
  ): Record<string, unknown> | null => {
    if (!patch || !("projectId" in patch)) return patch;
    const { projectId, ...rest } = patch;
    return "listId" in rest ? rest : { ...rest, listId: projectId };
  };
  const normalizedPatchBefore = normalizeLegacyItemPatch(patchBefore) ?? {};
  const normalizedPatchAfter = normalizeLegacyItemPatch(patchAfter);

  let positionChangedSince = false;
  let hasNonPositionAfterFields = false;
  let crossSpaceCompletionUndo = false;
  if (normalizedPatchAfter) {
    let checkAfter: Record<string, unknown> = normalizedPatchAfter;
    if ("position" in checkAfter) {
      const { position: expectedPosition, ...otherAfter } = checkAfter;
      positionChangedSince = current.position !== expectedPosition;
      checkAfter = otherAfter;
    }
    if (
      !("spaceId" in checkAfter) &&
      "completedAt" in checkAfter &&
      "statusId" in checkAfter &&
      typeof checkAfter.statusId === "string" &&
      typeof current.statusId === "string" &&
      checkAfter.statusId !== current.statusId
    ) {
      const afterStatus = getStatus(ctx, checkAfter.statusId);
      const currentStatus = getStatus(ctx, current.statusId);
      if (
        afterStatus &&
        currentStatus &&
        afterStatus.spaceId !== current.spaceId &&
        afterStatus.group === currentStatus.group
      ) {
        const { statusId: _movedStatus, ...withoutMovedStatus } = checkAfter;
        checkAfter = withoutMovedStatus;
        crossSpaceCompletionUndo = true;
      }
    }
    hasNonPositionAfterFields = Object.keys(checkAfter).length > 0;
    assertNoPatchConflict(current as unknown as Record<string, unknown>, checkAfter, current.title);
  }

  // Guard label, parent, cycle, and status invariants on undo/redo:
  // Record any healed fields in effectiveAfter/effectiveBefore so subsequent Redo matches!
  const appliedPatch: Record<string, unknown> = { ...normalizedPatchBefore };
  if (
    crossSpaceCompletionUndo &&
    typeof appliedPatch.statusId === "string" &&
    getStatus(ctx, appliedPatch.statusId)?.spaceId !== targetSpaceId
  ) {
    delete appliedPatch.statusId;
  }
  let effectiveBefore: Record<string, unknown> | undefined;
  let effectiveAfter: Record<string, unknown> | undefined;

  if (!willBeDeleted) {
    // Re-validate parentId on undo/redo AND heal dangling/cross-Space parents when restoring a deleted item!
    if (isRestoringDeleted) {
      const effectiveParentId =
        "parentId" in appliedPatch ? (appliedPatch.parentId as string | null) : current.parentId;
      if (typeof effectiveParentId === "string" && effectiveParentId) {
        let detachParent = false;
        try {
          assertValidParent(ctx, id, effectiveParentId);
          const liveParent = ctx.getItem(effectiveParentId);
          if (liveParent && liveParent.spaceId !== targetSpaceId) {
            const pendingParent = nextPendingItemSpace(pendingSpaceByItemId, effectiveParentId);
            if (!pendingParent.hasPending || pendingParent.spaceId !== targetSpaceId) {
              detachParent = true;
            }
          }
        } catch (err) {
          if (err instanceof B4WorkError && err.code === "NOT_FOUND") {
            detachParent = true;
          } else {
            throw err;
          }
        }
        if (detachParent) {
          appliedPatch.parentId = null;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            parentId: current.parentId,
          };
        }
      }
      const effectiveListId =
        "listId" in appliedPatch
          ? (appliedPatch.listId as string | null)
          : (current.listId ?? null);
      if (targetSpaceId === null) {
        if (effectiveListId !== null) {
          appliedPatch.listId = null;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? normalizedPatchAfter ?? {}),
            listId: current.listId ?? null,
          };
        }
      } else {
        const list =
          typeof effectiveListId === "string" && effectiveListId
            ? getListRaw(ctx, effectiveListId)
            : null;
        const listValid =
          Boolean(list) && list?.deletedAt === null && list?.spaceId === targetSpaceId;
        if (!listValid) {
          const fallbackList = ctx.getDefaultListForSpace(targetSpaceId);
          if (!fallbackList) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't put this item back because its Space has no active list.",
            );
          }
          if (fallbackList.id !== effectiveListId) {
            appliedPatch.listId = fallbackList.id;
            effectiveAfter = appliedPatch;
            effectiveBefore = {
              ...(effectiveBefore ?? normalizedPatchAfter ?? {}),
              listId: current.listId ?? null,
            };
          }
        }
      }
      const effectiveCycleId =
        "cycleId" in appliedPatch ? (appliedPatch.cycleId as string | null) : current.cycleId;
      if (typeof effectiveCycleId === "string" && effectiveCycleId) {
        const cycle = getCycleRaw(ctx, effectiveCycleId);
        const cycleValid =
          Boolean(cycle) &&
          cycle?.deletedAt === null &&
          targetSpaceId !== null &&
          cycle?.spaceId === targetSpaceId &&
          ctx.isModuleEnabled("cycles", targetSpaceId);
        if (!cycleValid) {
          appliedPatch.cycleId = null;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            cycleId: current.cycleId,
          };
        }
      }
    } else {
      if (typeof patchBefore.parentId === "string" && patchBefore.parentId) {
        assertValidParent(ctx, id, patchBefore.parentId);
      }
      const effectiveParentId =
        "parentId" in appliedPatch ? (appliedPatch.parentId as string | null) : current.parentId;
      if (
        !allowLegacyCrossSpace &&
        typeof effectiveParentId === "string" &&
        effectiveParentId &&
        (targetSpaceId !== current.spaceId || "parentId" in appliedPatch)
      ) {
        const liveParent = ctx.getItem(effectiveParentId);
        if (liveParent && liveParent.spaceId !== targetSpaceId) {
          const pendingParent = nextPendingItemSpace(pendingSpaceByItemId, effectiveParentId);
          if (!pendingParent.hasPending || pendingParent.spaceId !== targetSpaceId) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't undo this: its parent item is in another Space now.",
            );
          }
        }
      }

      if (
        !willBeHiddenInDeletedSpace &&
        current.deletedAt === null &&
        targetSpaceId !== null &&
        (targetSpaceId !== current.spaceId || "listId" in appliedPatch || !current.listId)
      ) {
        const effectiveListId =
          "listId" in appliedPatch
            ? (appliedPatch.listId as string | null)
            : (current.listId ?? null);
        const list =
          typeof effectiveListId === "string" && effectiveListId
            ? getListRaw(ctx, effectiveListId)
            : null;
        const listValid =
          Boolean(list) && list?.deletedAt === null && list?.spaceId === targetSpaceId;
        if (!listValid) {
          const fallbackList = ctx.getDefaultListForSpace(targetSpaceId);
          if (!fallbackList) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't undo this because that Space has no active list.",
            );
          }
          if (fallbackList.id !== effectiveListId) {
            appliedPatch.listId = fallbackList.id;
            effectiveAfter = appliedPatch;
            effectiveBefore = {
              ...(effectiveBefore ?? normalizedPatchAfter ?? {}),
              listId: current.listId ?? null,
            };
          }
        }
      }

      if (!willBeHiddenInDeletedSpace) {
        const cycleToValidate =
          typeof appliedPatch.cycleId === "string" && appliedPatch.cycleId
            ? appliedPatch.cycleId
            : !("cycleId" in appliedPatch) &&
                targetSpaceId !== current.spaceId &&
                typeof current.cycleId === "string" &&
                current.cycleId
              ? current.cycleId
              : null;
        if (cycleToValidate) {
          if (targetSpaceId === null || !ctx.isModuleEnabled("cycles", targetSpaceId)) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't undo this: Cycles is turned off for this Space. Turn it back on first.",
            );
          }
          const cycle = getCycleRaw(ctx, cycleToValidate);
          if (!cycle) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't undo this: the cycle it was in no longer exists.",
            );
          }
          if (cycle.deletedAt !== null) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't undo this: that cycle is in the Trash. Restore the cycle first.",
            );
          }
          if (cycle.spaceId !== targetSpaceId) {
            throw new B4WorkError(
              "CONFLICT",
              "Can't undo this: that cycle belongs to another Space.",
            );
          }
        }
      }
    }

    // Re-validate dependency cycles on blockedByIds undo/redo AND on item.deleted restore!
    // Closes the 4-step attack: A->B->C, delete B, set C->A, undo delete B -> blocked cleanly!
    if (Array.isArray(patchBefore.blockedByIds) && patchBefore.blockedByIds.length > 0) {
      assertNoDependencyCycle(ctx, id, patchBefore.blockedByIds as string[]);
    } else if (
      current.deletedAt !== null &&
      patchBefore.deletedAt === null &&
      current.blockedByIds.length > 0
    ) {
      assertNoDependencyCycle(ctx, id, current.blockedByIds);
    }
  }

  if (!willBeHiddenInDeletedSpace && Array.isArray(appliedPatch.labelIds)) {
    const filtered = filterValidLabelsForSpaceMove(
      ctx,
      appliedPatch.labelIds as string[],
      targetSpaceId,
    );
    appliedPatch.labelIds = filtered;
    effectiveAfter = appliedPatch;
    effectiveBefore = effectiveBefore
      ? { ...effectiveBefore }
      : patchAfter
        ? { ...patchAfter }
        : undefined;
  } else if (
    !willBeHiddenInDeletedSpace &&
    (targetSpaceId !== current.spaceId ||
      (current.deletedAt !== null && appliedPatch.deletedAt === null)) &&
    current.labelIds.length > 0
  ) {
    // Undoing a Space move (without labelIds in the patch) OR undoing item.deleted:
    // drop any labels invalid for targetSpaceId or deleted in the meantime!
    const filtered = filterValidLabelsForSpaceMove(ctx, current.labelIds, targetSpaceId);
    if (filtered.length !== current.labelIds.length) {
      appliedPatch.labelIds = filtered;
      effectiveAfter = appliedPatch;
      effectiveBefore = { ...(effectiveBefore ?? patchAfter ?? {}), labelIds: current.labelIds };
    }
  }

  // Maintain status-group <-> completedAt invariant on Undo/Redo:
  // 1. When statusId is being restored, keep completedAt aligned (respecting Spaces without a "done" status).
  // 2. When completedAt is being restored without statusId (e.g. undoing an Intake reopen/complete
  //    after moving into a Space), pick the matching status in the item's Space just as updateItem does.
  if (!willBeDeleted && typeof appliedPatch.statusId === "string" && appliedPatch.statusId) {
    const restoredStatus = getStatus(ctx, appliedPatch.statusId);
    if (!restoredStatus) {
      throw new B4WorkError("CONFLICT", "Can't undo this: the status it had before is gone.");
    }
    const nextCompletedAt =
      "completedAt" in appliedPatch ? appliedPatch.completedAt : current.completedAt;
    const isDone = restoredStatus.group === "done";
    if (isDone && !nextCompletedAt) {
      appliedPatch.completedAt = ctx.nowIso();
      effectiveAfter = appliedPatch;
      effectiveBefore = {
        ...(effectiveBefore ?? patchAfter ?? {}),
        completedAt: current.completedAt,
      };
    } else if (!isDone && nextCompletedAt && targetSpaceId !== null) {
      const doneStatus = findStatusInSpaceByGroup(ctx, targetSpaceId, "done");
      if (doneStatus) {
        if ("completedAt" in appliedPatch) {
          appliedPatch.completedAt = null;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            completedAt: current.completedAt,
          };
        } else if (hasLaterActiveCompletionChange(ctx, id, eventSeq)) {
          appliedPatch.statusId = doneStatus.id;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            statusId: current.statusId,
          };
        }
      }
    }
  } else if (
    !willBeDeleted &&
    "completedAt" in appliedPatch &&
    !("statusId" in appliedPatch) &&
    targetSpaceId !== null
  ) {
    const nextCompletedAt = appliedPatch.completedAt;
    const currentStatus = current.statusId ? getStatus(ctx, current.statusId) : null;
    const currentGroup = currentStatus?.group ?? null;
    if (nextCompletedAt !== null && currentGroup !== "done") {
      const doneStatus = findStatusInSpaceByGroup(ctx, targetSpaceId, "done");
      if (doneStatus) {
        appliedPatch.statusId = doneStatus.id;
        effectiveAfter = appliedPatch;
        effectiveBefore = {
          ...(effectiveBefore ?? patchAfter ?? {}),
          statusId: current.statusId,
        };
      }
    } else if (nextCompletedAt === null && currentGroup === "done") {
      const openStatus = findReopenStatusInSpace(ctx, targetSpaceId);
      if (openStatus) {
        appliedPatch.statusId = openStatus.id;
        effectiveAfter = appliedPatch;
        effectiveBefore = {
          ...(effectiveBefore ?? patchAfter ?? {}),
          statusId: current.statusId,
        };
      }
    }
  }

  // Maintain scheduledFor <-> waitingOn="date" invariant on Undo/Redo (e.g. pre-upgrade events)
  if (!willBeDeleted) {
    const nextScheduledFor =
      "scheduledFor" in appliedPatch
        ? ((appliedPatch.scheduledFor as string | null) ?? null)
        : current.scheduledFor;
    let nextWaitingOn =
      "waitingOn" in appliedPatch
        ? ((appliedPatch.waitingOn as string | null) ?? null)
        : current.waitingOn;
    if (nextScheduledFor !== null && nextWaitingOn === "date") {
      appliedPatch.waitingOn = null;
      nextWaitingOn = null;
      effectiveAfter = appliedPatch;
      effectiveBefore = {
        ...(effectiveBefore ?? patchAfter ?? {}),
        waitingOn: current.waitingOn,
      };
    }
    const nextMeta =
      "meta" in appliedPatch &&
      appliedPatch.meta !== null &&
      typeof appliedPatch.meta === "object" &&
      !Array.isArray(appliedPatch.meta)
        ? (appliedPatch.meta as Record<string, unknown>)
        : current.meta;
    if (nextWaitingOn === null && "waitingSince" in nextMeta) {
      const { waitingSince: _omitWaitingSince, ...cleanedMeta } = nextMeta;
      appliedPatch.meta = cleanedMeta;
      effectiveAfter = appliedPatch;
      effectiveBefore = {
        ...(effectiveBefore ?? patchAfter ?? {}),
        meta: current.meta,
      };
    }

    // Preserve a newer in-place `agentLastSignAt` when restoring `meta` onto an active
    // agent-assigned item whose agent tracking isn't being cleared or switched to another run.
    if ("meta" in appliedPatch && isPlainRecord(appliedPatch.meta)) {
      const targetMeta = appliedPatch.meta as Record<string, unknown>;
      const targetCompletedAt =
        "completedAt" in appliedPatch ? appliedPatch.completedAt : current.completedAt;
      const targetArchivedAt =
        "archivedAt" in appliedPatch ? appliedPatch.archivedAt : current.archivedAt;
      const targetStatusId =
        "statusId" in appliedPatch
          ? ((appliedPatch.statusId as string | null) ?? null)
          : current.statusId;
      const targetStatusGroup = targetStatusId ? getStatus(ctx, targetStatusId)?.group : undefined;
      const targetClosed =
        targetCompletedAt !== null ||
        targetArchivedAt !== null ||
        targetStatusGroup === "done" ||
        targetStatusGroup === "canceled";
      const curLastSign =
        typeof current.meta.agentLastSignAt === "string" ? current.meta.agentLastSignAt : null;
      const curLastSignMs = curLastSign ? Date.parse(curLastSign) : Number.NaN;
      const restoredLastSign =
        typeof targetMeta.agentLastSignAt === "string" ? targetMeta.agentLastSignAt : null;
      const restoredLastSignMs = restoredLastSign ? Date.parse(restoredLastSign) : Number.NaN;
      const sameActiveAgentRun =
        typeof targetMeta.agentStartedAt === "string" &&
        targetMeta.agentStartedAt.length > 0 &&
        targetMeta.agentStartedAt === current.meta.agentStartedAt &&
        targetMeta.agentActorId === current.meta.agentActorId;
      if (
        !targetClosed &&
        (nextWaitingOn === "agent" || nextWaitingOn === "me") &&
        sameActiveAgentRun &&
        curLastSign &&
        Number.isFinite(curLastSignMs) &&
        (!Number.isFinite(restoredLastSignMs) || curLastSignMs > restoredLastSignMs)
      ) {
        appliedPatch.meta = { ...targetMeta, agentLastSignAt: curLastSign };
        effectiveAfter = appliedPatch;
        effectiveBefore = {
          ...(effectiveBefore ?? patchAfter ?? {}),
          meta: current.meta,
        };
      }
    }
  }

  // Never restore stale, >8-char legacy, or colliding order keys on Undo (e.g. after key compaction
  // or later drags). Place the item cleanly at the end of the column it returns to, while keeping
  // compacted short non-colliding keys intact when restoring from Trash between original neighbors.
  if (!willBeDeleted) {
    const targetStatusId: string | null =
      "statusId" in appliedPatch
        ? ((appliedPatch.statusId as string | null) ?? null)
        : current.statusId;
    const bucketChanged = targetSpaceId !== current.spaceId || targetStatusId !== current.statusId;
    const hasPositionCollision = (pos: string): boolean =>
      Boolean(
        ctx.conn.db
          .prepare(
            `SELECT 1 FROM items
             WHERE space_id IS ? AND status_id IS ? AND deleted_at IS NULL AND id != ? AND position = ?
             LIMIT 1`,
          )
          .get(targetSpaceId, targetStatusId, id, pos),
      );

    if (typeof appliedPatch.position === "string") {
      const savedPos = appliedPatch.position;
      if (!bucketChanged && positionChangedSince && hasNonPositionAfterFields) {
        if (current.position.length > 8 || hasPositionCollision(current.position)) {
          const freshPos = nextPositionInBucket(ctx, targetSpaceId, targetStatusId, id);
          appliedPatch.position = freshPos;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            position: current.position,
          };
        } else {
          const { position: _omitAfterPos, ...restAfter } = appliedPatch;
          const { position: _omitBeforePos, ...restBefore } = effectiveBefore ?? patchAfter ?? {};
          effectiveAfter = restAfter;
          effectiveBefore = restBefore;
          applyItemFieldMap(ctx, current, restAfter);
          return { deletedAt: null, effectiveBefore, effectiveAfter };
        }
      } else {
        const staleOrLong =
          savedPos.length > 8 ||
          (positionChangedSince && bucketChanged) ||
          hasPositionCollision(savedPos);
        if (staleOrLong) {
          const freshPos = nextPositionInBucket(ctx, targetSpaceId, targetStatusId, id);
          appliedPatch.position = freshPos;
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            position: current.position,
          };
        } else if (positionChangedSince) {
          effectiveAfter = appliedPatch;
          effectiveBefore = {
            ...(effectiveBefore ?? patchAfter ?? {}),
            position: current.position,
          };
        }
      }
    } else if (isRestoringDeleted || bucketChanged) {
      if (current.position.length > 8 || hasPositionCollision(current.position)) {
        const freshPos = nextPositionInBucket(ctx, targetSpaceId, targetStatusId, id);
        appliedPatch.position = freshPos;
        effectiveAfter = appliedPatch;
        effectiveBefore = {
          ...(effectiveBefore ?? patchAfter ?? {}),
          position: current.position,
        };
      }
    }
  }

  applyItemFieldMap(ctx, current, appliedPatch);
  const hasMovedSpace = !willBeDeleted && targetSpaceId !== current.spaceId;
  return {
    deletedAt: null,
    effectiveBefore,
    effectiveAfter,
    ...(hasMovedSpace ? { hasMovedSpace: true, movedToSpaceId: targetSpaceId } : {}),
  };
}

function applyPagePatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
  allowDeletedWikiLinkRefactor = false,
  actor: Actor = DEFAULT_ACTOR,
): {
  deletedAt: string | null;
  effectiveBefore?: Record<string, unknown>;
  effectiveAfter?: Record<string, unknown>;
} {
  const current = getPageRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That page no longer exists.");
  }
  if (action === "page.created") {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That page is already in the Trash.");
    }
    const deletedAt = ctx.nowIso();
    applyPageFieldMap(ctx, current, { deletedAt });
    return { deletedAt };
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the page wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted && !allowDeletedWikiLinkRefactor) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted page. Restore it from Trash first.",
    );
  }
  const willBeDeleted =
    typeof patchBefore.deletedAt === "string" && patchBefore.deletedAt.length > 0;
  const targetSpaceId: string | null =
    "spaceId" in patchBefore ? ((patchBefore.spaceId as string | null) ?? null) : current.spaceId;
  if (!willBeDeleted && targetSpaceId === null) {
    throw new B4WorkError("CONFLICT", "Can't undo this because every page now belongs to a Space.");
  }
  if (isRestoringDeleted) {
    if (targetSpaceId !== null && !ctx.getSpace(targetSpaceId)) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't put this page back because its Space is in the Trash. Restore the Space first.",
      );
    }
  } else if (!willBeDeleted && targetSpaceId !== null && targetSpaceId !== current.spaceId) {
    if (!ctx.getSpace(targetSpaceId)) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't move this page back because that Space is in the Trash. Restore the Space first.",
      );
    }
  }
  if (patchAfter) {
    assertNoPatchConflict(current as unknown as Record<string, unknown>, patchAfter, current.title);
  }
  const appliedPatch: Record<string, unknown> = { ...patchBefore };
  if (isTextEdit(patchBefore.contentMd) && isTextEdit(patchAfter?.contentMd)) {
    appliedPatch.contentMd = revertText(
      current.contentMd,
      patchBefore.contentMd,
      patchAfter.contentMd,
    );
  }
  let effectiveBefore: Record<string, unknown> | undefined;
  let effectiveAfter: Record<string, unknown> | undefined;
  if (!willBeDeleted) {
    const effectiveListId =
      "listId" in appliedPatch ? (appliedPatch.listId as string | null) : (current.listId ?? null);
    if (typeof effectiveListId === "string" && effectiveListId) {
      const list = getListRaw(ctx, effectiveListId);
      const listValid =
        Boolean(list) && list?.deletedAt === null && list?.spaceId === targetSpaceId;
      if (!listValid) {
        appliedPatch.listId = null;
        effectiveAfter = appliedPatch;
        effectiveBefore = {
          ...(effectiveBefore ?? patchAfter ?? {}),
          listId: current.listId ?? null,
        };
      }
    }
  }
  if (isRestoringDeleted) {
    const effectiveLinkedItemId =
      "linkedItemId" in appliedPatch
        ? (appliedPatch.linkedItemId as string | null)
        : current.linkedItemId;
    // Keep the link when the item is in Trash (just as an active page keeps its link when its
    // item is deleted); only clear it if the item record is gone completely.
    if (typeof effectiveLinkedItemId === "string" && !getItemRaw(ctx, effectiveLinkedItemId)) {
      appliedPatch.linkedItemId = null;
      effectiveAfter = appliedPatch;
      effectiveBefore = {
        ...(patchAfter ?? {}),
        linkedItemId: current.linkedItemId,
      };
    }
  }
  const updated = applyPageFieldMap(ctx, current, appliedPatch);
  if (updated.title !== current.title || updated.contentMd !== current.contentMd) {
    recordPageRevision(ctx, updated, actor);
  }
  return { deletedAt: null, effectiveBefore, effectiveAfter };
}

function applySpacePatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): string | null {
  const current = getSpaceRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That Space no longer exists.");
  }
  if (action === "space.created") {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That Space is already in the Trash.");
    }
    const deletedAt = ctx.nowIso();
    applySpaceFieldMap(ctx, current, { deletedAt });
    return deletedAt;
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the Space wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted Space. Restore it from Trash first.",
    );
  }
  const { settings: settingsBefore, ...before } = patchBefore;
  const { settings: settingsAfter, ...after } = patchAfter ?? {};
  // Older versions logged all settings with every change, also the ones that stayed as they were
  const settings = changedSettings(
    (settingsBefore ?? {}) as Record<string, unknown>,
    (settingsAfter ?? {}) as Record<string, unknown>,
  );
  if (settings?.after.savedViews) settings.after.savedViews = readSavedViews(settings.after);
  if (settings?.before.savedViews) settings.before.savedViews = readSavedViews(settings.before);
  assertNoPatchConflict(current as unknown as Record<string, unknown>, after, current.name);
  assertNoPatchConflict(current.settings, settings?.after ?? {}, current.name);
  applySpaceFieldMap(ctx, current, { ...before, settings: settings?.before });
  return null;
}

function applyFieldDefPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): string | null {
  const current = getFieldDefinitionRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That custom field no longer exists.");
  }
  if (action === "field_def.created") {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That custom field was already deleted.");
    }
    const deletedAt = ctx.nowIso();
    applyFieldDefFieldMap(ctx, current, { deletedAt });
    return deletedAt;
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the field wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted custom field. Undo its deletion first.",
    );
  }
  if (isRestoringDeleted && !ctx.getSpace(current.spaceId)) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't put this custom field back because its Space is in the Trash. Restore the Space first.",
    );
  }
  if (patchAfter) {
    const position = placeInList(ctx, "field_definitions", current.spaceId, id);
    assertNoPatchConflict({ ...current, position }, patchAfter, current.label);
  }
  const appliedPatch: Record<string, unknown> = { ...patchBefore };
  const willBeActive =
    isRestoringDeleted || (current.deletedAt === null && typeof patchBefore.label === "string");
  if (willBeActive) {
    const nextLabel = typeof patchBefore.label === "string" ? patchBefore.label : current.label;
    const activeFields = listFieldDefinitions(ctx, current.spaceId).filter(
      (other) => other.id !== id,
    );
    const sameName = activeFields.find(
      (other) => other.label.toLowerCase() === nextLabel.toLowerCase(),
    );
    if (sameName) {
      throw new B4WorkError(
        "CONFLICT",
        `There is already a field “${sameName.label}”. Rename it, and try again.`,
      );
    }
    if (isRestoringDeleted && activeFields.some((other) => other.key === current.key)) {
      appliedPatch.key = freeFieldKey(ctx, current.spaceId, nextLabel);
    }
  }
  applyFieldDefFieldMap(ctx, current, appliedPatch);
  return null;
}

function applyHabitPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): string | null {
  const current = getHabitRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That habit no longer exists.");
  }
  if (action === "habit.created") {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That habit is already in the Trash.");
    }
    const deletedAt = ctx.nowIso();
    applyHabitFieldMap(ctx, current, { deletedAt });
    return deletedAt;
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the habit wasn't saved.",
    );
  }

  // Handle reversible `habit.logged` AND its redo (`event.undone` carrying dateKey)!
  const isHabitLogPatch =
    action === "habit.logged" ||
    (action === "event.undone" && typeof patchBefore.dateKey === "string");
  if (isHabitLogPatch) {
    if (
      current.deletedAt !== null ||
      current.archivedAt !== null ||
      (current.spaceId !== null && !ctx.getSpace(current.spaceId))
    ) {
      throw new B4WorkError("CONFLICT", "The habit is archived or deleted. Restore it first.");
    }
    const dateKey = String(patchBefore.dateKey ?? patchAfter?.dateKey ?? "");
    if (!dateKey) {
      throw new B4WorkError("VALIDATION", "It isn't known which day of the habit this changed");
    }
    const entryRow = ctx.conn.db
      .prepare("SELECT * FROM habit_entries WHERE habit_id = ? AND date_key = ?")
      .get(id, dateKey) as
      | {
          id: string;
          completed: number;
          value: number | null;
          note: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    const currentState: Record<string, unknown> = {
      dateKey,
      existed: Boolean(entryRow),
      completed: entryRow ? Boolean(entryRow.completed) : false,
      value: entryRow?.value ?? null,
      note: entryRow?.note ?? "",
    };
    if (patchAfter) {
      const effectiveAfter = "value" in patchAfter ? patchAfter : { ...patchAfter, value: null };
      assertNoPatchConflict(currentState, effectiveAfter, current.title);
    }

    const now = ctx.nowIso();
    const targetExisted = patchBefore.existed !== undefined ? Boolean(patchBefore.existed) : true;
    const targetCompleted = Boolean(patchBefore.completed);
    const targetValue =
      "value" in patchBefore && typeof patchBefore.value === "number" ? patchBefore.value : null;
    const targetNote = typeof patchBefore.note === "string" ? patchBefore.note : "";

    if (!targetExisted) {
      if (entryRow) {
        ctx.conn.db.prepare("DELETE FROM habit_entries WHERE id = ?").run(entryRow.id);
      }
    } else if (entryRow) {
      ctx.conn.db
        .prepare(
          "UPDATE habit_entries SET completed = ?, value = ?, note = ?, updated_at = ? WHERE id = ?",
        )
        .run(targetCompleted ? 1 : 0, targetValue, targetNote, now, entryRow.id);
    } else {
      ctx.conn.db
        .prepare(
          `INSERT INTO habit_entries (id, habit_id, date_key, completed, value, note, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), id, dateKey, targetCompleted ? 1 : 0, targetValue, targetNote, now, now);
    }
    return null;
  }

  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted habit. Restore it from Trash first.",
    );
  }
  const willBeDeleted =
    typeof patchBefore.deletedAt === "string" && patchBefore.deletedAt.length > 0;
  const targetSpaceId: string | null =
    "spaceId" in patchBefore ? ((patchBefore.spaceId as string | null) ?? null) : current.spaceId;
  if (!willBeDeleted && targetSpaceId === null) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo this because every habit now belongs to a Space.",
    );
  }
  if (isRestoringDeleted) {
    if (targetSpaceId !== null && !ctx.getSpace(targetSpaceId)) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't put this habit back because its Space is in the Trash. Restore the Space first.",
      );
    }
  } else if (
    !willBeDeleted &&
    targetSpaceId !== null &&
    targetSpaceId !== current.spaceId &&
    !ctx.getSpace(targetSpaceId)
  ) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't move this habit back because that Space is in the Trash. Restore the Space first.",
    );
  }
  if (patchAfter) {
    assertNoPatchConflict(current as unknown as Record<string, unknown>, patchAfter, current.title);
  }
  if (!willBeDeleted && !isRestoringDeleted) {
    const nextDailyTarget =
      "dailyTarget" in patchBefore ? (patchBefore.dailyTarget ?? null) : current.dailyTarget;
    const nextUnit = "unit" in patchBefore ? String(patchBefore.unit ?? "") : current.unit;
    if (nextDailyTarget === null && nextUnit.trim() !== "") {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this: "Unit" on "${current.title}" was changed again later. Undo that first.`,
        { field: "unit", entityTitle: current.title },
      );
    }
  }
  applyHabitFieldMap(ctx, current, patchBefore);
  return null;
}

function applyHabitEntriesPatchReverse(
  ctx: CoreContext,
  habitId: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): string | null {
  const currentHabit = getHabitRaw(ctx, habitId);
  if (!currentHabit) {
    throw new B4WorkError("NOT_FOUND", "That habit no longer exists.");
  }
  if (!patchBefore || !patchAfter) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous habit check-ins weren't saved.",
    );
  }
  const targetPresent = Boolean(patchBefore.present);
  const rawEntries = (patchBefore.entries ?? patchAfter.entries) as Array<{
    id: string;
    dateKey: string;
    completed: boolean;
    value?: number | null;
    note: string;
  }>;
  if (!Array.isArray(rawEntries)) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous habit check-ins couldn't be read.",
    );
  }

  if (!targetPresent) {
    // Undo import: verify habit's Space is still active (safe for import undoBatch since habit_entries reverts before space.created)
    if (
      currentHabit.deletedAt !== null ||
      (currentHabit.spaceId !== null && !ctx.getSpace(currentHabit.spaceId))
    ) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo these habit check-ins because the habit or its Space is in the Trash. Restore it first.",
      );
    }
    // Verify each imported row still matches before deleting
    for (const entry of rawEntries) {
      const row = ctx.conn.db
        .prepare("SELECT id, completed, value, note FROM habit_entries WHERE id = ?")
        .get(entry.id) as
        | { id: string; completed: number; value: number | null; note: string }
        | undefined;
      if (
        !row ||
        Boolean(row.completed) !== entry.completed ||
        (row.value ?? null) !== (entry.value ?? null) ||
        row.note !== entry.note
      ) {
        throw new B4WorkError(
          "CONFLICT",
          `Can't undo this: the habit check-in on ${formatHumanDateKey(entry.dateKey)} was changed later. Undo that first.`,
        );
      }
    }
    const delStmt = ctx.conn.db.prepare("DELETE FROM habit_entries WHERE id = ?");
    for (const entry of rawEntries) {
      delStmt.run(entry.id);
    }
  } else {
    // Redo import: verify habit and its Space are active and no conflicting (habit_id, date_key) exists
    if (
      currentHabit.deletedAt !== null ||
      (currentHabit.spaceId !== null && !ctx.getSpace(currentHabit.spaceId))
    ) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't restore these habit check-ins because the habit or its Space is in the Trash. Restore it first.",
      );
    }
    for (const entry of rawEntries) {
      const existing = ctx.conn.db
        .prepare("SELECT id FROM habit_entries WHERE habit_id = ? AND date_key = ?")
        .get(habitId, entry.dateKey);
      if (existing) {
        throw new B4WorkError(
          "CONFLICT",
          `Can't redo this: there is already a habit check-in for ${formatHumanDateKey(entry.dateKey)}.`,
        );
      }
    }
    const now = ctx.nowIso();
    const insStmt = ctx.conn.db.prepare(
      `INSERT INTO habit_entries (id, habit_id, date_key, completed, value, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of rawEntries) {
      insStmt.run(
        entry.id,
        habitId,
        entry.dateKey,
        entry.completed ? 1 : 0,
        entry.value ?? null,
        entry.note,
        now,
        now,
      );
    }
  }
  return null;
}

function applyListPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
  pendingDeletedSpaceIds?: ReadonlySet<string>,
): string | null {
  const current = getListRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That list no longer exists.");
  }
  const spaceBeingDeleted = Boolean(pendingDeletedSpaceIds?.has(current.spaceId));
  if (action === "list.created" || action === "project.created") {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That list is already in the Trash.");
    }
    if (
      !spaceBeingDeleted &&
      current.archivedAt === null &&
      countActiveListsInSpace(ctx, current.spaceId) <= 1
    ) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo creating this list because it is the only active list in its Space.",
      );
    }
    const deletedAt = ctx.nowIso();
    applyListFieldMap(ctx, current, { deletedAt });
    return deletedAt;
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the list wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  const isRedoingDelete =
    current.deletedAt === null &&
    typeof patchBefore.deletedAt === "string" &&
    patchBefore.deletedAt.length > 0;
  const isRedoingArchive =
    current.deletedAt === null &&
    current.archivedAt === null &&
    typeof patchBefore.archivedAt === "string" &&
    patchBefore.archivedAt.length > 0;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted list. Restore it from Trash first.",
    );
  }
  if (
    (isRedoingDelete || isRedoingArchive) &&
    !spaceBeingDeleted &&
    current.archivedAt === null &&
    countActiveListsInSpace(ctx, current.spaceId) <= 1
  ) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo this because a Space needs at least one active list.",
    );
  }
  if (isRestoringDeleted && !ctx.getSpace(current.spaceId)) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't put this list back because its Space is in the Trash. Restore the Space first.",
    );
  }
  if (isRestoringDeleted) {
    const slugCollision = ctx.conn.db
      .prepare(
        "SELECT id FROM lists WHERE space_id = ? AND slug = ? AND deleted_at IS NULL AND id != ? LIMIT 1",
      )
      .get(current.spaceId, current.slug, current.id) as { id: string } | undefined;
    if (slugCollision) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't put "${current.name}" back because another list in this Space already uses that address.`,
      );
    }
  }
  const {
    settings: settingsBefore,
    kind: _kb,
    status: _sb,
    targetDate: _tb,
    ...before
  } = patchBefore;
  const {
    settings: settingsAfter,
    kind: _ka,
    status: _sa,
    targetDate: _ta,
    ...after
  } = patchAfter ?? {};
  const settings =
    settingsBefore !== undefined || settingsAfter !== undefined
      ? changedSettings(
          (settingsBefore ?? {}) as Record<string, unknown>,
          (settingsAfter ?? {}) as Record<string, unknown>,
        )
      : null;
  if (patchAfter) {
    assertNoPatchConflict(current as unknown as Record<string, unknown>, after, current.name);
    if (settings) {
      assertNoPatchConflict(current.settings, settings.after, current.name);
    }
  }
  applyListFieldMap(ctx, current, {
    ...before,
    ...(settings ? { settings: settings.before } : {}),
  });
  return null;
}

function applyCyclePatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  originAction: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
  options: MutationOptions = {},
): { deletedAt: string | null; batchId?: string } {
  const current = getCycleRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That cycle no longer exists.");
  }
  const willBeDeleted =
    typeof patchBefore?.deletedAt === "string" && patchBefore.deletedAt.length > 0;
  const isUndoingCreation =
    action === "cycle.created" || (originAction === "cycle.created" && willBeDeleted);
  if (isUndoingCreation) {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That cycle is already in the Trash.");
    }
    // Detach active items referencing this cycle BEFORE soft-deleting it so no item retains
    // a stale deleted cycle_id, while recording system/undo events so Redo restores membership.
    const memberRows = ctx.conn.db
      .prepare(
        `SELECT i.id, i.space_id
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.cycle_id = ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)`,
      )
      .all(id) as Array<{ id: string; space_id: string | null }>;
    let detachBatchId: string | undefined;
    if (memberRows.length > 0) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        for (const member of memberRows) {
          ctx.assertAgentsAllowedForAgent(member.space_id);
        }
      }
      detachBatchId = options.batchId ?? randomUUID();
      const detachOpts: MutationOptions = {
        actor: { type: "system", id: "undo" },
        batchId: detachBatchId,
        threadId: options.threadId,
        humanApproved: true,
        skipAutoFinalizeCycle: true,
      };
      for (const member of memberRows) {
        ctx.updateItem(member.id, { cycleId: null }, detachOpts);
      }
    }
    const deletedAt = ctx.nowIso();
    applyCycleFieldMap(ctx, current, { deletedAt });
    return { deletedAt, ...(detachBatchId ? { batchId: detachBatchId } : {}) };
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the cycle wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted cycle. Restore it from Trash first.",
    );
  }
  if (isRestoringDeleted && !ctx.getSpace(current.spaceId)) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't put this cycle back because its Space is in the Trash. Restore the Space first.",
    );
  }
  if (patchAfter) {
    assertNoPatchConflict(current as unknown as Record<string, unknown>, patchAfter, current.name);
  }
  if (!willBeDeleted) {
    const nextStartDate =
      typeof patchBefore.startDate === "string" ? patchBefore.startDate : current.startDate;
    const nextEndDate =
      typeof patchBefore.endDate === "string" ? patchBefore.endDate : current.endDate;
    assertDates({ startDate: nextStartDate, endDate: nextEndDate });

    const nextStatus = typeof patchBefore.status === "string" ? patchBefore.status : current.status;
    const nextFinishedSummary =
      "finishedSummary" in patchBefore
        ? (patchBefore.finishedSummary ?? null)
        : (current.finishedSummary ?? null);
    if (nextStatus !== "completed" && nextFinishedSummary !== null) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo this cycle change because its status and completion summary no longer match.",
      );
    }
  }
  applyCycleFieldMap(ctx, current, patchBefore);
  return { deletedAt: null };
}

function applyLabelPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  originAction: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
  options: MutationOptions = {},
): { deletedAt: string | null; batchId?: string } {
  const current = getLabelRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That label no longer exists.");
  }
  const willBeDeleted =
    typeof patchBefore?.deletedAt === "string" && patchBefore.deletedAt.length > 0;
  const isUndoingCreation =
    action === "label.created" || (originAction === "label.created" && willBeDeleted);
  if (isUndoingCreation) {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That label was already deleted.");
    }
    // Detach the label from any active items BEFORE soft-deleting it so no item retains a stale ID!
    const taggedRows = ctx.conn.db
      .prepare(
        `SELECT i.id, i.space_id, i.label_ids_json
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value = ?)`,
      )
      .all(id) as Array<{ id: string; space_id: string | null; label_ids_json: string }>;
    let detachBatchId: string | undefined;
    if (taggedRows.length > 0) {
      if (options.actor?.type === "agent" && !options.humanApproved) {
        for (const tagged of taggedRows) {
          ctx.assertAgentsAllowedForAgent(tagged.space_id);
        }
      }
      detachBatchId = options.batchId ?? randomUUID();
      const detachOpts: MutationOptions = {
        actor: { type: "system", id: "undo" },
        batchId: detachBatchId,
        threadId: options.threadId,
        humanApproved: true,
      };
      for (const row of taggedRows) {
        const existingIds = safeJsonParse<string[]>(row.label_ids_json, []);
        const nextIds = existingIds.filter((lid) => lid !== id);
        ctx.updateItem(row.id, { labelIds: nextIds }, detachOpts);
      }
    }

    const deletedAt = ctx.nowIso();
    applyLabelFieldMap(ctx, current, { deletedAt });
    return { deletedAt, ...(detachBatchId ? { batchId: detachBatchId } : {}) };
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the label wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted label. Undo its deletion first.",
    );
  }
  const nextSpaceId =
    "spaceId" in patchBefore ? ((patchBefore.spaceId as string | null) ?? null) : current.spaceId;
  if (
    (isRestoringDeleted || "spaceId" in patchBefore) &&
    nextSpaceId !== null &&
    !ctx.getSpace(nextSpaceId)
  ) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't put this label back because its Space is in the Trash. Restore the Space first.",
    );
  }
  if (patchAfter) {
    assertNoPatchConflict(current as unknown as Record<string, unknown>, patchAfter, current.name);
  }
  if (current.deletedAt === null && current.spaceId === null && nextSpaceId !== null) {
    const outsideItem = ctx.conn.db
      .prepare(
        `SELECT 1
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
           AND (i.space_id IS NULL OR i.space_id != ?)
           AND EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value = ?)
         LIMIT 1`,
      )
      .get(nextSpaceId, id);
    if (outsideItem) {
      throw new B4WorkError(
        "CONFLICT",
        `Can't undo this: an item in another Space now uses “${current.name}”.`,
      );
    }
  }
  const willBeActive =
    isRestoringDeleted ||
    (current.deletedAt === null &&
      (typeof patchBefore.name === "string" || "spaceId" in patchBefore));
  if (willBeActive) {
    const nextName = typeof patchBefore.name === "string" ? patchBefore.name : current.name;
    const activeLabels = ctx.conn.db
      .prepare(
        `SELECT id, name FROM labels
         WHERE COALESCE(space_id, '') = COALESCE(?, '')
           AND deleted_at IS NULL
           AND id != ?`,
      )
      .all(nextSpaceId, id) as Array<{ id: string; name: string }>;
    const wanted = normalizeLabelName(nextName);
    const sameName = activeLabels.find((other) => normalizeLabelName(other.name) === wanted);
    if (sameName) {
      throw new B4WorkError(
        "CONFLICT",
        `There is already a label “${sameName.name}”. Rename it, and try again.`,
      );
    }
  }
  applyLabelFieldMap(ctx, current, patchBefore);
  return { deletedAt: null };
}

function applyFocusSessionPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  originAction: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): string | null {
  const current = getFocusSessionRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That focus session no longer exists.");
  }
  const willBeDeleted =
    typeof patchBefore?.deletedAt === "string" && patchBefore.deletedAt.length > 0;
  const isCreationAction = (a: string) =>
    a === "focus.started" || a === "focus.logged_manual" || a === "focus.imported";
  const isUndoingCreation =
    isCreationAction(action) || (isCreationAction(originAction) && willBeDeleted);
  if (isUndoingCreation) {
    if (current.deletedAt !== null) {
      throw new B4WorkError("CONFLICT", "That focus session was already deleted.");
    }
    if (
      originAction === "focus.started" &&
      current.status !== "running" &&
      current.status !== "paused"
    ) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't undo starting this focus timer because it has already ended. Undo finishing or stopping it first.",
      );
    }
    const deletedAt = ctx.nowIso();
    applyFocusSessionFieldMap(ctx, current, { deletedAt });
    return deletedAt;
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the focus session wasn't saved.",
    );
  }
  const isRestoringDeleted = current.deletedAt !== null && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted focus session. Undo its deletion first.",
    );
  }
  const isActiveStatus = current.status === "running" || current.status === "paused";
  const isFocusExtendUndoOrRedo =
    action === "focus.extended" ||
    (action === "event.undone" &&
      Object.keys(patchBefore).length === 1 &&
      "plannedMinutes" in patchBefore);
  if (isFocusExtendUndoOrRedo && !isActiveStatus) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo extending this focus timer because it has already ended. Undo finishing or stopping it first.",
    );
  }
  const isActiveOnlyFocusTransition =
    action === "focus.paused" ||
    action === "focus.resumed" ||
    action === "focus.checked_in" ||
    (action === "event.undone" &&
      !("deletedAt" in patchBefore) &&
      ((patchBefore.status === "running" && patchAfter?.status === "paused") ||
        (patchBefore.status === "paused" && patchAfter?.status === "running") ||
        ("checkedInAt" in patchBefore && !("status" in patchBefore))));
  if (isActiveOnlyFocusTransition && !isActiveStatus) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on this focus timer because it has already ended. Undo finishing or stopping it first.",
    );
  }
  const targetStatus = typeof patchBefore.status === "string" ? patchBefore.status : current.status;
  const targetWillBeActive =
    (targetStatus === "running" || targetStatus === "paused") &&
    (isRestoringDeleted || (current.deletedAt === null && !isActiveStatus));
  if (targetWillBeActive) {
    const otherActive = ctx.conn.db
      .prepare(
        `SELECT id FROM focus_sessions
         WHERE status IN ('running', 'paused') AND deleted_at IS NULL AND id != ?
         LIMIT 1`,
      )
      .get(current.id) as { id: string } | undefined;
    if (otherActive) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't reopen this focus timer because another focus timer is already active.",
      );
    }
  }
  if (isRestoringDeleted) {
    if (current.spaceId !== null && !ctx.getSpace(current.spaceId)) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't put this focus session back because its Space is in the Trash. Restore the Space first.",
      );
    }
    if (current.itemId !== null) {
      const itemRaw = getItemRaw(ctx, current.itemId);
      if (!itemRaw) {
        throw new B4WorkError(
          "CONFLICT",
          "Can't put this focus session back because its item is no longer in B4Work.",
        );
      }
      if (itemRaw.spaceId !== null && !ctx.getSpace(itemRaw.spaceId)) {
        throw new B4WorkError(
          "CONFLICT",
          "Can't put this focus session back because its Space is in the Trash. Restore the Space first.",
        );
      }
    }
  }
  if (patchAfter) {
    assertNoPatchConflict(current as unknown as Record<string, unknown>, patchAfter, current.label);
  }
  applyFocusSessionFieldMap(ctx, current, patchBefore);
  return null;
}

/** An agent goes on with a reply or started chat in T3 Code, whatever becomes of it here. */
function assertUnsent(ctx: CoreContext, row: EventRow): void {
  if (
    row.action === "event.undone" &&
    computeUndoChainDepth(ctx, row.seq, row.undoes_seq) % 2 === 0
  ) {
    return;
  }
  const origin = resolveRootOriginEvent(ctx, row);
  if (!origin) return;
  const { action, entity_type, entity_id, thread_id, actor_type, batch_id, summary } = origin;
  if (entity_type === "comment" && action === "comment.created") {
    if (summary.startsWith("Imported ")) return;
    const comment = getItemCommentRaw(ctx, entity_id);
    if (!comment || comment.deletedAt !== null || !chatIdOf(comment.threadId)) return;
    const title = getItemRaw(ctx, comment.itemId)?.title;
    if (
      thread_id?.startsWith(WAITING_PREFIX) ||
      (actor_type === "user" && comment.kind === "answer")
    ) {
      throw new B4WorkError(
        "CONFLICT",
        `The agent that works on "${title}" has your reply already, so you can't take it back. Write to it if something has changed.`,
      );
    }
    if (actor_type === "user" && chatIdOf(thread_id) && comment.kind === "handoff") {
      throw new B4WorkError(
        "CONFLICT",
        `An agent is already working on "${title}" in T3 Code, so you can't take the start back. Stop it in T3 Code instead.`,
      );
    }
    return;
  }

  if (entity_type === "item" && action === "item.updated" && actor_type === "user" && batch_id) {
    const siblings = ctx.conn.db
      .prepare(
        `SELECT entity_id, thread_id, summary FROM event_log
         WHERE batch_id = ? AND entity_type = 'comment' AND action = 'comment.created'`,
      )
      .all(batch_id) as Array<{ entity_id: string; thread_id: string | null; summary: string }>;
    if (siblings.length === 0) return;
    const title = getItemRaw(ctx, entity_id)?.title;
    for (const sibling of siblings) {
      if (sibling.summary.startsWith("Imported ")) continue;
      const comment = getItemCommentRaw(ctx, sibling.entity_id);
      if (
        !comment ||
        comment.deletedAt !== null ||
        comment.itemId !== entity_id ||
        !chatIdOf(comment.threadId)
      ) {
        continue;
      }
      if (sibling.thread_id?.startsWith(WAITING_PREFIX) || comment.kind === "answer") {
        throw new B4WorkError(
          "CONFLICT",
          `The agent that works on "${title}" has your reply already, so you can't take it back. Write to it if something has changed.`,
        );
      }
      if (chatIdOf(thread_id) && comment.kind === "handoff") {
        throw new B4WorkError(
          "CONFLICT",
          `An agent is already working on "${title}" in T3 Code, so you can't take the start back. Stop it in T3 Code instead.`,
        );
      }
    }
  }
}

function applyCommentPatchReverse(
  ctx: CoreContext,
  id: string,
  action: string,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): { deletedAt: string | null; noopDeletedAt?: string } {
  const current = getItemCommentRaw(ctx, id);
  if (!current) {
    throw new B4WorkError("NOT_FOUND", "That comment no longer exists.");
  }
  if (action === "comment.created") {
    // If the user already deleted the comment separately, treat undoing its creation as a safe no-op
    // (preserving deletedAt on both sides of the undo record so a later Redo never resurrects it!)
    if (current.deletedAt !== null) {
      return { deletedAt: null, noopDeletedAt: current.deletedAt };
    }
    const deletedAt = ctx.nowIso();
    applyCommentFieldMap(ctx, current, { deletedAt });
    return { deletedAt };
  }
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous state of the comment wasn't saved.",
    );
  }
  const isRestoringDeleted =
    current.deletedAt !== null && "deletedAt" in patchBefore && patchBefore.deletedAt === null;
  if (current.deletedAt !== null && !isRestoringDeleted) {
    throw new B4WorkError(
      "CONFLICT",
      "Can't undo or redo a change on a deleted comment. Undo its deletion first.",
    );
  }
  if (patchAfter) {
    const parentItemTitle = getItemRaw(ctx, current.itemId)?.title;
    assertNoPatchConflict(
      current as unknown as Record<string, unknown>,
      patchAfter,
      parentItemTitle,
    );
  }
  // Restore guard: cannot restore a comment onto a soft-deleted item or soft-deleted Space!
  if (isRestoringDeleted) {
    if (!ctx.getItem(current.itemId)) {
      throw new B4WorkError(
        "CONFLICT",
        "Can't put this comment back because its item or Space is in the Trash. Restore that first.",
      );
    }
  }
  applyCommentFieldMap(ctx, current, patchBefore);
  return { deletedAt: null };
}

// ---------------------------------------------------------------------------
// Human-Only History Redaction (Exception to Append-Only Event Log)
// ---------------------------------------------------------------------------

const ENTITY_NOUNS: Readonly<Record<string, string>> = {
  item: "Item",
  comment: "Comment",
  page: "Page",
  space: "Space",
  list: "List",
  lists: "Lists",
  project: "List",
  projects: "Lists",
  habit: "Habit",
  habits: "Habits",
  habit_entries: "Habit log",
  cycle: "Cycle",
  label: "Label",
  status: "Status",
  field_def: "Custom field",
  focus_session: "Focus session",
  proposal: "Approval",
  standing_order: "Auto-approval rule",
  pin: "Pinned entry",
  smart_view: "View",
  page_template: "Page template",
  module: "Module",
  preset: "Preset",
  routine: "Routine",
  backup: "Backup",
  today: "Today",
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function buildRedactedSummary(
  row: Pick<EventRow, "action" | "entity_type">,
  patchBefore: Record<string, unknown> | null,
  patchAfter: Record<string, unknown> | null,
): string {
  if (
    (row.action.endsWith(".updated") || row.action === "event.undone") &&
    (patchBefore || patchAfter)
  ) {
    const labels: string[] = [];
    const pushLabel = (label: string) => {
      if (!labels.includes(label)) labels.push(label);
    };
    const keys = new Set([...Object.keys(patchBefore ?? {}), ...Object.keys(patchAfter ?? {})]);
    for (const key of keys) {
      if (key === "settings") {
        const beforeSettings = isPlainRecord(patchBefore?.settings) ? patchBefore.settings : {};
        const afterSettings = isPlainRecord(patchAfter?.settings) ? patchAfter.settings : {};
        for (const sub of new Set([
          ...Object.keys(beforeSettings),
          ...Object.keys(afterSettings),
        ])) {
          const subLabel = FIELD_LABELS[sub];
          if (subLabel && !NOT_IN_HISTORY.has(sub)) pushLabel(subLabel);
        }
      } else if (key === "fields") {
        pushLabel("Custom fields");
      } else if (key === "meta") {
        pushLabel("Links");
      } else if (key === "completedAt") {
        if (!patchAfter || !("statusId" in patchAfter)) pushLabel("State");
      } else if (key === "archivedAt") {
        pushLabel("State");
      } else {
        const label = FIELD_LABELS[key];
        if (label && !NOT_IN_HISTORY.has(key)) pushLabel(label);
      }
    }
    if (labels.length === 1 && labels[0]) return `${labels[0]} changed`;
    if (labels.length === 2 && labels[0] && labels[1]) {
      return `${labels[0]} and ${labels[1]} changed`;
    }
    if (labels.length > 2 && labels[0] && labels[1]) {
      return `${labels[0]}, ${labels[1]} and ${countOf(labels.length - 2, "more field")} changed`;
    }
  }

  const noun = ENTITY_NOUNS[row.entity_type] ?? "History entry";
  if (row.action === "comment.created") return "Comment added";
  if (row.action === "habit.logged") return "Habit logged";
  if (row.action === "event.undone") return "Change undone";
  if (row.action.endsWith(".created")) return `${noun} created`;
  if (row.action.endsWith(".deleted")) return `${noun} deleted`;
  if (row.action.endsWith(".restored")) return `${noun} restored`;
  return `${noun} changed`;
}

const SNAPSHOT_CREATION_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  item: ["item.created"],
  comment: ["comment.created"],
  page: ["page.created"],
  space: ["space.created"],
  list: ["list.created", "project.created"],
  project: ["project.created"],
  habit: ["habit.created"],
  cycle: ["cycle.created"],
  focus_session: ["focus.started", "focus.logged_manual", "focus.imported"],
  page_template: ["page_template.created"],
  smart_view: ["smart_view.created"],
  label: ["label.created"],
  field_def: ["field_def.created"],
  status: ["status.created"],
};

const NESTED_SCRUB_KEYS = new Set(["fields", "settings", "meta"]);
const SUMMARY_TEXT_KEYS = new Set(["title", "name", "body", "label"]);

function matchesContentMdValue(targetVal: unknown, refVal: unknown): boolean {
  if (isTextEdit(refVal)) {
    if (typeof targetVal === "string") return hashText(targetVal) === refVal.sha256;
    if (isTextEdit(targetVal)) {
      return targetVal.sha256 === refVal.sha256 || deepEqual(targetVal, refVal);
    }
    return false;
  }
  if (typeof refVal === "string") {
    if (typeof targetVal === "string") return targetVal === refVal;
    if (isTextEdit(targetVal)) return targetVal.sha256 === hashText(refVal);
    return false;
  }
  return false;
}

function scrubMatchingPatchFields(
  targetPatch: Record<string, unknown>,
  refPatches: ReadonlyArray<Record<string, unknown>>,
  candidateFiles: Set<string>,
): { nextPatch: Record<string, unknown>; changed: boolean; scrubbedSummaryField: boolean } {
  const nextPatch: Record<string, unknown> = { ...targetPatch };
  let changed = false;
  let scrubbedSummaryField = false;

  for (const refPatch of refPatches) {
    for (const [key, refVal] of Object.entries(refPatch)) {
      if (!(key in nextPatch) || nextPatch[key] === undefined) continue;
      if (key === "contentMd" && matchesContentMdValue(nextPatch.contentMd, refVal)) {
        const cur = nextPatch.contentMd;
        extractStoredFileNames(typeof cur === "string" ? cur : JSON.stringify(cur), candidateFiles);
        nextPatch.contentMd = undefined;
        changed = true;
      } else if (
        NESTED_SCRUB_KEYS.has(key) &&
        isPlainRecord(refVal) &&
        isPlainRecord(nextPatch[key])
      ) {
        const nextSub: Record<string, unknown> = { ...nextPatch[key] };
        let subChanged = false;
        for (const [subKey, subVal] of Object.entries(refVal)) {
          if (
            subKey in nextSub &&
            nextSub[subKey] !== undefined &&
            deepEqual(nextSub[subKey], subVal)
          ) {
            extractStoredFileNames(
              typeof subVal === "string" ? subVal : JSON.stringify(subVal),
              candidateFiles,
            );
            nextSub[subKey] = undefined;
            subChanged = true;
          }
        }
        if (subChanged) {
          const remaining = Object.entries(nextSub).filter(([, v]) => v !== undefined);
          nextPatch[key] = remaining.length > 0 ? Object.fromEntries(remaining) : undefined;
          changed = true;
        }
      } else if (deepEqual(nextPatch[key], refVal)) {
        extractStoredFileNames(
          typeof refVal === "string" ? refVal : JSON.stringify(refVal),
          candidateFiles,
        );
        nextPatch[key] = undefined;
        changed = true;
        if (SUMMARY_TEXT_KEYS.has(key)) {
          scrubbedSummaryField = true;
        }
      }
    }
  }

  return { nextPatch, changed, scrubbedSummaryField };
}

function serializeScrubbedPatch(patch: Record<string, unknown> | null): string | null {
  if (!patch) return null;
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? JSON.stringify(Object.fromEntries(entries)) : null;
}

/**
 * Permanently erases stored text/patches from a single history event while keeping the row,
 * its sequence number (`seq`), actor, timestamp, and audit continuity intact.
 * Strictly human-only. Also cleans matching hidden fields in the entity's creation snapshot,
 * linked `event.undone` rows, matching non-current `page_revisions`, soft-deleted comments and
 * focus sessions, and any now-unreferenced uploaded files.
 */
export function redactEvent(
  ctx: CoreContext,
  eventId: string,
  options: MutationOptions = {},
): RedactEventResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can remove details from history");
  }

  const candidateFiles = new Set<string>();

  const event = withSecureDelete(ctx.conn, () =>
    ctx.conn.transaction(() => {
      const row = ctx.conn.db
        .prepare("SELECT * FROM event_log WHERE id = ?")
        .get(eventId) as unknown as EventRow | undefined;
      if (!row) {
        throw new B4WorkError("NOT_FOUND", "That history entry doesn't exist.");
      }
      if (row.redacted_at !== null) {
        throw new B4WorkError("CONFLICT", "Details were already removed from this history entry");
      }

      extractStoredFileNames(row.summary, candidateFiles);
      extractStoredFileNames(row.patch_before_json, candidateFiles);
      extractStoredFileNames(row.patch_after_json, candidateFiles);

      const patchBefore = row.patch_before_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_before_json, null)
        : null;
      const patchAfter = row.patch_after_json
        ? safeJsonParse<Record<string, unknown> | null>(row.patch_after_json, null)
        : null;

      const redactedSummary = buildRedactedSummary(row, patchBefore, patchAfter);
      const redactedAt = ctx.nowIso();

      ctx.conn.db
        .prepare(
          `UPDATE event_log
         SET summary = ?, patch_before_json = NULL, patch_after_json = NULL, redacted_at = ?
         WHERE id = ?`,
        )
        .run(redactedSummary, redactedAt, eventId);

      // Creation events store full snapshots in `patch_after_json` that aren't displayed as field
      // diffs in the History UI. If this redacted event replaced (or undid) a value that came
      // directly from the entity's creation snapshot, scrub that hidden field from the creation
      // event too so the erased secret does not linger invisibly in `event_log`.
      const creationActions = SNAPSHOT_CREATION_ACTIONS[row.entity_type];
      const snapshotRefPatches = [
        ...(isPlainRecord(patchBefore) ? [patchBefore] : []),
        ...(row.action === "event.undone" && isPlainRecord(patchAfter) ? [patchAfter] : []),
      ];
      if (creationActions && snapshotRefPatches.length > 0) {
        const placeholders = creationActions.map(() => "?").join(", ");
        const createdRows = ctx.conn.db
          .prepare(
            `SELECT * FROM event_log
           WHERE entity_type = ? AND entity_id = ? AND action IN (${placeholders}) AND seq < ?
             AND redacted_at IS NULL AND patch_after_json IS NOT NULL`,
          )
          .all(
            row.entity_type,
            row.entity_id,
            ...creationActions,
            row.seq,
          ) as unknown as EventRow[];

        for (const created of createdRows) {
          const createdAfter = created.patch_after_json
            ? safeJsonParse<Record<string, unknown> | null>(created.patch_after_json, null)
            : null;
          if (!createdAfter) continue;

          const { nextPatch, changed, scrubbedSummaryField } = scrubMatchingPatchFields(
            createdAfter,
            snapshotRefPatches,
            candidateFiles,
          );
          if (changed) {
            let nextSummary = created.summary;
            if (scrubbedSummaryField) {
              extractStoredFileNames(created.summary, candidateFiles);
              nextSummary = buildRedactedSummary(created, null, null);
            }
            ctx.conn.db
              .prepare("UPDATE event_log SET summary = ?, patch_after_json = ? WHERE id = ?")
              .run(nextSummary, serializeScrubbedPatch(nextPatch), created.id);
          }
        }
      }

      // Scrub matching redacted values and summaries in paired undo/redo chain rows
      // (`WHERE undoes_seq = cur.seq` and `WHERE seq = cur.undoes_seq`) so erased secrets
      // do not survive in an undo or redo mirror of the redacted event.
      const linkedRefPatches = [
        ...(isPlainRecord(patchBefore) ? [patchBefore] : []),
        ...(isPlainRecord(patchAfter) ? [patchAfter] : []),
      ];
      const rowBaseSummary = row.summary.replace(/^(?:Undid|Redid):\s+/, "");
      const redactedBaseSummary = redactedSummary.replace(/^(?:Undid|Redid):\s+/, "");
      const visitedSeqs = new Set<number>([row.seq]);
      const queue: EventRow[] = [row];
      const linkedRows: EventRow[] = [];
      const selectLinkedStmt = ctx.conn.db.prepare(
        `SELECT * FROM event_log
       WHERE undoes_seq = ? OR (? IS NOT NULL AND seq = ?)`,
      );

      while (queue.length > 0 && visitedSeqs.size < 64) {
        const cur = queue.shift();
        if (!cur) break;
        const neighbors = selectLinkedStmt.all(
          cur.seq,
          cur.undoes_seq,
          cur.undoes_seq,
        ) as unknown as EventRow[];
        for (const neighbor of neighbors) {
          if (visitedSeqs.has(neighbor.seq)) continue;
          visitedSeqs.add(neighbor.seq);
          queue.push(neighbor);
          if (neighbor.redacted_at === null) {
            linkedRows.push(neighbor);
          }
        }
      }

      for (const linked of linkedRows) {
        const linkedBefore = linked.patch_before_json
          ? safeJsonParse<Record<string, unknown> | null>(linked.patch_before_json, null)
          : null;
        const linkedAfter = linked.patch_after_json
          ? safeJsonParse<Record<string, unknown> | null>(linked.patch_after_json, null)
          : null;
        const hadPatch = Boolean(
          (isPlainRecord(linkedBefore) && Object.keys(linkedBefore).length > 0) ||
            (isPlainRecord(linkedAfter) && Object.keys(linkedAfter).length > 0),
        );

        let beforeResult = {
          nextPatch: linkedBefore,
          changed: false,
          scrubbedSummaryField: false,
        };
        if (isPlainRecord(linkedBefore) && linkedRefPatches.length > 0) {
          const res = scrubMatchingPatchFields(linkedBefore, linkedRefPatches, candidateFiles);
          beforeResult = {
            nextPatch: res.nextPatch,
            changed: res.changed,
            scrubbedSummaryField: res.scrubbedSummaryField,
          };
        }

        let afterResult = {
          nextPatch: linkedAfter,
          changed: false,
          scrubbedSummaryField: false,
        };
        if (isPlainRecord(linkedAfter) && linkedRefPatches.length > 0) {
          const res = scrubMatchingPatchFields(linkedAfter, linkedRefPatches, candidateFiles);
          afterResult = {
            nextPatch: res.nextPatch,
            changed: res.changed,
            scrubbedSummaryField: res.scrubbedSummaryField,
          };
        }

        const linkedPrefixMatch = /^(Undid|Redid):\s+/.exec(linked.summary);
        const linkedBaseSummary = linked.summary.replace(/^(?:Undid|Redid):\s+/, "");
        const summaryMatchesRedacted =
          linkedBaseSummary === rowBaseSummary ||
          beforeResult.scrubbedSummaryField ||
          afterResult.scrubbedSummaryField;

        if (!beforeResult.changed && !afterResult.changed && !summaryMatchesRedacted) {
          continue;
        }

        const nextBeforeJson = beforeResult.changed
          ? serializeScrubbedPatch(beforeResult.nextPatch)
          : linked.patch_before_json;
        const nextAfterJson = afterResult.changed
          ? serializeScrubbedPatch(afterResult.nextPatch)
          : linked.patch_after_json;

        let nextSummary = linked.summary;
        if (summaryMatchesRedacted) {
          extractStoredFileNames(linked.summary, candidateFiles);
          if (linked.action === "event.undone" && linkedPrefixMatch?.[1]) {
            nextSummary = `${linkedPrefixMatch[1]}: ${redactedBaseSummary}`;
          } else {
            nextSummary = buildRedactedSummary(linked, linkedBefore, linkedAfter);
          }
        }

        const fullyScrubbed = hadPatch && nextBeforeJson === null && nextAfterJson === null;
        ctx.conn.db
          .prepare(
            `UPDATE event_log
           SET summary = ?, patch_before_json = ?, patch_after_json = ?, redacted_at = ?
           WHERE id = ?`,
          )
          .run(
            nextSummary,
            nextBeforeJson,
            nextAfterJson,
            fullyScrubbed ? redactedAt : null,
            linked.id,
          );
      }

      // For page creations, edits, and undo/redo entries, also remove any older (non-current)
      // page_revisions row that still holds the redacted text/title.
      if (
        row.entity_type === "page" &&
        (row.action === "page.updated" ||
          row.action === "page.created" ||
          row.action === "event.undone")
      ) {
        const pageRow = ctx.conn.db
          .prepare("SELECT version, title, content_md FROM pages WHERE id = ?")
          .get(row.entity_id) as { version: number; title: string; content_md: string } | undefined;
        if (pageRow) {
          const olderRevs = ctx.conn.db
            .prepare(
              "SELECT id, version, title, content_md FROM page_revisions WHERE page_id = ? AND version < ?",
            )
            .all(row.entity_id, pageRow.version) as Array<{
            id: string;
            version: number;
            title: string;
            content_md: string;
          }>;
          const delRev = ctx.conn.db.prepare("DELETE FROM page_revisions WHERE id = ?");
          for (const rev of olderRevs) {
            // Never delete a revision whose text and title already match the current live page
            // (for example, after an undo/redo bumped pages.version without writing a new revision).
            if (rev.title === pageRow.title && rev.content_md === pageRow.content_md) continue;
            const matchesCreated = row.action === "page.created" && rev.version === 1;
            const matchesContent =
              matchesContentMdValue(rev.content_md, patchBefore?.contentMd) ||
              matchesContentMdValue(rev.content_md, patchAfter?.contentMd);
            const matchesTitle =
              (typeof patchBefore?.title === "string" && rev.title === patchBefore.title) ||
              (typeof patchAfter?.title === "string" && rev.title === patchAfter.title);
            if (matchesCreated || matchesContent || matchesTitle) {
              extractStoredFileNames(rev.title, candidateFiles);
              extractStoredFileNames(rev.content_md, candidateFiles);
              delRev.run(rev.id);
            }
          }
        }
      }

      // If redacting ANY comment event whose comment is already soft-deleted, hard-delete the
      // soft-deleted comment row so its text cannot linger in item_comments / item_comments_fts.
      if (row.entity_type === "comment") {
        const deletedComment = ctx.conn.db
          .prepare("SELECT id, body FROM item_comments WHERE id = ? AND deleted_at IS NOT NULL")
          .get(row.entity_id) as { id: string; body: string } | undefined;
        if (deletedComment) {
          extractStoredFileNames(deletedComment.body, candidateFiles);
          ctx.conn.db.prepare("DELETE FROM item_comments WHERE id = ?").run(deletedComment.id);
          ctx.conn.db.exec("INSERT INTO item_comments_fts(item_comments_fts) VALUES('optimize');");
        }
      }

      // If redacting ANY focus_session event whose session is already soft-deleted, hard-delete the
      // soft-deleted focus session row so its label/note cannot linger in focus_sessions.
      if (row.entity_type === "focus_session") {
        const deletedFocus = ctx.conn.db
          .prepare(
            "SELECT id, label, note FROM focus_sessions WHERE id = ? AND deleted_at IS NOT NULL",
          )
          .get(row.entity_id) as { id: string; label: string; note: string } | undefined;
        if (deletedFocus) {
          extractStoredFileNames(deletedFocus.label, candidateFiles);
          extractStoredFileNames(deletedFocus.note, candidateFiles);
          ctx.conn.db.prepare("DELETE FROM focus_sessions WHERE id = ?").run(deletedFocus.id);
        }
      }

      const updatedRow = ctx.conn.db
        .prepare("SELECT * FROM event_log WHERE id = ?")
        .get(eventId) as unknown as EventRow;
      return mapEventRow(updatedRow, getActiveUndoneSeqs(ctx));
    }),
  );

  const deletedFiles = cleanupUnreferencedFiles(ctx.conn.db, ctx.filesDir, candidateFiles);
  scrubSqliteStorage(ctx.conn);
  const backupAwareness = readBackupAwareness(ctx.conn.db, ctx.conn.dbPath);

  return {
    event,
    deletedFiles,
    ...backupAwareness,
  };
}
