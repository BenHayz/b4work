import {
  type ActivityWindow,
  activityDatesOf,
  type BlockedState,
  type DueWindow,
  dueDatesOf,
  type EstimateFilter,
  type ItemPriority,
  type ModuleId,
  type PageKind,
  type PlannedWindow,
  plannedBoundsOf,
  type SearchEntityFilter,
  type SearchResult,
  type SearchStatusFilter,
  type SearchWaitingFilter,
  type StatusGroup,
  shiftDateKey,
  type UpdatedWindow,
  updatedDatesOf,
  type WaitingOn,
} from "@b4work/contracts";
import { fitOf, hasWords, searchWords } from "@b4work/contracts/searchWords";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { excerptAroundWords } from "./excerpts.ts";
import { buildIntakeSql } from "./inbox.ts";
import { createItemTitleResolver } from "./itemBacklinks.ts";
import { IS_BLOCKED_SQL, IS_OPEN_SQL, ITEM_PARENT_TITLE_SQL } from "./itemSql.ts";
import { startOfDay } from "./items.ts";
import { buildSafeFtsQuery, toIdRange } from "./mappers.ts";
import { listSpaces } from "./spaces.ts";

export interface SearchOptions {
  limit?: number;
  offset?: number;
  /** `null` only finds what is in no Space. */
  spaceId?: string | null;
  /** Multi-Space filter (takes precedence over `spaceId` when non-empty). */
  spaceIds?: ReadonlyArray<string | null>;
  listId?: string;
  listIds?: readonly string[];
  agentSpaceScope?: AgentSpaceScope;
  entityType?: SearchEntityFilter;
  status?: SearchStatusFilter;
  statusGroups?: readonly StatusGroup[];
  priority?: ItemPriority;
  priorities?: readonly ItemPriority[];
  waitingOn?: SearchWaitingFilter;
  waitingOnList?: readonly SearchWaitingFilter[];
  labelId?: string;
  labelIds?: readonly string[];
  noLabel?: boolean;
  planned?: readonly PlannedWindow[];
  dueWindows?: readonly DueWindow[];
  estimates?: readonly EstimateFilter[];
  createdWindow?: ActivityWindow;
  updatedWindow?: UpdatedWindow;
  completedWindow?: ActivityWindow;
  blockedState?: BlockedState;
  dateKey?: string;
  /** Also finds archived items and habits, after the others that fit as well. */
  includeArchived?: boolean;
  /** When true (used by MCP search), strictly places archived items after all non-archived matches. */
  archivedLast?: boolean;
}

export interface SearchPageResult {
  results: SearchResult[];
  total: number;
  hasMore: boolean;
}

export interface TrashSearchCountOptions extends SearchOptions {
  /** Also count matching soft-deleted habits when Habits is enabled and no item-only filter is active. */
  includeHabits?: boolean;
}

function resolveSpaceIds(options: SearchOptions): Array<string | null> | undefined {
  if (options.spaceIds && options.spaceIds.length > 0) {
    return Array.from(new Set(options.spaceIds));
  }
  if (options.spaceId !== undefined) return [options.spaceId];
  return undefined;
}

function resolveLabelIds(options: SearchOptions): string[] {
  return Array.from(
    new Set([...(options.labelIds ?? []), ...(options.labelId ? [options.labelId] : [])]),
  );
}

function resolveListIds(options: SearchOptions): string[] {
  return Array.from(
    new Set([...(options.listIds ?? []), ...(options.listId ? [options.listId] : [])]),
  );
}

function resolvePriorities(options: SearchOptions): ItemPriority[] {
  return Array.from(
    new Set([...(options.priorities ?? []), ...(options.priority ? [options.priority] : [])]),
  );
}

function resolveWaitingList(options: SearchOptions): SearchWaitingFilter[] {
  return Array.from(
    new Set([...(options.waitingOnList ?? []), ...(options.waitingOn ? [options.waitingOn] : [])]),
  );
}

/** Part of a query, with the values for its question marks. */
interface Condition {
  sql: string;
  values: Array<string | number>;
}

interface ItemMetaRow {
  id: string;
  space_id: string | null;
  parent_id: string | null;
  parent_title: string | null;
  title: string;
  completed_at: string | null;
  archived_at: string | null;
  space_archived_at: string | null;
  status_group: string | null;
  priority: ItemPriority;
  waiting_on: WaitingOn | null;
  scheduled_for: string | null;
  due_at: string | null;
  updated_at: string;
}

interface CommentMetaRow extends ItemMetaRow {
  comment_rowid: number;
}

interface PageMetaRow {
  id: string;
  space_id: string | null;
  space_archived_at: string | null;
  title: string;
  kind: PageKind;
  updated_at: string;
}

interface HabitSearchRow {
  id: string;
  space_id: string | null;
  space_archived_at: string | null;
  title: string;
  description: string;
  unit: string;
  archived_at: string | null;
  updated_at: string;
}

interface HabitNoteMatch {
  dateKey: string;
  note: string;
  updatedAt: string;
}

type SnippetSource =
  | { kind: "item"; id: string }
  | { kind: "comment"; rowid: number }
  | { kind: "page"; id: string }
  | { kind: "habit_meta"; description: string; unit: string }
  | { kind: "habit_note"; note: string };

interface SearchCandidate {
  result: SearchResult;
  snippetSource?: SnippetSource;
}

const MAX_TEXT_SEARCH_WINDOW = 2000;

const ITEM_COLUMNS = `i.id, i.space_id, i.parent_id, ${ITEM_PARENT_TITLE_SQL}, i.title, i.completed_at, i.archived_at,
  s.archived_at AS space_archived_at,
  st."group" AS status_group, i.priority, i.waiting_on, i.scheduled_for, i.due_at, i.updated_at`;
const ITEM_JOINS = `LEFT JOIN spaces s ON s.id = i.space_id
  LEFT JOIN statuses st ON st.id = i.status_id
  LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL`;
/** Words in the title count for more, and so does what is still to do. Lower comes first. */
const ITEM_RANK = `bm25(items_fts, 10, 1) *
  CASE WHEN i.archived_at IS NOT NULL OR s.archived_at IS NOT NULL THEN 0.25 WHEN ${IS_OPEN_SQL} THEN 1 ELSE 0.5 END`;

/**
 * Finds items, comments, pages, habits, and habit daily notes by the words in them. Without
 * words it lists what the options ask for, the last changed first. An ID finds what it belongs to.
 */
export function search(
  ctx: CoreContext,
  typed: string,
  options: SearchOptions = {},
): SearchResult[] {
  return searchWithTotal(ctx, typed, options).results;
}

