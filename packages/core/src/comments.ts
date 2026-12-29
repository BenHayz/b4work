import { randomUUID } from "node:crypto";
import {
  type ActorType,
  type CreateItemCommentInput,
  formatOpenQuestionsNote,
  getCommentEditBlockReason,
  type Item,
  type ItemComment,
  type ItemCommentKind,
  type ItemTimelineEntry,
  type ItemTimelineResponse,
  isSilentAgentReturn,
  MAX_OPEN_QUESTIONS,
  type ReplyToItemInput,
  type ReplyToItemResult,
  readHandedIn,
  readStoredOpenQuestions,
  type StoredOpenQuestion,
  T3_THREAD_PREFIX,
  type UpdateItemCommentInput,
} from "@b4work/contracts";
import { isClosed, recordAgentSign } from "./agentActivity.ts";
import { isWaitingNoteFromUserAnswer, recordAgentItemRead } from "./agentReads.ts";
import {
  type AgentSpaceScope,
  type CoreContext,
  DEFAULT_ACTOR,
  type ItemUpdateEffects,
  type MutationOptions,
} from "./context.ts";
import { assertStillVersion, B4WorkError } from "./errors.ts";
import { resolveItemSpaceAtEvent, toHistoryEntries } from "./fieldChanges.ts";
import { resolveEntityId } from "./ids.ts";
import { getItemChats, WAITING_PREFIX, waitingChatIdOf } from "./itemChats.ts";
import { isTakenByAnother } from "./itemOwnership.ts";
import {
  type EventRow,
  type ItemCommentRow,
  mapEventRow,
  mapItemCommentRow,
  toIdRange,
} from "./mappers.ts";
import { assertSpaceNotArchivedForAgent } from "./spaces.ts";
import { getT3Settings } from "./t3Settings.ts";
import { getActiveUndoneSeqs } from "./undoState.ts";

export function getItemCommentRaw(ctx: CoreContext, id: string): ItemComment | null {
  const row = ctx.conn.db.prepare("SELECT * FROM item_comments WHERE id = ?").get(id) as unknown as
    | ItemCommentRow
    | undefined;
  return row ? mapItemCommentRow(row) : null;
}

export function applyCommentFieldMap(
  ctx: CoreContext,
  existing: ItemComment,
  fields: Record<string, unknown>,
): ItemComment {
  const nextDeletedAt =
    fields.deletedAt !== undefined ? (fields.deletedAt as string | null) : existing.deletedAt;
  const nextBody = fields.body !== undefined ? String(fields.body) : existing.body;
  const nextEditedAt =
    fields.editedAt !== undefined ? (fields.editedAt as string | null) : existing.editedAt;
  const now = ctx.nowIso();

  ctx.conn.db
    .prepare(
      `UPDATE item_comments
       SET body = ?, deleted_at = ?, edited_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(nextBody, nextDeletedAt, nextEditedAt, now, existing.id);

  return {
    ...existing,
    body: nextBody,
    deletedAt: nextDeletedAt,
    editedAt: nextEditedAt,
    updatedAt: now,
  };
}

function resolveCommentAnchor(
  ctx: CoreContext,
  itemId: string,
  beforeId: string,
): { created_at: string; rowid: number } {
  const trimmed = beforeId.trim();
  if (!trimmed) {
    throw new B4WorkError("VALIDATION", "Give a comment ID to load earlier comments.");
  }
  // Do not require deleted_at IS NULL so paging past a comment deleted in another tab still works.
  const exact = ctx.conn.db
    .prepare("SELECT created_at, rowid FROM item_comments WHERE item_id = ? AND id = ?")
    .get(itemId, trimmed) as { created_at: string; rowid: number } | undefined;
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  if (/^[0-9a-f-]{6,36}$/.test(lower)) {
    const [from, before] = toIdRange(lower);
    const matches = ctx.conn.db
      .prepare(
        "SELECT id, created_at, rowid FROM item_comments WHERE item_id = ? AND id >= ? AND id < ? LIMIT 2",
      )
      .all(itemId, from, before) as Array<{ id: string; created_at: string; rowid: number }>;
    if (matches.length === 1 && matches[0]) {
      return { created_at: matches[0].created_at, rowid: matches[0].rowid };
    }
    if (matches.length > 1) {
      throw new B4WorkError(
        "VALIDATION",
        `More than one comment starts with "${trimmed}". Give more of its ID.`,
      );
    }
  }
  throw new B4WorkError("NOT_FOUND", `Comment not found on item: ${trimmed}`);
}

export function listItemComments(
  ctx: CoreContext,
  itemId: string,
  options: { limit?: number; beforeId?: string } = {},
): ItemComment[] {
  const item = ctx.getItem(itemId);
  if (!item) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  }
  const limit = Math.max(1, Math.min(options.limit ?? 100, 201));
  // Select the NEWEST `limit` comments (optionally strictly before `beforeId`) then reverse to
  // chronological ASC so long threads never hide recent replies and backward paging is gapless.
  const rows = (options.beforeId !== undefined
    ? (() => {
        const anchor = resolveCommentAnchor(ctx, itemId, options.beforeId);
        return ctx.conn.db
          .prepare(
            `SELECT * FROM item_comments
               WHERE item_id = ? AND deleted_at IS NULL
                 AND (created_at < ? OR (created_at = ? AND rowid < ?))
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?`,
          )
          .all(itemId, anchor.created_at, anchor.created_at, anchor.rowid, limit);
      })()
    : ctx.conn.db
        .prepare(
          `SELECT * FROM item_comments
             WHERE item_id = ? AND deleted_at IS NULL
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
        )
        .all(itemId, limit)) as unknown as ItemCommentRow[];
  return rows.reverse().map(mapItemCommentRow);
}

