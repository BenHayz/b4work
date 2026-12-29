import { randomUUID } from "node:crypto";
import {
  formatSilentAgentNote,
  type Item,
  readAgentLastSignAt,
  readAgentSilentLeftAt,
  readAgentStartedAt,
  SILENT_AGENT_AFTER_MS,
} from "@b4work/contracts";
import { clearSilentAgentMarkers } from "./agentActivity.ts";
import type { B4WorkCore } from "./b4work.ts";
import { AGENT_WATCH_ACTOR, getSetBy, getUndoneItemSeqs } from "./itemEvents.ts";
import { IS_OPEN_SQL } from "./itemSql.ts";
import { type ItemRow, mapItemRow } from "./mappers.ts";
import { isActiveAgentScope } from "./modules.ts";
import { listItemsInChats } from "./t3.ts";

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Whether this item is still inside an active email-started agent run (which keeps its own
 * 2-hour timeout in `returnSilentEmailItems`).
 */
export function isActiveEmailAgentStart(core: B4WorkCore, item: Item): boolean {
  if (getSetBy(core, item, "agentRef")?.type === "user") return false;
  const latest = core.conn.db
    .prepare("SELECT started_at FROM email_agent_starts WHERE item_id = ? ORDER BY id DESC LIMIT 1")
    .get(item.id) as { started_at: string } | undefined;
  if (!latest) return false;

  const undone = getUndoneItemSeqs(core, item.id);
  const transitions = core.conn.db
    .prepare(
      `SELECT seq FROM event_log
       WHERE entity_type = 'item' AND entity_id = ? AND undoes_seq IS NULL
         AND created_at > ?
         AND json_type(patch_after_json, '$.waitingOn') IS NOT NULL
         AND json_extract(patch_after_json, '$.waitingOn') IS NOT 'agent'
       ORDER BY seq DESC`,
    )
    .all(item.id, latest.started_at) as Array<{ seq: number }>;

  // If the item never left waitingOn='agent' after the email agent started, it's still that run.
  return !transitions.some(({ seq }) => !undone.has(seq));
}

/**
 * Hands back interactive/MCP agent items whose agent actually started work (`meta.agentStartedAt`)
 * and hasn't shown a sign of life for 24 hours (`SILENT_AGENT_AFTER_MS`).
 *
 * Leaves alone:
 * - Copied-prompt handoffs where no agent ever called `b4work_start_work`
 * - Items managed by T3 Code live thread polling
 * - Items inside an active 2-hour email-agent run
 * - Items left with the agent via "Leave it" or freshly answered by the user within the last 24h
 */
export function returnSilentAgentItems(core: B4WorkCore): Item[] {
  return core.runInTransaction(() => {
    const nowIso = core.nowIso();
    const now = new Date(nowIso);
    const nowMs = now.getTime();

    const rows = core.conn.db
      .prepare(
        `SELECT i.*
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         LEFT JOIN statuses st ON st.id = i.status_id
         WHERE i.deleted_at IS NULL
           AND i.archived_at IS NULL
           AND (i.space_id IS NULL OR (s.deleted_at IS NULL AND s.archived_at IS NULL))
           AND ${IS_OPEN_SQL}
           AND i.waiting_on = 'agent'
           AND json_type(i.meta_json, '$.agentStartedAt') = 'text'`,
      )
      .all() as unknown as ItemRow[];

    if (rows.length === 0) return [];

    // B4Work polls T3 Code itself for live chats
    const inChats = new Set([...listItemsInChats(core).values()].flat().map(({ item }) => item.id));
    const returned: Item[] = [];

    for (const row of rows) {
      const item = mapItemRow(row);
      if (inChats.has(item.id)) continue;
      if (!isActiveAgentScope(core, item.spaceId)) continue;
      if (isActiveEmailAgentStart(core, item)) continue;

      const startedAt = readAgentStartedAt(item.meta);
      if (!startedAt) continue;
      const lastSign = readAgentLastSignAt(item.meta) ?? startedAt;
      const lastSignMs = parseTimestampMs(lastSign);
      if (lastSignMs === null) continue;

      // Silence window starts from the latest of: last agent sign, "Leave it", or when the item
      // returned to the agent (e.g. a human answering a question days later).
      let clockStartMs = lastSignMs;
      const leftAtMs = parseTimestampMs(readAgentSilentLeftAt(item.meta));
      if (leftAtMs !== null && leftAtMs > clockStartMs) clockStartMs = leftAtMs;
      const waitingSinceMs = parseTimestampMs(item.meta.waitingSince);
      if (waitingSinceMs !== null && waitingSinceMs > clockStartMs) clockStartMs = waitingSinceMs;

      if (nowMs - clockStartMs < SILENT_AGENT_AFTER_MS) continue;

      const note = formatSilentAgentNote(item, lastSign, now);
      const nextMeta = {
        ...clearSilentAgentMarkers(item.meta),
        agentSilentSince: lastSign,
      };
      const updated = core.updateItem(
        item.id,
        {
          waitingOn: "me",
          waitingNote: note,
          meta: nextMeta,
        },
        { actor: AGENT_WATCH_ACTOR, batchId: randomUUID() },
      );
      returned.push(updated);
    }

    return returned;
  });
}
