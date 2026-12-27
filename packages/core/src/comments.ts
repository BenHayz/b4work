import { randomUUID } from "node:crypto";
import {
  type ActorType,
  type CreateItemCommentInput,
  type ItemComment,
  type ItemCommentKind,
  type ItemTimelineEntry,
  type ItemTimelineResponse,
  type ReplyToItemInput,
  type ReplyToItemResult,
  T3_THREAD_PREFIX,
} from "@b4work/contracts";
import { type CoreContext, DEFAULT_ACTOR, type MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { toHistoryEntries } from "./fieldChanges.ts";
import { resolveEntityId } from "./ids.ts";
import { WAITING_PREFIX, getItemChats, waitingChatIdOf } from "./itemChats.ts";
import { type EventRow, type ItemCommentRow, mapEventRow, mapItemCommentRow } from "./mappers.ts";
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
  const now = ctx.nowIso();

  ctx.conn.db
    .prepare(
      `UPDATE item_comments
       SET body = ?, deleted_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(nextBody, nextDeletedAt, now, existing.id);

  return {
    ...existing,
    body: nextBody,
    deletedAt: nextDeletedAt,
    updatedAt: now,
  };
}

export function listItemComments(
  ctx: CoreContext,
  itemId: string,
  options: { limit?: number } = {},
): ItemComment[] {
  const item = ctx.getItem(itemId);
  if (!item) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  }
  const limit = Math.max(1, Math.min(options.limit ?? 100, 200));
  // Select the NEWEST `limit` comments then reverse to chronological ASC so long threads never hide recent replies!
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(itemId, limit) as unknown as ItemCommentRow[];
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

export function getItemTimeline(
  ctx: CoreContext,
  itemId: string,
  options: { eventLimit?: number; commentLimit?: number } = {},
): ItemTimelineResponse {
  const item = ctx.getItem(itemId);
  if (!item) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  }

  const eventLimit = Math.max(1, Math.min(options.eventLimit ?? 50, 100));
  const commentLimit = Math.max(1, Math.min(options.commentLimit ?? 100, 200));

  const comments = listItemComments(ctx, itemId, { limit: commentLimit });
  const totalComments = (
    ctx.conn.db
      .prepare("SELECT COUNT(*) AS cnt FROM item_comments WHERE item_id = ? AND deleted_at IS NULL")
      .get(itemId) as { cnt: number }
  ).cnt;
  const hasMoreComments = totalComments > comments.length;

  // Exact undo/redo parity with listEvents (walks undoes_seq in DESC order)
  const undoneSeqs = getActiveUndoneSeqs(ctx);

  // Page through item events in chunks so high-volume position-only drag reorders can NEVER crowd out real edits!
  const mappedEvents: ReturnType<typeof mapEventRow>[] = [];
  const PAGE_CHUNK = 100;
  let cursorSeq: number | null = null;
  let maxChunks = 25;
  while (mappedEvents.length <= eventLimit && maxChunks > 0) {
    maxChunks -= 1;
    const chunk = (cursorSeq === null
      ? ctx.conn.db
          .prepare(
            `SELECT * FROM event_log
               WHERE entity_type = 'item' AND entity_id = ?
               ORDER BY seq DESC
               LIMIT ?`,
          )
          .all(itemId, PAGE_CHUNK)
      : ctx.conn.db
          .prepare(
            `SELECT * FROM event_log
               WHERE entity_type = 'item' AND entity_id = ? AND seq < ?
               ORDER BY seq DESC
               LIMIT ?`,
          )
          .all(itemId, cursorSeq, PAGE_CHUNK)) as unknown as EventRow[];

    if (chunk.length === 0) break;
    cursorSeq = chunk[chunk.length - 1]?.seq ?? null;

    for (const r of chunk) {
      const ev = mapEventRow(r, undoneSeqs);
      if (ev.action === "item.updated" && ev.patchAfter) {
        const keys = Object.keys(ev.patchAfter).filter((k) => k !== "updatedAt" && k !== "version");
        if (keys.length === 1 && keys[0] === "position") continue;
      }
      mappedEvents.push(ev);
      if (mappedEvents.length > eventLimit) break;
    }
    if (chunk.length < PAGE_CHUNK) break;
  }

  const hasMoreEvents = mappedEvents.length > eventLimit;
  const keptEvents = mappedEvents.slice(0, eventLimit).reverse();

  const eventEntries = toHistoryEntries(ctx, keptEvents).map(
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

  // Anti-impersonation invariant: agents may NEVER forge human "answer" entries!
  if (actor.type === "agent" && kind === "answer") {
    throw new B4WorkError("FORBIDDEN", 'Agents cannot post comments with kind "answer"');
  }

  return ctx.conn.transaction(() => {
    const item = ctx.getItem(input.itemId);
    if (!item) {
      throw new B4WorkError("NOT_FOUND", `Item not found: ${input.itemId}`);
    }
    if (actor.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(item.spaceId);
    }

    const id = resolveEntityId(
      input.id,
      (candidate) => Boolean(getItemCommentRaw(ctx, candidate)),
      "comment",
    );
    const now = ctx.nowIso();
    const body = input.body.trim();
    if (!body) {
      throw new B4WorkError("VALIDATION", "Comment body cannot be empty");
    }
    const threadId = options.threadId ?? null;

    ctx.conn.db
      .prepare(
        `INSERT INTO item_comments
          (id, item_id, actor_type, actor_id, kind, body, thread_id, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(id, item.id, actor.type, actor.id, kind, body, threadId, now, now);

    const comment: ItemComment = {
      id,
      itemId: item.id,
      actorType: actor.type,
      actorId: actor.id,
      kind,
      body,
      threadId,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const preview = body.length > 60 ? `${body.slice(0, 57)}...` : body;
    const verb =
      kind === "question"
        ? "Asked on"
        : kind === "answer"
          ? "Replied on"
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

    return comment;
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
    // Nobody wrote this to an agent just now, so none gets it as a message
    const threadId = waitingChatIdOf(params.threadId) ? null : params.threadId;

    ctx.conn.db
      .prepare(
        `INSERT INTO item_comments
          (id, item_id, actor_type, actor_id, kind, body, thread_id, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        item.id,
        params.actorType,
        params.actorId,
        params.kind,
        params.body,
        threadId,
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

/**
 * Human-only 1-step reply & handback loop:
 * Atomically updates who the item waits on FIRST, then logs an `answer` comment SECOND,
 * both sharing ONE `batchId` so 1-click Undo/Redo reverses/replays both cleanly.
 * When the item has a chat in T3 Code, the comment waits to be sent there.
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
      throw new B4WorkError("VALIDATION", "Reply body cannot be empty");
    }

    const handback = input.handback ?? "agent";
    if (handback === "agent") {
      ctx.assertModuleEnabled("agents", existing.spaceId);
    }

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = {
      ...options,
      batchId,
    };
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
      ...clearedMeta
    } = existing.meta;
    const clearAskMeta = "askedAbout" in existing.meta || "_t3WaitingKind" in existing.meta;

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
      chatId ? { ...batchOpts, threadId: `${T3_THREAD_PREFIX}${chatId}` } : batchOpts,
    );

    // 2. Append structured human `answer` comment SECOND under the same batchId
    const comment = createItemComment(
      ctx,
      {
        itemId: existing.id,
        body,
        kind: "answer",
      },
      chatId ? { ...batchOpts, threadId: `${WAITING_PREFIX}${chatId}` } : batchOpts,
    );

    return {
      item: updatedItem,
      comment,
      batchId,
    };
  });
}