export function listAllItemCommentsForExport(ctx: CoreContext): ItemComment[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT c.*
       FROM item_comments c
       INNER JOIN items i ON i.id = c.item_id
       LEFT JOIN spaces s ON s.id = i.space_id
       WHERE c.deleted_at IS NULL
         AND i.deleted_at IS NULL
         AND (i.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY c.created_at ASC, c.rowid ASC`,
    )
    .all() as unknown as ItemCommentRow[];
  return rows.map(mapItemCommentRow);
}

export interface GetItemTimelineOptions {
  eventLimit?: number;
  commentLimit?: number;
  commentsBefore?: string;
  eventsBefore?: number;
  agentSpaceScope?: AgentSpaceScope;
}

function isSpaceVisibleInScope(spaceId: string | null, scope: AgentSpaceScope): boolean {
  return spaceId === null ? scope.allowsGlobal : scope.allowedSpaceIds.includes(spaceId);
}

function isTimelineEventVisibleToAgent(
  ctx: CoreContext,
  itemId: string,
  event: ReturnType<typeof mapEventRow>,
  scope: AgentSpaceScope,
): boolean {
  const spaceLookupEvent =
    event.entityType === "item"
      ? event
      : { ...event, entityType: "item", entityId: itemId, patchBefore: null, patchAfter: null };
  const { spaceBefore, spaceAfter } = resolveItemSpaceAtEvent(ctx, spaceLookupEvent);
  if (!isSpaceVisibleInScope(spaceBefore, scope) || !isSpaceVisibleInScope(spaceAfter, scope)) {
    return false;
  }
  for (const patch of [event.patchBefore, event.patchAfter]) {
    if (!patch) continue;
    if (Array.isArray(patch.blockedByIds)) {
      for (const rawId of patch.blockedByIds) {
        if (typeof rawId !== "string") continue;
        const row = ctx.conn.db.prepare("SELECT space_id FROM items WHERE id = ?").get(rawId) as
          | { space_id: string | null }
          | undefined;
        if (row && !isSpaceVisibleInScope(row.space_id, scope)) return false;
      }
    }
    if (Array.isArray(patch.labelIds)) {
      for (const rawId of patch.labelIds) {
        if (typeof rawId !== "string") continue;
        const row = ctx.conn.db.prepare("SELECT space_id FROM labels WHERE id = ?").get(rawId) as
          | { space_id: string | null }
          | undefined;
        if (row && row.space_id !== null && !isSpaceVisibleInScope(row.space_id, scope)) {
          return false;
        }
      }
    }
    if (typeof patch.cycleId === "string") {
      const row = ctx.conn.db
        .prepare("SELECT space_id FROM cycles WHERE id = ?")
        .get(patch.cycleId) as { space_id: string } | undefined;
      if (row && !isSpaceVisibleInScope(row.space_id, scope)) return false;
    }
    if (typeof patch.statusId === "string") {
      const row = ctx.conn.db
        .prepare("SELECT space_id FROM statuses WHERE id = ?")
        .get(patch.statusId) as { space_id: string } | undefined;
      if (row && !isSpaceVisibleInScope(row.space_id, scope)) return false;
    }
  }
  return true;
}

export function getItemTimeline(
  ctx: CoreContext,
  itemId: string,
  options: GetItemTimelineOptions = {},
): ItemTimelineResponse {
  const item = ctx.getItem(itemId);
  if (!item) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  }

  const eventLimit = Math.max(0, Math.min(options.eventLimit ?? 50, 100));
  const commentLimit = Math.max(0, Math.min(options.commentLimit ?? 100, 200));

  const totalComments = (
    ctx.conn.db
      .prepare("SELECT COUNT(*) AS cnt FROM item_comments WHERE item_id = ? AND deleted_at IS NULL")
      .get(itemId) as { cnt: number }
  ).cnt;

  let comments: ItemComment[] = [];
  let hasMoreComments = false;
  if (commentLimit > 0) {
    const fetched = listItemComments(ctx, itemId, {
      limit: commentLimit + 1,
      beforeId: options.commentsBefore,
    });
    hasMoreComments = fetched.length > commentLimit;
    comments = hasMoreComments ? fetched.slice(-commentLimit) : fetched;
  }

  // Filter pure position-only drag reorders directly in SQL so arbitrarily many reorders can
  // never hide real edits or break `hasMoreEvents`, and include `comment.updated` edits (and
  // their undo/redo entries) for comments on this item.
  let eventEntries: Array<Extract<ItemTimelineEntry, { entryType: "event" }>> = [];
  let hasMoreEvents = false;
  if (eventLimit > 0) {
    const undoneSeqs = getActiveUndoneSeqs(ctx);
    const beforeSeq = options.eventsBefore ?? null;
    const rows = ctx.conn.db
      .prepare(
        `SELECT * FROM (
           SELECT e.*
           FROM event_log e
           WHERE e.entity_type = 'item' AND e.entity_id = :itemId
             AND (:beforeSeq IS NULL OR e.seq < :beforeSeq)
             AND NOT (
               e.action = 'item.updated'
               AND e.patch_after_json IS NOT NULL
               AND json_type(e.patch_after_json) = 'object'
               AND (
                 json_type(e.patch_after_json, '$.position') IS NOT NULL
                 OR json_type(e.patch_after_json, '$.siblingPosition') IS NOT NULL
               )
               AND NOT EXISTS (
                 SELECT 1 FROM json_each(e.patch_after_json)
                 WHERE key NOT IN ('position', 'siblingPosition', 'updatedAt', 'version')
               )
             )
           UNION ALL
           SELECT e.*
           FROM item_comments c
           CROSS JOIN event_log e
             ON e.entity_type = 'comment' AND e.entity_id = c.id
           WHERE c.item_id = :itemId
             AND (:hideDeletedComments = 0 OR c.deleted_at IS NULL)
             AND (:beforeSeq IS NULL OR e.seq < :beforeSeq)
             AND (
               e.action = 'comment.updated'
               OR (
                 e.action = 'event.undone'
                 AND (
                   json_type(e.patch_before_json, '$.body') IS NOT NULL
                   OR json_type(e.patch_after_json, '$.body') IS NOT NULL
                   OR (e.redacted_at IS NOT NULL AND e.summary LIKE 'Comment%')
                 )
               )
             )
         )
         ORDER BY seq DESC
         LIMIT :limitPlusOne`,
      )
      .all({
        itemId,
        beforeSeq,
        hideDeletedComments: options.agentSpaceScope ? 1 : 0,
        limitPlusOne: eventLimit + 1,
      }) as unknown as EventRow[];

    hasMoreEvents = rows.length > eventLimit;
    const rawKeptEvents = rows
      .slice(0, eventLimit)
      .map((r) => mapEventRow(r, undoneSeqs))
      .reverse();
    const keptEvents = options.agentSpaceScope
      ? rawKeptEvents.filter((ev) =>
          isTimelineEventVisibleToAgent(
            ctx,
            itemId,
            ev,
            options.agentSpaceScope as AgentSpaceScope,
          ),
        )
      : rawKeptEvents;

    eventEntries = toHistoryEntries(
      ctx,
      keptEvents,
      options.agentSpaceScope ? { agentSpaceScope: options.agentSpaceScope } : undefined,
    ).map(
      (event): Extract<ItemTimelineEntry, { entryType: "event" }> => ({
        entryType: "event",
        id: event.id,
        seq: event.seq,
        createdAt: event.createdAt,
        actorType: event.actorType,
        actorId: event.actorId,
        batchId: event.batchId,
        threadId: event.threadId,
        action: event.action,
        summary: event.summary,
        changes: event.changes,
        isUndone: event.isUndone,
        undoable: event.undoable,
        ...(event.redacted ? { redacted: true } : {}),
        hasDetails: event.hasDetails,
      }),
    );
  }

  const commentEntries: Array<Extract<ItemTimelineEntry, { entryType: "comment" }>> = comments.map(
    (c) => ({
      entryType: "comment",
      id: c.id,
      createdAt: c.createdAt,
      actorType: c.actorType,
      actorId: c.actorId,
      threadId: c.threadId,
      comment: c,
    }),
  );

  // Merge chronologically; deterministic tie-break: event (rank 0) before comment (rank 1)
  const indexed: Array<{ entry: ItemTimelineEntry; order: number }> = [
    ...eventEntries.map((entry, idx) => ({ entry, order: idx })),
    ...commentEntries.map((entry, idx) => ({ entry, order: idx })),
  ];
  indexed.sort((a, b) => {
    if (a.entry.createdAt !== b.entry.createdAt) {
      return a.entry.createdAt < b.entry.createdAt ? -1 : 1;
    }
    const rankA = a.entry.entryType === "event" ? 0 : 1;
    const rankB = b.entry.entryType === "event" ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    return a.order - b.order;
  });

  return {
    itemId,
    comments,
    entries: indexed.map((x) => x.entry),
    commentCount: totalComments,
    hasMoreComments,
    eventCount: eventEntries.length,
    hasMoreEvents,
  };
}

export function createItemComment(
  ctx: CoreContext,
  input: CreateItemCommentInput,
  options: MutationOptions = {},
): ItemComment {
  const actor = options.actor ?? DEFAULT_ACTOR;
  const kind: ItemCommentKind = input.kind ?? "note";

  // Anti-impersonation invariant: agents may NEVER forge human "answer" or "approved" entries!
  if (actor.type === "agent" && (kind === "answer" || kind === "approved")) {
    throw new B4WorkError("FORBIDDEN", `Agents cannot post comments with kind "${kind}"`);
  }

  return ctx.conn.transaction(() => {
    const item = ctx.getItem(input.itemId);
    if (!item) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${input.itemId}`);
    }
    if (actor.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(item.spaceId);
      assertSpaceNotArchivedForAgent(ctx, item.spaceId, options);
    }

    // When an agent resumes by posting a comment on an item still showing the user's answer
    // text (e.g. "June") in waitingNote, clear that stale human text in the same batch —
    // unless another chat owns the item (comments from another chat are still allowed without
    // wiping the owning chat's waitingNote).
    if (
      actor.type === "agent" &&
      isWaitingNoteFromUserAnswer(ctx, item) &&
      !isTakenByAnother(ctx, item, {
        agentRef: null,
        actorId: actor.id,
        threadId: options.threadId ?? null,
      })
    ) {
      ctx.updateItem(item.id, { waitingNote: null }, options);
    }

    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getItemCommentRaw(ctx, candidate)),
      "comment",
    );
    const now = ctx.nowIso();
    const body = input.body.trim();
    if (!body) {
      throw new B4WorkError("VALIDATION", "Write a comment first.");
    }
    const threadId = options.threadId ?? null;

    ctx.conn.db
      .prepare(
        `INSERT INTO item_comments
          (id, item_id, actor_type, actor_id, kind, body, thread_id, deleted_at, edited_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(id, item.id, actor.type, actor.id, kind, body, threadId, now, now);

    if (actor.type === "agent") {
      recordAgentItemRead(ctx, item.id, actor.id);
    }

    const comment: ItemComment = {
      id,
      itemId: item.id,
      actorType: actor.type,
      actorId: actor.id,
      kind,
      body,
      threadId,
      deletedAt: null,
      editedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const preview = body.length > 60 ? `${body.slice(0, 57)}...` : body;
    const verb =
      kind === "question"
        ? "Asked on"
        : kind === "answer"
          ? "Replied on"
          : kind === "approved"
            ? "Approved"
            : kind === "handoff"
              ? "Handed off"
              : "Commented on";

    ctx.recordEvent({
      options,
      action: "comment.created",
      entityType: "comment",
      entityId: id,
      summary: `${verb} "${item.title}": ${preview}`,
      patchBefore: null,
      patchAfter: comment as unknown as Record<string, unknown>,
    });

    if (actor.type === "agent") {
      recordAgentSign(ctx, item.id, options);
    }

    return comment;
  });
}

/**
 * Human-only comment edit with optimistic concurrency, `editedAt` tracking, and reversible
 * before/after History. Only the user's own comments that haven't been delivered to or queued for
 * an agent in T3 Code may be changed.
 */
export function updateItemComment(
  ctx: CoreContext,
  input: UpdateItemCommentInput,
  options: MutationOptions = {},
): ItemComment {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can edit item comments");
  }

  return ctx.conn.transaction(() => {
    const existing = getItemCommentRaw(ctx, input.id);
    if (!existing || existing.deletedAt !== null) {
      throw new B4WorkError("NOT_FOUND", `Comment not found: ${input.id}`);
    }
    if (input.itemId && existing.itemId !== input.itemId) {
      throw new B4WorkError("NOT_FOUND", `Comment not found on item: ${input.id}`);
    }
    const item = ctx.getItem(existing.itemId);
    if (!item) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${existing.itemId}`);
    }

    const blockReason = getCommentEditBlockReason(existing);
    if (blockReason) {
      throw new B4WorkError(existing.actorType !== "user" ? "FORBIDDEN" : "CONFLICT", blockReason);
    }

    if (
      (input.expectedBody !== undefined && existing.body !== input.expectedBody) ||
      (input.expectedUpdatedAt !== undefined && existing.updatedAt !== input.expectedUpdatedAt)
    ) {
      throw new B4WorkError("CONFLICT", "This comment was changed in another window.", {
        comment: existing,
      });
    }

    const body = input.body.trim();
    if (!body) {
      throw new B4WorkError("VALIDATION", "Write a comment first.");
    }
    if (body === existing.body) {
      return existing;
    }

    const editedAt = ctx.nowIso();
    const updated = applyCommentFieldMap(ctx, existing, { body, editedAt });

    ctx.recordEvent({
      options,
      action: "comment.updated",
      entityType: "comment",
      entityId: existing.id,
      summary: `Edited comment on "${item.title}"`,
      patchBefore: { body: existing.body, editedAt: existing.editedAt },
      patchAfter: { body, editedAt },
    });

    return updated;
  });
}

