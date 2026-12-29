import { randomUUID } from "node:crypto";
import { type ActorType, type Item, T3_THREAD_PREFIX } from "@b4work/contracts";
import { isClosed } from "./agentWork.ts";
import type { B4WorkCore } from "./b4work.ts";
import type { MutationOptions } from "./context.ts";
import {
  chatIdOf,
  findChat,
  REFUSED_PREFIX,
  SOON_PREFIX,
  WAITING_PREFIX,
  waitingChatIdOf,
} from "./itemChats.ts";
import { getUndoneItemSeqs, listHandovers, T3_ACTOR } from "./itemEvents.ts";
import { IS_OPEN_SQL } from "./itemSql.ts";
import { isActiveAgentScope } from "./modules.ts";
import { getT3Memory, getT3Settings, rememberT3 } from "./t3Settings.ts";

// What the user and B4Work do with agents in T3 Code: start them, write to them and look after them

const HOUR_MS = 60 * 60 * 1000;
const MAX_WAITING_NOTE_LEN = 500;

function hoursAgo(core: B4WorkCore, hours: number): string {
  return new Date(Date.parse(core.nowIso()) - hours * HOUR_MS).toISOString();
}

// ---------------------------------------------------------------------------
// Starting an agent
// ---------------------------------------------------------------------------

/** Remembers that the user started an agent on the item. */
export function recordT3Start(
  core: B4WorkCore,
  start: {
    itemId: string;
    chatId: string;
    project: { id: string; title: string };
    /** Whether the user wants everything in the Space to be done in this project. */
    isForSpace?: boolean;
  },
  options: MutationOptions = {},
): Item {
  const { itemId, chatId, project, isForSpace } = start;
  return core.runInTransaction(() => {
    const { item } = core.handoffItemToAgent(
      {
        itemId,
        instructions: `Started in T3 Code, in the project ${project.title}.`,
        moveToInProgress: true,
      },
      { ...options, threadId: `${T3_THREAD_PREFIX}${chatId}` },
    );
    if (item.spaceId === null) return item;
    const { spaceProjects } = getT3Memory(core);
    const known = spaceProjects[item.spaceId];
    const isSame = known?.id === project.id;
    const isForAll = isForSpace ?? (isSame && known.isForAll);
    // One item in another project says nothing about the rest of the Space
    if (isForAll || isSame || !known?.isForAll) {
      spaceProjects[item.spaceId] = { id: project.id, isForAll };
      rememberT3(core, { spaceProjects });
    }
    return item;
  });
}

/** How many agents B4Work started within the last hour, here and for emails. */
export function countRecentAgentStarts(core: B4WorkCore): number {
  const { count } = core.conn.db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM email_agent_starts WHERE started_at > :anHourAgo)
            + (SELECT COUNT(*) FROM item_comments
               WHERE actor_type = 'user' AND kind = 'handoff' AND created_at > :anHourAgo
                 AND thread_id LIKE '${T3_THREAD_PREFIX}%') AS count`,
    )
    .get({ anHourAgo: hoursAgo(core, 1) }) as { count: number };
  return count;
}

// ---------------------------------------------------------------------------
// Replies to an agent
// ---------------------------------------------------------------------------

/** What the user wrote to an agent in T3 Code, which hasn't got it yet. */
export interface WaitingReply {
  commentId: string;
  /** Earlier partial-answer comments from a multi-question round sent together with `commentId`. */
  bundledCommentIds?: string[];
  itemId: string;
  chatId: string;
  body: string;
}

/** The oldest first. Leaves out those that nobody needs anymore. */
export function listWaitingReplies(core: B4WorkCore): WaitingReply[] {
  return listAllWaiting(core).flatMap(({ isNeeded, ...reply }) => (isNeeded ? [reply] : []));
}

function findBundledPartialAnswers(
  core: B4WorkCore,
  itemId: string,
  beforeRowid: number,
): Array<{ id: string; body: string }> {
  const lastBreak = core.conn.db
    .prepare(
      `SELECT MAX(rowid) AS max_rowid
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND rowid < ?
         AND (
           (actor_type = 'agent' AND kind IN ('question', 'handoff'))
           OR (actor_type = 'user' AND kind = 'handoff')
         )`,
    )
    .get(itemId, beforeRowid) as { max_rowid: number | null } | undefined;
  const afterRowid = lastBreak?.max_rowid ?? 0;
  return core.conn.db
    .prepare(
      `SELECT id, body
       FROM item_comments
       WHERE item_id = ?
         AND deleted_at IS NULL
         AND actor_type = 'user'
         AND kind = 'answer'
         AND thread_id IS NULL
         AND rowid > ?
         AND rowid < ?
         AND body LIKE '> %'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(itemId, afterRowid, beforeRowid) as Array<{ id: string; body: string }>;
}

