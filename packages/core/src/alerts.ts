import { type Alert, type SlimEventNotification, agentName, readHandedIn } from "@b4work/contracts";
import { isClosed } from "./agentWork.ts";
import type { CoreContext } from "./context.ts";
import { EMAIL_ACTOR } from "./email.ts";
import { AGENT_WATCH_ACTOR, T3_ACTOR } from "./itemEvents.ts";
import { getProposal } from "./proposals.ts";

/** GitHub tells people itself, and the sample project is only there to look at. */
const HEARD_OF: ReadonlySet<string> = new Set([EMAIL_ACTOR.id, T3_ACTOR.id, AGENT_WATCH_ACTOR.id]);

/**
 * What to tell the user about a change, or null when it can wait. Agents that need them can't, and
 * neither can one that has stopped, or email that needs their attention.
 */
export function describeAlert(ctx: CoreContext, event: SlimEventNotification): Alert | null {
  if (event.actorType === "user") return null;
  if (event.action === "proposal.created") return describeRequest(ctx, event);
  return event.entityType === "item" ? describeWaitingItem(ctx, event) : null;
}

function getTopic({ entityType, entityId }: SlimEventNotification): string {
  return `${entityType}:${entityId}`;
}

function describeRequest(ctx: CoreContext, event: SlimEventNotification): Alert | null {
  const request = getProposal(ctx, event.entityId);
  // The user may allow this without being asked
  if (request?.status !== "pending") return null;
  return {
    id: event.id,
    topic: getTopic(event),
    title: `${agentName(request.requestedBy)} asks for your approval`,
    text: request.title,
    itemId: null,
    spaceId: request.spaceId,
  };
}

function describeWaitingItem(ctx: CoreContext, event: SlimEventNotification): Alert | null {
  const change = ctx.conn.db
    .prepare(
      `SELECT actor_type, actor_id FROM event_log
       WHERE seq = ? AND undoes_seq IS NULL
         AND (json_extract(patch_after_json, '$.waitingOn') = 'me'
           OR json_type(patch_after_json, '$.waitingNote') = 'text')`,
    )
    .get(event.seq) as { actor_type: string; actor_id: string } | undefined;
  if (!change) return null;
  const byAgent = change.actor_type === "agent";
  if (!byAgent && !HEARD_OF.has(change.actor_id)) return null;

  const item = ctx.getItem(event.entityId);
  if (item?.waitingOn !== "me" || isClosed(ctx, item)) return null;

  const { title, waitingNote: note } = item;
  const { id: itemId, spaceId } = item;
  const alert = { id: event.id, topic: getTopic(event), itemId, spaceId };
  if (!byAgent) return { ...alert, title, text: note ?? "" };
  const who = agentName(change.actor_id);
  if (!note) return { ...alert, title: `${who} needs you`, text: title };
  const done = readHandedIn(item);
  if (done !== null) return { ...alert, title: `${who} finished "${title}"`, text: done };
  // Without an item to ask about, the question is the title
  return note.startsWith(title)
    ? { ...alert, title: `${who} has a question`, text: note }
    : { ...alert, title: `${who} asks about "${title}"`, text: note };
}