/**
 * Internal helper used by B4Work JSON importer to preserve historical comment actor/timestamps
 * while recording the reversible `comment.created` event under the human importer's batch!
 */
export function insertImportedComment(
  ctx: CoreContext,
  params: {
    id?: string;
    itemId: string;
    actorType: ActorType;
    actorId: string;
    kind: ItemCommentKind;
    body: string;
    threadId: string | null;
    createdAt?: string;
    editedAt?: string | null;
  },
  options: MutationOptions = {},
): ItemComment {
  return ctx.conn.transaction(() => {
    const item = ctx.getItem(params.itemId);
    if (!item) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${params.itemId}`);
    }
    const id = resolveEntityId(
      params.id,
      (candidate) => Boolean(getItemCommentRaw(ctx, candidate)),
      "comment",
    );
    const now = ctx.nowIso();
    const createdAt = params.createdAt ?? now;
    const editedAt = params.editedAt ?? null;
    // Nobody wrote this to an agent just now, so none gets it as a message
    const threadId = waitingChatIdOf(params.threadId) ? null : params.threadId;

    ctx.conn.db
      .prepare(
        `INSERT INTO item_comments
          (id, item_id, actor_type, actor_id, kind, body, thread_id, deleted_at, edited_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        item.id,
        params.actorType,
        params.actorId,
        params.kind,
        params.body,
        threadId,
        editedAt,
        createdAt,
        now,
      );

    const comment: ItemComment = {
      id,
      itemId: item.id,
      actorType: params.actorType,
      actorId: params.actorId,
      kind: params.kind,
      body: params.body,
      threadId,
      deletedAt: null,
      editedAt,
      createdAt,
      updatedAt: now,
    };

    ctx.recordEvent({
      options,
      action: "comment.created",
      entityType: "comment",
      entityId: id,
      summary: `Imported comment on "${item.title}"`,
      patchBefore: null,
      patchAfter: comment as unknown as Record<string, unknown>,
    });

    return comment;
  });
}