function listAllWaiting(core: B4WorkCore): Array<WaitingReply & { isNeeded: boolean }> {
  if (!getT3Settings(core).enabled) return [];
  const rows = core.conn.db
    .prepare(
      `SELECT rowid, id, item_id, thread_id, body, EXISTS (
         SELECT 1 FROM item_comments later
         WHERE later.item_id = c.item_id AND later.deleted_at IS NULL AND later.kind = 'handoff'
           AND (later.created_at, later.rowid) > (c.created_at, c.rowid)) AS is_read
       FROM item_comments c
       WHERE deleted_at IS NULL
         AND (thread_id LIKE '${WAITING_PREFIX}%' OR thread_id LIKE '${SOON_PREFIX}%')
       ORDER BY created_at, rowid`,
    )
    .all() as Array<{
    rowid: number;
    id: string;
    item_id: string;
    thread_id: string;
    body: string;
    is_read: number;
  }>;
  const scopeCache = new Map<string | null, boolean>();
  const isScopeAllowed = (spaceId: string | null): boolean => {
    let allowed = scopeCache.get(spaceId);
    if (allowed === undefined) {
      allowed = isActiveAgentScope(core, spaceId);
      scopeCache.set(spaceId, allowed);
    }
    return allowed;
  };
  return rows.flatMap((row) => {
    const item = core.getItem(row.item_id);
    const chatId = waitingChatIdOf(row.thread_id);
    if (!item || !chatId) return []; // It can still come back from the trash
    if (!isScopeAllowed(item.spaceId)) return [];
    const isNeeded = item.waitingOn === "agent" && !isClosed(core, item) && row.is_read === 0;
    const bundled = isNeeded ? findBundledPartialAnswers(core, item.id, row.rowid) : [];
    return {
      commentId: row.id,
      ...(bundled.length > 0 ? { bundledCommentIds: bundled.map(({ id }) => id) } : {}),
      itemId: item.id,
      chatId,
      body:
        bundled.length > 0 ? [...bundled.map(({ body }) => body), row.body].join("\n\n") : row.body,
      // An agent that got the item later has read the comments itself
      isNeeded,
    };
  });
}

function setThread(core: B4WorkCore, commentId: string, threadId: string | null): void {
  core.conn.db
    .prepare("UPDATE item_comments SET thread_id = ? WHERE id = ?")
    .run(threadId, commentId);
}

/**
 * The next reply to send. It counts as sent from here on, because a second copy of it could make an
 * agent do something twice.
 */
export function takeReply(
  core: B4WorkCore,
  /** Whether a chat should get nothing for now. */
  isPaused: (chatId: string) => boolean = () => false,
): WaitingReply | null {
  return core.runInTransaction(() => {
    for (const { isNeeded, ...reply } of listAllWaiting(core)) {
      if (isPaused(reply.chatId)) continue;
      setThread(core, reply.commentId, isNeeded ? `${T3_THREAD_PREFIX}${reply.chatId}` : null);
      if (isNeeded) {
        for (const bundledId of reply.bundledCommentIds ?? []) {
          setThread(core, bundledId, `${T3_THREAD_PREFIX}${reply.chatId}`);
        }
        return reply;
      }
    }
    return null;
  });
}

/** Nothing has happened with it, so that it waits again. */
export function putReplyBack(core: B4WorkCore, reply: WaitingReply): void {
  setThread(core, reply.commentId, `${WAITING_PREFIX}${reply.chatId}`);
  for (const bundledId of reply.bundledCommentIds ?? []) {
    setThread(core, bundledId, null);
  }
}

