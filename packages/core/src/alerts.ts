import {
  type Alert,
  agentName,
  getLocalDateKey,
  type Item,
  parseReminderTime,
  readHandedIn,
  type SlimEventNotification,
} from "@b4work/contracts";
import { isClosed } from "./agentWork.ts";
import type { CoreContext } from "./context.ts";
import { listDueItems } from "./deadlines.ts";
import { EMAIL_ACTOR } from "./email.ts";
import { AGENT_WATCH_ACTOR, T3_ACTOR } from "./itemEvents.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";
import { getProposal } from "./proposals.ts";
import {
  getMorningReminderLastSentDate,
  getReminderSettings,
  setMorningReminderLastSentDate,
} from "./reminders.ts";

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
  if (item.spaceId !== null && ctx.getSpace(item.spaceId)?.archivedAt !== null) return null;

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

function sortDueMorningItems(items: readonly Item[]): Item[] {
  return [...items].sort((a, b) => {
    const aUrgent = a.priority === "urgent" ? 0 : 1;
    const bUrgent = b.priority === "urgent" ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    const aDue = a.dueAt ?? "";
    const bDue = b.dueAt ?? "";
    if (aDue !== bDue) return aDue < bDue ? -1 : 1;
    if (a.position !== b.position) return a.position < b.position ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Evaluates whether the opt-in daily morning reminder should fire at `now` without mutating state.
 * Returns null when disabled, before the configured local start time, already sent for the local
 * day, when the Today module is off, or when nothing is due today, overdue, or left from earlier.
 */
export function evaluateMorningReminder(
  ctx: CoreContext,
  now?: Date,
): { alert: Alert; dateKey: string } | null {
  const settings = getReminderSettings(ctx);
  if (!settings.morningReminderEnabled) return null;
  if (!ctx.isModuleEnabled("today")) return null;

  const current = now ?? new Date(ctx.nowIso());
  const todayKey = getLocalDateKey(current);
  const startTime = parseReminderTime(settings.morningReminderTime) ?? { hour: 9, minute: 0 };
  const currentMinutes = current.getHours() * 60 + current.getMinutes();
  const targetMinutes = startTime.hour * 60 + startTime.minute;
  if (currentMinutes < targetMinutes) return null;

  if (getMorningReminderLastSentDate(ctx) === todayKey) return null;

  const allDue = listDueItems(ctx, todayKey, todayKey);
  const dueToday = sortDueMorningItems(
    allDue.filter((item) => item.dueAt?.slice(0, 10) === todayKey),
  );
  const overdue = sortDueMorningItems(
    allDue.filter((item) => (item.dueAt?.slice(0, 10) ?? "") < todayKey),
  );

  const rolloverRows = ctx.conn.db
    .prepare(
      `SELECT i.*
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NULL
         AND (i.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))
         AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
         AND i.scheduled_for IS NOT NULL
         AND i.scheduled_for < ?
         AND i.waiting_on IS NOT 'me'
       ORDER BY i.scheduled_for ASC, i.position ASC`,
    )
    .all(todayKey) as unknown as ItemRow[];
  const rolloverItems = rolloverRows.map(mapItemRow);

  const seen = new Set<string>();
  const dedup = (items: readonly Item[]): Item[] => {
    const out: Item[] = [];
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  };

  const uniqueDueToday = dedup(dueToday);
  const uniqueOverdue = dedup(overdue);
  const uniqueLeftover = dedup(rolloverItems);
  const totalCount = uniqueDueToday.length + uniqueOverdue.length + uniqueLeftover.length;
  if (totalCount === 0) return null;

  let title: string;
  let lead: Item;
  if (uniqueDueToday.length > 0) {
    title = "Due today";
    lead = uniqueDueToday[0] as Item;
  } else if (uniqueOverdue.length > 0) {
    title = "Overdue";
    lead = uniqueOverdue[0] as Item;
  } else {
    title = "Left from earlier";
    lead = uniqueLeftover[0] as Item;
  }

  const more = totalCount - 1;
  const text = more > 0 ? `${lead.title}, and ${more} more` : lead.title;

  return {
    dateKey: todayKey,
    alert: {
      id: `morning-reminder:${todayKey}`,
      topic: "morning-reminder",
      title,
      text,
      itemId: null,
      spaceId: null,
      route: "/today",
    },
  };
}

/**
 * Checks whether the opt-in daily morning reminder should fire now, persisting today's local date
 * key in `app_state` so it emits at most once per local day (even across daemon restarts).
 */
export function checkMorningReminder(ctx: CoreContext, now?: Date): Alert | null {
  const match = evaluateMorningReminder(ctx, now);
  if (!match) return null;
  setMorningReminderLastSentDate(ctx, match.dateKey);
  return match.alert;
}
