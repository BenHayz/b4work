import type { Item, UpdateItemInput, WaitingOn } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts";
import {
  type AgentSpaceScope,
  type CoreContext,
  DEFAULT_ACTOR,
  type MutationOptions,
} from "./context.ts";
import { ITEM_COLUMNS_SQL } from "./itemSql.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";

/** A deadline starts to show on Today this many days before it is due. */
export const DUE_SOON_DAYS = 2;

/** Who an item in Later waits on: a date, unless a Space item is with someone already. */
export function waitingOnAfterLater(item: Item): WaitingOn {
  return item.spaceId === null ? "date" : (item.waitingOn ?? "date");
}

/**
 * True when an update puts off a deadline that Today is showing: the user moves the item to a later
 * day or sends it to Later. Only the user can; an agent's changes never hide a deadline.
 *
 * `updateItem` then keeps the day in `meta.putOffOn` for `isPutOff` below.
 */
export function putsDeadlineOff(
  patch: UpdateItemInput,
  dueAt: string | null,
  todayKey: string,
  options: MutationOptions,
): boolean {
  if ((options.actor ?? DEFAULT_ACTOR).type !== "user") return false;
  if (!dueAt || dueAt.slice(0, 10) > shiftDateKey(todayKey, DUE_SOON_DAYS)) return false;
  if (patch.scheduledFor) return patch.scheduledFor.slice(0, 10) > todayKey;
  const toLater =
    patch.scheduledFor === null && (patch.waitingOn === "agent" || patch.waitingOn === "other");
  return patch.waitingOn === "date" || toLater;
}

/**
 * True while a deadline stays off Today because the user put it off. Put off before the due day, it
 * comes back on the due day. Put off on the due day or after, it stays away until the day the user
 * picked, or for as long as it is in Later.
 */
export function isPutOff(
  item: Pick<Item, "dueAt" | "scheduledFor" | "waitingOn" | "meta">,
  todayKey: string,
): boolean {
  const putOffOn = item.meta.putOffOn;
  if (typeof putOffOn !== "string" || !item.dueAt) return false;
  const stillWaiting = item.scheduledFor
    ? item.scheduledFor.slice(0, 10) > todayKey
    : item.waitingOn !== null;
  if (!stillWaiting) return false;
  const dueKey = item.dueAt.slice(0, 10);
  const showingSince = dueKey <= todayKey ? dueKey : shiftDateKey(dueKey, -DUE_SOON_DAYS);
  return putOffOn >= showingSince;
}

/** Open items due by `throughKey` that belong on Today, earliest deadline first. */
export function listDueItems(
  ctx: CoreContext,
  todayKey: string,
  throughKey: string,
  agentSpaceScope?: AgentSpaceScope,
): Item[] {
  let scopeSql = "";
  const scopeParams: string[] = [];
  if (agentSpaceScope) {
    const { allowsGlobal, allowedSpaceIds } = agentSpaceScope;
    if (!allowsGlobal && allowedSpaceIds.length === 0) {
      return [];
    }
    if (allowsGlobal && allowedSpaceIds.length === 0) {
      scopeSql = "AND i.space_id IS NULL";
    } else if (!allowsGlobal) {
      scopeSql = "AND i.space_id IN (SELECT value FROM json_each(?))";
      scopeParams.push(JSON.stringify(allowedSpaceIds));
    } else {
      scopeSql = "AND (i.space_id IS NULL OR i.space_id IN (SELECT value FROM json_each(?)))";
      scopeParams.push(JSON.stringify(allowedSpaceIds));
    }
  }

  const rows = ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS_SQL}
       FROM items i
       LEFT JOIN spaces sp ON sp.id = i.space_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE i.deleted_at IS NULL
         AND i.archived_at IS NULL
         AND i.completed_at IS NULL
         AND i.due_at IS NOT NULL
         AND i.due_at < ?
         AND (i.space_id IS NULL OR (sp.deleted_at IS NULL AND sp.archived_at IS NULL))
         AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled'))
         ${scopeSql}
       ORDER BY i.due_at ASC, i.position ASC`,
    )
    .all(shiftDateKey(throughKey, 1), ...scopeParams) as unknown as ItemRow[];
  return rows.map(mapItemRow).filter((item) => !isPutOff(item, todayKey));
}