/** Marks a 1-click reply as briefly paused for Undo, distinct from waiting on a closed T3 Code. */
export function pauseReply(core: B4WorkCore, reply: WaitingReply): void {
  setThread(core, reply.commentId, `${SOON_PREFIX}${reply.chatId}`);
}

/** Moves any briefly undo-paused replies for a chat back to the normal waiting queue. */
export function resumeChatReplies(core: B4WorkCore, chatId: string): void {
  core.conn.db
    .prepare("UPDATE item_comments SET thread_id = ? WHERE thread_id = ?")
    .run(`${WAITING_PREFIX}${chatId}`, `${SOON_PREFIX}${chatId}`);
}

/** Converts any leftover undo-paused replies from a prior run to normal waiting replies. */
export function resumeAllSoonReplies(core: B4WorkCore): void {
  core.conn.db
    .prepare(
      `UPDATE item_comments
       SET thread_id = ? || substr(thread_id, ?)
       WHERE thread_id LIKE ?`,
    )
    .run(WAITING_PREFIX, SOON_PREFIX.length + 1, `${SOON_PREFIX}%`);
}

/**
 * The chat won't get the reply, so the user has the item again. Returns this reply and those after
 * it, which would make no sense to the agent without it.
 */
export function refuseReply(
  core: B4WorkCore,
  reply: WaitingReply,
  reason: string,
  options: {
    /** The agent there waits for the user, who can help it on in T3 Code. */
    isWaiting: boolean;
  },
): string[] {
  return core.runInTransaction(() => {
    const later = listAllWaiting(core).filter(({ itemId }) => itemId === reply.itemId);
    const allRefused = [reply, ...later];
    const refused: string[] = [];
    for (const entry of allRefused) {
      for (const bundledId of entry.bundledCommentIds ?? []) {
        setThread(core, bundledId, `${REFUSED_PREFIX}${entry.chatId}`);
        refused.push(bundledId);
      }
      setThread(core, entry.commentId, `${REFUSED_PREFIX}${entry.chatId}`);
      refused.push(entry.commentId);
    }
    const item = core.getItem(reply.itemId);
    const isInChat = findChat(listHandovers(core, reply.itemId)) === reply.chatId;
    if (
      item?.waitingOn === "agent" &&
      !isClosed(core, item) &&
      isActiveAgentScope(core, item.spaceId) &&
      isInChat
    ) {
      returnFromChat(core, item.id, reason, options.isWaiting ? reply.chatId : null);
    }
    return refused;
  });
}

/** For data from the past, because agents may have got the replies since. */
export function dropWaitingReplies(core: B4WorkCore): void {
  core.conn.db.exec(
    `UPDATE item_comments SET thread_id = NULL
     WHERE thread_id LIKE '${WAITING_PREFIX}%' OR thread_id LIKE '${SOON_PREFIX}%'`,
  );
}

/** Whether a reply waits, or was sent to its chat. Null when it goes to none. */
export function getReplyState(core: B4WorkCore, commentId: string): "waits" | "sent" | null {
  const row = core.conn.db
    .prepare("SELECT thread_id FROM item_comments WHERE id = ?")
    .get(commentId) as { thread_id: string | null } | undefined;
  if (waitingChatIdOf(row?.thread_id)) return "waits";
  return chatIdOf(row?.thread_id) ? "sent" : null;
}

// ---------------------------------------------------------------------------
// Looking after the agents
// ---------------------------------------------------------------------------

export interface ItemInChat {
  item: Item;
  /** Whether B4Work gave it back to the user because its agent had stopped. */
  isReturned: boolean;
}

/**
 * Open items that an agent in T3 Code has, or had until it stopped within the last day, by its chat
 * and with the one that it got last first. Leaves out those that someone else has now, and those
 * with a reply that the agent doesn't know yet.
 */
