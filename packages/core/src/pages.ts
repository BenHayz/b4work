import { randomUUID } from "node:crypto";
import type {
  Actor,
  CreatePageInput,
  DeletePageRevisionResult,
  ModuleConfigRecord,
  OutgoingWikiLink,
  Page,
  PageBacklink,
  PageBacklinksResponse,
  PageKind,
  PageRevision,
  PagesGraphEdge,
  PagesGraphNode,
  PagesGraphQuery,
  PagesGraphResponse,
  SpaceTemplate,
  UpdatePageInput,
  UpsertDailyLogInput,
} from "@b4work/contracts";
import {
  DateKeySchema,
  extractWikiLinks,
  formatHumanDateKey,
  normalizeWikiTarget,
  rewriteWikiLinks,
  type Space,
} from "@b4work/contracts";
import { foldText } from "@b4work/contracts/searchWords";
import { resolveEffectiveModules } from "@b4work/modules";
import { readBackupAwareness } from "./backup.ts";
import { compareNames } from "./collation.ts";
import { applyCommentFieldMap, getItemCommentRaw } from "./comments.ts";
import {
  type AgentSpaceScope,
  type CoreContext,
  DEFAULT_ACTOR,
  type ListPagesFilter,
  type MutationOptions,
} from "./context.ts";
import { scrubSqliteStorage, withSecureDelete } from "./db.ts";
import { assertStillVersion, B4WorkError } from "./errors.ts";
import { excerptAroundLink } from "./excerpts.ts";
import { cleanupUnreferencedFiles, extractStoredFileNames } from "./files.ts";
import { ensureDefaultSpace, peekDefaultSpaceId } from "./inbox.ts";
import { createItemTitleResolver } from "./itemBacklinks.ts";
import {
  buildSafeFtsQuery,
  type ModuleConfigRow,
  mapModuleConfigRow,
  mapPageRevisionRow,
  mapPageRow,
  type PageRevisionRow,
  type PageRow,
  toIdRange,
} from "./mappers.ts";
import {
  assertAgentsAllowedForUntargetedAgent,
  formatModuleDisabledMessage,
  getAgentAccess,
  isModuleEnabledForScope,
} from "./modules.ts";
import { listAllUserPageTemplatesForExport, updateUserPageTemplate } from "./pageTemplates.ts";
import {
  applySpaceFieldMap,
  assertSpaceNotArchivedForAgent,
  changedSettings,
  listSpaces,
  parseSpaceItemTemplates,
} from "./spaces.ts";
import { applyTargetedTextEdit, assertValidTargetedEditPatch, diffText } from "./textEdit.ts";

export function isPagesEnabledForScope(ctx: CoreContext, spaceId: string | null): boolean {
  return isModuleEnabledForScope(ctx, "pages", spaceId);
}

export function buildAgentSpaceScopeSql(
  col: string,
  scope?: AgentSpaceScope | null,
): { sql: string; params: string[] } {
  if (!scope) return { sql: "", params: [] };
  const { allowsGlobal, allowedSpaceIds } = scope;
  if (!allowsGlobal && allowedSpaceIds.length === 0) {
    return { sql: "AND 1 = 0", params: [] };
  }
  if (allowsGlobal && allowedSpaceIds.length === 0) {
    return { sql: `AND ${col} IS NULL`, params: [] };
  }
  const placeholders = allowedSpaceIds.map(() => "?").join(", ");
  if (!allowsGlobal) {
    return { sql: `AND ${col} IN (${placeholders})`, params: [...allowedSpaceIds] };
  }
  return {
    sql: `AND (${col} IS NULL OR ${col} IN (${placeholders}))`,
    params: [...allowedSpaceIds],
  };
}

/**
 * Builds a SQL predicate restricting `column` (e.g. `p.space_id`) to Spaces where the `pages`
 * module is effectively enabled (plus `IS NULL` when global mode is `"enabled"`).
 */
export function buildEnabledPagesSpaceSql(
  ctx: CoreContext,
  column: string,
  options: { includeArchivedSpaces?: boolean } = {},
): { empty: boolean; sql: string; params: string[] } {
  const cfgRows = ctx.conn.db
    .prepare("SELECT * FROM module_configs WHERE module_id = 'pages'")
    .all() as unknown as ModuleConfigRow[];
  const globalConfigs: ModuleConfigRecord[] = [];
  const spaceConfigsById = new Map<string, ModuleConfigRecord[]>();
  for (const row of cfgRows) {
    const rec = mapModuleConfigRow(row);
    if (rec.spaceId === null) globalConfigs.push(rec);
    else {
      const list = spaceConfigsById.get(rec.spaceId) ?? [];
      list.push(rec);
      spaceConfigsById.set(rec.spaceId, list);
    }
  }
  const globalPagesState = resolveEffectiveModules(globalConfigs).find(
    (m) => m.manifest.id === "pages",
  );
  const globalMode = globalPagesState?.globalMode ?? "disabled";
  if (globalMode === "disabled") {
    return { empty: true, sql: "AND 1 = 0", params: [] };
  }
  const includeGlobal = globalMode === "enabled";
  const activeSpaces = ctx.conn.db
    .prepare(
      options.includeArchivedSpaces
        ? "SELECT id, template FROM spaces WHERE deleted_at IS NULL"
        : "SELECT id, template FROM spaces WHERE deleted_at IS NULL AND archived_at IS NULL",
    )
    .all() as Array<{ id: string; template: SpaceTemplate }>;
  const enabledSpaceIds: string[] = [];
  for (const sp of activeSpaces) {
    const spEnabled = resolveEffectiveModules(globalConfigs, {
      spaceTemplate: sp.template,
      spaceConfigs: spaceConfigsById.get(sp.id) ?? [],
    }).some((m) => m.manifest.id === "pages" && m.effectiveEnabled);
    if (spEnabled) enabledSpaceIds.push(sp.id);
  }
  const scopeClauses: string[] = [];
  const params: string[] = [];
  if (includeGlobal) {
    scopeClauses.push(`${column} IS NULL`);
  }
  if (enabledSpaceIds.length > 0) {
    scopeClauses.push(`${column} IN (${enabledSpaceIds.map(() => "?").join(", ")})`);
    params.push(...enabledSpaceIds);
  }
  if (scopeClauses.length === 0) {
    return { empty: true, sql: "AND 1 = 0", params: [] };
  }
  return { empty: false, sql: `AND (${scopeClauses.join(" OR ")})`, params };
}

/**
 * Non-deleted document pages linked to `itemId` that currently live in `spaceId`.
 * Used when moving an item across Spaces so pages living in a different Space stay put,
 * and dated daily logs stay in their Space.
 */
export function listSameSpaceLinkedDocPages(
  ctx: CoreContext,
  itemId: string,
  spaceId: string | null,
): Page[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT * FROM pages
       WHERE linked_item_id = ?
         AND space_id IS ?
         AND kind = 'doc'
         AND deleted_at IS NULL
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(itemId, spaceId) as unknown as PageRow[];
  return rows.map(mapPageRow);
}

/** Moves a page to `nextSpaceId` within the caller's transaction and Undo batch. */
export function movePageToSpace(
  ctx: CoreContext,
  page: Page,
  nextSpaceId: string,
  options: MutationOptions,
): Page {
  if (page.spaceId === nextSpaceId) return page;
  const patchBefore: Record<string, unknown> = { spaceId: page.spaceId };
  const patchAfter: Record<string, unknown> = { spaceId: nextSpaceId };
  if (page.listId !== null) {
    patchBefore.listId = page.listId;
    patchAfter.listId = null;
  }
  const updated = applyPageFieldMap(ctx, page, patchAfter);
  ctx.recordEvent({
    options,
    action: "page.updated",
    entityType: "page",
    entityId: page.id,
    summary: `Updated page "${updated.title}"`,
    patchBefore,
    patchAfter,
  });
  return updated;
}

export function assertPagesEnabledForScope(ctx: CoreContext, spaceId: string | null): void {
  if (spaceId !== null) {
    ctx.assertModuleEnabled("pages", spaceId);
    return;
  }
  const globalMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled";
  if (globalMode !== "enabled") {
    throw new B4WorkError(
      "MODULE_DISABLED",
      formatModuleDisabledMessage("pages", { perSpace: globalMode === "per_space" }),
      { moduleId: "pages", spaceId: null },
    );
  }
}