export function deleteItemComment(
  ctx: CoreContext,
  id: string,
  expectedItemId?: string,
  options: MutationOptions = {},
): void {
  // Strictly human-only: prompt-injected agents cannot erase thread/audit notes!
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can delete item comments");
  }

  ctx.conn.transaction(() => {
    const existing = getItemCommentRaw(ctx, id);
    if (!existing || existing.deletedAt !== null) {
      throw new B4WorkError("NOT_FOUND", `Comment not found: ${id}`);
    }
    if (expectedItemId && existing.itemId !== expectedItemId) {
      throw new B4WorkError("NOT_FOUND", `Comment not found on item: ${id}`);
    }
    const item = ctx.getItem(existing.itemId);
    if (!item) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${existing.itemId}`);
    }

    const deletedAt = ctx.nowIso();
    applyCommentFieldMap(ctx, existing, { deletedAt });

    ctx.recordEvent({
      options,
      action: "comment.deleted",
      entityType: "comment",
      entityId: id,
      summary: `Deleted comment on "${item.title}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
  });
}

function formatQuotedAnswer(question: string, answer: string): string {
  const singleLineQuestion = question.replace(/\r?\n/g, " ").trim();
  return `> ${singleLineQuestion}\n\n${answer}`;
}

/**
 * Reads stored `meta.openQuestions` entries for targeted `questionId` replies, including a
 * 1-item entry retained after earlier questions in a multi-question round were answered.
 */
