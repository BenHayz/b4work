import type { ItemBacklink, ItemBacklinksResponse, PageKind } from "@b4work/contracts";
import {
  extractItemMentions,
  ITEM_MENTION_ID_RE,
  itemMentionMatchesId,
} from "@b4work/contracts/itemMentions";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { excerptAroundItemMention, type ItemTitleResolver } from "./excerpts.ts";
import { toIdRange } from "./mappers.ts";
import {
  buildAgentSpaceScopeSql,
  buildEnabledPagesSpaceSql,
  isPagesEnabledForScope,
} from "./pages.ts";

/**
 * Resolves live item titles by ID or prefix with per-call caching and optional agent Space scoping.
 */
export function createItemTitleResolver(
  ctx: CoreContext,
  agentSpaceScope?: AgentSpaceScope,
): ItemTitleResolver {
  const cache = new Map<string, string | null>();
  const allowedSpaces = agentSpaceScope ? new Set(agentSpaceScope.allowedSpaceIds) : null;

  return (rawPrefix: string): string | null => {
    const prefix = rawPrefix.trim().toLowerCase();
    if (!ITEM_MENTION_ID_RE.test(prefix)) return null;
    if (cache.has(prefix)) return cache.get(prefix) ?? null;

    const [from, before] = toIdRange(prefix);
    const row = ctx.conn.db
      .prepare(
        `SELECT i.title, i.space_id
         FROM items i
         LEFT JOIN spaces s ON s.id = i.space_id
         WHERE i.id >= ? AND i.id < ?
           AND i.deleted_at IS NULL
           AND (i.space_id IS NULL OR s.deleted_at IS NULL)
         LIMIT 1`,
      )
      .get(from, before) as { title: string; space_id: string | null } | undefined;

    if (!row) {
      cache.set(prefix, null);
      return null;
    }
    if (agentSpaceScope) {
      const canSee =
        row.space_id === null
          ? agentSpaceScope.allowsGlobal
          : Boolean(allowedSpaces?.has(row.space_id));
      if (!canSee) {
        cache.set(prefix, null);
        return null;
      }
    }
    cache.set(prefix, row.title);
    return row.title;
  };
}

/**
 * Finds all active pages, other items (notes), and item comments that mention `itemId`
 * (via `[Title](b4work://item/<id>)` or legacy `` `task:<prefix>` ``).
 */