function buildPageFilterClauses(
  ctx: CoreContext,
  filter: ListPagesFilter,
): {
  empty: boolean;
  ftsJoin: string;
  ftsQuery: string;
  where: string;
  params: Array<string | number>;
} {
  const clauses: string[] = [
    "p.deleted_at IS NULL",
    "(p.space_id IS NULL OR s.deleted_at IS NULL)",
  ];
  const params: Array<string | number> = [];

  if (filter.idPrefix !== undefined) {
    clauses.push("p.id >= ? AND p.id < ?");
    params.push(...toIdRange(filter.idPrefix));
  }

  const ftsQuery = filter.q?.trim() ? buildSafeFtsQuery(filter.q) : "";
  const ftsJoin = ftsQuery ? "JOIN pages_fts ON pages_fts.rowid = p.rowid" : "";
  if (ftsQuery) {
    clauses.push("pages_fts MATCH ?");
    params.push(ftsQuery);
  }

  if (filter.spaceId !== undefined) {
    if (filter.spaceId === null) {
      if (filter.kind === "daily_log") {
        const defaultSpaceId = peekDefaultSpaceId(ctx, "pages");
        if (!defaultSpaceId || !isPagesEnabledForScope(ctx, defaultSpaceId)) {
          return { empty: true, ftsJoin, ftsQuery, where: "", params: [] };
        }
        clauses.push("p.space_id = ?");
        params.push(defaultSpaceId);
      } else {
        if (!isPagesEnabledForScope(ctx, null)) {
          return { empty: true, ftsJoin, ftsQuery, where: "", params: [] };
        }
        clauses.push("p.space_id IS NULL");
      }
    } else {
      if (!ctx.isModuleEnabled("pages", filter.spaceId)) {
        return { empty: true, ftsJoin, ftsQuery, where: "", params: [] };
      }
      clauses.push("p.space_id = ?");
      params.push(filter.spaceId);
    }
  } else {
    // Push module visibility into SQL BEFORE LIMIT/OFFSET so total/hasMore are exact in O(1) queries!
    const includeArchivedSpaces =
      filter.includeArchivedSpaces === true ||
      Boolean(filter.q?.trim()) ||
      filter.idPrefix !== undefined ||
      filter.linkedItemId !== undefined ||
      filter.titleExact !== undefined;
    const enabledPages = buildEnabledPagesSpaceSql(ctx, "p.space_id", { includeArchivedSpaces });
    if (enabledPages.empty) {
      return { empty: true, ftsJoin, ftsQuery, where: "", params: [] };
    }
    clauses.push(enabledPages.sql.slice(4));
    params.push(...enabledPages.params);
  }

  if (filter.agentSpaceScope !== undefined) {
    const { allowsGlobal, allowedSpaceIds } = filter.agentSpaceScope;
    if (!allowsGlobal && allowedSpaceIds.length === 0) {
      return { empty: true, ftsJoin, ftsQuery, where: "", params: [] };
    }
    if (allowsGlobal && allowedSpaceIds.length === 0) {
      clauses.push("p.space_id IS NULL");
    } else if (!allowsGlobal) {
      clauses.push(`p.space_id IN (${allowedSpaceIds.map(() => "?").join(", ")})`);
      params.push(...allowedSpaceIds);
    } else {
      clauses.push(
        `(p.space_id IS NULL OR p.space_id IN (${allowedSpaceIds.map(() => "?").join(", ")}))`,
      );
      params.push(...allowedSpaceIds);
    }
  }

  if (filter.kind) {
    clauses.push("p.kind = ?");
    params.push(filter.kind);
  }
  if (filter.listId !== undefined) {
    if (filter.listId === null) {
      clauses.push("p.list_id IS NULL");
    } else {
      clauses.push("p.list_id = ?");
      params.push(filter.listId);
    }
  }
  if (filter.dateKey) {
    clauses.push("p.date_key = ?");
    params.push(filter.dateKey);
  }
  if (filter.linkedItemId) {
    clauses.push("p.linked_item_id = ?");
    params.push(filter.linkedItemId);
  }
  if (filter.titleExact !== undefined) {
    const normTitle = normalizeWikiTarget(filter.titleExact);
    if (!normTitle) {
      return { empty: true, ftsJoin, ftsQuery, where: "", params: [] };
    }
    clauses.push("normalize_wiki_target(p.title) = ?");
    params.push(normTitle);
  }
  if (filter.titleContains !== undefined) {
    const trimmed = filter.titleContains.trim();
    if (trimmed.length > 0) {
      const escapeLike = (raw: string) =>
        raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
      const folded = foldText(trimmed);
      if (folded.length > 0) {
        clauses.push("fold_search(p.title) LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(folded)}%`);
      } else {
        clauses.push("normalize_wiki_target(p.title) LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(normalizeWikiTarget(trimmed))}%`);
      }
    }
  }

  return {
    empty: false,
    ftsJoin,
    ftsQuery,
    where: `WHERE ${clauses.join(" AND ")}`,
    params,
  };
}

export function countPages(ctx: CoreContext, filter: ListPagesFilter = {}): number {
  const built = buildPageFilterClauses(ctx, filter);
  if (built.empty) return 0;
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM pages p
       ${built.ftsJoin}
       LEFT JOIN spaces s ON s.id = p.space_id
       ${built.where}`,
    )
    .get(...built.params) as { cnt: number };
  return row.cnt;
}

export function listPages(ctx: CoreContext, filter: ListPagesFilter = {}): Page[] {
  const built = buildPageFilterClauses(ctx, filter);
  if (built.empty) return [];

  const limit = Math.max(1, Math.min(filter.limit ?? 100, 200));
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));

  if (filter.sort === "title") {
    const matching = ctx.conn.db
      .prepare(
        `SELECT p.id, p.title
         FROM pages p
         ${built.ftsJoin}
         LEFT JOIN spaces s ON s.id = p.space_id
         ${built.where}`,
      )
      .all(...built.params) as Array<{ id: string; title: string }>;

    matching.sort(
      (a, b) => compareNames(a.title, b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const pageIds = matching.slice(offset, offset + limit).map((row) => row.id);
    if (pageIds.length === 0) return [];

    const placeholders = pageIds.map(() => "?").join(", ");
    const rows = ctx.conn.db
      .prepare(`SELECT * FROM pages WHERE id IN (${placeholders})`)
      .all(...pageIds) as unknown as PageRow[];
    const byId = new Map(rows.map((row) => [row.id, mapPageRow(row)]));
    return pageIds.flatMap((id) => {
      const page = byId.get(id);
      return page ? [page] : [];
    });
  }

  const orderParts: string[] = [];
  const orderParams: Array<string | number | null> = [];
  if (filter.sort === "created") {
    orderParts.push("p.created_at DESC", "p.id ASC");
  } else if (filter.titleExact !== undefined) {
    if (filter.preferSpaceId !== undefined) {
      orderParts.push("CASE WHEN p.space_id IS ? THEN 0 ELSE 1 END ASC");
      orderParams.push(filter.preferSpaceId);
    }
    orderParts.push(
      "CASE WHEN s.archived_at IS NULL THEN 0 ELSE 1 END ASC",
      "p.updated_at DESC",
      "p.id ASC",
    );
  } else if (filter.titleContains !== undefined && filter.titleContains.trim().length > 0) {
    const trimmed = filter.titleContains.trim();
    const norm = normalizeWikiTarget(trimmed);
    const folded = foldText(trimmed);
    const escapeLike = (raw: string) =>
      raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
    if (folded.length > 0) {
      orderParts.push(
        "CASE WHEN normalize_wiki_target(p.title) = ? THEN 0 WHEN fold_search(p.title) LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END ASC",
      );
      orderParams.push(norm, `${escapeLike(folded)}%`);
    } else {
      orderParts.push(
        "CASE WHEN normalize_wiki_target(p.title) = ? THEN 0 WHEN normalize_wiki_target(p.title) LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END ASC",
      );
      orderParams.push(norm, `${escapeLike(norm)}%`);
    }
    if (filter.preferSpaceId !== undefined) {
      orderParts.push("CASE WHEN p.space_id IS ? THEN 0 ELSE 1 END ASC");
      orderParams.push(filter.preferSpaceId);
    }
    orderParts.push("p.updated_at DESC", "p.id ASC");
  } else if (built.ftsQuery) {
    orderParts.push("bm25(pages_fts)", "p.updated_at DESC", "p.id ASC");
  } else {
    orderParts.push("p.updated_at DESC", "p.id ASC");
  }

  const rows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM pages p
       ${built.ftsJoin}
       LEFT JOIN spaces s ON s.id = p.space_id
       ${built.where}
       ORDER BY ${orderParts.join(", ")}
       LIMIT ? OFFSET ?`,
    )
    .all(...built.params, ...orderParams, limit, offset) as unknown as PageRow[];

  return rows.map(mapPageRow);
}

/**
 * Extracts complete pure-ASCII alphanumeric tokens (len >= 2) after NFC normalization and splitting
 * on full Unicode word boundaries (including combining marks `\p{M}`) so accented words in either
 * NFC ("café") or NFD ("Mu\u0308ller") NEVER produce truncated fragments like "caf", "mu", or
 * "ller" that would cause FTS5 false negatives! Falls back to LIKE scan when empty.
 */
function extractSafeFtsBacklinkTokens(targetNorm: string): string[] {
  const words = targetNorm
    .normalize("NFC")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter((w) => w.length >= 2);
  return Array.from(new Set(words.filter((w) => /^[a-z0-9]{2,}$/.test(w))))
    .sort((a, b) => b.length - a.length)
    .slice(0, 4);
}

/**
 * Builds a sound FTS5 pre-filter query for `[[targetNorm]]` in `column`:
 * - Pure-ASCII multi-word titles use an exact FTS5 phrase (`col : "w1 w2 ..."`), eliminating
 *   coarse false positives where the words appear far apart in unrelated prose.
 * - Single-word or mixed Unicode/ASCII titles fall back to complete safe ASCII token AND queries,
 *   or `null` (triggering LIKE scan) when no safe ASCII tokens exist.
 */
function buildSafeFtsBacklinkQuery(column: string, targetNorm: string): string | null {
  const nfc = targetNorm.normalize("NFC");
  if (/^[\x20-\x7e]+$/.test(nfc)) {
    const phraseWords = nfc.split(/[^a-z0-9]+/).filter(Boolean);
    if (phraseWords.length >= 2) {
      return `${column} : "${phraseWords.slice(0, 8).join(" ")}"`;
    }
  }
  const tokens = extractSafeFtsBacklinkTokens(nfc);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `${column} : "${t}"`).join(" AND ");
}

/**
 * Pushes same-Space title-resolution disambiguation into SQL so candidate backlink queries skip
 * Spaces whose `[[Title]]` resolves to a different page with the same title.
 */
function buildBacklinkTargetSpaceSql(
  col: string,
  pageId: string,
  pageSpaceId: string | null,
  targetCandidates: ReadonlyArray<{ id: string; spaceId: string | null; title: string }>,
  resolveLinkTarget: (
    sourceSpaceId: string | null,
    normalizedTarget: string,
  ) => { id: string; spaceId: string | null; title: string } | null,
  targetNorm: string,
): { empty: boolean; sql: string; params: string[] } {
  if (targetCandidates.length === 0) {
    return { empty: true, sql: "AND 1 = 0", params: [] };
  }
  const globalWinner = targetCandidates[0];
  if (globalWinner && globalWinner.id !== pageId) {
    if (resolveLinkTarget(pageSpaceId, targetNorm)?.id !== pageId) {
      return { empty: true, sql: "AND 1 = 0", params: [] };
    }
    if (pageSpaceId === null) {
      return { empty: false, sql: `AND ${col} IS NULL`, params: [] };
    }
    return { empty: false, sql: `AND ${col} = ?`, params: [pageSpaceId] };
  }
  const shadowedSpaceIds: string[] = [];
  let shadowsNull = false;
  const seenSpaces = new Set<string | null>();
  for (const candidate of targetCandidates) {
    if (seenSpaces.has(candidate.spaceId)) continue;
    seenSpaces.add(candidate.spaceId);
    if (resolveLinkTarget(candidate.spaceId, targetNorm)?.id !== pageId) {
      if (candidate.spaceId === null) shadowsNull = true;
      else shadowedSpaceIds.push(candidate.spaceId);
    }
  }
  const clauses: string[] = [];
  if (shadowsNull) {
    clauses.push(`${col} IS NOT NULL`);
  }
  if (shadowedSpaceIds.length > 0) {
    const ph = shadowedSpaceIds.map(() => "?").join(", ");
    clauses.push(
      shadowsNull ? `${col} NOT IN (${ph})` : `(${col} IS NULL OR ${col} NOT IN (${ph}))`,
    );
  }
  return {
    empty: false,
    sql: clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "",
    params: shadowedSpaceIds,
  };
}