/** Same as `search`, returning the true total match count and pagination metadata alongside results. */
export function searchWithTotal(
  ctx: CoreContext,
  typed: string,
  options: SearchOptions = {},
): SearchPageResult {
  const query = buildSafeFtsQuery(typed);
  const itemOnly = hasItemOnlyFilters(options);
  const isFiltered =
    resolveSpaceIds(options) !== undefined || (options.entityType ?? "all") !== "all" || itemOnly;
  if (!query && !isFiltered) return { results: [], total: 0, hasMore: false };

  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const archivedLast = Boolean(options.archivedLast);
  const itemFilter =
    options.entityType === "page" || options.entityType === "habit"
      ? null
      : whereItems(ctx, options);
  const pageFilter =
    options.entityType === "item" || options.entityType === "habit" || itemOnly
      ? null
      : wherePages(ctx, options);
  const habitFilter =
    options.entityType === "item" || options.entityType === "page" || itemOnly
      ? null
      : whereHabits(ctx, options);
  const words = searchWords(typed);
  const toResult = resultReader(ctx);

  if (!query) {
    const itemTotal = itemFilter ? countItemsMatching(ctx, itemFilter) : 0;
    const pageTotal = pageFilter ? countPagesMatching(ctx, pageFilter) : 0;
    const habitTotal = habitFilter ? countHabitsMatching(ctx, habitFilter) : 0;
    const total = itemTotal + pageTotal + habitTotal;
    if (total === 0 || offset >= total) return { results: [], total, hasMore: false };
    const fetchWindow = Math.min(total, Math.max(offset + limit + 1, 50));
    const items = itemFilter ? listItems(ctx, itemFilter, fetchWindow, archivedLast) : [];
    const pages = pageFilter ? listPages(ctx, pageFilter, fetchWindow, archivedLast) : [];
    const habits = habitFilter
      ? listHabitsForSearch(ctx, habitFilter, fetchWindow, archivedLast)
      : [];
    const combined = [
      ...items.map((row) => toResult.item(row)),
      ...pages.map((row) => toResult.page(row)),
      ...habits.map((row) => toResult.habit(row)),
    ].sort(
      (a, b) =>
        (archivedLast
          ? Number(Boolean(a.archived || a.spaceArchived)) -
            Number(Boolean(b.archived || b.spaceArchived))
          : 0) ||
        (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const sliced = combined.slice(offset, offset + limit);
    return {
      results: sliced,
      total,
      hasMore: sliced.length > 0 && offset + sliced.length < Math.min(total, combined.length),
    };
  }

  const idStart = typed.trim().toLowerCase();
  const idRange = /^[0-9a-f]{6,8}(?:-[0-9a-f-]{0,27})?$/.test(idStart) ? toIdRange(idStart) : null;
  const byId = findByIdStart(
    ctx,
    typed,
    itemFilter,
    pageFilter,
    habitFilter,
    toResult,
    MAX_TEXT_SEARCH_WINDOW,
    archivedLast,
  );
  const habits = habitFilter ? findHabits(ctx, habitFilter, words, MAX_TEXT_SEARCH_WINDOW) : [];
  const habitMatchIds = new Set([
    ...habits.map((habit) => habit.row.id),
    ...byId.filter((entry) => entry.entityType === "habit").map((entry) => entry.id),
  ]);
  const itemTotal = itemFilter ? countFtsItems(ctx, itemFilter, query, idRange) : 0;
  const pageTotal = pageFilter ? countFtsPages(ctx, pageFilter, query, idRange) : 0;
  const total = itemTotal + pageTotal + habitMatchIds.size;
  if (total === 0 || offset >= total) return { results: [], total, hasMore: false };

  // Fetch lightweight metadata for a fixed deterministic window (capped at 2,000) so ranking and
  // entity interleaving stay identical across pages (no cross-page rank drift), while hydrating
  // bodies & excerpts ONLY for the final sliced page.
  const most = Math.min(total, MAX_TEXT_SEARCH_WINDOW);
  const items = itemFilter ? findItems(ctx, itemFilter, query, most, archivedLast) : [];
  const comments = itemFilter ? findComments(ctx, itemFilter, query, most, archivedLast) : [];
  const pages = pageFilter ? findPages(ctx, pageFilter, query, most, archivedLast) : [];
  const itemIds = new Set(items.map((item) => item.id));
  const found: SearchCandidate[] = [
    ...items.map(
      (row): SearchCandidate => ({
        result: toResult.item(row),
        snippetSource: { kind: "item", id: row.id },
      }),
    ),
    ...comments
      .filter((row) => !itemIds.has(row.id))
      .map(
        (row): SearchCandidate => ({
          result: toResult.item(row, "comment"),
          snippetSource: { kind: "comment", rowid: row.comment_rowid },
        }),
      ),
    ...pages.map(
      (row): SearchCandidate => ({
        result: toResult.page(row),
        snippetSource: { kind: "page", id: row.id },
      }),
    ),
    ...habits.map(
      ({ row, noteMatch }): SearchCandidate => ({
        result: toResult.habit(row, noteMatch),
        snippetSource: noteMatch
          ? { kind: "habit_note", note: noteMatch.note }
          : { kind: "habit_meta", description: row.description, unit: row.unit },
      }),
    ),
  ];
  const byWords = rankCandidates(found, typed, Boolean(options.archivedLast));
  const byIdSet = new Set(byId.map((entry) => entry.id));
  const ordered: SearchCandidate[] = [
    ...byId.map((result): SearchCandidate => ({ result })),
    ...byWords.filter(({ result }) => !byIdSet.has(result.id)),
  ];
  const sliced = ordered.slice(offset, offset + limit);
  const results = hydrateSearchSnippets(ctx, sliced, words, options.agentSpaceScope);
  const hasMore =
    sliced.length > 0 && offset + sliced.length < ordered.length && offset + sliced.length < total;
  return { results, total, hasMore };
}

/** These items, pages, and habits, in this order. Leaves out what can't be opened any more. */
export function listSearchResults(ctx: CoreContext, ids: readonly string[]): SearchResult[] {
  const wanted: Condition = {
    sql: "id IN (SELECT value FROM json_each(?))",
    values: [JSON.stringify(ids)],
  };
  const itemFilter = whereItems(ctx, { includeArchived: true });
  const pageFilter = wherePages(ctx, {});
  const habitFilter = whereHabits(ctx, { includeArchived: true });
  const toResult = resultReader(ctx);
  const items = itemFilter
    ? listItems(ctx, all([itemFilter, { ...wanted, sql: `i.${wanted.sql}` }]), ids.length)
    : [];
  const pages = pageFilter
    ? listPages(ctx, all([pageFilter, { ...wanted, sql: `p.${wanted.sql}` }]), ids.length)
    : [];
  const habits = habitFilter
    ? listHabitsForSearch(
        ctx,
        all([habitFilter, { ...wanted, sql: `h.${wanted.sql}` }]),
        ids.length,
      )
    : [];
  const byId = new Map(
    [
      ...items.map((row) => toResult.item(row)),
      ...pages.map((row) => toResult.page(row)),
      ...habits.map((row) => toResult.habit(row)),
    ].map((result) => [result.id, result]),
  );
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/**
 * Counts soft-deleted records in Trash that match `typed` within the caller's allowed Spaces and
 * enabled modules. Returns only a count — never titles, IDs, Space names, or snippets.
 */
export function countTrashSearchMatches(
  ctx: CoreContext,
  typed: string,
  options: TrashSearchCountOptions = {},
): number {
  const query = buildSafeFtsQuery(typed);
  const idStart = typed.trim().toLowerCase();
  const idRange = /^[0-9a-f]{6,8}(?:-[0-9a-f-]{0,27})?$/.test(idStart) ? toIdRange(idStart) : null;
  const words = searchWords(typed);
  if (!query && !idRange && words.length === 0) return 0;

  const itemOnly = hasItemOnlyFilters(options);
  let total = 0;
  if (options.entityType !== "page" && options.entityType !== "habit") {
    const itemFilter = whereItems(ctx, options, "trashed");
    if (itemFilter) total += countTrashedItems(ctx, itemFilter, query, idRange);
  }
  if (!itemOnly && options.entityType !== "item") {
    if (options.entityType !== "habit") {
      const pageFilter = wherePages(ctx, options, "trashed");
      if (pageFilter) total += countTrashedPages(ctx, pageFilter, query, idRange);
    }
    if (options.includeHabits && options.entityType !== "page") {
      total += countTrashedHabits(ctx, options, typed, words);
    }
  }
  return total;
}

/** Filters that only apply to items (not pages or habits), independent of `entityType`. */
function hasItemOnlyFilters(options: SearchOptions): boolean {
  return (
    (options.status ?? "all") !== "all" ||
    (options.statusGroups?.length ?? 0) > 0 ||
    resolvePriorities(options).length > 0 ||
    resolveWaitingList(options).length > 0 ||
    resolveLabelIds(options).length > 0 ||
    resolveListIds(options).length > 0 ||
    Boolean(options.noLabel) ||
    (options.planned?.length ?? 0) > 0 ||
    (options.dueWindows?.length ?? 0) > 0 ||
    (options.estimates?.length ?? 0) > 0 ||
    (options.createdWindow !== undefined && options.createdWindow !== "any") ||
    (options.updatedWindow !== undefined && options.updatedWindow !== "any") ||
    (options.completedWindow !== undefined && options.completedWindow !== "any") ||
    (options.blockedState !== undefined && options.blockedState !== "all")
  );
}

/** The best first. Items, pages, and habits that fit equally well take turns. */
function rankCandidates(
  candidates: readonly SearchCandidate[],
  typed: string,
  archivedLast = false,
): SearchCandidate[] {
  const turns = new Map<string, number>();
  return candidates
    .map((candidate) => {
      const { result } = candidate;
      // What is done comes after what is open, and archived items/habits/Spaces after that
      const isArchived = Boolean(result.archived || result.spaceArchived);
      const archivedBucket = archivedLast && isArchived ? 1 : 0;
      const order = fitOf(result.title, typed) * 3 + (isArchived ? 2 : result.completed ? 1 : 0);
      const key = `${archivedBucket} ${order} ${result.entityType}`;
      const turn = turns.get(key) ?? 0;
      turns.set(key, turn + 1);
      return { candidate, archivedBucket, order, turn };
    })
    .sort((a, b) => a.archivedBucket - b.archivedBucket || a.order - b.order || a.turn - b.turn)
    .map(({ candidate }) => candidate);
}

function resultReader(ctx: CoreContext) {
  const agentScope = scopeOf(ctx, "agents");
  return {
    item: (row: ItemMetaRow, matchSource: "item" | "comment" = "item"): SearchResult => ({
      entityType: "item",
      id: row.id,
      title: row.title,
      snippet: "",
      spaceId: row.space_id,
      parentId: row.parent_id,
      parentTitle: row.parent_title ?? null,
      matchSource,
      completed:
        row.completed_at !== null || row.status_group === "done" || row.status_group === "canceled",
      ...(row.archived_at ? { archived: true } : {}),
      ...(row.space_archived_at ? { spaceArchived: true } : {}),
      priority: row.priority,
      waitingOn:
        row.waiting_on === "agent" && !agentScope.includes(row.space_id) ? null : row.waiting_on,
      scheduledFor: row.scheduled_for,
      dueAt: row.due_at,
      updatedAt: row.updated_at,
    }),
    page: (row: PageMetaRow): SearchResult => ({
      entityType: "page",
      id: row.id,
      title: row.title,
      snippet: "",
      spaceId: row.space_id,
      ...(row.space_archived_at ? { spaceArchived: true } : {}),
      pageKind: row.kind,
      updatedAt: row.updated_at,
    }),
    habit: (row: HabitSearchRow, noteMatch?: HabitNoteMatch): SearchResult => {
      if (noteMatch) {
        return {
          entityType: "habit",
          id: row.id,
          title: row.title,
          snippet: "",
          spaceId: row.space_id,
          matchSource: "habit_note",
          dateKey: noteMatch.dateKey,
          ...(row.archived_at ? { archived: true } : {}),
          ...(row.space_archived_at ? { spaceArchived: true } : {}),
          updatedAt: noteMatch.updatedAt > row.updated_at ? noteMatch.updatedAt : row.updated_at,
        };
      }
      return {
        entityType: "habit",
        id: row.id,
        title: row.title,
        snippet: "",
        spaceId: row.space_id,
        ...(row.archived_at ? { archived: true } : {}),
        ...(row.space_archived_at ? { spaceArchived: true } : {}),
        updatedAt: row.updated_at,
      };
    },
  };
}

/**
 * Loads full bodies and builds excerpts + mention title lookups ONLY for the final sliced page,
 * skipping any candidate whose title already contains all query words.
 */
function hydrateSearchSnippets(
  ctx: CoreContext,
  sliced: readonly SearchCandidate[],
  words: readonly string[],
  agentSpaceScope?: AgentSpaceScope,
): SearchResult[] {
  if (sliced.length === 0) return [];
  if (words.length === 0) return sliced.map(({ result }) => result);

  const itemIdsToFetch: string[] = [];
  const commentRowIdsToFetch: number[] = [];
  const pageIdsToFetch: string[] = [];
  const titleAlreadyMatches = new WeakSet<SearchCandidate>();
  let needsSnippet = false;

  for (const candidate of sliced) {
    const source = candidate.snippetSource;
    if (!source) continue;
    if (source.kind === "habit_note") {
      needsSnippet = true;
      continue;
    }
    if (hasWords(candidate.result.title, words)) {
      titleAlreadyMatches.add(candidate);
      continue;
    }
    needsSnippet = true;
    if (source.kind === "item") itemIdsToFetch.push(source.id);
    else if (source.kind === "comment") commentRowIdsToFetch.push(source.rowid);
    else if (source.kind === "page") pageIdsToFetch.push(source.id);
  }

  if (!needsSnippet) return sliced.map(({ result }) => result);

  const itemBodies = new Map<string, string>();
  if (itemIdsToFetch.length > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, description FROM items WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(itemIdsToFetch)) as Array<{ id: string; description: string }>;
    for (const row of rows) itemBodies.set(row.id, row.description);
  }

  const commentBodies = new Map<number, string>();
  if (commentRowIdsToFetch.length > 0) {
    const rows = ctx.conn.db
      .prepare(
        "SELECT rowid, body FROM item_comments WHERE rowid IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(commentRowIdsToFetch)) as Array<{ rowid: number; body: string }>;
    for (const row of rows) commentBodies.set(row.rowid, row.body);
  }

  const pageBodies = new Map<string, string>();
  if (pageIdsToFetch.length > 0) {
    const rows = ctx.conn.db
      .prepare("SELECT id, content_md FROM pages WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(pageIdsToFetch)) as Array<{ id: string; content_md: string }>;
    for (const row of rows) pageBodies.set(row.id, row.content_md);
  }

  const resolveItemTitle = createItemTitleResolver(ctx, agentSpaceScope);

  return sliced.map((candidate) => {
    const source = candidate.snippetSource;
    if (!source || titleAlreadyMatches.has(candidate)) return candidate.result;
    let snippet = "";
    if (source.kind === "item") {
      const body = itemBodies.get(source.id) ?? "";
      snippet = excerptAroundWords(body, words, resolveItemTitle);
    } else if (source.kind === "comment") {
      const body = commentBodies.get(source.rowid) ?? "";
      snippet = excerptAroundWords(body, words, resolveItemTitle);
    } else if (source.kind === "page") {
      const body = pageBodies.get(source.id) ?? "";
      snippet = excerptAroundWords(body, words, resolveItemTitle);
    } else if (source.kind === "habit_note") {
      snippet = excerptAroundWords(source.note, words) || source.note.trim();
    } else {
      const metaText =
        source.description && hasWords(source.description, words)
          ? source.description
          : source.unit && hasWords(source.unit, words)
            ? source.unit
            : source.description;
      snippet = excerptAroundWords(metaText, words, resolveItemTitle);
    }
    return snippet ? { ...candidate.result, snippet } : candidate.result;
  });
}

// The queries

function countItemsMatching(ctx: CoreContext, filter: Condition): number {
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM items i
       ${ITEM_JOINS}
       WHERE ${filter.sql}`,
    )
    .get(...filter.values) as { cnt: number };
  return row.cnt;
}

function countPagesMatching(ctx: CoreContext, filter: Condition): number {
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM pages p
       WHERE ${filter.sql}`,
    )
    .get(...filter.values) as { cnt: number };
  return row.cnt;
}

function countHabitsMatching(ctx: CoreContext, filter: Condition): number {
  const row = ctx.conn.db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${filter.sql}`,
    )
    .get(...filter.values) as { cnt: number };
  return row.cnt;
}

function countFtsItems(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  idRange: [string, string] | null,
): number {
  const parts: string[] = [
    `SELECT i.id
     FROM items_fts
     JOIN items i ON i.rowid = items_fts.rowid
     ${ITEM_JOINS}
     WHERE items_fts MATCH ? AND ${filter.sql}`,
    `SELECT i.id
     FROM item_comments_fts
     JOIN item_comments c ON c.rowid = item_comments_fts.rowid
     JOIN items i ON i.id = c.item_id
     ${ITEM_JOINS}
     WHERE item_comments_fts MATCH ? AND c.deleted_at IS NULL AND ${filter.sql}`,
  ];
  const values: Array<string | number> = [query, ...filter.values, query, ...filter.values];
  if (idRange) {
    parts.push(
      `SELECT i.id
       FROM items i
       ${ITEM_JOINS}
       WHERE ${filter.sql} AND i.id >= ? AND i.id < ?`,
    );
    values.push(...filter.values, ...idRange);
  }
  const row = ctx.conn.db
    .prepare(`SELECT COUNT(*) AS cnt FROM (${parts.join(" UNION ")})`)
    .get(...values) as { cnt: number };
  return row.cnt;
}

function countFtsPages(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  idRange: [string, string] | null,
): number {
  const parts: string[] = [
    `SELECT p.id
     FROM pages_fts
     JOIN pages p ON p.rowid = pages_fts.rowid
     WHERE pages_fts MATCH ? AND ${filter.sql}`,
  ];
  const values: Array<string | number> = [query, ...filter.values];
  if (idRange) {
    parts.push(
      `SELECT p.id
       FROM pages p
       WHERE ${filter.sql} AND p.id >= ? AND p.id < ?`,
    );
    values.push(...filter.values, ...idRange);
  }
  const row = ctx.conn.db
    .prepare(`SELECT COUNT(*) AS cnt FROM (${parts.join(" UNION ")})`)
    .get(...values) as { cnt: number };
  return row.cnt;
}

function listItems(
  ctx: CoreContext,
  filter: Condition,
  limit: number,
  archivedLast = false,
): ItemMetaRow[] {
  const archivedOrder = archivedLast
    ? "(i.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, "
    : "";
  return ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS}
       FROM items i
       ${ITEM_JOINS}
       WHERE ${filter.sql}
       ORDER BY ${archivedOrder}i.updated_at DESC, i.id ASC
       LIMIT ?`,
    )
    .all(...filter.values, limit) as unknown as ItemMetaRow[];
}

function findItems(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  limit: number,
  archivedLast = false,
): ItemMetaRow[] {
  const archivedOrder = archivedLast
    ? "(i.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, "
    : "";
  return ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS}
       FROM items_fts
       JOIN items i ON i.rowid = items_fts.rowid
       ${ITEM_JOINS}
       WHERE items_fts MATCH ? AND ${filter.sql}
       ORDER BY ${archivedOrder}${ITEM_RANK}, i.updated_at DESC, i.id ASC
       LIMIT ?`,
    )
    .all(query, ...filter.values, limit) as unknown as ItemMetaRow[];
}

/** Items with a comment that has the words, each with the one that fits best. */
function findComments(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  limit: number,
  archivedLast = false,
): CommentMetaRow[] {
  const archivedOrder = archivedLast
    ? "(i.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, "
    : "";
  return ctx.conn.db
    .prepare(
      `WITH found AS MATERIALIZED (
         SELECT c.rowid AS comment_rowid, c.item_id, c.created_at, bm25(item_comments_fts) AS rank
         FROM item_comments_fts
         JOIN item_comments c ON c.rowid = item_comments_fts.rowid
         JOIN items i ON i.id = c.item_id
         ${ITEM_JOINS}
         WHERE item_comments_fts MATCH ? AND c.deleted_at IS NULL AND ${filter.sql}
       ),
       best AS (
         SELECT comment_rowid, item_id, created_at, rank,
                ROW_NUMBER() OVER (
                  PARTITION BY item_id ORDER BY rank, created_at DESC, comment_rowid ASC
                ) AS place
         FROM found
       )
       SELECT ${ITEM_COLUMNS}, best.comment_rowid
       FROM best
       JOIN items i ON i.id = best.item_id
       ${ITEM_JOINS}
       WHERE best.place = 1
       ORDER BY ${archivedOrder}best.rank, best.created_at DESC, i.id ASC
       LIMIT ?`,
    )
    .all(query, ...filter.values, limit) as unknown as CommentMetaRow[];
}

function listPages(
  ctx: CoreContext,
  filter: Condition,
  limit: number,
  archivedLast = false,
): PageMetaRow[] {
  const archivedOrder = archivedLast ? "(s.archived_at IS NOT NULL) ASC, " : "";
  return ctx.conn.db
    .prepare(
      `SELECT p.id, p.space_id, s.archived_at AS space_archived_at, p.title, p.kind, p.updated_at
       FROM pages p
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE ${filter.sql}
       ORDER BY ${archivedOrder}p.updated_at DESC, p.id ASC
       LIMIT ?`,
    )
    .all(...filter.values, limit) as unknown as PageMetaRow[];
}

function findPages(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  limit: number,
  archivedLast = false,
): PageMetaRow[] {
  const archivedOrder = archivedLast ? "(s.archived_at IS NOT NULL) ASC, " : "";
  return ctx.conn.db
    .prepare(
      `SELECT p.id, p.space_id, s.archived_at AS space_archived_at, p.title, p.kind, p.updated_at
       FROM pages_fts
       JOIN pages p ON p.rowid = pages_fts.rowid
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE pages_fts MATCH ? AND ${filter.sql}
       ORDER BY ${archivedOrder}bm25(pages_fts, 10, 1) * CASE WHEN s.archived_at IS NOT NULL THEN 0.25 ELSE 1 END, p.updated_at DESC, p.id ASC
       LIMIT ?`,
    )
    .all(query, ...filter.values, limit) as unknown as PageMetaRow[];
}

function listHabitsForSearch(
  ctx: CoreContext,
  filter: Condition,
  limit: number,
  archivedLast = false,
): HabitSearchRow[] {
  const archivedOrder = archivedLast
    ? "(h.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, "
    : "";
  return ctx.conn.db
    .prepare(
      `SELECT h.id, h.space_id, s.archived_at AS space_archived_at, h.title, h.description, h.unit, h.archived_at, h.updated_at
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${filter.sql}
       ORDER BY ${archivedOrder}h.updated_at DESC, h.id ASC
       LIMIT ?`,
    )
    .all(...filter.values, limit) as unknown as HabitSearchRow[];
}

const MAX_SQL_LIKE_WORDS = 8;

function escapeLikePattern(word: string): string {
  return `%${word.replace(/[\\%_]/g, "\\$&")}%`;
}

function selectSqlLikePatterns(words: readonly string[]): string[] {
  const chosen =
    words.length <= MAX_SQL_LIKE_WORDS
      ? words
      : [...words].sort((a, b) => b.length - a.length).slice(0, MAX_SQL_LIKE_WORDS);
  return chosen.map(escapeLikePattern);
}

/**
 * Finds the newest daily note for `habitId` matching `words` (preferring an all-words-in-note
 * match over a split title+note match), filtering notes in SQL via `fold_search(note) LIKE` and
 * streaming in `date_key DESC` index order so unmatched notes are never loaded into JS memory.
 */
function findBestMatchingHabitNote(
  ctx: CoreContext,
  habitId: string,
  habitTitle: string,
  words: readonly string[],
  stmtCache: Map<number, ReturnType<CoreContext["conn"]["db"]["prepare"]>>,
): HabitNoteMatch | undefined {
  const getStmt = (wordCount: number) => {
    let stmt = stmtCache.get(wordCount);
    if (!stmt) {
      const predicates = Array.from(
        { length: wordCount },
        () => "fold_search(note) LIKE ? ESCAPE '\\'",
      ).join(" AND ");
      stmt = ctx.conn.db.prepare(
        `SELECT date_key, note, updated_at
         FROM habit_entries
         WHERE habit_id = ?
           AND note != ''
           AND ${predicates}
         ORDER BY date_key DESC`,
      );
      stmtCache.set(wordCount, stmt);
    }
    return stmt;
  };

  const fullPatterns = selectSqlLikePatterns(words);
  const fullStmt = getStmt(fullPatterns.length);
  for (const row of fullStmt.iterate(habitId, ...fullPatterns) as Iterable<{
    date_key: string;
    note: string;
    updated_at: string;
  }>) {
    if (hasWords(row.note, words)) {
      return { dateKey: row.date_key, note: row.note, updatedAt: row.updated_at };
    }
  }

  // Only check split title+note matches when the title matched at least one word (otherwise every
  // word must be in the note, which the full-note query above already checked).
  if (words.length <= 1) return undefined;
  const missingWords = words.filter((w) => !hasWords(habitTitle, [w]));
  if (missingWords.length === 0 || missingWords.length === words.length) return undefined;

  const splitPatterns = selectSqlLikePatterns(missingWords);
  const splitStmt = getStmt(splitPatterns.length);
  for (const row of splitStmt.iterate(habitId, ...splitPatterns) as Iterable<{
    date_key: string;
    note: string;
    updated_at: string;
  }>) {
    if (hasWords(row.note, missingWords)) {
      return { dateKey: row.date_key, note: row.note, updatedAt: row.updated_at };
    }
  }
  return undefined;
}

/** Finds habits matching by name, description, unit, or any daily note (newest matching note first). */
function findHabits(
  ctx: CoreContext,
  filter: Condition,
  words: readonly string[],
  limit: number,
): Array<{ row: HabitSearchRow; noteMatch?: HabitNoteMatch }> {
  if (words.length === 0) return [];
  const habits = ctx.conn.db
    .prepare(
      `SELECT h.id, h.space_id, s.archived_at AS space_archived_at, h.title, h.description, h.unit, h.archived_at, h.updated_at
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${filter.sql}
       ORDER BY (h.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, h.updated_at DESC, h.id ASC`,
    )
    .all(...filter.values) as unknown as HabitSearchRow[];
  if (habits.length === 0) return [];

  const stmtCache = new Map<number, ReturnType<CoreContext["conn"]["db"]["prepare"]>>();
  const results: Array<{ row: HabitSearchRow; noteMatch?: HabitNoteMatch }> = [];
  for (const habit of habits) {
    const titleMatches = hasWords(habit.title, words);
    const metaMatches =
      titleMatches || hasWords(`${habit.title} ${habit.description} ${habit.unit}`, words);

    const bestNote = titleMatches
      ? undefined
      : findBestMatchingHabitNote(ctx, habit.id, habit.title, words, stmtCache);

    if (bestNote) {
      results.push({ row: habit, noteMatch: bestNote });
    } else if (metaMatches) {
      results.push({ row: habit });
    }
    if (results.length >= limit) break;
  }

  return results;
}

/** Agents and the terminal name things by the first letters of their ID. */
function findByIdStart(
  ctx: CoreContext,
  typed: string,
  itemFilter: Condition | null,
  pageFilter: Condition | null,
  habitFilter: Condition | null,
  toResult: ReturnType<typeof resultReader>,
  limit: number,
  archivedLast = false,
): SearchResult[] {
  const start = typed.trim().toLowerCase();
  if (!/^[0-9a-f]{6,8}(?:-[0-9a-f-]{0,27})?$/.test(start)) return [];
  const range = toIdRange(start);
  const items = itemFilter
    ? listItems(
        ctx,
        all([itemFilter, { sql: "i.id >= ? AND i.id < ?", values: range }]),
        limit,
        archivedLast,
      )
    : [];
  const pages = pageFilter
    ? listPages(
        ctx,
        all([pageFilter, { sql: "p.id >= ? AND p.id < ?", values: range }]),
        limit,
        archivedLast,
      )
    : [];
  const habits = habitFilter
    ? listHabitsForSearch(
        ctx,
        all([habitFilter, { sql: "h.id >= ? AND h.id < ?", values: range }]),
        limit,
        archivedLast,
      )
    : [];
  const combined = [
    ...items.map((row) => toResult.item(row)),
    ...pages.map((row) => toResult.page(row)),
    ...habits.map((row) => toResult.habit(row)),
  ].map((result) => ({ ...result, snippet: "" }));
  if (archivedLast) {
    combined.sort(
      (a, b) =>
        Number(Boolean(a.archived || a.spaceArchived)) -
        Number(Boolean(b.archived || b.spaceArchived)),
    );
  }
  return combined;
}

function countTrashedItems(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  idRange: [string, string] | null,
): number {
  const parts: string[] = [];
  const values: Array<string | number> = [];
  if (query) {
    parts.push(
      `SELECT i.id
       FROM items_fts
       JOIN items i ON i.rowid = items_fts.rowid
       ${ITEM_JOINS}
       WHERE items_fts MATCH ? AND ${filter.sql}`,
    );
    values.push(query, ...filter.values);
    parts.push(
      `SELECT i.id
       FROM item_comments_fts
       JOIN item_comments c ON c.rowid = item_comments_fts.rowid
       JOIN items i ON i.id = c.item_id
       ${ITEM_JOINS}
       WHERE item_comments_fts MATCH ? AND c.deleted_at IS NULL AND ${filter.sql}`,
    );
    values.push(query, ...filter.values);
  }
  if (idRange) {
    parts.push(
      `SELECT i.id
       FROM items i
       ${ITEM_JOINS}
       WHERE ${filter.sql} AND i.id >= ? AND i.id < ?`,
    );
    values.push(...filter.values, ...idRange);
  }
  if (parts.length === 0) return 0;
  const row = ctx.conn.db
    .prepare(`SELECT COUNT(*) AS cnt FROM (${parts.join(" UNION ")})`)
    .get(...values) as { cnt: number };
  return row.cnt;
}

function countTrashedPages(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  idRange: [string, string] | null,
): number {
  const parts: string[] = [];
  const values: Array<string | number> = [];
  if (query) {
    parts.push(
      `SELECT p.id
       FROM pages_fts
       JOIN pages p ON p.rowid = pages_fts.rowid
       WHERE pages_fts MATCH ? AND ${filter.sql}`,
    );
    values.push(query, ...filter.values);
  }
  if (idRange) {
    parts.push(
      `SELECT p.id
       FROM pages p
       WHERE ${filter.sql} AND p.id >= ? AND p.id < ?`,
    );
    values.push(...filter.values, ...idRange);
  }
  if (parts.length === 0) return 0;
  const row = ctx.conn.db
    .prepare(`SELECT COUNT(*) AS cnt FROM (${parts.join(" UNION ")})`)
    .get(...values) as { cnt: number };
  return row.cnt;
}

function spaceListCondition(column: string, spaceIds: ReadonlyArray<string | null>): Condition {
  const hasNull = spaceIds.includes(null);
  const nonNull = spaceIds.filter((s): s is string => typeof s === "string");
  if (hasNull && nonNull.length > 0) {
    const ph = nonNull.map(() => "?").join(", ");
    return { sql: `${column} IS NULL OR ${column} IN (${ph})`, values: nonNull };
  }
  if (hasNull) return { sql: `${column} IS NULL`, values: [] };
  if (nonNull.length === 1) return { sql: `${column} = ?`, values: [nonNull[0] as string] };
  const ph = nonNull.map(() => "?").join(", ");
  return { sql: `${column} IN (${ph})`, values: nonNull };
}

function countTrashedHabits(
  ctx: CoreContext,
  options: SearchOptions,
  typed: string,
  words: readonly string[],
): number {
  const filter = whereHabits(ctx, { ...options, includeArchived: true }, "trashed");
  if (!filter) return 0;
  const rows = ctx.conn.db
    .prepare(
      `SELECT h.id, h.title, h.description, h.unit
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${filter.sql}`,
    )
    .all(...filter.values) as Array<{
    id: string;
    title: string;
    description: string;
    unit: string;
  }>;
  if (rows.length === 0) return 0;

  const stmtCache = new Map<number, ReturnType<CoreContext["conn"]["db"]["prepare"]>>();
  const idStart = typed.trim().toLowerCase();
  const matchesId = (id: string) => id === typed || (idStart.length >= 6 && id.startsWith(idStart));
  let count = 0;
  for (const row of rows) {
    if (
      matchesId(row.id) ||
      (words.length > 0 &&
        (hasWords(`${row.title} ${row.description} ${row.unit}`, words) ||
          findBestMatchingHabitNote(ctx, row.id, row.title, words, stmtCache) !== undefined))
    ) {
      count += 1;
    }
  }
  return count;
}

// Their conditions

function all(conditions: readonly Condition[]): Condition {
  return {
    sql: conditions.map(({ sql }) => `(${sql})`).join("\n  AND "),
    values: conditions.flatMap(({ values }) => values),
  };
}

function agentScopeCondition(column: string, scope: AgentSpaceScope): Condition | null {
  if (!scope.allowsGlobal && scope.allowedSpaceIds.length === 0) return null;
  if (scope.allowsGlobal && scope.allowedSpaceIds.length === 0) {
    return { sql: `${column} IS NULL`, values: [] };
  }
  if (!scope.allowsGlobal) {
    return {
      sql: `${column} IN (SELECT value FROM json_each(?))`,
      values: [JSON.stringify(scope.allowedSpaceIds)],
    };
  }
  return {
    sql: `${column} IS NULL OR ${column} IN (SELECT value FROM json_each(?))`,
    values: [JSON.stringify(scope.allowedSpaceIds)],
  };
}

function whereItems(
  ctx: CoreContext,
  options: SearchOptions,
  deleted: "active" | "trashed" = "active",
): Condition | null {
  const conditions: Condition[] = [
    {
      sql:
        deleted === "trashed"
          ? "i.deleted_at IS NOT NULL AND (i.space_id IS NULL OR s.deleted_at IS NULL)"
          : "i.deleted_at IS NULL AND (i.space_id IS NULL OR s.deleted_at IS NULL)",
      values: [],
    },
  ];
  const add = (sql: string, ...values: Array<string | number>) => conditions.push({ sql, values });
  const todayKey = options.dateKey ?? ctx.todayDateKey();
  const spaceIds = resolveSpaceIds(options);
  const priorities = resolvePriorities(options);
  const waitingList = resolveWaitingList(options);
  const labelIds = resolveLabelIds(options);
  const listIds = resolveListIds(options);
  const { agentSpaceScope, status, statusGroups, noLabel, planned, dueWindows, estimates } =
    options;

  if (agentSpaceScope !== undefined) {
    const scoped = agentScopeCondition("i.space_id", agentSpaceScope);
    if (!scoped) return null;
    conditions.push(scoped);
  }
  if (!options.includeArchived) add("i.archived_at IS NULL");
  if (!ctx.isModuleEnabled("intake")) {
    const intakePred = buildIntakeSql(ctx, { alias: "i" });
    if (intakePred.inboxListId) {
      add(`NOT ${intakePred.sql}`, ...intakePred.params);
    }
  }
  if (spaceIds !== undefined) conditions.push(spaceListCondition("i.space_id", spaceIds));
  if (listIds.length > 0) {
    const concrete = listIds.filter((id) => id !== "none" && id !== "null");
    const wantsNone = listIds.includes("none") || listIds.includes("null");
    const orParts: string[] = [];
    const vals: string[] = [];
    if (wantsNone) {
      orParts.push(
        "NOT EXISTS (SELECT 1 FROM lists l WHERE l.id = COALESCE(i.list_id, parent.list_id) AND l.deleted_at IS NULL)",
      );
    }
    if (concrete.length > 0) {
      orParts.push(
        `COALESCE(i.list_id, parent.list_id) IN (${concrete.map(() => "?").join(", ")})`,
      );
      vals.push(...concrete);
    }
    if (orParts.length > 0) {
      add(`(${orParts.join(" OR ")})`, ...vals);
    }
  }

  if (status === "open") {
    add(
      `${IS_OPEN_SQL} AND i.archived_at IS NULL AND (i.space_id IS NULL OR s.archived_at IS NULL)`,
    );
  }
  // `is:done` finds completed/done items only — never canceled items (#98).
  if (status === "done")
    add(
      `(i.completed_at IS NOT NULL OR st."group" = 'done') AND COALESCE(st."group", '') != 'canceled'`,
    );

  if (statusGroups && statusGroups.length > 0) {
    const ph = statusGroups.map(() => "?").join(", ");
    const parts: string[] = [`st."group" IN (${ph})`];
    const vals: string[] = [...statusGroups];
    if (statusGroups.includes("done")) {
      parts.push("(i.status_id IS NULL AND i.completed_at IS NOT NULL)");
    }
    if (statusGroups.includes("todo")) {
      parts.push("(i.status_id IS NULL AND i.completed_at IS NULL)");
    }
    add(parts.join(" OR "), ...vals);
  }

  if (priorities.length === 1) {
    add("i.priority = ?", priorities[0] as string);
  } else if (priorities.length > 1) {
    add(`i.priority IN (${priorities.map(() => "?").join(", ")})`, ...priorities);
  }

  if (labelIds.length > 0 && noLabel) {
    const ph = labelIds.map(() => "?").join(", ");
    add(
      `i.label_ids_json = '[]' OR EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value IN (${ph}))`,
      ...labelIds,
    );
  } else if (noLabel) {
    add("i.label_ids_json = '[]'");
  } else if (labelIds.length === 1) {
    add(
      "EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value = ?)",
      labelIds[0] as string,
    );
  } else if (labelIds.length > 1) {
    const ph = labelIds.map(() => "?").join(", ");
    add(`EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value IN (${ph}))`, ...labelIds);
  }

  if (waitingList.length > 0) {
    // Where agents are off, nothing shows that something waits for one
    const { sql: withAgents, values: agentValues } = scopeOf(ctx, "agents").where("i.space_id");
    const showsAgents = `(i.waiting_on = 'agent' AND ${withAgents})`;
    const parts: string[] = [];
    const vals: Array<string | number> = [];
    const plain = waitingList.filter((w) => w !== "agent" && w !== "any" && w !== "none");
    if (waitingList.includes("agent")) {
      parts.push(showsAgents);
      vals.push(...agentValues);
    }
    if (waitingList.includes("any")) {
      parts.push(`(i.waiting_on != 'agent' OR ${showsAgents})`);
      vals.push(...agentValues);
    }
    if (waitingList.includes("none")) {
      parts.push(`(i.waiting_on IS NULL OR (i.waiting_on = 'agent' AND NOT ${showsAgents}))`);
      vals.push(...agentValues);
    }
    if (plain.length > 0) {
      parts.push(`i.waiting_on IN (${plain.map(() => "?").join(", ")})`);
      vals.push(...plain);
    }
    if (parts.length > 0) add(parts.join(" OR "), ...vals);
  }

  if (planned && planned.length > 0) {
    const { weekStart, weekEnd } = plannedBoundsOf(todayKey);
    const parts: string[] = [];
    const vals: string[] = [];
    for (const w of planned) {
      if (w === "none") parts.push("i.scheduled_for IS NULL");
      else if (w === "today_or_before") {
        parts.push("(i.scheduled_for IS NOT NULL AND i.scheduled_for <= ?)");
        vals.push(todayKey);
      } else if (w === "this_week") {
        parts.push(
          "(i.scheduled_for IS NOT NULL AND i.scheduled_for >= ? AND i.scheduled_for <= ?)",
        );
        vals.push(weekStart, weekEnd);
      } else if (w === "after_this_week") {
        parts.push("(i.scheduled_for IS NOT NULL AND i.scheduled_for > ?)");
        vals.push(weekEnd);
      }
    }
    if (parts.length > 0) add(parts.join(" OR "), ...vals);
  }

  if (dueWindows && dueWindows.length > 0) {
    const parts: string[] = [];
    const vals: string[] = [];
    for (const w of dueWindows) {
      if (w === "none") parts.push("i.due_at IS NULL");
      else if (w === "has_due") parts.push("i.due_at IS NOT NULL");
      else if (w === "overdue") {
        const { dueBefore } = dueDatesOf(w, todayKey);
        if (dueBefore) {
          parts.push(
            `(${IS_OPEN_SQL} AND i.archived_at IS NULL AND (i.space_id IS NULL OR s.archived_at IS NULL) AND i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) <= ?)`,
          );
          vals.push(dueBefore);
        }
      } else {
        const { dueAfter, dueBefore } = dueDatesOf(w, todayKey);
        if (dueAfter && dueBefore) {
          parts.push(
            "(i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) >= ? AND substr(i.due_at, 1, 10) <= ?)",
          );
          vals.push(dueAfter, dueBefore);
        } else if (dueBefore) {
          parts.push("(i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) <= ?)");
          vals.push(dueBefore);
        } else if (dueAfter) {
          parts.push("(i.due_at IS NOT NULL AND substr(i.due_at, 1, 10) >= ?)");
          vals.push(dueAfter);
        }
      }
    }
    if (parts.length > 0) add(parts.join(" OR "), ...vals);
  }

  if (estimates && estimates.length > 0) {
    const parts: string[] = [];
    for (const est of estimates) {
      if (est === "up_to_15m")
        parts.push("(i.estimated_minutes IS NOT NULL AND i.estimated_minutes <= 15)");
      else if (est === "up_to_60m")
        parts.push("(i.estimated_minutes IS NOT NULL AND i.estimated_minutes <= 60)");
      else if (est === "none") parts.push("i.estimated_minutes IS NULL");
    }
    if (parts.length > 0) add(parts.join(" OR "));
  }

  if (options.createdWindow && options.createdWindow !== "any") {
    const { from, to } = activityDatesOf(options.createdWindow, todayKey);
    if (from) add("i.created_at >= ?", startOfDay(from));
    if (to) add("i.created_at < ?", startOfDay(shiftDateKey(to, 1)));
  }

  if (options.updatedWindow && options.updatedWindow !== "any") {
    const { updatedFrom, updatedTo, updatedBefore } = updatedDatesOf(
      options.updatedWindow,
      todayKey,
    );
    if (updatedFrom) add("i.updated_at >= ?", startOfDay(updatedFrom));
    if (updatedTo) add("i.updated_at < ?", startOfDay(shiftDateKey(updatedTo, 1)));
    if (updatedBefore) add("i.updated_at < ?", startOfDay(shiftDateKey(updatedBefore, 1)));
  }

  if (options.completedWindow && options.completedWindow !== "any") {
    const { from, to } = activityDatesOf(options.completedWindow, todayKey);
    if (from) add("i.completed_at >= ?", startOfDay(from));
    if (to) add("i.completed_at < ?", startOfDay(shiftDateKey(to, 1)));
  }

  if (options.blockedState === "blocked") add(IS_BLOCKED_SQL);
  if (options.blockedState === "unblocked") add(`NOT ${IS_BLOCKED_SQL}`);

  return all(conditions);
}

/** Null when no page can be shown. */
function wherePages(
  ctx: CoreContext,
  options: SearchOptions,
  deleted: "active" | "trashed" = "active",
): Condition | null {
  const scope = scopeOf(ctx, "pages");
  const spaceIds = resolveSpaceIds(options);
  const { agentSpaceScope } = options;
  if (spaceIds === undefined ? scope.isEmpty : !spaceIds.some((sid) => scope.includes(sid))) {
    return null;
  }
  const conditions: Condition[] = [
    {
      sql: deleted === "trashed" ? "p.deleted_at IS NOT NULL" : "p.deleted_at IS NULL",
      values: [],
    },
    scope.where("p.space_id"),
  ];
  if (agentSpaceScope !== undefined) {
    const scoped = agentScopeCondition("p.space_id", agentSpaceScope);
    if (!scoped) return null;
    conditions.push(scoped);
  }
  if (spaceIds !== undefined) conditions.push(spaceListCondition("p.space_id", spaceIds));
  return all(conditions);
}

/** Null when no habit can be shown. */
function whereHabits(
  ctx: CoreContext,
  options: SearchOptions,
  deleted: "active" | "trashed" = "active",
): Condition | null {
  const scope = scopeOf(ctx, "habits");
  const spaceIds = resolveSpaceIds(options);
  const { agentSpaceScope, includeArchived } = options;
  if (spaceIds === undefined ? scope.isEmpty : !spaceIds.some((sid) => scope.includes(sid))) {
    return null;
  }
  const conditions: Condition[] = [
    {
      sql:
        deleted === "trashed"
          ? "h.deleted_at IS NOT NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)"
          : "h.deleted_at IS NULL AND (h.space_id IS NULL OR s.deleted_at IS NULL)",
      values: [],
    },
    scope.where("h.space_id"),
  ];
  if (!includeArchived && deleted === "active") {
    conditions.push({ sql: "h.archived_at IS NULL", values: [] });
  }
  if (agentSpaceScope !== undefined) {
    const scoped = agentScopeCondition("h.space_id", agentSpaceScope);
    if (!scoped) return null;
    conditions.push(scoped);
  }
  if (spaceIds !== undefined) conditions.push(spaceListCondition("h.space_id", spaceIds));
  return all(conditions);
}

/** Where a module is on. What is in no Space counts as a place of its own, called `null`. */
function scopeOf(ctx: CoreContext, moduleId: ModuleId) {
  const mode = ctx.listEffectiveModules().find((m) => m.manifest.id === moduleId)?.globalMode;
  const isEverywhere = mode === "enabled";
  const spaceIds =
    mode === undefined || mode === "disabled"
      ? []
      : listSpaces(ctx)
          .map(({ id }) => id)
          .filter((id) => ctx.isModuleEnabled(moduleId, id));
  return {
    isEmpty: !isEverywhere && spaceIds.length === 0,
    includes: (spaceId: string | null) =>
      spaceId === null ? isEverywhere : spaceIds.includes(spaceId),
    where: (column: string) => ({
      sql: `(${column} IN (SELECT value FROM json_each(?))${
        isEverywhere ? ` OR ${column} IS NULL` : ""
      })`,
      values: [JSON.stringify(spaceIds)],
    }),
  };
}
