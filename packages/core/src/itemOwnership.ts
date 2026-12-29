import {
  type ActorType,
  agentIdFromClient,
  agentName,
  getLocalTime,
  type Item,
  type ItemComment,
  isSameItemAgent,
  isSilentAgentReturn,
  itemAgentLabel,
  knownAgentName,
  readAgentRef,
  readHandedIn,
  readOpenQuestions,
} from "@b4work/contracts";
import type { CoreContext } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { chatIdOf, type Move } from "./itemChats.ts";
import { getSetBy, listHandovers } from "./itemEvents.ts";
import { type ItemCommentRow, mapItemCommentRow } from "./mappers.ts";

/** The same agent can work in several chats at a time, so its name alone doesn't tell. */
export interface AgentSession {
  /** Where it works, such as a chat or a branch, when it said so. */
  agentRef: string | null;
  actorId: string;
  threadId: string | null;
}

function takeoverHint(allowTakeoverHint: boolean, condition: string): string {
  return allowTakeoverHint
    ? `Pass takeover: true only if ${condition}.`
    : `Start work with takeover: true first only if ${condition}.`;
}

export function assertNotTaken(
  ctx: CoreContext,
  item: Item,
  session: AgentSession,
  { allowTakeoverHint = true }: { allowTakeoverHint?: boolean } = {},
): void {
  const current = readAgentRef(item);
  if (session.agentRef !== null && session.agentRef === current && !namesAgent(current)) return;

  if (item.waitingOn === "me") {
    if (isSilentAgentReturn(item)) {
      if (isSameItemAgent(item, session.actorId)) return;
      throw new B4WorkError(
        "CONFLICT",
        `"${item.title}" waits for the user because ${itemAgentLabel(item)} hasn't been heard of. ${takeoverHint(allowTakeoverHint, "the user wants you to take over")}`,
      );
    }
    if (readHandedIn(item) !== null) {
      const handedIn = getLastAgentHandoff(ctx, item.id);
      if (handedIn && isSameSession(handedIn, session)) return;
      const who = handedIn ? ` from ${agentName(handedIn.actorId)}` : "";
      throw new B4WorkError(
        "CONFLICT",
        `"${item.title}" waits for the user to check work${who}. ${takeoverHint(allowTakeoverHint, "the user wants you to go on")}`,
      );
    }
    const asked = getOpenQuestion(ctx, item);
    if (!asked || isSameSession(asked, session)) return;
    throw new B4WorkError(
      "CONFLICT",
      `"${item.title}" waits for the user to answer a question from ${agentName(asked.actorId)}. ${takeoverHint(allowTakeoverHint, "the user answered it or wants you to go on")}`,
    );
  }
  if (item.waitingOn !== "agent") return;

  const [last, ...earlier] = listHandovers(ctx, item.id);
  if (last?.actorType === "agent") {
    if (isSameSession(last, session)) return;
    throw new B4WorkError(
      "CONFLICT",
      `${agentName(last.actorId)} has been working on "${item.title}" since ${getLocalTime(new Date(last.createdAt))}. ${takeoverHint(allowTakeoverHint, "that was you, or if the user wants you to take over")}`,
    );
  }
  if (last && chatIdOf(last.threadId) && last.threadId !== session.threadId) {
    // Not every agent knows its chat, so one without may be in there
    const isElsewhere =
      chatIdOf(session.threadId) !== null ||
      earlier.some((move) => move.actorType === "agent" && move.threadId === last.threadId);
    if (isElsewhere) {
      throw new B4WorkError(
        "CONFLICT",
        `The user gave "${item.title}" to another chat at ${getLocalTime(new Date(last.createdAt))}. ${takeoverHint(allowTakeoverHint, "the user wants you to do it instead")}`,
      );
    }
  }
  if (
    current !== null &&
    namesAgent(current) &&
    agentIdFromClient(current) !== session.actorId &&
    getSetBy(ctx, item, "agentRef")?.type === "user"
  ) {
    throw new B4WorkError(
      "CONFLICT",
      `The user gave "${item.title}" to ${agentName(agentIdFromClient(current))}. ${takeoverHint(allowTakeoverHint, "the user wants you to do it instead")}`,
    );
  }
}

/** Whether another agent or chat currently owns `item` (without throwing). */
export function isTakenByAnother(ctx: CoreContext, item: Item, session: AgentSession): boolean {
  try {
    assertNotTaken(ctx, item, session);
    return false;
  } catch (err) {
    if (err instanceof B4WorkError && err.code === "CONFLICT") return true;
    throw err;
  }
}

export function getLastAgentHandoff(ctx: CoreContext, itemId: string): ItemComment | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT * FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL AND kind = 'handoff'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(itemId) as unknown as ItemCommentRow | undefined;
  return row && row.actor_type === "agent" ? mapItemCommentRow(row) : null;
}

export function isSameSession(
  move: Pick<Move, "actorId" | "threadId">,
  session: AgentSession,
): boolean {
  return move.threadId !== null && session.threadId !== null
    ? move.threadId === session.threadId
    : move.actorId === session.actorId;
}

/** An agent's question that the user hasn't answered yet. */
export function getOpenQuestion(
  ctx: CoreContext,
  item: Pick<Item, "id" | "waitingOn" | "waitingNote" | "meta">,
): Pick<Move, "actorId" | "threadId"> | null {
  const last = ctx.conn.db
    .prepare(
      `SELECT kind, actor_type AS actorType, actor_id AS actorId, thread_id AS threadId
       FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL AND kind IN ('question', 'answer', 'approved', 'handoff')
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(item.id) as
    | { kind: string; actorType: ActorType; actorId: string; threadId: string | null }
    | undefined;
  if (last?.kind === "question" && last.actorType === "agent") return last;
  // When an agent asked 2+ questions and the user answered one of them, the item still waits on
  // the user for the remaining question(s) — keep identifying the asking chat so other chats
  // cannot take over and the same chat can add another question without losing the remaining one.
  if (
    item.waitingOn === "me" &&
    readHandedIn(item) === null &&
    !isSilentAgentReturn(item) &&
    (readOpenQuestions(item).length > 0 ||
      (item.meta._t3WaitingKind === "question" && hasMatchingAgentQuestion(ctx, item)))
  ) {
    const latestQuestion = ctx.conn.db
      .prepare(
        `SELECT actor_type AS actorType, actor_id AS actorId, thread_id AS threadId
         FROM item_comments
         WHERE item_id = ? AND deleted_at IS NULL AND kind = 'question' AND actor_type = 'agent'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(item.id) as
      | { actorType: ActorType; actorId: string; threadId: string | null }
      | undefined;
    return latestQuestion ?? null;
  }
  return null;
}

function hasMatchingAgentQuestion(
  ctx: CoreContext,
  item: Pick<Item, "id" | "waitingNote">,
): boolean {
  const note = item.waitingNote?.trim();
  if (!note) return false;
  const rows = ctx.conn.db
    .prepare(
      `SELECT body FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL AND kind = 'question' AND actor_type = 'agent'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 20`,
    )
    .all(item.id) as Array<{ body: string }>;
  return rows.some(({ body }) => {
    const firstPara = body.split(/\r?\n\r?\n/, 1)[0]?.trim() ?? "";
    return firstPara === note;
  });
}

export function namesAgent(ref: string): boolean {
  return knownAgentName(agentIdFromClient(ref)) !== null;
}