export function getPageBacklinks(
  ctx: CoreContext,
  pageId: string,
  options: { agentSpaceScope?: AgentSpaceScope } = {},
): PageBacklinksResponse {
  const page = getPage(ctx, pageId);
  if (!page) {
    throw new B4WorkError("NOT_FOUND", `Page not found: ${pageId}`);
  }
  assertPagesEnabledForScope(ctx, page.spaceId);
  const allowedSpaces = options.agentSpaceScope
    ? new Set(options.agentSpaceScope.allowedSpaceIds)
    : null;
  const isSpaceInScope = (spaceId: string | null): boolean => {
    if (!options.agentSpaceScope) return true;
    return spaceId === null
      ? options.agentSpaceScope.allowsGlobal
      : Boolean(allowedSpaces?.has(spaceId));
  };

  const pageScopeSql = buildAgentSpaceScopeSql("p.space_id", options.agentSpaceScope);
  const itemScopeSql = buildAgentSpaceScopeSql("i.space_id", options.agentSpaceScope);
  const enabledPagesSql = buildEnabledPagesSpaceSql(ctx, "p.space_id", {
    includeArchivedSpaces: true,
  });

  // Build active, module-enabled title resolution table (same Space wins first)
  // used for BOTH outgoing link resolution AND accurate cross-Space incoming backlink resolution!
  const allPageTitles = enabledPagesSql.empty
    ? []
    : (ctx.conn.db
        .prepare(
          `SELECT p.id, p.space_id, p.title, p.updated_at
           FROM pages p
           LEFT JOIN spaces s ON s.id = p.space_id
           WHERE p.deleted_at IS NULL
             AND (p.space_id IS NULL OR s.deleted_at IS NULL)
             ${enabledPagesSql.sql}
             ${pageScopeSql.sql}
           ORDER BY CASE WHEN s.archived_at IS NULL THEN 0 ELSE 1 END ASC, p.updated_at DESC, p.id ASC`,
        )
        .all(...enabledPagesSql.params, ...pageScopeSql.params) as Array<{
        id: string;
        space_id: string | null;
        title: string;
        updated_at: string;
      }>);

  const byNormTitle = new Map<
    string,
    Array<{ id: string; spaceId: string | null; title: string }>
  >();
  for (const row of allPageTitles) {
    if (!isPagesEnabledForScope(ctx, row.space_id)) continue;
    if (!isSpaceInScope(row.space_id)) continue;
    const key = normalizeWikiTarget(row.title);
    const list = byNormTitle.get(key) ?? [];
    list.push({ id: row.id, spaceId: row.space_id, title: row.title });
    byNormTitle.set(key, list);
  }

  const resolveLinkTarget = (sourceSpaceId: string | null, normalizedTarget: string) => {
    const candidates = byNormTitle.get(normalizedTarget) ?? [];
    return candidates.find((c) => c.spaceId === sourceSpaceId) ?? candidates[0] ?? null;
  };

  // 1. Resolve outgoing [[Wiki-Links]] in this page's body
  const extractedOutgoing = extractWikiLinks(page.contentMd);
  const outgoing: OutgoingWikiLink[] = [];
  for (const link of extractedOutgoing) {
    const best = resolveLinkTarget(page.spaceId, link.normalizedTarget);
    outgoing.push({
      target: link.target,
      alias: link.alias,
      pageId: best?.id ?? null,
      spaceId: best?.spaceId ?? null,
      resolvedTitle: best?.title ?? null,
    });
  }

  // 2. Find incoming backlinks from other active Pages AND active Items whose [[link]] resolves to THIS page
  const targetNorm = normalizeWikiTarget(page.title);
  const backlinks: PageBacklink[] = [];
  const resolveItemTitle = createItemTitleResolver(ctx, options.agentSpaceScope);
  const targetCandidates = byNormTitle.get(targetNorm) ?? [];
  const pageTargetScopeSql = buildBacklinkTargetSpaceSql(
    "p.space_id",
    page.id,
    page.spaceId,
    targetCandidates,
    resolveLinkTarget,
    targetNorm,
  );
  const itemTargetScopeSql = buildBacklinkTargetSpaceSql(
    "i.space_id",
    page.id,
    page.spaceId,
    targetCandidates,
    resolveLinkTarget,
    targetNorm,
  );

  if (targetNorm.length > 0 && !pageTargetScopeSql.empty) {
    // Fast FTS5 pre-filter (exact phrase for multi-word pure-ASCII titles, or complete safe ASCII
    // tokens); automatic LIKE fallback for accented/NFD/CJK/symbol-only titles so zero valid
    // backlinks are ever missed!
    const pageFtsQuery = buildSafeFtsBacklinkQuery("content_md", targetNorm);
    const itemFtsQuery = buildSafeFtsBacklinkQuery("description", targetNorm);
    const commentFtsQuery = buildSafeFtsBacklinkQuery("body", targetNorm);
    const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");
    const likeTerms = Array.from(
      new Set(
        targetNorm
          .split(" ")
          .map((t) => t.trim())
          .filter((t) => t.length > 0 && /^[\x20-\x7e]+$/.test(t)),
      ),
    )
      .sort((a, b) => b.length - a.length)
      .slice(0, 4)
      .map((t) => `%${escapeLike(t)}%`);

    const buildLikeSql = (col: string) =>
      likeTerms.map(() => `AND LOWER(${col}) LIKE ? ESCAPE '\\'`).join("\n           ");

    if (!enabledPagesSql.empty) {
      const refPages = (
        pageFtsQuery
          ? ctx.conn.db
              .prepare(
                `SELECT p.id, p.space_id, p.kind, p.date_key, p.title, p.content_md, p.updated_at
                 FROM pages p
                 JOIN pages_fts ON pages_fts.rowid = p.rowid
                 LEFT JOIN spaces s ON s.id = p.space_id
                 WHERE p.deleted_at IS NULL
                   AND p.id != ?
                   AND (p.space_id IS NULL OR s.deleted_at IS NULL)
                   ${enabledPagesSql.sql}
                   ${pageScopeSql.sql}
                   ${pageTargetScopeSql.sql}
                   AND pages_fts MATCH ?
                   AND p.content_md LIKE '%[[%'
                 ORDER BY p.updated_at DESC`,
              )
              .iterate(
                page.id,
                ...enabledPagesSql.params,
                ...pageScopeSql.params,
                ...pageTargetScopeSql.params,
                pageFtsQuery,
              )
          : ctx.conn.db
              .prepare(
                `SELECT p.id, p.space_id, p.kind, p.date_key, p.title, p.content_md, p.updated_at
                 FROM pages p
                 LEFT JOIN spaces s ON s.id = p.space_id
                 WHERE p.deleted_at IS NULL
                   AND p.id != ?
                   AND (p.space_id IS NULL OR s.deleted_at IS NULL)
                   ${enabledPagesSql.sql}
                   ${pageScopeSql.sql}
                   ${pageTargetScopeSql.sql}
                   AND p.content_md LIKE '%[[%'
                   ${buildLikeSql("p.content_md")}
                 ORDER BY p.updated_at DESC`,
              )
              .iterate(
                page.id,
                ...enabledPagesSql.params,
                ...pageScopeSql.params,
                ...pageTargetScopeSql.params,
                ...likeTerms,
              )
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
        if (!isSpaceInScope(row.space_id)) continue;
        const links = extractWikiLinks(row.content_md);
        if (
          links.some(
            (l) =>
              l.normalizedTarget === targetNorm &&
              resolveLinkTarget(row.space_id, l.normalizedTarget)?.id === page.id,
          )
        ) {
          backlinks.push({
            entityType: "page",
            id: row.id,
            title: row.title,
            spaceId: row.space_id,
            kind: row.kind as PageKind,
            dateKey: row.date_key,
            snippet: excerptAroundLink(row.content_md, page.title, resolveItemTitle),
            updatedAt: row.updated_at,
          });
        }
      }
    }

    const refItems = (
      itemFtsQuery
        ? ctx.conn.db
            .prepare(
              `SELECT i.id, i.space_id, i.title, i.description, i.completed_at, i.updated_at
               FROM items i
               JOIN items_fts ON items_fts.rowid = i.rowid
               LEFT JOIN spaces s ON s.id = i.space_id
               WHERE i.deleted_at IS NULL
                 AND i.archived_at IS NULL
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 ${itemTargetScopeSql.sql}
                 AND items_fts MATCH ?
                 AND i.description LIKE '%[[%'
               ORDER BY i.updated_at DESC`,
            )
            .iterate(...itemScopeSql.params, ...itemTargetScopeSql.params, itemFtsQuery)
        : ctx.conn.db
            .prepare(
              `SELECT i.id, i.space_id, i.title, i.description, i.completed_at, i.updated_at
               FROM items i
               LEFT JOIN spaces s ON s.id = i.space_id
               WHERE i.deleted_at IS NULL
                 AND i.archived_at IS NULL
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 ${itemTargetScopeSql.sql}
                 AND i.description LIKE '%[[%'
                 ${buildLikeSql("i.description")}
               ORDER BY i.updated_at DESC`,
            )
            .iterate(...itemScopeSql.params, ...itemTargetScopeSql.params, ...likeTerms)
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
      if (!isSpaceInScope(row.space_id)) continue;
      const links = extractWikiLinks(row.description);
      if (
        links.some(
          (l) =>
            l.normalizedTarget === targetNorm &&
            resolveLinkTarget(row.space_id, l.normalizedTarget)?.id === page.id,
        )
      ) {
        seenItemIds.add(row.id);
        backlinks.push({
          entityType: "item",
          id: row.id,
          title: row.title,
          spaceId: row.space_id,
          completed: Boolean(row.completed_at),
          snippet: excerptAroundLink(row.description, page.title, resolveItemTitle),
          updatedAt: row.updated_at,
        });
      }
    }

    // Also scan active thread comments on active non-archived items (deduplicating by parent item.id)
    const refComments = (
      commentFtsQuery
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
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 ${itemTargetScopeSql.sql}
                 AND item_comments_fts MATCH ?
                 AND c.body LIKE '%[[%'
               ORDER BY c.created_at DESC`,
            )
            .iterate(...itemScopeSql.params, ...itemTargetScopeSql.params, commentFtsQuery)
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
                 AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                 ${itemScopeSql.sql}
                 ${itemTargetScopeSql.sql}
                 AND c.body LIKE '%[[%'
                 ${buildLikeSql("c.body")}
               ORDER BY c.created_at DESC`,
            )
            .iterate(...itemScopeSql.params, ...itemTargetScopeSql.params, ...likeTerms)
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
      if (!isSpaceInScope(row.space_id)) continue;
      const links = extractWikiLinks(row.body);
      if (
        links.some(
          (l) =>
            l.normalizedTarget === targetNorm &&
            resolveLinkTarget(row.space_id, l.normalizedTarget)?.id === page.id,
        )
      ) {
        seenItemIds.add(row.id);
        backlinks.push({
          entityType: "item",
          id: row.id,
          title: row.title,
          spaceId: row.space_id,
          completed: Boolean(row.completed_at),
          snippet: excerptAroundLink(row.body, page.title, resolveItemTitle),
          updatedAt:
            row.comment_updated_at > row.item_updated_at
              ? row.comment_updated_at
              : row.item_updated_at,
        });
      }
    }
  }

  backlinks.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : 0));

  return { outgoing, backlinks };
}

