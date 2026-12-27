import { randomUUID } from "node:crypto";
import {
  DEFAULT_T3_SETTINGS,
  type Space,
  type T3Settings,
  type UpdateT3SettingsInput,
} from "@b4work/contracts";
import { isClosed } from "./agentWork.ts";
import { readAppState } from "./appState.ts";
import type { B4WorkCore } from "./b4work.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { REFUSED_PREFIX, SOON_PREFIX, WAITING_PREFIX, waitingChatIdOf } from "./itemChats.ts";
import { T3_ACTOR } from "./itemEvents.ts";

/** Where these live in `app_state`. Workspace exports leave them out. */
export const T3_SETTINGS_KEY = "t3_settings";
export const T3_MEMORY_KEY = "t3_memory";

export function getT3Settings(ctx: Pick<CoreContext, "conn">): T3Settings {
  return { ...DEFAULT_T3_SETTINGS, ...readAppState<Partial<T3Settings>>(ctx, T3_SETTINGS_KEY) };
}

export function updateT3Settings(
  core: B4WorkCore,
  patch: UpdateT3SettingsInput,
  options: MutationOptions = {},
): T3Settings {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user may change the T3 Code settings");
  }
  return core.runInTransaction(() => {
    const current = getT3Settings(core);
    const next: T3Settings = { ...current, ...patch };
    if (!next.enabled) next.since = null;
    else if (!current.enabled) next.since = core.nowIso();
    core.setAppStateJson(T3_SETTINGS_KEY, next);
    if (current.enabled && !next.enabled) {
      cancelWaitingRepliesOnDisable(core);
    }
    return next;
  });
}

/**
 * Cancels replies waiting for T3 Code when the user switches it off, so re-enabling T3 Code later
 * never fires stale replies. Affected open items come back to the user under Needs me.
 */
function cancelWaitingRepliesOnDisable(core: B4WorkCore): void {
  const rows = core.conn.db
    .prepare(
      `SELECT id, item_id, thread_id, EXISTS (
         SELECT 1 FROM item_comments later
         WHERE later.item_id = c.item_id AND later.deleted_at IS NULL AND later.kind = 'handoff'
           AND (later.created_at, later.rowid) > (c.created_at, c.rowid)) AS is_read
       FROM item_comments c
       WHERE deleted_at IS NULL
         AND (thread_id LIKE '${WAITING_PREFIX}%' OR thread_id LIKE '${SOON_PREFIX}%')
       ORDER BY created_at, rowid`,
    )
    .all() as Array<{ id: string; item_id: string; thread_id: string; is_read: number }>;
  if (rows.length === 0) return;

  const setThread = core.conn.db.prepare("UPDATE item_comments SET thread_id = ? WHERE id = ?");
  const itemsToReturn = new Set<string>();
  for (const row of rows) {
    const item = core.getItem(row.item_id);
    const chatId = waitingChatIdOf(row.thread_id);
    const isStillNeeded =
      row.is_read === 0 && item !== null && item.waitingOn === "agent" && !isClosed(core, item);
    if (isStillNeeded && chatId) {
      setThread.run(`${REFUSED_PREFIX}${chatId}`, row.id);
      itemsToReturn.add(item.id);
    } else {
      // Obsolete, already-read, or closed-item replies are cleared silently without a false "Not sent" mark
      setThread.run(null, row.id);
    }
  }

  for (const itemId of itemsToReturn) {
    core.updateItem(
      itemId,
      {
        waitingOn: "me",
        waitingNote: "Your reply wasn't sent because T3 Code was switched off.",
      },
      { actor: T3_ACTOR, batchId: randomUUID() },
    );
  }
}

/** What B4Work keeps in mind about the T3 Code on this computer. */
export interface T3Memory {
  /** What it calls this computer in the addresses of its chats. */
  environmentId: string | null;
  /** By Space, the project that everything in there uses, or else the last one that was used. */
  spaceProjects: Record<string, { id: string; isForAll: boolean }>;
}

export function getT3Memory(ctx: Pick<CoreContext, "conn">): T3Memory {
  const known = readAppState<Partial<T3Memory>>(ctx, T3_MEMORY_KEY);
  return { environmentId: null, spaceProjects: {}, ...known };
}

export function rememberT3(core: B4WorkCore, news: Partial<T3Memory>): void {
  core.setAppStateJson(T3_MEMORY_KEY, { ...getT3Memory(core), ...news });
}

/**
 * The Spaces with a project in T3 Code: the user chose one for everything in there, or it's most
 * likely where the folder of the Space is.
 */
export function listSpaceIdsWithProject(
  ctx: Pick<CoreContext, "conn">,
  spaces: ReadonlyArray<Pick<Space, "id" | "repoPath">>,
): string[] {
  const { spaceProjects } = getT3Memory(ctx);
  return spaces
    .filter(({ id, repoPath }) => repoPath !== null || spaceProjects[id]?.isForAll)
    .map(({ id }) => id);
}