export function getItemBacklinks(
  ctx: CoreContext,
  itemId: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): ItemBacklinksResponse {
  const item = ctx.getItem(itemId);
  if (!item) {
    throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  }

  const itemIdLower = item.id.toLowerCase();
  const prefix6 = itemIdLower.slice(0, 6);
  const useFts = /^[0-9a-f]{6}$/.test(prefix6);
  const escapedPrefix6 = prefix6.replace(/[\\%_]/g, "\\$&");
  const likeUri = `%b4work://item/${escapedPrefix6}%`;
  const likeLegacy = `%task:${escapedPrefix6}%`;
  const resolveTitle = createItemTitleResolver(ctx, options.agentSpaceScope);
  const pageScopeSql = buildAgentSpaceScopeSql("p.space_id", options.agentSpaceScope);
  const itemScopeSql = buildAgentSpaceScopeSql("i.space_id", options.agentSpaceScope);
  const enabledPagesSql = buildEnabledPagesSpaceSql(ctx, "p.space_id", {
    includeArchivedSpaces: true,
  });
  const backlinks: ItemBacklink[] = [];

  const mentionsThisItem = (text: string): boolean =>
    extractItemMentions(text).some((m) => itemMentionMatchesId(m.normalizedId, itemIdLower));

  if (prefix6.length >= 6) {
    // 1. Pages mentioning this item (module + Space scope pushed into SQL, no premature candidate LIMIT)
    if (!enabledPagesSql.empty) {
      const refPages = (
        useFts
          ? ctx.conn.db
              .prepare(
                `SELECT p.id, p.space_id, p.kind, p.date_key, p.title, p.content_md, p.updated_at
                 FROM pages p
                 JOIN pages_fts ON pages_fts.rowid = p.rowid
                 LEFT JOIN spaces s ON s.id = p.space_id
                 WHERE p.deleted_at IS NULL
                   AND (p.space_id IS NULL OR s.deleted_at IS NULL)
                   ${enabledPagesSql.sql}
                   ${pageScopeSql.sql}
                   AND pages_fts MATCH ?
                   AND (LOWER(p.content_md) LIKE ? ESCAPE '\\' OR LOWER(p.content_md) LIKE ? ESCAPE '\\')
                 ORDER BY p.updated_at DESC`,
              )
              .iterate(
                ...enabledPagesSql.params,
                ...pageScopeSql.params,
                `content_md : "${prefix6}"*`,
                likeUri,
                likeLegacy,
              )
          : ctx.conn.db
              .prepare(
                `SELECT p.id, p.space_id, p.kind, p.date_key, p.title, p.content_md, p.updated_at
                 FROM pages p
                 LEFT JOIN spaces s ON s.id = p.space_id
                 WHERE p.deleted_at IS NULL
                   AND (p.space_id IS NULL OR s.deleted_at IS NULL)
                   ${enabledPagesSql.sql}
                   ${pageScopeSql.sql}
                   AND (LOWER(p.content_md) LIKE ? ESCAPE '\\' OR LOWER(p.content_md) LIKE ? ESCAPE '\\')
                 ORDER BY p.updated_at DESC`,
              )
              .iterate(...enabledPagesSql.params, ...pageScopeSql.params, likeUri, likeLegacy)
      ) as Iterable<{
        id: string;
        space_id: string | null;
        kind: string;
        date_key: string | null;
        title: string;
        content_md: string;
        updated_at: string;
      }>;

      for (const row of refPages) {
        if (!isPagesEnabledForScope(ctx, row.space_id)) continue;
        if (!mentionsThisItem(row.content_md)) continue;
        backlinks.push({
          entityType: "page",
          id: row.id,
          title: row.title,
          spaceId: row.space_id,
          kind: row.kind as PageKind,
          dateKey: row.date_key,
          snippet: excerptAroundItemMention(row.content_md, item.id, resolveTitle),
          updatedAt: row.updated_at,
        });
      }
    }

    // 2. Other active non-archived items mentioning this item in notes
    const refItems = (
      useFts
        ? ctx.conn.db
            .prepare(
              `SELECT i.id, i.space_id, i.title, i.description, i.completed_at, i.updated_at
               FROM items i
               JOIN items_fts ON items_fts.rowid = i.rowid
               LEFT JOIN spaces s ON s.id = i.space_id
               WHERE i.deleted_at IS NULL
                 AND i.archived_at IS NULL
                 AND i.id != ?
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 AND items_fts MATCH ?
                 AND (LOWER(i.description) LIKE ? ESCAPE '\\' OR LOWER(i.description) LIKE ? ESCAPE '\\')
               ORDER BY i.updated_at DESC`,
            )
            .iterate(
              item.id,
              ...itemScopeSql.params,
              `description : "${prefix6}"*`,
              likeUri,
              likeLegacy,
            )
        : ctx.conn.db
            .prepare(
              `SELECT i.id, i.space_id, i.title, i.description, i.completed_at, i.updated_at
               FROM items i
               LEFT JOIN spaces s ON s.id = i.space_id
               WHERE i.deleted_at IS NULL
                 AND i.archived_at IS NULL
                 AND i.id != ?
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 AND (LOWER(i.description) LIKE ? ESCAPE '\\' OR LOWER(i.description) LIKE ? ESCAPE '\\')
               ORDER BY i.updated_at DESC`,
            )
            .iterate(item.id, ...itemScopeSql.params, likeUri, likeLegacy)
    ) as Iterable<{
      id: string;
      space_id: string | null;
      title: string;
      description: string;
      completed_at: string | null;
      updated_at: string;
    }>;

    const seenItemIds = new Set<string>();
    for (const row of refItems) {
      if (!mentionsThisItem(row.description)) continue;
      seenItemIds.add(row.id);
      backlinks.push({
        entityType: "item",
        id: row.id,
        title: row.title,
        spaceId: row.space_id,
        completed: Boolean(row.completed_at),
        snippet: excerptAroundItemMention(row.description, item.id, resolveTitle),
        updatedAt: row.updated_at,
      });
    }

    // 3. Comments on other active non-archived items mentioning this item (deduplicated by item)
    const refComments = (
      useFts
        ? ctx.conn.db
            .prepare(
              `SELECT c.body, c.updated_at AS comment_updated_at,
                      i.id, i.space_id, i.title, i.completed_at, i.updated_at AS item_updated_at
               FROM item_comments c
               JOIN item_comments_fts ON item_comments_fts.rowid = c.rowid
               INNER JOIN items i ON i.id = c.item_id
               LEFT JOIN spaces s ON s.id = i.space_id
               WHERE c.deleted_at IS NULL
                 AND i.deleted_at IS NULL
                 AND i.archived_at IS NULL
                 AND c.item_id != ?
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 AND item_comments_fts MATCH ?
                 AND (LOWER(c.body) LIKE ? ESCAPE '\\' OR LOWER(c.body) LIKE ? ESCAPE '\\')
               ORDER BY c.created_at DESC`,
            )
            .iterate(item.id, ...itemScopeSql.params, `body : "${prefix6}"*`, likeUri, likeLegacy)
        : ctx.conn.db
            .prepare(
              `SELECT c.body, c.updated_at AS comment_updated_at,
                      i.id, i.space_id, i.title, i.completed_at, i.updated_at AS item_updated_at
               FROM item_comments c
               INNER JOIN items i ON i.id = c.item_id
               LEFT JOIN spaces s ON s.id = i.space_id
               WHERE c.deleted_at IS NULL
                 AND i.deleted_at IS NULL
                 AND i.archived_at IS NULL
                 AND c.item_id != ?
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 AND (LOWER(c.body) LIKE ? ESCAPE '\\' OR LOWER(c.body) LIKE ? ESCAPE '\\')
               ORDER BY c.created_at DESC`,
            )
            .iterate(item.id, ...itemScopeSql.params, likeUri, likeLegacy)
    ) as Iterable<{
      body: string;
      comment_updated_at: string;
      id: string;
      space_id: string | null;
      title: string;
      completed_at: string | null;
      item_updated_at: string;
    }>;

    for (const row of refComments) {
      if (seenItemIds.has(row.id)) continue;
      if (!mentionsThisItem(row.body)) continue;
      seenItemIds.add(row.id);
      backlinks.push({
        entityType: "item",
        id: row.id,
        title: row.title,
        spaceId: row.space_id,
        completed: Boolean(row.completed_at),
        snippet: excerptAroundItemMention(row.body, item.id, resolveTitle),
        updatedAt:
          row.comment_updated_at > row.item_updated_at
            ? row.comment_updated_at
            : row.item_updated_at,
      });
    }
  }

  backlinks.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0));
  return { backlinks };
}