export function listAllPageRevisionsForExport(ctx: CoreContext): PageRevision[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT r.*
       FROM page_revisions r
       JOIN pages p ON p.id = r.page_id
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL
         AND (p.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY r.created_at DESC`,
    )
    .all() as unknown as PageRevisionRow[];
  return rows.map(mapPageRevisionRow);
}

export function listAllPagesForExport(ctx: CoreContext): Page[] {
  const rows = ctx.conn.db
    .prepare(
      `SELECT p.*
       FROM pages p
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE p.deleted_at IS NULL
         AND (p.space_id IS NULL OR s.deleted_at IS NULL)
       ORDER BY p.updated_at DESC`,
    )
    .all() as unknown as PageRow[];
  return rows.map(mapPageRow);
}

export function getPageRaw(ctx: CoreContext, id: string): Page | null {
  const row = ctx.conn.db.prepare("SELECT * FROM pages WHERE id = ?").get(id) as unknown as
    | PageRow
    | undefined;
  return row ? mapPageRow(row) : null;
}

export function getPage(ctx: CoreContext, id: string): Page | null {
  const page = getPageRaw(ctx, id);
  if (!page || page.deletedAt !== null) return null;
  if (page.spaceId && !ctx.getSpace(page.spaceId)) return null;
  return page;
}

export function createPage(
  ctx: CoreContext,
  input: CreatePageInput,
  options: MutationOptions = {},
): Page {
  if (
    options.actor?.type === "agent" &&
    !options.allowInternalAgentFields &&
    input.id !== undefined
  ) {
    throw new B4WorkError("FORBIDDEN", "Agents cannot specify an explicit page ID.");
  }

  const explicitSpaceId =
    typeof input.spaceId === "string" && input.spaceId.trim().length > 0 ? input.spaceId : null;
  const explicitListId =
    typeof input.listId === "string" && input.listId.trim().length > 0 ? input.listId : null;
  const resolvedList = explicitListId ? ctx.getList(explicitListId) : null;

  const isUntargetedSpace = explicitSpaceId === null && !resolvedList;
  const candidateSpaceId =
    explicitSpaceId ?? resolvedList?.spaceId ?? peekDefaultSpaceId(ctx, "pages");
  if (options.actor?.type === "agent" && !options.humanApproved) {
    if (resolvedList) ctx.assertAgentsAllowedForAgent(resolvedList.spaceId);
    if (isUntargetedSpace) {
      assertAgentsAllowedForUntargetedAgent(ctx, candidateSpaceId);
    } else {
      ctx.assertAgentsAllowedForAgent(candidateSpaceId);
    }
    if (input.linkedItemId) {
      const linked = ctx.getItem(input.linkedItemId);
      if (linked) ctx.assertAgentsAllowedForAgent(linked.spaceId);
    }
    assertSpaceNotArchivedForAgent(ctx, candidateSpaceId, options);
  }
  assertPagesEnabledForScope(ctx, candidateSpaceId);

  return ctx.conn.transaction(() => {
    if (explicitListId && !resolvedList) {
      throw new B4WorkError("NOT_FOUND", `List not found: ${explicitListId}`);
    }
    let spaceId: string;
    if (explicitSpaceId !== null) {
      if (!ctx.getSpace(explicitSpaceId)) {
        throw new B4WorkError("NOT_FOUND", `Space not found: ${explicitSpaceId}`);
      }
      spaceId = explicitSpaceId;
    } else if (resolvedList) {
      spaceId = resolvedList.spaceId;
    } else {
      spaceId = ensureDefaultSpace(ctx, "pages").id;
    }
    if (options.actor?.type === "agent" && !options.humanApproved) {
      if (isUntargetedSpace) {
        assertAgentsAllowedForUntargetedAgent(ctx, spaceId);
      } else {
        ctx.assertAgentsAllowedForAgent(spaceId);
      }
      assertSpaceNotArchivedForAgent(ctx, spaceId, options);
    }
    assertPagesEnabledForScope(ctx, spaceId);

    if (resolvedList && resolvedList.spaceId !== spaceId) {
      throw new B4WorkError("VALIDATION", "Choose a list from the same Space as this page.");
    }
    if (
      input.linkedItemId !== undefined &&
      input.linkedItemId !== null &&
      input.linkedItemId.trim() === ""
    ) {
      throw new B4WorkError("VALIDATION", "Linked item ID cannot be empty.");
    }
    if (input.linkedItemId && !ctx.getItem(input.linkedItemId)) {
      throw new B4WorkError("NOT_FOUND", `Linked item not found: ${input.linkedItemId}`);
    }

    const kind: PageKind = input.kind ?? "doc";
    const listId = kind === "daily_log" ? null : (resolvedList?.id ?? null);
    const dateKey = input.dateKey ?? (kind === "daily_log" ? ctx.todayDateKey() : null);
    if (dateKey !== null && !DateKeySchema.safeParse(dateKey).success) {
      throw new B4WorkError(
        "VALIDATION",
        `"${dateKey}" isn't a valid date. Use YYYY-MM-DD, such as 2026-12-30.`,
      );
    }

    if (kind === "daily_log" && dateKey) {
      const dup = ctx.conn.db
        .prepare(
          `SELECT id FROM pages
           WHERE kind = 'daily_log' AND space_id = ? AND date_key = ? AND deleted_at IS NULL`,
        )
        .get(spaceId, dateKey) as { id: string } | undefined;
      if (dup) {
        throw new B4WorkError("CONFLICT", `A daily log already exists for ${dateKey}`, {
          existingPageId: dup.id,
        });
      }
    }

    let id: string;
    if (input.id !== undefined) {
      const explicitId = input.id.trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(explicitId)) {
        throw new B4WorkError("VALIDATION", `Invalid page id: ${input.id}`);
      }
      if (getPageRaw(ctx, explicitId)) {
        throw new B4WorkError("CONFLICT", `A page already exists with id: ${explicitId}`);
      }
      id = explicitId;
    } else {
      id = randomUUID();
    }
    const now = ctx.nowIso();
    const page: Page = {
      id,
      spaceId,
      listId,
      kind,
      dateKey,
      title: input.title,
      contentMd: input.contentMd ?? "",
      linkedItemId: input.linkedItemId ?? null,
      version: 1,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    ctx.conn.db
      .prepare(
        `INSERT INTO pages
          (id, space_id, list_id, kind, date_key, title, content_md, linked_item_id, version, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      )
      .run(
        page.id,
        page.spaceId,
        page.listId,
        page.kind,
        page.dateKey,
        page.title,
        page.contentMd,
        page.linkedItemId,
        page.createdAt,
        page.updatedAt,
      );

    ctx.recordEvent({
      options,
      action: "page.created",
      entityType: "page",
      entityId: id,
      summary: `Created page "${page.title}"`,
      patchBefore: null,
      patchAfter: page as unknown as Record<string, unknown>,
    });

    recordPageRevision(ctx, page, options.actor ?? DEFAULT_ACTOR);

    return page;
  });
}

/**
 * Appends Markdown content while preserving leading horizontal indentation (e.g. nested list items
 * or indented code blocks), stripping only leading blank lines from the addition.
 */
function appendMarkdownContent(existingMd: string, incomingMd: string): string {
  const prev = existingMd.replace(/[ \t\r\n]+$/, "");
  const addition = incomingMd.replace(/^(?:[ \t]*\r?\n)+/, "");
  if (!prev) return incomingMd;
  if (!addition.trim()) return prev;
  return `${prev}\n\n${addition}`;
}

export function updatePage(
  ctx: CoreContext,
  id: string,
  patch: UpdatePageInput,
  options: MutationOptions = {},
): Page {
  return ctx.conn.transaction(() => {
    const existing = getPage(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Page not found: ${id}`);

    if (
      patch.spaceId !== undefined &&
      (typeof patch.spaceId !== "string" || patch.spaceId.trim().length === 0)
    ) {
      throw new B4WorkError("VALIDATION", "Every page must belong to a Space.");
    }
    const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : existing.spaceId;
    const spaceChanged = nextSpaceId !== existing.spaceId;
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
      if (spaceChanged) {
        ctx.assertAgentsAllowedForAgent(nextSpaceId);
      }
      if (patch.listId !== undefined && patch.listId !== null) {
        const list = ctx.getList(patch.listId);
        if (list) ctx.assertAgentsAllowedForAgent(list.spaceId);
      }
      if (patch.linkedItemId !== undefined && patch.linkedItemId !== null) {
        const linked = ctx.getItem(patch.linkedItemId);
        if (linked) ctx.assertAgentsAllowedForAgent(linked.spaceId);
      }
      assertSpaceNotArchivedForAgent(ctx, existing.spaceId, options);
      if (spaceChanged) {
        assertSpaceNotArchivedForAgent(ctx, nextSpaceId, options);
      }
    }
    assertPagesEnabledForScope(ctx, existing.spaceId);
    if (spaceChanged) {
      assertPagesEnabledForScope(ctx, nextSpaceId);
    }

    assertStillVersion(existing, patch.expectedVersion);

    if (spaceChanged && !ctx.getSpace(nextSpaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${nextSpaceId}`);
    }
    if (existing.kind === "daily_log" && existing.dateKey && spaceChanged) {
      const dup = ctx.conn.db
        .prepare(
          `SELECT id FROM pages
           WHERE kind = 'daily_log' AND space_id = ? AND date_key = ? AND deleted_at IS NULL AND id != ?`,
        )
        .get(nextSpaceId, existing.dateKey, existing.id) as { id: string } | undefined;
      if (dup) {
        throw new B4WorkError("CONFLICT", `A daily log already exists for ${existing.dateKey}`, {
          existingPageId: dup.id,
        });
      }
    }

    const nextListId =
      existing.kind === "daily_log"
        ? null
        : patch.listId !== undefined
          ? patch.listId
          : spaceChanged
            ? null
            : existing.listId;
    if (nextListId !== null && (nextListId !== existing.listId || spaceChanged)) {
      const list = ctx.getList(nextListId);
      if (!list) {
        throw new B4WorkError("NOT_FOUND", `List not found: ${nextListId}`);
      }
      if (list.spaceId !== nextSpaceId) {
        throw new B4WorkError("VALIDATION", "Choose a list from the same Space as this page.");
      }
    }

    if (patch.linkedItemId !== undefined && patch.linkedItemId !== null) {
      if (!ctx.getItem(patch.linkedItemId)) {
        throw new B4WorkError("NOT_FOUND", `Linked item not found: ${patch.linkedItemId}`);
      }
    }

    const patchBefore: Record<string, unknown> = {};
    const patchAfter: Record<string, unknown> = {};

    if (patch.title !== undefined && patch.title !== existing.title) {
      patchBefore.title = existing.title;
      patchAfter.title = patch.title;
    }
    const isTargetedEdit = assertValidTargetedEditPatch(
      patch,
      patch.contentMd !== undefined,
      "contentMd",
    );
    if (isTargetedEdit) {
      if (patch.mode === "append" || patch.mode === "replace") {
        throw new B4WorkError(
          "VALIDATION",
          "Don't combine mode replace/append with find and replaceWith.",
        );
      }
      const applied = applyTargetedTextEdit(existing.contentMd, existing.title, patch);
      if (applied.content !== existing.contentMd) {
        patchBefore.contentMd = existing.contentMd;
        patchAfter.contentMd = applied.content;
      }
      if (options.pageEffects) {
        options.pageEffects.textEdit = applied.effect;
      }
    } else if (patch.contentMd !== undefined) {
      const nextContentMd =
        patch.mode === "append"
          ? appendMarkdownContent(existing.contentMd, patch.contentMd)
          : patch.contentMd;
      if (nextContentMd !== existing.contentMd) {
        patchBefore.contentMd = existing.contentMd;
        patchAfter.contentMd = nextContentMd;
      }
    }
    if (spaceChanged) {
      patchBefore.spaceId = existing.spaceId;
      patchAfter.spaceId = nextSpaceId;
    }
    if (nextListId !== existing.listId) {
      patchBefore.listId = existing.listId;
      patchAfter.listId = nextListId;
    }
    if (patch.linkedItemId !== undefined && patch.linkedItemId !== existing.linkedItemId) {
      patchBefore.linkedItemId = existing.linkedItemId;
      patchAfter.linkedItemId = patch.linkedItemId;
    }

    if (Object.keys(patchAfter).length === 0) {
      return existing;
    }

    const updated = applyPageFieldMap(ctx, existing, patchAfter);

    const textChange =
      patchAfter.contentMd !== undefined ? diffText(existing.contentMd, updated.contentMd) : null;
    ctx.recordEvent({
      options,
      action: "page.updated",
      entityType: "page",
      entityId: id,
      summary: options.eventSummary ?? `Updated page "${updated.title}"`,
      patchBefore: textChange ? { ...patchBefore, contentMd: textChange.before } : patchBefore,
      patchAfter: textChange ? { ...patchAfter, contentMd: textChange.after } : patchAfter,
    });

    if (patchAfter.title !== undefined || textChange) {
      const actor = options.actor ?? DEFAULT_ACTOR;
      const sharesEntry =
        patchAfter.title === undefined &&
        patch.autosave === true &&
        actor.type === "user" &&
        (textChange?.removed ?? 0) <= AUTOSAVE_MAX_REMOVED &&
        updateLatestRevision(ctx, existing.version, updated, actor);
      if (!sharesEntry) recordPageRevision(ctx, updated, actor);
    }

    return updated;
  });
}

export interface UpdatePageWithRefactorResult {
  page: Page;
  refactoredPages: number;
  refactoredItems: number;
  refactoredComments: number;
  refactoredTemplates: number;
  refactoredInstructions: number;
  skippedClosedSpaceLinks: number;
  batchId: string | null;
}

export function updatePageWithRefactor(
  ctx: CoreContext,
  id: string,
  patch: UpdatePageInput,
  options: MutationOptions = {},
): UpdatePageWithRefactorResult {
  const isAgent = options.actor?.type === "agent" && !options.humanApproved;

  return ctx.conn.transaction(() => {
    const existing = getPage(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Page not found: ${id}`);

    const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : existing.spaceId;
    if (isAgent) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
      if (nextSpaceId !== existing.spaceId) {
        ctx.assertAgentsAllowedForAgent(nextSpaceId);
      }
      assertSpaceNotArchivedForAgent(ctx, existing.spaceId, options);
      if (nextSpaceId !== existing.spaceId) {
        assertSpaceNotArchivedForAgent(ctx, nextSpaceId, options);
      }
    }
    assertPagesEnabledForScope(ctx, existing.spaceId);
    if (nextSpaceId !== existing.spaceId) {
      assertPagesEnabledForScope(ctx, nextSpaceId);
    }

    const wantsRefactor =
      Boolean(patch.refactorWikiLinks) &&
      patch.title !== undefined &&
      patch.title.trim().length > 0 &&
      patch.title.trim() !== existing.title.trim();

    if (!wantsRefactor) {
      const page = updatePage(ctx, id, patch, options);
      return {
        page,
        refactoredPages: 0,
        refactoredItems: 0,
        refactoredComments: 0,
        refactoredTemplates: 0,
        refactoredInstructions: 0,
        skippedClosedSpaceLinks: 0,
        batchId: null,
      };
    }

    const oldTitle = existing.title;
    const newTitle = (patch.title ?? existing.title).trim();
    if (/[#|[\]\r\n]/.test(newTitle)) {
      throw new B4WorkError(
        "VALIDATION",
        "Cannot refactor [[Wiki-Links]] when the new title contains #, |, [, or ] delimiters; rename without refactoring or choose another title",
      );
    }
    const targetNorm = normalizeWikiTarget(oldTitle);

    const agentAccess = isAgent ? getAgentAccess(ctx) : null;
    const activeSpaceIds = isAgent
      ? new Set(
          (
            ctx.conn.db
              .prepare("SELECT id FROM spaces WHERE deleted_at IS NULL AND archived_at IS NULL")
              .all() as Array<{ id: string }>
          ).map((row) => row.id),
        )
      : null;
    const canTouchSpace = (spaceId: string | null): boolean => {
      if (!isAgent) return true;
      if (agentAccess?.accessLevelFor(spaceId) !== "change") return false;
      if (spaceId !== null && !activeSpaceIds?.has(spaceId)) return false;
      return true;
    };
    const agentPageScopeSql = buildAgentSpaceScopeSql("p.space_id", agentAccess?.scope ?? null);
    const agentItemScopeSql = buildAgentSpaceScopeSql("i.space_id", agentAccess?.scope ?? null);

    // Snapshot title-resolution table BEFORE updating this page's title so same-Space
    // disambiguation matches what links currently point to. For non-human-approved agent
    // renames, restrict strictly to accessible Spaces so closed Spaces never shadow open
    // titles or act as an existence oracle.
    const allPageTitles = ctx.conn.db
      .prepare(
        `SELECT p.id, p.space_id, p.title, p.updated_at
         FROM pages p
         LEFT JOIN spaces s ON s.id = p.space_id
         WHERE p.deleted_at IS NULL
           AND (p.space_id IS NULL OR s.deleted_at IS NULL)
           ${agentPageScopeSql.sql}
         ORDER BY CASE WHEN s.archived_at IS NULL THEN 0 ELSE 1 END ASC, p.updated_at DESC, p.id ASC`,
      )
      .all(...agentPageScopeSql.params) as Array<{
      id: string;
      space_id: string | null;
      title: string;
      updated_at: string;
    }>;

    const byNormTitle = new Map<
      string,
      Array<{ id: string; spaceId: string | null; title: string }>
    >();
    for (const row of allPageTitles) {
      if (!isPagesEnabledForScope(ctx, row.space_id)) continue;
      const key = normalizeWikiTarget(row.title);
      const list = byNormTitle.get(key) ?? [];
      list.push({ id: row.id, spaceId: row.space_id, title: row.title });
      byNormTitle.set(key, list);
    }

    const resolveLinkTarget = (sourceSpaceId: string | null, normalizedTarget: string) => {
      const candidates = byNormTitle.get(normalizedTarget) ?? [];
      return candidates.find((c) => c.spaceId === sourceSpaceId) ?? candidates[0] ?? null;
    };

    const pageEdits: Array<{
      id: string;
      title: string;
      contentMd: string;
      deletedAt: string | null;
    }> = [];
    const itemEdits: Array<{
      id: string;
      title: string;
      description: string;
      deletedAt: string | null;
    }> = [];
    const commentEdits: Array<{ id: string; itemTitle: string; body: string }> = [];
    const spaceEdits: Array<{
      space: Space;
      settingsPatch: Record<string, unknown>;
      templatesCount: number;
      instructionsCount: number;
    }> = [];
    const pageTemplateEdits: Array<{ id: string; name: string; contentMd: string }> = [];
    const skippedClosedSpaceLinks = 0;

    if (targetNorm.length > 0) {
      const pageFtsQuery = buildSafeFtsBacklinkQuery("content_md", targetNorm);
      const itemFtsQuery = buildSafeFtsBacklinkQuery("description", targetNorm);
      const commentFtsQuery = buildSafeFtsBacklinkQuery("body", targetNorm);
      const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");
      const likeTerms = Array.from(
        new Set(
          targetNorm
            .split(" ")
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && /^[\x20-\x7e]+$/.test(t)),
        ),
      )
        .sort((a, b) => b.length - a.length)
        .slice(0, 4)
        .map((t) => `%${escapeLike(t)}%`);
      const buildLikeSql = (col: string) =>
        likeTerms.map(() => `AND LOWER(${col}) LIKE ? ESCAPE '\\'`).join("\n           ");

      // Humans update active AND trashed pages/items/comments; agents NEVER touch Trash
      // (so Trash titles can never appear in an agent's undo batch), NEVER scan closed Spaces,
      // and NEVER mutate "ask" or archived Spaces.
      const pageDeletedClause = isAgent ? "AND p.deleted_at IS NULL" : "";
      const itemDeletedClause = isAgent ? "AND i.deleted_at IS NULL" : "";

      const candidatePages = (
        pageFtsQuery
          ? ctx.conn.db
              .prepare(
                `SELECT p.id, p.title, p.space_id, p.content_md, p.deleted_at
                 FROM pages p
                 JOIN pages_fts ON pages_fts.rowid = p.rowid
                 LEFT JOIN spaces s ON s.id = p.space_id
                 WHERE p.id != ?
                   ${pageDeletedClause}
                   AND (p.space_id IS NULL OR s.deleted_at IS NULL)
                   ${agentPageScopeSql.sql}
                   AND pages_fts MATCH ?
                   AND p.content_md LIKE '%[[%'
                 ORDER BY p.updated_at DESC, p.id ASC`,
              )
              .all(existing.id, ...agentPageScopeSql.params, pageFtsQuery)
          : ctx.conn.db
              .prepare(
                `SELECT p.id, p.title, p.space_id, p.content_md, p.deleted_at
                 FROM pages p
                 LEFT JOIN spaces s ON s.id = p.space_id
                 WHERE p.id != ?
                   ${pageDeletedClause}
                   AND (p.space_id IS NULL OR s.deleted_at IS NULL)
                   ${agentPageScopeSql.sql}
                   AND p.content_md LIKE '%[[%'
                   ${buildLikeSql("p.content_md")}
                 ORDER BY p.updated_at DESC, p.id ASC`,
              )
              .all(existing.id, ...agentPageScopeSql.params, ...likeTerms)
      ) as Array<{
        id: string;
        title: string;
        space_id: string | null;
        content_md: string;
        deleted_at: string | null;
      }>;

      for (const row of candidatePages) {
        if (!canTouchSpace(row.space_id)) continue;
        if (!isPagesEnabledForScope(ctx, row.space_id)) continue;
        if (resolveLinkTarget(row.space_id, targetNorm)?.id !== existing.id) continue;
        const rewritten = rewriteWikiLinks(row.content_md, oldTitle, newTitle);
        if (rewritten.replacements > 0) {
          pageEdits.push({
            id: row.id,
            title: row.title,
            contentMd: rewritten.content,
            deletedAt: row.deleted_at,
          });
        }
      }

      // Includes archived items (both humans & agents in active "change" Spaces) and trashed items (humans only)
      const candidateItems = (
        itemFtsQuery
          ? ctx.conn.db
              .prepare(
                `SELECT i.id, i.title, i.space_id, i.description, i.deleted_at
                 FROM items i
                 JOIN items_fts ON items_fts.rowid = i.rowid
                 LEFT JOIN spaces s ON s.id = i.space_id
                 WHERE (i.space_id IS NULL OR s.deleted_at IS NULL)
                   ${itemDeletedClause}
                   ${agentItemScopeSql.sql}
                   AND items_fts MATCH ?
                   AND i.description LIKE '%[[%'
                 ORDER BY i.updated_at DESC, i.id ASC`,
              )
              .all(...agentItemScopeSql.params, itemFtsQuery)
          : ctx.conn.db
              .prepare(
                `SELECT i.id, i.title, i.space_id, i.description, i.deleted_at
                 FROM items i
                 LEFT JOIN spaces s ON s.id = i.space_id
                 WHERE (i.space_id IS NULL OR s.deleted_at IS NULL)
                   ${itemDeletedClause}
                   ${agentItemScopeSql.sql}
                   AND i.description LIKE '%[[%'
                   ${buildLikeSql("i.description")}
                 ORDER BY i.updated_at DESC, i.id ASC`,
              )
              .all(...agentItemScopeSql.params, ...likeTerms)
      ) as Array<{
        id: string;
        title: string;
        space_id: string | null;
        description: string;
        deleted_at: string | null;
      }>;

      for (const row of candidateItems) {
        if (!canTouchSpace(row.space_id)) continue;
        if (resolveLinkTarget(row.space_id, targetNorm)?.id !== existing.id) continue;
        const rewritten = rewriteWikiLinks(row.description, oldTitle, newTitle);
        if (rewritten.replacements > 0) {
          itemEdits.push({
            id: row.id,
            title: row.title,
            description: rewritten.content,
            deletedAt: row.deleted_at,
          });
        }
      }

      // Includes comments on archived items (both humans & agents in active "change" Spaces) and trashed items (humans only)
      const candidateComments = (
        commentFtsQuery
          ? ctx.conn.db
              .prepare(
                `SELECT c.id, c.body, i.space_id, i.title AS item_title
                 FROM item_comments c
                 JOIN item_comments_fts ON item_comments_fts.rowid = c.rowid
                 INNER JOIN items i ON i.id = c.item_id
                 LEFT JOIN spaces s ON s.id = i.space_id
                 WHERE c.deleted_at IS NULL
                   ${itemDeletedClause}
                   AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                   ${agentItemScopeSql.sql}
                   AND item_comments_fts MATCH ?
                   AND c.body LIKE '%[[%'
                 ORDER BY c.created_at DESC, c.id ASC`,
              )
              .all(...agentItemScopeSql.params, commentFtsQuery)
          : ctx.conn.db
              .prepare(
                `SELECT c.id, c.body, i.space_id, i.title AS item_title
                 FROM item_comments c
                 INNER JOIN items i ON i.id = c.item_id
                 LEFT JOIN spaces s ON s.id = i.space_id
                 WHERE c.deleted_at IS NULL
                   ${itemDeletedClause}
                   AND (i.space_id IS NULL OR s.deleted_at IS NULL)
                   ${agentItemScopeSql.sql}
                   AND c.body LIKE '%[[%'
                   ${buildLikeSql("c.body")}
                 ORDER BY c.created_at DESC, c.id ASC`,
              )
              .all(...agentItemScopeSql.params, ...likeTerms)
      ) as Array<{ id: string; body: string; space_id: string | null; item_title: string }>;

      for (const row of candidateComments) {
        if (!canTouchSpace(row.space_id)) continue;
        if (resolveLinkTarget(row.space_id, targetNorm)?.id !== existing.id) continue;
        const rewritten = rewriteWikiLinks(row.body, oldTitle, newTitle);
        if (rewritten.replacements > 0) {
          commentEdits.push({
            id: row.id,
            itemTitle: row.item_title,
            body: rewritten.content,
          });
        }
      }

      // Space item templates (`settings.itemTemplates`) & Space instructions for agents
      // (`settings.agentInstructions`) are protected from direct agent edits (require explicit
      // human approval), so non-human-approved agent renames never scan or mutate Space settings.
      if (!isAgent) {
        for (const space of listSpaces(ctx)) {
          if (resolveLinkTarget(space.id, targetNorm)?.id !== existing.id) continue;
          const templates = parseSpaceItemTemplates(space.settings);
          let templatesChanged = 0;
          const nextTemplates = templates.map((tpl) => {
            const titleRes = rewriteWikiLinks(tpl.title, oldTitle, newTitle);
            const descRes = rewriteWikiLinks(tpl.description, oldTitle, newTitle);
            let subtaskReplacements = 0;
            const nextSubtasks = tpl.subtasks.map((sub) => {
              const subRes = rewriteWikiLinks(sub, oldTitle, newTitle);
              subtaskReplacements += subRes.replacements;
              return subRes.content;
            });
            if (titleRes.replacements + descRes.replacements + subtaskReplacements > 0) {
              templatesChanged += 1;
              return {
                ...tpl,
                title: titleRes.content,
                description: descRes.content,
                subtasks: nextSubtasks,
              };
            }
            return tpl;
          });

          const rawInstructions =
            typeof space.settings.agentInstructions === "string"
              ? space.settings.agentInstructions
              : null;
          const instrRes = rawInstructions
            ? rewriteWikiLinks(rawInstructions, oldTitle, newTitle)
            : { content: "", replacements: 0 };
          const instructionsChanged = instrRes.replacements > 0 ? 1 : 0;

          if (templatesChanged > 0 || instructionsChanged > 0) {
            const settingsPatch: Record<string, unknown> = {};
            if (templatesChanged > 0) settingsPatch.itemTemplates = nextTemplates;
            if (instructionsChanged > 0) settingsPatch.agentInstructions = instrRes.content;
            spaceEdits.push({
              space,
              settingsPatch,
              templatesCount: templatesChanged,
              instructionsCount: instructionsChanged,
            });
          }
        }
      }

      // User-authored page templates (`app_state` "page_templates") — human-only so agent undo stays valid
      if (!isAgent && resolveLinkTarget(null, targetNorm)?.id === existing.id) {
        for (const tpl of listAllUserPageTemplatesForExport(ctx)) {
          const res = rewriteWikiLinks(tpl.contentMd, oldTitle, newTitle);
          if (res.replacements > 0) {
            pageTemplateEdits.push({ id: tpl.id, name: tpl.name, contentMd: res.content });
          }
        }
      }
    }

    const refactoredTemplates =
      spaceEdits.reduce((sum, entry) => sum + entry.templatesCount, 0) + pageTemplateEdits.length;
    const refactoredInstructions = spaceEdits.reduce(
      (sum, entry) => sum + entry.instructionsCount,
      0,
    );
    const totalRefs =
      pageEdits.length +
      itemEdits.length +
      commentEdits.length +
      refactoredTemplates +
      refactoredInstructions;
    const batchId = totalRefs > 0 ? (options.batchId ?? randomUUID()) : (options.batchId ?? null);
    const batchOpts: MutationOptions = batchId ? { ...options, batchId } : options;

    // 1. Update the renamed page first (also rewrite self-links in its own contentMd if any!)
    let sourceContentForSelf = existing.contentMd;
    let effectivePatch: UpdatePageInput = patch;
    if (patch.find !== undefined) {
      assertValidTargetedEditPatch(patch, patch.contentMd !== undefined, "contentMd");
      const applied = applyTargetedTextEdit(existing.contentMd, existing.title, patch);
      sourceContentForSelf = applied.content;
      if (options.pageEffects) {
        options.pageEffects.textEdit = applied.effect;
      }
      const { find: _f, replaceWith: _r, everywhere: _e, ...restPatch } = patch;
      effectivePatch = { ...restPatch, contentMd: sourceContentForSelf, mode: "replace" };
    } else if (patch.contentMd !== undefined) {
      sourceContentForSelf =
        patch.mode === "append"
          ? appendMarkdownContent(existing.contentMd, patch.contentMd)
          : patch.contentMd;
    }
    const selfRewritten =
      resolveLinkTarget(existing.spaceId, targetNorm)?.id === existing.id
        ? rewriteWikiLinks(sourceContentForSelf, oldTitle, newTitle)
        : { content: sourceContentForSelf, replacements: 0 };
    if (selfRewritten.replacements > 0) {
      const { find: _f, replaceWith: _r, everywhere: _e, ...restPatch } = effectivePatch;
      effectivePatch = { ...restPatch, contentMd: selfRewritten.content, mode: "replace" };
    }
    const updatedPage = updatePage(ctx, id, effectivePatch, batchOpts);

    // 2. Rewrite citing pages, items, comments, templates, and Space instructions under the SAME atomic batchId
    for (const pe of pageEdits) {
      if (pe.deletedAt === null) {
        updatePage(
          ctx,
          pe.id,
          { contentMd: pe.contentMd },
          { ...batchOpts, eventSummary: `Updated wiki-link in page "${pe.title}"` },
        );
      } else {
        const rawPage = getPageRaw(ctx, pe.id);
        if (!rawPage) continue;
        const updatedRef = applyPageFieldMap(ctx, rawPage, { contentMd: pe.contentMd });
        const textChange = diffText(rawPage.contentMd, updatedRef.contentMd);
        ctx.recordEvent({
          options: batchOpts,
          action: "page.updated",
          entityType: "page",
          entityId: pe.id,
          summary: `Updated wiki-link in page "${rawPage.title}"`,
          patchBefore: { contentMd: textChange.before },
          patchAfter: { contentMd: textChange.after },
        });
        recordPageRevision(ctx, updatedRef, batchOpts.actor ?? DEFAULT_ACTOR);
      }
    }
    for (const ie of itemEdits) {
      if (ie.deletedAt === null) {
        ctx.updateItem(
          ie.id,
          { description: ie.description },
          { ...batchOpts, eventSummary: `Updated wiki-link in "${ie.title}"` },
        );
      } else {
        const beforeRow = ctx.conn.db
          .prepare("SELECT title, description FROM items WHERE id = ?")
          .get(ie.id) as { title: string; description: string } | undefined;
        if (!beforeRow || beforeRow.description === ie.description) continue;
        const now = ctx.nowIso();
        ctx.conn.db
          .prepare(
            "UPDATE items SET description = ?, version = version + 1, updated_at = ? WHERE id = ?",
          )
          .run(ie.description, now, ie.id);
        ctx.recordEvent({
          options: batchOpts,
          action: "item.updated",
          entityType: "item",
          entityId: ie.id,
          summary: `Updated wiki-link in "${beforeRow.title}"`,
          patchBefore: { description: beforeRow.description },
          patchAfter: { description: ie.description },
        });
      }
    }
    for (const ce of commentEdits) {
      const existingComment = getItemCommentRaw(ctx, ce.id);
      if (!existingComment || existingComment.deletedAt !== null) continue;
      applyCommentFieldMap(ctx, existingComment, { body: ce.body });
      ctx.recordEvent({
        options: batchOpts,
        action: "comment.updated",
        entityType: "comment",
        entityId: ce.id,
        summary: `Updated wiki-link in comment on "${ce.itemTitle}"`,
        patchBefore: { body: existingComment.body },
        patchAfter: { body: ce.body },
      });
    }
    for (const se of spaceEdits) {
      const changes = changedSettings(se.space.settings, {
        ...se.space.settings,
        ...se.settingsPatch,
      });
      if (!changes) continue;
      applySpaceFieldMap(ctx, se.space, { settings: changes.after });
      ctx.recordEvent({
        options: batchOpts,
        action: "space.updated",
        entityType: "space",
        entityId: se.space.id,
        summary: `Updated wiki-link in Space "${se.space.name}"`,
        patchBefore: { settings: changes.before },
        patchAfter: { settings: changes.after },
      });
    }
    for (const pte of pageTemplateEdits) {
      updateUserPageTemplate(
        ctx,
        pte.id,
        { contentMd: pte.contentMd },
        { ...batchOpts, eventSummary: `Updated wiki-link in page template "${pte.name}"` },
      );
    }

    if (options.pageEffects) {
      options.pageEffects.refactoredPages = pageEdits.length;
      options.pageEffects.refactoredItems = itemEdits.length;
      options.pageEffects.refactoredComments = commentEdits.length;
      options.pageEffects.refactoredTemplates = refactoredTemplates;
      options.pageEffects.refactoredInstructions = refactoredInstructions;
      if (!isAgent) {
        options.pageEffects.skippedClosedSpaceLinks = skippedClosedSpaceLinks;
      }
    }

    return {
      page: updatedPage,
      refactoredPages: pageEdits.length,
      refactoredItems: itemEdits.length,
      refactoredComments: commentEdits.length,
      refactoredTemplates,
      refactoredInstructions,
      skippedClosedSpaceLinks,
      batchId,
    };
  });
}

