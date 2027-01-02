import type { InboxSettings, Item, ModuleId, Space, SpaceList } from "@b4work/contracts";
import { readAppState, writeAppState } from "./appState.ts";
import type { CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { IS_TOP_LEVEL_SQL } from "./itemSql.ts";
import { createList, getDefaultListForSpace, getList, listLists } from "./lists.ts";
import { isModuleEnabledForScope } from "./modules.ts";
import { createSpace, getSpace, listSpaces } from "./spaces.ts";

export const INBOX_LIST_ID_KEY = "inbox_list_id";

const SYSTEM_WORKSPACE_OPTIONS: MutationOptions = {
  actor: { type: "system", id: "workspace" },
};

/**
 * Returns the configured Intake backing List ID when both the List and its Space exist,
 * are non-deleted, and are non-archived. Returns `null` if unset or if the List/Space is
 * archived or deleted (preserving the stored setting so Undo/restore brings it back).
 */
export function readInboxListId(ctx: Pick<CoreContext, "conn">): string | null {
  const raw = readAppState<unknown>(ctx, INBOX_LIST_ID_KEY);
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const row = ctx.conn.db
    .prepare(
      `SELECT l.id
       FROM lists l
       JOIN spaces s ON s.id = l.space_id
       WHERE l.id = ?
         AND l.deleted_at IS NULL
         AND l.archived_at IS NULL
         AND s.deleted_at IS NULL
         AND s.archived_at IS NULL`,
    )
    .get(raw) as { id: string } | undefined;
  return row ? row.id : null;
}

export function getInboxSettings(ctx: Pick<CoreContext, "conn">): InboxSettings {
  return { inboxListId: readInboxListId(ctx) };
}

export function getInboxList(ctx: CoreContext): { space: Space; list: SpaceList } | null {
  const listId = readInboxListId(ctx);
  if (!listId) return null;
  const list = getList(ctx, listId);
  if (!list || list.archivedAt !== null) return null;
  const space = getSpace(ctx, list.spaceId);
  if (!space || space.archivedAt !== null) return null;
  return { space, list };
}

/**
 * Human-only workspace setting: chooses which active Space -> List backs Intake capture and triage.
 * Pass `null` to clear the default inbox list.
 */
export function setInboxListId(
  ctx: CoreContext,
  listId: string | null,
  options: MutationOptions = {},
): InboxSettings {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can change the default inbox list.");
  }
  return ctx.conn.transaction(() => {
    if (listId !== null) {
      const list = getList(ctx, listId);
      if (!list) {
        throw new B4WorkError("NOT_FOUND", `List not found: ${listId}`);
      }
      if (list.archivedAt !== null) {
        throw new B4WorkError(
          "VALIDATION",
          "An archived list can't be the default inbox list. Unarchive it first.",
        );
      }
      const space = getSpace(ctx, list.spaceId);
      if (!space) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${list.spaceId}`);
      }
      if (space.archivedAt !== null) {
        throw new B4WorkError(
          "VALIDATION",
          `The Space "${space.name}" is archived. Unarchive it first.`,
        );
      }
    }
    writeAppState(ctx, INBOX_LIST_ID_KEY, listId);
    return { inboxListId: listId };
  });
}

/**
 * Returns the first active (non-archived) non-inbox List in `spaceId`, falling back to
 * `getDefaultListForSpace` when the inbox list is the only list in that Space.
 */
export function resolveDefaultListIdForSpace(ctx: CoreContext, spaceId: string): string | null {
  const inboxListId = readInboxListId(ctx);
  if (inboxListId) {
    const row = ctx.conn.db
      .prepare(
        `SELECT id FROM lists
         WHERE space_id = ? AND deleted_at IS NULL AND archived_at IS NULL AND id != ?
         ORDER BY position ASC, created_at ASC, rowid ASC
         LIMIT 1`,
      )
      .get(spaceId, inboxListId) as { id: string } | undefined;
    if (row) return row.id;
  }
  return getDefaultListForSpace(ctx, spaceId)?.id ?? null;
}

/**
 * Non-mutating lookup of the default Space ID for untargeted entities (Pages, Daily Logs, Habits,
 * and untargeted Items). Prefers the Space holding `inboxListId` (when `moduleId` is omitted or
 * enabled there), then an active "Personal" Space; returns `null` when neither exists yet so
 * callers never hijack unrelated user Spaces (e.g. a "Work" or "Website" project Space).
 */
export function peekDefaultSpaceId(ctx: CoreContext, moduleId?: ModuleId): string | null {
  const inbox = getInboxList(ctx);
  if (inbox && (!moduleId || isModuleEnabledForScope(ctx, moduleId, inbox.space.id))) {
    return inbox.space.id;
  }
  const activeSpaces = listSpaces(ctx, { includeArchived: false });
  const personal = activeSpaces.find(
    (s) => s.slug === "personal" || s.name.trim().toLowerCase() === "personal",
  );
  return personal?.id ?? null;
}

/**
 * Resolves the default Space for untargeted entities (Pages, Daily Logs, Habits, and non-intake
 * Items). Prefers the Space holding `inboxListId` (when `moduleId` is omitted or enabled there),
 * then an active "Personal" Space; lazily creates "Personal" (`life_area`) when neither exists so
 * untargeted work never hijacks an unrelated project Space.
 */
export function ensureDefaultSpace(ctx: CoreContext, moduleId?: ModuleId): Space {
  const inbox = getInboxList(ctx);
  if (inbox && (!moduleId || isModuleEnabledForScope(ctx, moduleId, inbox.space.id))) {
    return inbox.space;
  }

  const activeSpaces = listSpaces(ctx, { includeArchived: false });
  const personal = activeSpaces.find(
    (s) => s.slug === "personal" || s.name.trim().toLowerCase() === "personal",
  );
  if (personal) return personal;

  const created = createSpace(
    ctx,
    {
      name: "Personal",
      template: "life_area",
      description: "Everyday goals, life admin, habits, and notes.",
    },
    SYSTEM_WORKSPACE_OPTIONS,
  );
  return created.space;
}

/**
 * Resolves (and lazily configures) the Space -> List backing untargeted Intake capture.
 * Uses `inboxListId` when valid; otherwise finds/creates an "Inbox" list inside the default Space
 * and persists `inbox_list_id`.
 */
export function ensureInboxList(ctx: CoreContext): { space: Space; list: SpaceList } {
  const existing = getInboxList(ctx);
  if (existing) return existing;

  const space = ensureDefaultSpace(ctx);
  const lists = listLists(ctx, space.id, { includeArchived: false });
  const existingInbox = lists.find(
    (l) => l.slug === "inbox" || l.name.trim().toLowerCase() === "inbox",
  );
  const list =
    existingInbox ??
    createList(
      ctx,
      {
        spaceId: space.id,
        name: "Inbox",
        color: "#6366f1",
      },
      SYSTEM_WORKSPACE_OPTIONS,
    );
  writeAppState(ctx, INBOX_LIST_ID_KEY, list.id);
  return { space, list };
}

/**
 * Resolves the default Space -> non-inbox List for untargeted non-intake items (such as Today
 * quick-add with `scheduledFor`, `waitingOn: "date"`, or connector imports) so they never land
 * in the Inbox list and accidentally enter Intake if later unscheduled.
 */
export function ensureDefaultList(ctx: CoreContext): { space: Space; list: SpaceList } {
  const space = ensureDefaultSpace(ctx);
  const defaultListId = resolveDefaultListIdForSpace(ctx, space.id);
  const list = defaultListId ? getList(ctx, defaultListId) : null;
  if (list) return { space, list };
  const fallback = createList(
    ctx,
    {
      spaceId: space.id,
      name: "General",
      color: space.color,
    },
    SYSTEM_WORKSPACE_OPTIONS,
  );
  return { space, list: fallback };
}

/**
 * Single source of truth SQL predicate for Intake membership:
 * an open, non-archived, top-level item inside the configured `inboxListId` that has not been
 * scheduled (`scheduled_for IS NULL`) and has not been put off to Later (`waiting_on != 'date'`).
 */
export function buildIntakeSql(
  ctx: Pick<CoreContext, "conn">,
  options: { alias?: string; useJoinedParentTopLevel?: boolean } = {},
): { sql: string; params: string[]; inboxListId: string | null } {
  const inboxListId = readInboxListId(ctx);
  if (!inboxListId) {
    return { sql: "0 = 1", params: [], inboxListId: null };
  }
  const a = options.alias ?? "i";
  const topLevel = options.useJoinedParentTopLevel ? IS_TOP_LEVEL_SQL : `${a}.parent_id IS NULL`;
  return {
    sql: `(${a}.list_id = ? AND ${a}.scheduled_for IS NULL AND (${a}.waiting_on IS NULL OR ${a}.waiting_on != 'date') AND ${topLevel})`,
    params: [inboxListId],
    inboxListId,
  };
}

/**
 * Single source of truth in-memory check matching `buildIntakeSql`:
 * an open (non-archived, non-completed, non-done/canceled), top-level item inside the
 * configured `inboxListId` that has not been scheduled (`scheduledFor === null`) and
 * has not been put off to Later (`waitingOn !== "date"`).
 */
export function isItemInIntake(
  ctx: Pick<CoreContext, "conn">,
  item: Pick<
    Item,
    "listId" | "parentId" | "scheduledFor" | "waitingOn" | "archivedAt" | "completedAt" | "statusId"
  >,
): boolean {
  const inboxListId = readInboxListId(ctx);
  if (!inboxListId || item.listId !== inboxListId) return false;
  if (item.parentId !== null) return false;
  if (item.scheduledFor !== null || item.waitingOn === "date") return false;
  if (item.archivedAt !== null || item.completedAt !== null) return false;
  if (item.statusId) {
    const status = ctx.conn.db
      .prepare('SELECT "group" FROM statuses WHERE id = ?')
      .get(item.statusId) as { group: string } | undefined;
    if (status && (status.group === "done" || status.group === "canceled")) {
      return false;
    }
  }
  return true;
}