function readReplyOpenQuestions(
  item: Pick<Item, "waitingOn" | "waitingNote" | "meta">,
): StoredOpenQuestion[] {
  if (item.waitingOn !== "me" || readHandedIn(item) !== null || isSilentAgentReturn(item)) {
    return [];
  }
  const raw = item.meta.openQuestions as { to?: unknown; items?: unknown } | undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.to !== "string" ||
    raw.to !== item.waitingNote ||
    !Array.isArray(raw.items)
  ) {
    return [];
  }
  const out: StoredOpenQuestion[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { id?: unknown; question?: unknown; answers?: unknown };
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    if (typeof rec.question !== "string" || !rec.question.trim()) continue;
    if (seen.has(rec.id)) continue;
    seen.add(rec.id);
    const answers = Array.isArray(rec.answers)
      ? rec.answers.filter((opt): opt is string => typeof opt === "string" && opt.trim().length > 0)
      : undefined;
    out.push({
      id: rec.id,
      question: rec.question.trim(),
      ...(answers && answers.length > 0 ? { answers } : {}),
    });
    if (out.length >= MAX_OPEN_QUESTIONS) break;
  }
  return out;
}

/** Whether the user already answered at least one question from the current agent question round. */
function hasPriorPartialAnswerInRound(ctx: CoreContext, itemId: string): boolean {
  const lastBreak = ctx.conn.db
    .prepare(
      `SELECT MAX(rowid) AS max_rowid
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND (
           (actor_type = 'agent' AND kind IN ('question', 'handoff'))
           OR (actor_type = 'user' AND kind = 'handoff')
         )`,
    )
    .get(itemId) as { max_rowid: number | null } | undefined;
  const afterRowid = lastBreak?.max_rowid ?? 0;
  const prior = ctx.conn.db
    .prepare(
      `SELECT 1
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND actor_type = 'user'
         AND kind = 'answer'
         AND thread_id IS NULL
         AND rowid > ?
         AND body LIKE '> %'
       LIMIT 1`,
    )
    .get(itemId, afterRowid);
  return Boolean(prior);
}