export function deletePage(ctx: CoreContext, id: string, options: MutationOptions = {}): void {
  ctx.conn.transaction(() => {
    const existing = getPage(ctx, id);
    if (!existing) throw new B4WorkError("NOT_FOUND", `Page not found: ${id}`);
    if (options.actor?.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
    }
    assertPagesEnabledForScope(ctx, existing.spaceId);

    const deletedAt = ctx.nowIso();
    applyPageFieldMap(ctx, existing, { deletedAt });

    ctx.recordEvent({
      options,
      action: "page.deleted",
      entityType: "page",
      entityId: id,
      summary: `Deleted page "${existing.title}"`,
      patchBefore: { deletedAt: null },
      patchAfter: { deletedAt },
    });
  });
}

export function upsertDailyLog(
  ctx: CoreContext,
  input: UpsertDailyLogInput,
  options: MutationOptions = {},
): Page {
  const explicitSpaceId =
    typeof input.spaceId === "string" && input.spaceId.trim().length > 0 ? input.spaceId : null;
  const candidateSpaceId = explicitSpaceId ?? peekDefaultSpaceId(ctx, "pages");
  if (options.actor?.type === "agent" && !options.humanApproved) {
    if (explicitSpaceId === null) {
      assertAgentsAllowedForUntargetedAgent(ctx, candidateSpaceId);
    } else {
      ctx.assertAgentsAllowedForAgent(candidateSpaceId);
    }
    assertSpaceNotArchivedForAgent(ctx, candidateSpaceId, options);
  }
  assertPagesEnabledForScope(ctx, candidateSpaceId);
  if (!DateKeySchema.safeParse(input.dateKey).success) {
    throw new B4WorkError(
      "VALIDATION",
      `"${input.dateKey}" isn't a valid date. Use YYYY-MM-DD, such as 2026-12-30.`,
    );
  }

  return ctx.conn.transaction(() => {
    const spaceId = explicitSpaceId ?? ensureDefaultSpace(ctx, "pages").id;
    const existingRow = ctx.conn.db
      .prepare(
        `SELECT * FROM pages
         WHERE kind = 'daily_log'
           AND space_id = ?
           AND date_key = ?
           AND deleted_at IS NULL
         LIMIT 1`,
      )
      .get(spaceId, input.dateKey) as unknown as PageRow | undefined;

    // Without anything to write, this only opens the log
    if (
      existingRow &&
      input.contentMd === undefined &&
      input.title === undefined &&
      input.find === undefined &&
      input.replaceWith === undefined &&
      input.everywhere === undefined
    ) {
      return mapPageRow(existingRow);
    }
    const isTargetedEdit = assertValidTargetedEditPatch(
      input,
      input.contentMd !== undefined,
      "contentMd",
    );
    if (isTargetedEdit && (input.mode === "append" || input.mode === "replace")) {
      throw new B4WorkError(
        "VALIDATION",
        "Don't combine mode replace/append with find and replaceWith.",
      );
    }
    const title = input.title ?? `Daily log · ${formatHumanDateKey(input.dateKey)}`;
    assertStillVersion(existingRow ?? { title, version: 0 }, input.expectedVersion);

    if (existingRow) {
      if (isTargetedEdit) {
        return updatePage(
          ctx,
          existingRow.id,
          {
            title: input.title ?? existingRow.title,
            find: input.find,
            replaceWith: input.replaceWith,
            everywhere: input.everywhere,
            autosave: input.autosave,
          },
          options,
        );
      }
      let nextContentMd = input.contentMd;
      if (input.mode === "append" && input.contentMd !== undefined) {
        nextContentMd = appendMarkdownContent(existingRow.content_md, input.contentMd);
      }
      return updatePage(
        ctx,
        existingRow.id,
        {
          title: input.title ?? existingRow.title,
          contentMd: nextContentMd,
          autosave: input.autosave,
        },
        options,
      );
    }

    if (isTargetedEdit) {
      throw new B4WorkError("NOT_FOUND", `There is no daily log for ${input.dateKey} yet.`);
    }

    return createPage(
      ctx,
      {
        kind: "daily_log",
        dateKey: input.dateKey,
        spaceId,
        title,
        contentMd: input.contentMd ?? "",
      },
      options,
    );
  });
}