export function listItemsInChats(core: B4WorkCore): Map<string, ItemInChat[]> {
  const chats = new Map<string, ItemInChat[]>();
  const { enabled, since } = getT3Settings(core);
  if (!enabled || since === null) return chats;
  const rows = core.conn.db
    .prepare(
      `SELECT i.id FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL AND i.archived_at IS NULL
         AND (i.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))
         AND ${IS_OPEN_SQL}
         AND (i.waiting_on = 'agent' OR (i.waiting_on = 'me' AND i.updated_at >= :aDayAgo))
         -- The user gave it to a chat, or an agent has taken it on since T3 Code was switched on
         AND EXISTS (
           SELECT 1 FROM item_comments c
           WHERE c.item_id = i.id AND c.deleted_at IS NULL AND c.thread_id LIKE '${T3_THREAD_PREFIX}%'
             AND (c.actor_type = 'user' OR c.created_at >= :since))
         AND NOT EXISTS (
           SELECT 1 FROM item_comments c
           WHERE c.item_id = i.id AND c.deleted_at IS NULL
             AND (c.thread_id LIKE '${WAITING_PREFIX}%' OR c.thread_id LIKE '${SOON_PREFIX}%'))`,
    )
    .all({ aDayAgo: hoursAgo(core, 24), since }) as Array<{ id: string }>;
  const scopeCache = new Map<string | null, boolean>();
  const isScopeAllowed = (spaceId: string | null): boolean => {
    let allowed = scopeCache.get(spaceId);
    if (allowed === undefined) {
      allowed = isActiveAgentScope(core, spaceId);
      scopeCache.set(spaceId, allowed);
    }
    return allowed;
  };
  const found = rows.flatMap(({ id }) => {
    const item = core.getItem(id);
    if (!item || !isScopeAllowed(item.spaceId)) return [];
    const handovers = listHandovers(core, id);
    const chatId = findChat(handovers);
    if (!chatId) return [];
    const isReturned = item.waitingOn === "me";
    if (isReturned && !isReturnedFrom(core, id, chatId)) return [];
    return { item, isReturned, chatId, gotAt: handovers[0]?.seq ?? 0 };
  });
  for (const { chatId, item, isReturned } of found.sort((a, b) => b.gotAt - a.gotAt)) {
    chats.set(chatId, [...(chats.get(chatId) ?? []), { item, isReturned }]);
  }
  return chats;
}

/** Whether nobody has said since what the item waits for, such as an agent with a question. */
function isReturnedFrom(core: B4WorkCore, itemId: string, chatId: string): boolean {
  const undone = getUndoneItemSeqs(core, itemId);
  const rows = core.conn.db
    .prepare(
      `SELECT seq, actor_type, actor_id, thread_id FROM event_log
       WHERE entity_type = 'item' AND entity_id = ? AND undoes_seq IS NULL
         AND (json_type(patch_after_json, '$.waitingOn') IS NOT NULL
           OR json_type(patch_after_json, '$.waitingNote') IS NOT NULL)
       ORDER BY seq DESC`,
    )
    .all(itemId) as Array<{
    seq: number;
    actor_type: ActorType;
    actor_id: string;
    thread_id: string | null;
  }>;
  const last = rows.find(({ seq }) => !undone.has(seq));
  const isByUs = last?.actor_type === T3_ACTOR.type && last.actor_id === T3_ACTOR.id;
  return isByUs && chatIdOf(last.thread_id) === chatId;
}

/**
 * Gives the item back to the user, who would wait for its agent in vain. With the chat that this is
 * about, the item is its again once the agent goes on.
 */
export function returnFromChat(
  core: B4WorkCore,
  itemId: string,
  reason: string,
  chatId: string | null,
): void {
  const waitingNote =
    reason.length > MAX_WAITING_NOTE_LEN ? `${reason.slice(0, MAX_WAITING_NOTE_LEN - 1)}…` : reason;
  core.updateItem(
    itemId,
    { waitingOn: "me", waitingNote },
    {
      actor: T3_ACTOR,
      batchId: randomUUID(),
      threadId: chatId && `${T3_THREAD_PREFIX}${chatId}`,
    },
  );
}

/** The agent goes on with an item that B4Work had given back. */
export function resumeInChat(core: B4WorkCore, itemId: string): void {
  core.updateItem(
    itemId,
    { waitingOn: "agent", waitingNote: null },
    { actor: T3_ACTOR, batchId: randomUUID() },
  );
}
