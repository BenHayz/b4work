import {
  type Alert,
  agentName,
  getLocalDateKey,
  type Item,
  parseReminderTime,
  readHandedIn,
  readItemStartTime,
  type SlimEventNotification,
  shiftDateKey,
} from "@b4work/contracts";
import { isClosed } from "./agentWork.ts";
import type { CoreContext } from "./context.ts";
import { listDueItems } from "./deadlines.ts";
import { EMAIL_ACTOR } from "./email.ts";
import { AGENT_WATCH_ACTOR, T3_ACTOR } from "./itemEvents.ts";
import { ITEM_EFFECTIVE_END_DATE_SQL } from "./itemSql.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";
import { getProposal, resolveProposalSpaceIds } from "./proposals.ts";
import {
  getMorningReminderLastSentDate,
  getReminderSettings,
  getTimedItemRemindersSent,
  recordTimedItemRemindersSent,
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
  const allSpaces = resolveProposalSpaceIds(ctx, request);
  if (allSpaces.some((sid) => !ctx.canAgentAccessSpace(sid))) return null;
  const mutatedSpaces = resolveProposalSpaceIds(ctx, {
    spaceId: request.spaceId,
    commandId: request.commandId,
    payload: request.payload,
  });
  if (
    mutatedSpaces.some((sid) => {
      if (sid === null) return false;
      const space = ctx.getSpace(sid);
      return !space || space.archivedAt !== null;
    })
  ) {
    return null;
  }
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
         AND ${ITEM_EFFECTIVE_END_DATE_SQL} < ?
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

/** Persists today's local date key once a morning reminder has been delivered. */
export function markMorningReminderSent(ctx: CoreContext, dateKey: string): void {
  setMorningReminderLastSentDate(ctx, dateKey);
}

/**
 * Checks whether the opt-in daily morning reminder should fire now, persisting today's local date
 * key in `app_state` so it emits at most once per local day (even across daemon restarts).
 */
export function checkMorningReminder(ctx: CoreContext, now?: Date): Alert | null {
  const match = evaluateMorningReminder(ctx, now);
  if (!match) return null;
  markMorningReminderSent(ctx, match.dateKey);
  return match.alert;
}

const TIMED_REMINDER_LEAD_MS = 10 * 60 * 1000;

export interface TimedItemReminderMatch {
  alert: Alert;
  sentKey: string;
  dateKey: string;
}

function stripLeadingStartTime(title: string, startTime: string): string {
  const trimmed = title.trim();
  if (trimmed.startsWith(`${startTime} `)) {
    return trimmed.slice(startTime.length + 1).trim() || trimmed;
  }
  const unpadded = startTime.startsWith("0") ? startTime.slice(1) : null;
  if (unpadded && trimmed.startsWith(`${unpadded} `)) {
    return trimmed.slice(unpadded.length + 1).trim() || trimmed;
  }
  return trimmed;
}

/**
 * Evaluates which opt-in 10-minute-before timed-item notifications are due at `now` without
 * mutating state. Returns empty when disabled, when Today is off, or when already sent.
 */
export function evaluateTimedItemReminders(ctx: CoreContext, now?: Date): TimedItemReminderMatch[] {
  const settings = getReminderSettings(ctx);
  if (!settings.timedItemReminderEnabled) return [];
  if (!ctx.isModuleEnabled("today")) return [];

  const current = now ?? new Date(ctx.nowIso());
  const todayKey = getLocalDateKey(current);
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const alreadySent = getTimedItemRemindersSent(ctx);

  const rows = ctx.conn.db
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
         AND i.scheduled_for IN (?, ?)
       ORDER BY i.scheduled_for ASC, i.position ASC, i.id ASC`,
    )
    .all(todayKey, tomorrowKey) as unknown as ItemRow[];

  const matches: Array<TimedItemReminderMatch & { startMs: number }> = [];
  for (const row of rows) {
    const item = mapItemRow(row);
    const dateKey = item.scheduledFor;
    const startTime = readItemStartTime(item.meta);
    if (!dateKey || !startTime) continue;

    const sentKey = `${item.id}@${dateKey}T${startTime}`;
    if (alreadySent[sentKey]) continue;

    const [y = 2026, m = 1, d = 1] = dateKey.split("-").map(Number);
    const [hour = 0, minute = 0] = startTime.split(":").map(Number);
    const startMs = new Date(y, m - 1, d, hour, minute, 0, 0).getTime();
    const msUntilStart = startMs - current.getTime();
    if (msUntilStart < 0 || msUntilStart > TIMED_REMINDER_LEAD_MS) continue;

    matches.push({
      startMs,
      sentKey,
      dateKey,
      alert: {
        id: `timed-item:${item.id}:${dateKey}T${startTime}`,
        topic: `item:${item.id}`,
        title: `At ${startTime}`,
        text: stripLeadingStartTime(item.title, startTime),
        itemId: item.id,
        spaceId: item.spaceId,
      },
    });
  }

  matches.sort((a, b) => a.startMs - b.startMs);
  return matches.map(({ alert, sentKey, dateKey }) => ({ alert, sentKey, dateKey }));
}

/** Persists delivered timed-item reminder keys in `app_state`. */
export function markTimedItemRemindersSent(
  ctx: CoreContext,
  entries: ReadonlyArray<{ sentKey: string; dateKey: string }>,
  todayKey: string,
): void {
  recordTimedItemRemindersSent(ctx, entries, todayKey);
}

/**
 * Checks whether any opt-in 10-minute-before timed-item notifications should fire now, persisting
 * their sent keys in `app_state` so each `(item, day, startTime)` fires at most once.
 */
export function checkTimedItemReminders(ctx: CoreContext, now?: Date): Alert[] {
  const current = now ?? new Date(ctx.nowIso());
  const matches = evaluateTimedItemReminders(ctx, current);
  if (matches.length === 0) return [];
  const todayKey = getLocalDateKey(current);
  markTimedItemRemindersSent(
    ctx,
    matches.map(({ sentKey, dateKey }) => ({ sentKey, dateKey })),
    todayKey,
  );
  return matches.map((m) => m.alert);
}