export function listPageRevisions(ctx: CoreContext, pageId: string, limit = 25): PageRevision[] {
  const page = getPage(ctx, pageId);
  if (!page) throw new B4WorkError("NOT_FOUND", `Page not found: ${pageId}`);
  assertPagesEnabledForScope(ctx, page.spaceId);

  const clamped = Math.max(1, Math.min(limit, 100));
  const rows = ctx.conn.db
    .prepare("SELECT * FROM page_revisions WHERE page_id = ? ORDER BY version DESC LIMIT ?")
    .all(pageId, clamped) as unknown as PageRevisionRow[];
  return rows.map(mapPageRevisionRow);
}

/**
 * Permanently removes an older saved version of a page (and any uploaded files that nothing else
 * uses). Strictly human-only; refuses removing the page's current version.
 */
export function deletePageRevision(
  ctx: CoreContext,
  pageId: string,
  revisionId: string,
  options: MutationOptions = {},
): DeletePageRevisionResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can remove page versions from history");
  }

  const candidateFiles = new Set<string>();

  withSecureDelete(ctx.conn, () =>
    ctx.conn.transaction(() => {
      const page = getPage(ctx, pageId);
      if (!page) throw new B4WorkError("NOT_FOUND", `Page not found: ${pageId}`);
      assertPagesEnabledForScope(ctx, page.spaceId);

      const rev = ctx.conn.db
        .prepare("SELECT * FROM page_revisions WHERE id = ? AND page_id = ?")
        .get(revisionId, pageId) as unknown as PageRevisionRow | undefined;
      if (!rev) {
        throw new B4WorkError("NOT_FOUND", `Page version not found: ${revisionId}`);
      }
      const latestRev = ctx.conn.db
        .prepare("SELECT MAX(version) AS max_version FROM page_revisions WHERE page_id = ?")
        .get(pageId) as { max_version: number | null } | undefined;
      if (
        rev.version >= page.version ||
        (latestRev?.max_version !== null &&
          latestRev?.max_version !== undefined &&
          rev.version >= latestRev.max_version)
      ) {
        throw new B4WorkError(
          "CONFLICT",
          "The current version can't be removed from history; edit or delete the page first.",
        );
      }

      extractStoredFileNames(rev.title, candidateFiles);
      extractStoredFileNames(rev.content_md, candidateFiles);
      ctx.conn.db.prepare("DELETE FROM page_revisions WHERE id = ?").run(rev.id);
    }),
  );

  const deletedFiles = cleanupUnreferencedFiles(ctx.conn.db, ctx.filesDir, candidateFiles);
  scrubSqliteStorage(ctx.conn);
  const backupAwareness = readBackupAwareness(ctx.conn.db, ctx.conn.dbPath);

  return {
    deleted: true,
    pageId,
    revisionId,
    deletedFiles,
    ...backupAwareness,
  };
}