/**
 * Human-only 1-step reply & handback loop:
 * Atomically updates who the item waits on FIRST, then logs an `answer` comment SECOND,
 * both sharing ONE `batchId` so 1-click Undo/Redo reverses/replays both cleanly.
 * When `questionId` answers one of several open agent questions, the item stays in Needs me
 * (`waitingOn: "me"`) with the remaining question(s) until all are answered.
 * When the item has a chat in T3 Code, the comment waits to be sent there once handed back.
 */
export function replyToItem(
  ctx: CoreContext,
  input: ReplyToItemInput,
  options: MutationOptions = {},
): ReplyToItemResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can reply and hand back an item");
  }

  return ctx.conn.transaction(() => {
    const existing = ctx.getItem(input.itemId);
    if (!existing) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${input.itemId}`);
    }

    const body = input.body.trim();
    if (!body) {
      throw new B4WorkError("VALIDATION", "Write a reply first.");
    }

    const handback = input.handback ?? "agent";
    const commentKind: "answer" | "approved" = input.kind ?? "answer";
    if (commentKind === "approved" && handback !== "complete") {
      throw new B4WorkError(
        "VALIDATION",
        'Comment kind "approved" can only be used when completing an item',
      );
    }
    if ((handback === "agent" || input.questionId !== undefined) && isClosed(ctx, existing)) {
      throw new B4WorkError(
        "VALIDATION",
        `"${existing.title}" is done, canceled or archived. Reopen it first.`,
      );
    }

    const batchId = options.batchId ?? randomUUID();
    const itemEffects: ItemUpdateEffects | undefined =
      options.itemEffects ??
      (handback === "complete"
        ? { affectedSubtasks: 0, archivedBecauseNoCanceledStatus: false, openSubtaskIds: [] }
        : undefined);
    const batchOpts: MutationOptions = {
      ...options,
      batchId,
    };
    const updateOpts: MutationOptions = itemEffects ? { ...batchOpts, itemEffects } : batchOpts;

    const storedOpenQuestions = readStoredOpenQuestions(existing);
    const replyOpenQuestions = readReplyOpenQuestions(existing);
    let answeredQuestion: StoredOpenQuestion | null = null;

    // Answering one of several open agent questions keeps the remaining question(s) in Needs me.
    if (input.questionId !== undefined && handback !== "complete") {
      assertStillVersion(existing, input.expectedVersion);
      const target = replyOpenQuestions.find((q) => q.id === input.questionId);
      if (!target) {
        throw new B4WorkError("CONFLICT", "That question is no longer open.");
      }
      const remaining = replyOpenQuestions.filter((q) => q.id !== input.questionId);
      if (remaining.length > 0) {
        const {
          answers: _omitAnswers,
          openQuestions: _omitOpenQuestions,
          ...baseMeta
        } = existing.meta;
        let nextWaitingNote: string;
        let nextMeta: Record<string, unknown>;
        const [only] = remaining;
        if (remaining.length === 1 && only) {
          nextWaitingNote = only.question;
          // Retain the 1-item openQuestions entry alongside single-question `answers` so answering
          // the final question by `questionId` still matches cleanly, while readOpenQuestions()
          // keeps returning [] for single-question UI/CLI/MCP views.
          nextMeta = {
            ...baseMeta,
            ...(only.answers?.length
              ? { answers: { to: nextWaitingNote, options: only.answers } }
              : {}),
            openQuestions: { to: nextWaitingNote, items: [only] },
          };
        } else {
          nextWaitingNote = formatOpenQuestionsNote(remaining);
          nextMeta = {
            ...baseMeta,
            openQuestions: { to: nextWaitingNote, items: remaining },
          };
        }
        const updatedItem = ctx.updateItem(
          existing.id,
          {
            waitingOn: "me",
            waitingNote: nextWaitingNote,
            meta: nextMeta,
            expectedVersion: input.expectedVersion,
          },
          updateOpts,
        );
        // Do not queue for T3 yet: the remaining question(s) still wait for the user, and
        // `t3.ts` bundles all partial answers together when the final question is answered.
        const comment = createItemComment(
          ctx,
          {
            itemId: existing.id,
            body: formatQuotedAnswer(target.question, body),
            kind: commentKind,
          },
          batchOpts,
        );
        return {
          item: updatedItem,
          comment,
          batchId,
          remainingQuestions: remaining.length,
        };
      }
      answeredQuestion = target;
    }

    if (handback === "agent") {
      ctx.assertModuleEnabled("agents", existing.spaceId);
    }

    const chatId =
      handback === "agent" &&
      getT3Settings(ctx).enabled &&
      getItemChats(ctx, [existing]).get(existing.id);

    // 1. Update item FIRST so Redo replays item -> comment cleanly (and Undo reverts comment -> item!)
    const waitingNote =
      input.waitingNote !== undefined
        ? input.waitingNote
        : handback === "agent"
          ? body.length > 240
            ? `${body.slice(0, 237)}...`
            : body
          : null;

    const {
      askedAbout: _omitAskedAbout,
      _t3WaitingKind: _omitWaitingKind,
      openQuestions: _omitOpenQuestions,
      ...clearedMeta
    } = existing.meta;
    const clearAskMeta =
      "askedAbout" in existing.meta ||
      "_t3WaitingKind" in existing.meta ||
      "openQuestions" in existing.meta;

    const quoteFinalQuestion =
      commentKind === "answer" &&
      (answeredQuestion !== null ||
        (storedOpenQuestions.length === 0 &&
          existing.waitingOn === "me" &&
          Boolean(existing.waitingNote?.trim()) &&
          existing.meta._t3WaitingKind === "question" &&
          hasPriorPartialAnswerInRound(ctx, existing.id)));
    const finalQuestionText = answeredQuestion?.question ?? existing.waitingNote;
    const commentBody =
      quoteFinalQuestion && finalQuestionText ? formatQuotedAnswer(finalQuestionText, body) : body;

    const updatedItem = ctx.updateItem(
      existing.id,
      handback === "agent"
        ? {
            waitingOn: "agent",
            waitingNote,
            ...(clearAskMeta ? { meta: clearedMeta } : {}),
            expectedVersion: input.expectedVersion,
          }
        : handback === "complete"
          ? {
              completedAt: existing.completedAt ?? ctx.nowIso(),
              waitingOn: null,
              waitingNote: null,
              ...(clearAskMeta ? { meta: clearedMeta } : {}),
              expectedVersion: input.expectedVersion,
            }
          : {
              waitingOn: null,
              waitingNote: null,
              ...(clearAskMeta ? { meta: clearedMeta } : {}),
              expectedVersion: input.expectedVersion,
            },
      chatId ? { ...updateOpts, threadId: `${T3_THREAD_PREFIX}${chatId}` } : updateOpts,
    );

    // 2. Append structured human `answer` or `approved` comment SECOND under the same batchId
    const comment = createItemComment(
      ctx,
      {
        itemId: existing.id,
        body: commentBody,
        kind: commentKind,
      },
      chatId ? { ...batchOpts, threadId: `${WAITING_PREFIX}${chatId}` } : batchOpts,
    );

    const openSubtaskIds = itemEffects?.openSubtaskIds ?? [];
    return {
      item: updatedItem,
      comment,
      batchId,
      ...(openSubtaskIds.length > 0 ? { openSubtaskIds } : {}),
    };
  });
}
