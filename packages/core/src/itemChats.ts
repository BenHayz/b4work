import {
  type ActorType,
  chatIdFromT3Link,
  type Item,
  T3_REFUSED_PREFIX,
  T3_SOON_PREFIX,
  T3_THREAD_PREFIX,
  T3_WAITING_PREFIX,
} from "@b4work/contracts";
import type { CoreContext } from "./context.ts";
import { IS_OPEN_SQL } from "./itemSql.ts";
import { isActiveAgentScope } from "./modules.ts";

// Which chat of T3 Code an item is in. Agents work there, each in a chat of its own.

/** Starts the thread id of a reply that its chat hasn't got yet. */
export const WAITING_PREFIX = T3_WAITING_PREFIX;

/** Starts the thread id of a 1-click reply paused briefly for Undo before sending. */
export const SOON_PREFIX = T3_SOON_PREFIX;

/** Starts the thread id of a reply that did not reach its chat in T3 Code. */
export const REFUSED_PREFIX = T3_REFUSED_PREFIX;

export function chatIdOf(threadId: string | null | undefined): string | null {
  return threadId?.startsWith(T3_THREAD_PREFIX) ? threadId.slice(T3_THREAD_PREFIX.length) : null;
}

/** Chat ID for a reply queued in either waiting or brief undo-pause state. */
export function waitingChatIdOf(threadId: string | null | undefined): string | null {
  if (threadId?.startsWith(WAITING_PREFIX)) return threadId.slice(WAITING_PREFIX.length);
  if (threadId?.startsWith(SOON_PREFIX)) return threadId.slice(SOON_PREFIX.length);
  return null;
}

/** Someone gave the item to an agent, or an agent did something with it. */
export interface Move {
  actorType: ActorType;
  actorId: string;
  threadId: string | null;
}

/** The chat that an item is in after these moves, the newest first. */
export function findChat(moves: readonly Move[]): string | null {
  const [newest] = moves;
  const chatId = chatIdOf(newest?.threadId);
  // The user can also give the item to an agent that isn't in T3 Code
  if (chatId || newest?.actorType !== "agent") return chatId;
  // Not every agent knows its chat. If the user gave the item to one there, that's where it is,
  // unless another agent has it since.
  const start = moves.findIndex((move) => move.actorType !== "agent" || chatIdOf(move.threadId));
  const [given, first] = [moves[start], moves[start - 1]];
  const isStillThere = given?.actorType === "user" && first?.actorId === newest.actorId;
  return isStillThere ? chatIdOf(given.threadId) : null;
}

/** The chat of the agent that last worked on each item. Leaves out items without one. */
export function getItemChats(
  ctx: Pick<CoreContext, "conn">,
  items: ReadonlyArray<Pick<Item, "id" | "agentRef">>,
): Map<string, string> {
  if (items.length === 0) return new Map();
  const rows = ctx.conn.db
    .prepare(
      `SELECT item_id AS itemId, actor_type AS actorType, actor_id AS actorId, thread_id AS threadId
       FROM item_comments
       WHERE item_id IN (${items.map(() => "?").join(", ")}) AND deleted_at IS NULL
         AND (kind = 'handoff' OR (kind IN ('question', 'answer')
           AND (actor_type = 'agent' OR thread_id LIKE '${T3_THREAD_PREFIX}%')))
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(...items.map(({ id }) => id)) as unknown as Array<Move & { itemId: string }>;
  const movesById = new Map<string, Move[]>();
  for (const row of rows) {
    const moves = movesById.get(row.itemId);
    if (moves) moves.push(row);
    else movesById.set(row.itemId, [row]);
  }
  const chats = new Map<string, string>();
  const createdCandidates: string[] = [];
  for (const { id, agentRef } of items) {
    const moves = movesById.get(id) ?? [];
    const linked = agentRef ? chatIdFromT3Link(agentRef) : null;
    const chatId = chatIdOf(moves[0]?.threadId) ?? linked ?? findChat(moves);
    if (chatId) chats.set(id, chatId);
    else if (moves.length === 0) createdCandidates.push(id);
  }
  // An agent in T3 Code that logs a "needs me" item directly with create_item has no comment yet
  if (createdCandidates.length > 0) {
    const createdRows = ctx.conn.db
      .prepare(
        `SELECT entity_id AS itemId, thread_id AS threadId
         FROM event_log
         WHERE entity_type = 'item'
           AND entity_id IN (${createdCandidates.map(() => "?").join(", ")})
           AND action = 'item.created'
           AND actor_type = 'agent'
           AND thread_id LIKE '${T3_THREAD_PREFIX}%'
           AND json_extract(patch_after_json, '$.waitingOn') = 'me'`,
      )
      .all(...createdCandidates) as Array<{ itemId: string; threadId: string | null }>;
    for (const row of createdRows) {
      const chatId = chatIdOf(row.threadId);
      if (chatId) chats.set(row.itemId, chatId);
    }
  }
  return chats;
}

/** The open items that have a chat. */
export function listChatItemIds(ctx: Pick<CoreContext, "conn">): string[] {
  const candidates = ctx.conn.db
    .prepare(
      `SELECT i.id, i.agent_ref AS agentRef FROM items i LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL AND i.archived_at IS NULL AND ${IS_OPEN_SQL}
         AND (i.agent_ref LIKE '%t3%' OR i.id IN (
           SELECT item_id FROM item_comments
           WHERE deleted_at IS NULL AND thread_id LIKE '${T3_THREAD_PREFIX}%')
           OR i.id IN (
             SELECT entity_id FROM event_log
             WHERE actor_type = 'agent' AND entity_type = 'item' AND action = 'item.created'
               AND thread_id LIKE '${T3_THREAD_PREFIX}%'
               AND json_extract(patch_after_json, '$.waitingOn') = 'me'))`,
    )
    .all() as Array<Pick<Item, "id" | "agentRef">>;
  return [...getItemChats(ctx, candidates).keys()];
}

/** Open items waiting on an agent that have a reply still queued for T3 Code (excluding brief Undo pauses). */
export function listWaitingReplyItemIds(ctx: Pick<CoreContext, "conn" | "getSpace">): string[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT DISTINCT c.item_id AS itemId, i.space_id AS spaceId
       FROM item_comments c
       JOIN items i ON i.id = c.item_id
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE c.deleted_at IS NULL
         AND c.thread_id LIKE '${WAITING_PREFIX}%'
         AND i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))
         AND ${IS_OPEN_SQL}
         AND i.waiting_on = 'agent'
         AND NOT EXISTS (
           SELECT 1 FROM item_comments later
           WHERE later.item_id = c.item_id AND later.deleted_at IS NULL AND later.kind = 'handoff'
             AND (later.created_at, later.rowid) > (c.created_at, c.rowid)
         )`,
    )
    .all() as Array<{ itemId: string; spaceId: string | null }>;
  if (rows.length === 0) return [];
  const scopeCache = new Map<string | null, boolean>();
  return rows.flatMap(({ itemId, spaceId }) => {
    let allowed = scopeCache.get(spaceId);
    if (allowed === undefined) {
      allowed = isActiveAgentScope(ctx, spaceId);
      scopeCache.set(spaceId, allowed);
    }
    return allowed ? [itemId] : [];
  });
}