const MAX_GRAPH_SCAN_PAGES = 2000;
const MAX_GRAPH_NODES = 150;
const MAX_GRAPH_EDGES = 400;

export function getPagesGraph(ctx: CoreContext, query: PagesGraphQuery = {}): PagesGraphResponse {
  // 1. Validate Pages module & optional Space / focusPageId scope strictly before querying
  const globalPagesMode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "pages")?.globalMode ?? "disabled";
  if (globalPagesMode === "disabled") {
    throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage("pages"), {
      moduleId: "pages",
    });
  }

  if (query.spaceId !== undefined) {
    if (query.spaceId === null) {
      assertPagesEnabledForScope(ctx, null);
    } else {
      const sp = ctx.getSpace(query.spaceId);
      if (!sp) throw new B4WorkError("NOT_FOUND", `Space not found: ${query.spaceId}`);
      assertPagesEnabledForScope(ctx, query.spaceId);
    }
  }

  let focusPage: Page | null = null;
  if (query.focusPageId !== undefined) {
    focusPage = getPage(ctx, query.focusPageId);
    if (!focusPage) {
      throw new B4WorkError("NOT_FOUND", `Page not found: ${query.focusPageId}`);
    }
    assertPagesEnabledForScope(ctx, focusPage.spaceId);
    if (query.spaceId !== undefined && focusPage.spaceId !== query.spaceId) {
      throw new B4WorkError("NOT_FOUND", `Page not found in Space scope: ${query.focusPageId}`);
    }
  }

  const built = buildPageFilterClauses(ctx, {
    ...(query.spaceId !== undefined ? { spaceId: query.spaceId } : {}),
  });
  if (built.empty) {
    return { nodes: [], edges: [], truncated: false, totalNodes: 0 };
  }

  const scanRows = ctx.conn.db
    .prepare(
      `SELECT p.id, p.space_id, p.kind, p.title, p.content_md, p.updated_at,
              s.name AS space_name, s.color AS space_color
       FROM pages p
       LEFT JOIN spaces s ON s.id = p.space_id
       ${built.where}
       ORDER BY p.updated_at DESC, p.id ASC
       LIMIT ?`,
    )
    .all(...built.params, MAX_GRAPH_SCAN_PAGES + 1) as Array<{
    id: string;
    space_id: string | null;
    kind: PageKind;
    title: string;
    content_md: string;
    updated_at: string;
    space_name: string | null;
    space_color: string | null;
  }>;

  let truncated = false;
  let totalNodes = scanRows.length;
  let rows = scanRows;
  if (scanRows.length > MAX_GRAPH_SCAN_PAGES) {
    truncated = true;
    rows = scanRows.slice(0, MAX_GRAPH_SCAN_PAGES);
    const cntRow = ctx.conn.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM pages p
         LEFT JOIN spaces s ON s.id = p.space_id
         ${built.where}`,
      )
      .get(...built.params) as { cnt: number };
    totalNodes = cntRow.cnt;
  }

  // Guarantee focusPage is included even if workspace exceeds MAX_GRAPH_SCAN_PAGES
  if (focusPage && !rows.some((r) => r.id === focusPage.id)) {
    const focusSpace = focusPage.spaceId ? ctx.getSpace(focusPage.spaceId) : null;
    rows = [
      {
        id: focusPage.id,
        space_id: focusPage.spaceId,
        kind: focusPage.kind,
        title: focusPage.title,
        content_md: focusPage.contentMd,
        updated_at: focusPage.updatedAt,
        space_name: focusSpace?.name ?? null,
        space_color: focusSpace?.color ?? null,
      },
      ...rows.slice(0, MAX_GRAPH_SCAN_PAGES - 1),
    ];
  }

  const byNormTitle = new Map<string, Array<{ id: string; spaceId: string | null }>>();
  const rowById = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    rowById.set(r.id, r);
    const key = normalizeWikiTarget(r.title);
    if (!key) continue;
    const list = byNormTitle.get(key) ?? [];
    list.push({ id: r.id, spaceId: r.space_id });
    byNormTitle.set(key, list);
  }

  // Extract deduplicated directed edges & build undirected adjacency for true degree/orphan counts
  const edgeSeen = new Set<string>();
  const allEdges: PagesGraphEdge[] = [];
  const fullAdj = new Map<string, Set<string>>();
  for (const r of rows) fullAdj.set(r.id, new Set());

  for (const r of rows) {
    if (!r.content_md?.includes("[[")) continue;
    const links = extractWikiLinks(r.content_md);
    for (const link of links) {
      const candidates = byNormTitle.get(link.normalizedTarget);
      if (!candidates || candidates.length === 0) continue;
      const target = candidates.find((c) => c.spaceId === r.space_id) ?? candidates[0];
      if (!target || target.id === r.id) continue;
      const edgeKey = `${r.id}->${target.id}`;
      if (edgeSeen.has(edgeKey)) continue;
      edgeSeen.add(edgeKey);
      allEdges.push({ source: r.id, target: target.id });
      fullAdj.get(r.id)?.add(target.id);
      fullAdj.get(target.id)?.add(r.id);
    }
  }

  const degreeOf = (id: string): number => fullAdj.get(id)?.size ?? 0;

  const visitedDist = new Map<string, number>();

  const compareNodeIds = (a: string, b: string): number => {
    if (focusPage) {
      if (a === focusPage.id) return -1;
      if (b === focusPage.id) return 1;
      const distA = visitedDist.get(a);
      const distB = visitedDist.get(b);
      if (distA !== undefined && distB !== undefined && distA !== distB) {
        return distA - distB;
      }
    }
    const degDiff = degreeOf(b) - degreeOf(a);
    if (degDiff !== 0) return degDiff;
    const ra = rowById.get(a);
    const rb = rowById.get(b);
    const updDiff = (rb?.updated_at ?? "").localeCompare(ra?.updated_at ?? "");
    if (updDiff !== 0) return updDiff;
    return a.localeCompare(b);
  };

  let candidateIds: string[];
  if (focusPage) {
    const maxDepth = query.depth === 2 ? 2 : 1;
    visitedDist.set(focusPage.id, 0);
    let frontier: string[] = [focusPage.id];
    for (let d = 0; d < maxDepth && frontier.length > 0; d += 1) {
      const nextFrontier: string[] = [];
      for (const cur of frontier) {
        const neighbors = Array.from(fullAdj.get(cur) ?? []).sort(compareNodeIds);
        for (const n of neighbors) {
          if (visitedDist.has(n)) continue;
          visitedDist.set(n, d + 1);
          nextFrontier.push(n);
        }
      }
      frontier = nextFrontier;
    }
    candidateIds = Array.from(visitedDist.keys()).sort(compareNodeIds);
    totalNodes = Math.max(candidateIds.length, 0);
  } else {
    candidateIds = rows.map((r) => r.id).sort(compareNodeIds);
  }

  if (candidateIds.length > MAX_GRAPH_NODES) {
    truncated = true;
    candidateIds = candidateIds.slice(0, MAX_GRAPH_NODES);
  }
  const keptIdSet = new Set(candidateIds);

  let edges = allEdges.filter((e) => keptIdSet.has(e.source) && keptIdSet.has(e.target));
  if (edges.length > MAX_GRAPH_EDGES) {
    truncated = true;
    const focusId = focusPage?.id ?? null;
    edges = [...edges]
      .sort((a, b) => {
        if (focusId) {
          const aTouch = a.source === focusId || a.target === focusId ? 1 : 0;
          const bTouch = b.source === focusId || b.target === focusId ? 1 : 0;
          if (aTouch !== bTouch) return bTouch - aTouch;
        }
        const sumDiff =
          degreeOf(b.source) + degreeOf(b.target) - (degreeOf(a.source) + degreeOf(a.target));
        if (sumDiff !== 0) return sumDiff;
        const srcDiff = a.source.localeCompare(b.source);
        if (srcDiff !== 0) return srcDiff;
        return a.target.localeCompare(b.target);
      })
      .slice(0, MAX_GRAPH_EDGES);
  }

  const nodes: PagesGraphNode[] = [];
  for (const id of candidateIds) {
    const r = rowById.get(id);
    if (!r) continue;
    const degree = degreeOf(id);
    nodes.push({
      id: r.id,
      title: r.title,
      spaceId: r.space_id,
      spaceName: r.space_name,
      spaceColor: r.space_color,
      kind: r.kind,
      degree,
      isOrphan: degree === 0,
    });
  }

  return {
    nodes,
    edges,
    truncated,
    totalNodes,
  };
}

export function applyPageFieldMap(
  ctx: CoreContext,
  existing: Page,
  fields: Record<string, unknown>,
): Page {
  const updated: Page = {
    ...existing,
    ...(fields as Partial<Page>),
    version: existing.version + 1,
    updatedAt: ctx.nowIso(),
  };

  try {
    ctx.conn.db
      .prepare(
        `UPDATE pages
         SET space_id = ?, list_id = ?, title = ?, content_md = ?, linked_item_id = ?,
             deleted_at = ?, version = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.spaceId,
        updated.listId ?? null,
        updated.title,
        updated.contentMd,
        updated.linkedItemId,
        updated.deletedAt,
        updated.version,
        updated.updatedAt,
        updated.id,
      );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE constraint failed")) {
      throw new B4WorkError(
        "CONFLICT",
        updated.dateKey
          ? `A daily log already exists for ${updated.dateKey}`
          : "A daily log already exists for that date",
      );
    }
    throw err;
  }

  return updated;
}

