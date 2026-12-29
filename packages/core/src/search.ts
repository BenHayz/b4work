import type {
  ItemPriority,
  ModuleId,
  PageKind,
  SearchEntityFilter,
  SearchResult,
  SearchStatusFilter,
  SearchWaitingFilter,
  WaitingOn,
} from "@b4work/contracts";
import { fitOf, hasWords, searchWords } from "@b4work/contracts/searchWords";
import type { AgentSpaceScope, CoreContext } from "./context.ts";
import { excerptAroundWords } from "./excerpts.ts";
import { createItemTitleResolver } from "./itemBacklinks.ts";
import { IS_OPEN_SQL, ITEM_PARENT_TITLE_SQL } from "./itemSql.ts";
import { buildSafeFtsQuery, toIdRange } from "./mappers.ts";
import { listSpaces } from "./spaces.ts";

export interface SearchOptions {
  limit?: number;
  offset?: number;
  /** `null` only finds what is in no Space. */
  spaceId?: string | null;
  agentSpaceScope?: AgentSpaceScope;
  entityType?: SearchEntityFilter;
  status?: SearchStatusFilter;
  priority?: ItemPriority;
  waitingOn?: SearchWaitingFilter;
  labelId?: string;
  labelIds?: readonly string[];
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

function resolveLabelIds(options: SearchOptions): string[] {
  return Array.from(
    new Set([...(options.labelIds ?? []), ...(options.labelId ? [options.labelId] : [])]),
  );
}

/** Part of a query, with the values for its question marks. */
interface Condition {
  sql: string;
  values: Array<string | number>;
}

interface ItemRow {
  id: string;
  space_id: string | null;
  parent_id: string | null;
  parent_title: string | null;
  title: string;
  /** Where the words may be, besides the title. */
  text: string;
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

interface PageRow {
  id: string;
  space_id: string | null;
  space_archived_at: string | null;
  title: string;
  text: string;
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

const ITEM_COLUMNS = `i.id, i.space_id, i.parent_id, ${ITEM_PARENT_TITLE_SQL}, i.title, i.completed_at, i.archived_at,
  s.archived_at AS space_archived_at,
  st."group" AS status_group, i.priority, i.waiting_on, i.scheduled_for, i.due_at, i.updated_at`;
const ITEM_JOINS = `LEFT JOIN spaces s ON s.id = i.space_id
  LEFT JOIN statuses st ON st.id = i.status_id`;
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
  const isFiltered =
    options.spaceId !== undefined ||
    (options.entityType ?? "all") !== "all" ||
    (options.status ?? "all") !== "all" ||
    options.priority !== undefined ||
    options.waitingOn !== undefined ||
    resolveLabelIds(options).length > 0;
  if (!query && !isFiltered) return { results: [], total: 0, hasMore: false };

  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const itemFilter =
    options.entityType === "page" || options.entityType === "habit"
      ? null
      : whereItems(ctx, options);
  const pageFilter =
    asksForItems(options) || options.entityType === "habit" ? null : wherePages(ctx, options);
  const habitFilter =
    asksForItems(options) || options.entityType === "page" ? null : whereHabits(ctx, options);
  const words = searchWords(typed);
  const toResult = resultReader(ctx, words, options.agentSpaceScope);

