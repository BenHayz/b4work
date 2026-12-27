import { type Actor, type ActorType, type Item, T3_THREAD_PREFIX } from "@b4work/contracts";
import type { CoreContext } from "./context.ts";
import type { Move } from "./itemChats.ts";

// What the event log says about one item

/** Changes to this item that have been undone and not redone since. */
export function getUndoneItemSeqs(ctx: Pick<CoreContext, "conn">, itemId: string): Set<number> {
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, undoes_seq FROM event_log
       WHERE entity_type = 'item' AND entity_id = ? AND undoes_seq IS NOT NULL
       ORDER BY seq DESC`,
    )
    .all(itemId) as Array<{ seq: number; undoes_seq: number }>;
  const undone = new Set<number>();
  for (const row of rows) {
    if (!undone.has(row.seq)) undone.add(row.undoes_seq);
  }
  return undone;
}

/** When the item last changed. A change that was undone doesn't count, and undoing it neither. */
export function getLastChangeAt(
  ctx: Pick<CoreContext, "conn">,
  item: Pick<Item, "id" | "updatedAt">,
): string {
  const undone = getUndoneItemSeqs(ctx, item.id);
  if (undone.size === 0) return item.updatedAt;
  const changes = ctx.conn.db
    .prepare(
      `SELECT seq, created_at FROM event_log
       WHERE entity_type = 'item' AND entity_id = ? AND undoes_seq IS NULL
       ORDER BY seq DESC`,
    )
    .all(item.id) as Array<{ seq: number; created_at: string }>;
  return changes.find(({ seq }) => !undone.has(seq))?.created_at ?? item.updatedAt;
}

/** What B4Work does by itself with an item that an agent in T3 Code has. */
export const T3_ACTOR = { type: "system", id: "t3" } as const;

/** What B4Work does when an interactive/MCP agent has gone silent for a day. */
export const AGENT_WATCH_ACTOR = { type: "system", id: "agent-watch" } as const;

/** Someone gave the item to an agent, or an agent took it on. */
export interface Handover extends Move {
  seq: number;
  createdAt: string;
}

/** Every time the item came to an agent, the newest first. */
export function listHandovers(ctx: Pick<CoreContext, "conn">, itemId: string): Handover[] {
  const undone = getUndoneItemSeqs(ctx, itemId);
  // Starts with the comments of the item, because SQLite would look through those of all items
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, actor_type AS actorType, actor_id AS actorId, thread_id AS threadId,
              created_at AS createdAt
       FROM event_log
       WHERE entity_type = 'item' AND entity_id = :itemId AND undoes_seq IS NULL
         AND actor_type != 'agent'
         -- A message to a chat that has the item already changes no more than the note
         AND (json_extract(patch_after_json, '$.waitingOn') = 'agent'
           OR thread_id LIKE '${T3_THREAD_PREFIX}%')
         -- Only follows an agent that has the item already
         AND NOT (actor_type = :followerType AND actor_id = :followerId)
       UNION ALL
       SELECT e.seq, c.actor_type, c.actor_id, c.thread_id, c.created_at
       FROM item_comments c
       CROSS JOIN event_log e ON e.entity_type = 'comment' AND e.entity_id = c.id
         AND e.action = 'comment.created'
       WHERE c.item_id = :itemId AND c.deleted_at IS NULL AND c.kind = 'handoff'
       ORDER BY seq DESC`,
    )
    .all({
      itemId,
      followerType: T3_ACTOR.type,
      followerId: T3_ACTOR.id,
    }) as unknown as Handover[];
  return rows.filter(({ seq }) => !undone.has(seq));
}

/** Who put the field's current value there. Null when it has none. */
export function getSetBy(
  ctx: Pick<CoreContext, "conn">,
  item: Pick<Item, "id"> & Partial<Pick<Item, "agentRef" | "waitingNote">>,
  field: "agentRef" | "waitingNote",
): Actor | null {
  if (item[field] === null || item[field] === undefined) return null;
  const undone = getUndoneItemSeqs(ctx, item.id);
  const rows = ctx.conn.db
    .prepare(
      `SELECT seq, actor_type, actor_id, json_extract(patch_after_json, :path) AS value
       FROM event_log
       WHERE entity_type = 'item' AND entity_id = :itemId AND undoes_seq IS NULL
         AND json_type(patch_after_json, :path) IS NOT NULL
       ORDER BY seq DESC`,
    )
    .all({ itemId: item.id, path: `$.${field}` }) as Array<{
    seq: number;
    actor_type: ActorType;
    actor_id: string;
    value: string | null;
  }>;
  const lastChange = rows.find(({ seq }) => !undone.has(seq));
  if (!lastChange || lastChange.value !== item[field]) return null;
  return { type: lastChange.actor_type, id: lastChange.actor_id };
}