/** Autosaves from the same ten minutes share a history entry, or it would fill up in one sitting. */
const AUTOSAVE_ENTRY_MS = 10 * 60 * 1000;
/** An autosave that takes out more than about a line gets its own, so History has what it removed. */
const AUTOSAVE_MAX_REMOVED = 80;

/**
 * Brings the latest history entry up to date with an autosave, if it holds exactly the text the
 * autosave started from and the same person wrote it in the same ten minutes. The version a page
 * was created with is never changed. Returns whether there was such an entry.
 */
function updateLatestRevision(
  ctx: CoreContext,
  fromVersion: number,
  page: Page,
  actor: Actor,
): boolean {
  const savedAt = Date.parse(page.updatedAt);
  const entryStart = new Date(savedAt - (savedAt % AUTOSAVE_ENTRY_MS)).toISOString();
  const result = ctx.conn.db
    .prepare(
      `UPDATE page_revisions
       SET version = ?, title = ?, content_md = ?, created_at = ?
       WHERE page_id = ? AND version = ? AND version > 1
         AND actor_type = ? AND actor_id = ? AND created_at >= ?`,
    )
    .run(
      page.version,
      page.title,
      page.contentMd,
      page.updatedAt,
      page.id,
      fromVersion,
      actor.type,
      actor.id,
      entryStart,
    );
  return Number(result.changes) > 0;
}

export function recordPageRevision(ctx: CoreContext, page: Page, actor: Actor): void {
  ctx.conn.db
    .prepare(
      `INSERT INTO page_revisions (id, page_id, version, title, content_md, actor_type, actor_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomUUID(),
      page.id,
      page.version,
      page.title,
      page.contentMd,
      actor.type,
      actor.id,
      page.updatedAt,
    );
}