  if (!query) {
    const itemTotal = itemFilter ? countItemsMatching(ctx, itemFilter) : 0;
    const pageTotal = pageFilter ? countPagesMatching(ctx, pageFilter) : 0;
    const habitTotal = habitFilter ? countHabitsMatching(ctx, habitFilter) : 0;
    const total = itemTotal + pageTotal + habitTotal;
    if (total === 0 || offset >= total) return { results: [], total, hasMore: false };
    const fetchWindow = Math.min(total, Math.max(offset + limit, 50));
    const items = itemFilter ? listItems(ctx, itemFilter, fetchWindow) : [];
    const pages = pageFilter ? listPages(ctx, pageFilter, fetchWindow) : [];
    const habits = habitFilter ? listHabitsForSearch(ctx, habitFilter, fetchWindow) : [];
    const combined = [
      ...items.map((row) => toResult.item(row)),
      ...pages.map((row) => toResult.page(row)),
      ...habits.map((row) => toResult.habit(row)),
    ].sort(
      (a, b) =>
        (options.archivedLast
          ? Number(Boolean(a.archived || a.spaceArchived)) -
            Number(Boolean(b.archived || b.spaceArchived))
          : 0) ||
        (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const sliced = combined.slice(offset, offset + limit);
    return { results: sliced, total, hasMore: offset + sliced.length < total };
  }

  const idStart = typed.trim().toLowerCase();
  const idRange = /^[0-9a-f]{6,8}(?:-[0-9a-f-]{0,27})?$/.test(idStart) ? toIdRange(idStart) : null;
  const byId = findByIdStart(ctx, typed, itemFilter, pageFilter, habitFilter, toResult);
  const habits = habitFilter ? findHabits(ctx, habitFilter, words, 2000, toResult) : [];
  const habitMatchIds = new Set([
    ...habits.map((habit) => habit.id),
    ...byId.filter((entry) => entry.entityType === "habit").map((entry) => entry.id),
  ]);
  const itemTotal = itemFilter ? countFtsItems(ctx, itemFilter, query, idRange) : 0;
  const pageTotal = pageFilter ? countFtsPages(ctx, pageFilter, query, idRange) : 0;
  const total = itemTotal + pageTotal + habitMatchIds.size;
  if (total === 0 || offset >= total) return { results: [], total, hasMore: false };

  // Fetch a stable window covering up to 500 matches (or offset + limit when deeper) so ranking
  // stays deterministic across paginated calls without skipping or duplicating rows.
  const most = Math.min(Math.max(offset + limit, Math.min(total, 500), 50), 2000);
  const items = itemFilter ? findItems(ctx, itemFilter, query, most) : [];
  const comments = itemFilter ? findComments(ctx, itemFilter, query, most) : [];
  const pages = pageFilter ? findPages(ctx, pageFilter, query, most) : [];
  const itemIds = new Set(items.map((item) => item.id));
  const found = [
    ...items.map((row) => toResult.item(row)),
    ...comments.filter((row) => !itemIds.has(row.id)).map((row) => toResult.item(row, "comment")),
    ...pages.map((row) => toResult.page(row)),
    ...habits,
  ];
  const byWords = rank(found, typed, Boolean(options.archivedLast));
  const byIdSet = new Set(byId.map((entry) => entry.id));
  const ordered = [...byId, ...byWords.filter(({ id }) => !byIdSet.has(id))];
  const sliced = ordered.slice(offset, offset + limit);
  return { results: sliced, total, hasMore: offset + sliced.length < total };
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
  const toResult = resultReader(ctx, []);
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

  let total = 0;
  if (options.entityType !== "page" && options.entityType !== "habit") {
    const itemFilter = whereItems(ctx, options, "trashed");
    if (itemFilter) total += countTrashedItems(ctx, itemFilter, query, idRange);
  }
  if (!asksForItems(options)) {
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

/** Pages and habits have no status, priority, label, and nobody they wait for. */
function asksForItems(options: SearchOptions): boolean {
  if (options.entityType === "page" || options.entityType === "habit") return false;
  return (
    options.entityType === "item" ||
    (options.status ?? "all") !== "all" ||
    options.priority !== undefined ||
    options.waitingOn !== undefined ||
    resolveLabelIds(options).length > 0
  );
}

/** The best first. Items, pages, and habits that fit equally well take turns. */
function rank(
  results: readonly SearchResult[],
  typed: string,
  archivedLast = false,
): SearchResult[] {
  const turns = new Map<string, number>();
  return results
    .map((result) => {
      // What is done comes after what is open, and archived items/habits/Spaces after that
      const isArchived = Boolean(result.archived || result.spaceArchived);
      const archivedBucket = archivedLast && isArchived ? 1 : 0;
      const order = fitOf(result.title, typed) * 3 + (isArchived ? 2 : result.completed ? 1 : 0);
      const key = `${archivedBucket} ${order} ${result.entityType}`;
      const turn = turns.get(key) ?? 0;
      turns.set(key, turn + 1);
      return { result, archivedBucket, order, turn };
    })
    .sort((a, b) => a.archivedBucket - b.archivedBucket || a.order - b.order || a.turn - b.turn)
    .map(({ result }) => result);
}

function resultReader(
  ctx: CoreContext,
  words: readonly string[],
  agentSpaceScope?: AgentSpaceScope,
) {
  const agentScope = scopeOf(ctx, "agents");
  const resolveItemTitle = createItemTitleResolver(ctx, agentSpaceScope);
  /** What the title doesn't say already. */
  const excerpt = (title: string, text: string) =>
    hasWords(title, words) ? "" : excerptAroundWords(text, words, resolveItemTitle);
  return {
    item: (row: ItemRow, matchSource: "item" | "comment" = "item"): SearchResult => ({
      entityType: "item",
      id: row.id,
      title: row.title,
      snippet: excerpt(row.title, row.text),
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
    page: (row: PageRow): SearchResult => ({
      entityType: "page",
      id: row.id,
      title: row.title,
      snippet: excerpt(row.title, row.text),
      spaceId: row.space_id,
      ...(row.space_archived_at ? { spaceArchived: true } : {}),
      pageKind: row.kind,
      updatedAt: row.updated_at,
    }),
    habit: (
      row: HabitSearchRow,
      noteMatch?: { dateKey: string; note: string; updatedAt: string },
    ): SearchResult => {
      if (noteMatch) {
        const snippet = excerptAroundWords(noteMatch.note, words) || noteMatch.note.trim();
        return {
          entityType: "habit",
          id: row.id,
          title: row.title,
          snippet,
          spaceId: row.space_id,
          matchSource: "habit_note",
          dateKey: noteMatch.dateKey,
          ...(row.archived_at ? { archived: true } : {}),
          ...(row.space_archived_at ? { spaceArchived: true } : {}),
          updatedAt: noteMatch.updatedAt > row.updated_at ? noteMatch.updatedAt : row.updated_at,
        };
      }
      const metaText =
        row.description && hasWords(row.description, words)
          ? row.description
          : row.unit && hasWords(row.unit, words)
            ? row.unit
            : row.description;
      return {
        entityType: "habit",
        id: row.id,
        title: row.title,
        snippet: excerpt(row.title, metaText),
        spaceId: row.space_id,
        ...(row.archived_at ? { archived: true } : {}),
        ...(row.space_archived_at ? { spaceArchived: true } : {}),
        updatedAt: row.updated_at,
      };
    },
  };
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

function listItems(ctx: CoreContext, filter: Condition, limit: number): ItemRow[] {
  return ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS}, '' AS text
       FROM items i
       ${ITEM_JOINS}
       WHERE ${filter.sql}
       ORDER BY i.updated_at DESC, i.id ASC
       LIMIT ?`,
    )
    .all(...filter.values, limit) as unknown as ItemRow[];
}

function findItems(ctx: CoreContext, filter: Condition, query: string, limit: number): ItemRow[] {
  return ctx.conn.db
    .prepare(
      `SELECT ${ITEM_COLUMNS}, i.description AS text
       FROM items_fts
       JOIN items i ON i.rowid = items_fts.rowid
       ${ITEM_JOINS}
       WHERE items_fts MATCH ? AND ${filter.sql}
       ORDER BY ${ITEM_RANK}, i.updated_at DESC, i.id ASC
       LIMIT ?`,
    )
    .all(query, ...filter.values, limit) as unknown as ItemRow[];
}

/** Items with a comment that has the words, each with the one that fits best. */
function findComments(
  ctx: CoreContext,
  filter: Condition,
  query: string,
  limit: number,
): ItemRow[] {
  return ctx.conn.db
    .prepare(
      `WITH found AS MATERIALIZED (
         SELECT c.rowid AS row_id, c.item_id, c.created_at, bm25(item_comments_fts) AS rank
         FROM item_comments_fts
         JOIN item_comments c ON c.rowid = item_comments_fts.rowid
         WHERE item_comments_fts MATCH ? AND c.deleted_at IS NULL
       ),
       best AS (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY item_id ORDER BY rank, created_at DESC
         ) AS place
         FROM found
       )
       SELECT ${ITEM_COLUMNS}, c.body AS text
       FROM best
       JOIN item_comments c ON c.rowid = best.row_id
       JOIN items i ON i.id = best.item_id
       ${ITEM_JOINS}
       WHERE best.place = 1 AND ${filter.sql}
       ORDER BY best.rank, best.created_at DESC, i.id ASC
       LIMIT ?`,
    )
    .all(query, ...filter.values, limit) as unknown as ItemRow[];
}

function listPages(ctx: CoreContext, filter: Condition, limit: number): PageRow[] {
  return ctx.conn.db
    .prepare(
      `SELECT p.id, p.space_id, s.archived_at AS space_archived_at, p.title, '' AS text, p.kind, p.updated_at
       FROM pages p
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE ${filter.sql}
       ORDER BY p.updated_at DESC, p.id ASC
       LIMIT ?`,
    )
    .all(...filter.values, limit) as unknown as PageRow[];
}

function findPages(ctx: CoreContext, filter: Condition, query: string, limit: number): PageRow[] {
  return ctx.conn.db
    .prepare(
      `SELECT p.id, p.space_id, s.archived_at AS space_archived_at, p.title, p.content_md AS text, p.kind, p.updated_at
       FROM pages_fts
       JOIN pages p ON p.rowid = pages_fts.rowid
       LEFT JOIN spaces s ON s.id = p.space_id
       WHERE pages_fts MATCH ? AND ${filter.sql}
       ORDER BY bm25(pages_fts, 10, 1) * CASE WHEN s.archived_at IS NOT NULL THEN 0.25 ELSE 1 END, p.updated_at DESC, p.id ASC
       LIMIT ?`,
    )
    .all(query, ...filter.values, limit) as unknown as PageRow[];
}

function listHabitsForSearch(ctx: CoreContext, filter: Condition, limit: number): HabitSearchRow[] {
  return ctx.conn.db
    .prepare(
      `SELECT h.id, h.space_id, s.archived_at AS space_archived_at, h.title, h.description, h.unit, h.archived_at, h.updated_at
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${filter.sql}
       ORDER BY (h.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, h.updated_at DESC
       LIMIT ?`,
    )
    .all(...filter.values, limit) as unknown as HabitSearchRow[];
}

/** Finds habits matching by name, description, unit, or any daily note (newest matching note first). */
function findHabits(
  ctx: CoreContext,
  filter: Condition,
  words: readonly string[],
  limit: number,
  toResult: ReturnType<typeof resultReader>,
): SearchResult[] {
  if (words.length === 0) return [];
  const habits = ctx.conn.db
    .prepare(
      `SELECT h.id, h.space_id, s.archived_at AS space_archived_at, h.title, h.description, h.unit, h.archived_at, h.updated_at
       FROM habits h
       LEFT JOIN spaces s ON s.id = h.space_id
       WHERE ${filter.sql}
       ORDER BY (h.archived_at IS NOT NULL OR s.archived_at IS NOT NULL) ASC, h.updated_at DESC`,
    )
    .all(...filter.values) as unknown as HabitSearchRow[];
  if (habits.length === 0) return [];

  const noteRows = ctx.conn.db
    .prepare(
      `SELECT habit_id, date_key, note, updated_at
       FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?))
         AND note != ''
       ORDER BY date_key DESC`,
    )
    .all(JSON.stringify(habits.map((h) => h.id))) as Array<{
    habit_id: string;
    date_key: string;
    note: string;
    updated_at: string;
  }>;

  const notesByHabit = new Map<string, typeof noteRows>();
  for (const row of noteRows) {
    const list = notesByHabit.get(row.habit_id);
    if (list) list.push(row);
    else notesByHabit.set(row.habit_id, [row]);
  }

  const results: SearchResult[] = [];
  for (const habit of habits) {
    const titleMatches = hasWords(habit.title, words);
    const metaMatches =
      titleMatches || hasWords(`${habit.title} ${habit.description} ${habit.unit}`, words);

    // Find best matching daily note (exact all-words-in-note first, else combined title+note match).
    const habitNotes = notesByHabit.get(habit.id) ?? [];
    let bestNote: { dateKey: string; note: string; updatedAt: string } | undefined;
    if (!titleMatches) {
      let splitMatch: { dateKey: string; note: string; updatedAt: string } | undefined;
      for (const entry of habitNotes) {
        if (hasWords(entry.note, words)) {
          bestNote = { dateKey: entry.date_key, note: entry.note, updatedAt: entry.updated_at };
          break;
        }
        if (
          !splitMatch &&
          hasWords(`${habit.title} ${entry.note}`, words) &&
          words.some((w) => hasWords(entry.note, [w]))
        ) {
          splitMatch = { dateKey: entry.date_key, note: entry.note, updatedAt: entry.updated_at };
        }
      }
      bestNote ??= splitMatch;
    }

    if (bestNote) {
      results.push(toResult.habit(habit, bestNote));
    } else if (metaMatches) {
      results.push(toResult.habit(habit));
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
): SearchResult[] {
  const start = typed.trim().toLowerCase();
  if (!/^[0-9a-f]{6,8}(?:-[0-9a-f-]{0,27})?$/.test(start)) return [];
  const range = toIdRange(start);
  const items = itemFilter
    ? listItems(ctx, all([itemFilter, { sql: "i.id >= ? AND i.id < ?", values: range }]), 10)
    : [];
  const pages = pageFilter
    ? listPages(ctx, all([pageFilter, { sql: "p.id >= ? AND p.id < ?", values: range }]), 10)
    : [];
  const habits = habitFilter
    ? listHabitsForSearch(
        ctx,
        all([habitFilter, { sql: "h.id >= ? AND h.id < ?", values: range }]),
        10,
      )
    : [];
  return [
    ...items.map((row) => toResult.item(row)),
    ...pages.map((row) => toResult.page(row)),
    ...habits.map((row) => toResult.habit(row)),
  ].map((result) => ({ ...result, snippet: "" }));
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
  const notesByHabit = new Map<string, string[]>();
  const noteRows = ctx.conn.db
    .prepare(
      `SELECT habit_id, note FROM habit_entries
       WHERE habit_id IN (SELECT value FROM json_each(?)) AND note != ''`,
    )
    .all(JSON.stringify(rows.map((r) => r.id))) as Array<{ habit_id: string; note: string }>;
  for (const nr of noteRows) {
    const list = notesByHabit.get(nr.habit_id);
    if (list) list.push(nr.note);
    else notesByHabit.set(nr.habit_id, [nr.note]);
  }

  const idStart = typed.trim().toLowerCase();
  const matchesId = (id: string) => id === typed || (idStart.length >= 6 && id.startsWith(idStart));
  let count = 0;
  for (const row of rows) {
    if (
      matchesId(row.id) ||
      (words.length > 0 &&
        (hasWords(`${row.title} ${row.description} ${row.unit}`, words) ||
          (notesByHabit.get(row.id) ?? []).some(
            (n) => hasWords(n, words) || hasWords(`${row.title} ${n}`, words),
          )))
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
  const add = (sql: string, ...values: string[]) => conditions.push({ sql, values });
  const { spaceId, agentSpaceScope, status, priority, waitingOn } = options;
  const labelIds = resolveLabelIds(options);
  if (agentSpaceScope !== undefined) {
    const scoped = agentScopeCondition("i.space_id", agentSpaceScope);
    if (!scoped) return null;
    conditions.push(scoped);
  }
  if (!options.includeArchived) add("i.archived_at IS NULL");
  if (!ctx.isModuleEnabled("intake")) add("i.space_id IS NOT NULL OR i.type != 'intake'");
  if (spaceId === null) add("i.space_id IS NULL");
  else if (spaceId !== undefined) add("i.space_id = ?", spaceId);
  if (status === "open") {
    add(
      `${IS_OPEN_SQL} AND i.archived_at IS NULL AND (i.space_id IS NULL OR s.archived_at IS NULL)`,
    );
  }
  if (status === "done") add(`NOT ${IS_OPEN_SQL}`);
  if (priority !== undefined) add("i.priority = ?", priority);
  if (labelIds.length === 1) {
    add(
      "EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value = ?)",
      labelIds[0] as string,
    );
  } else if (labelIds.length > 1) {
    const placeholders = labelIds.map(() => "?").join(", ");
    add(
      `EXISTS (SELECT 1 FROM json_each(i.label_ids_json) WHERE value IN (${placeholders}))`,
      ...labelIds,
    );
  }
  if (waitingOn !== undefined) {
    // Where agents are off, nothing shows that something waits for one
    const { sql: withAgents, values } = scopeOf(ctx, "agents").where("i.space_id");
    const showsAgents = `(i.waiting_on = 'agent' AND ${withAgents})`;
    if (waitingOn === "agent") add(showsAgents, ...values);
    else if (waitingOn === "any") add(`i.waiting_on != 'agent' OR ${showsAgents}`, ...values);
    else if (waitingOn === "none") {
      add(`i.waiting_on IS NULL OR (i.waiting_on = 'agent' AND NOT ${showsAgents})`, ...values);
    } else add("i.waiting_on = ?", waitingOn);
  }
  return all(conditions);
}

/** Null when no page can be shown. */
function wherePages(
  ctx: CoreContext,
  { spaceId, agentSpaceScope }: SearchOptions,
  deleted: "active" | "trashed" = "active",
): Condition | null {
  const scope = scopeOf(ctx, "pages");
  if (spaceId === undefined ? scope.isEmpty : !scope.includes(spaceId)) return null;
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
  if (spaceId === null) conditions.push({ sql: "p.space_id IS NULL", values: [] });
  else if (spaceId !== undefined) conditions.push({ sql: "p.space_id = ?", values: [spaceId] });
  return all(conditions);
}

/** Null when no habit can be shown. */
function whereHabits(
  ctx: CoreContext,
  { spaceId, agentSpaceScope, includeArchived }: SearchOptions,
  deleted: "active" | "trashed" = "active",
): Condition | null {
  const scope = scopeOf(ctx, "habits");
  if (spaceId === undefined ? scope.isEmpty : !scope.includes(spaceId)) return null;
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
  if (spaceId === null) conditions.push({ sql: "h.space_id IS NULL", values: [] });
  else if (spaceId !== undefined) conditions.push({ sql: "h.space_id = ?", values: [spaceId] });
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
