import type { SearchResult } from "@b4work/contracts";
import { searchWords } from "@b4work/contracts/searchWords";
import { inPlainWords } from "@b4work/contracts/wikiLinks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { excerptAroundLink, excerptAroundWords } from "../excerpts.ts";
import { B4WorkCore } from "../index.ts";
import { toMarkdown } from "../plainText.ts";

let core: B4WorkCore;
let now: Date;

beforeEach(() => {
  now = new Date("2026-12-22T10:00:00");
  core = new B4WorkCore(":memory:", { clock: () => now });
});
afterEach(() => core.close());

const later = () => {
  now = new Date(now.getTime() + 60_000);
};
const add = (title: string, more: Partial<Parameters<B4WorkCore["createItem"]>[0]> = {}) => {
  later();
  return core.createItem({ title, type: "task", ...more });
};
const write = (title: string, contentMd = "", spaceId: string | null = null) => {
  later();
  return core.createPage({ title, contentMd, spaceId });
};
const finish = (id: string) => core.updateItem(id, { completedAt: now.toISOString() });
const archive = (id: string) => core.updateItem(id, { archivedAt: now.toISOString() });
const titles = (results: readonly SearchResult[]) => results.map(({ title }) => title);

describe("a search", () => {
  it("puts the title first that says what was typed", () => {
    add("Ask the bank", { description: "They want the invoice" });
    add("Send the invoice");
    add("Invoice for the roof");
    add("Invoice");
    write("Taxes", "Every invoice of this year");
    write("Invoices 2026");
    expect(titles(core.search("invoice"))).toEqual([
      "Invoice",
      // Items and pages take turns when they fit equally well
      "Invoice for the roof",
      "Invoices 2026",
      "Send the invoice",
      "Ask the bank",
      "Taxes",
    ]);
  });

  it("finds the title that was typed among many others with the same words", () => {
    add("Invoice", { description: "For the new roof of the shed, ".repeat(20) });
    for (let nr = 1; nr <= 20; nr += 1) add(`Invoice ${nr}: ask about the invoice`);
    const found = core.search("invoice", { limit: 5 });
    expect(found).toHaveLength(5);
    expect(found[0]?.title).toBe("Invoice");
  });

  it("puts what is done after what is open, and archived items last", () => {
    const [done, old] = [add("Paint the fence"), add("Paint the shed")];
    finish(done.id);
    archive(old.id);
    add("Paint the door");
    add("Ask Jo about the paint");

    expect(titles(core.search("paint the"))).toEqual([
      "Paint the door",
      "Paint the fence",
      "Ask Jo about the paint",
    ]);
    const withArchived = core.search("paint", { includeArchived: true });
    expect(titles(withArchived)).toEqual([
      "Paint the door",
      "Paint the fence",
      "Paint the shed",
      "Ask Jo about the paint",
    ]);
    expect(withArchived.map(({ completed, archived }) => [completed, archived])).toEqual([
      [false, undefined],
      [true, undefined],
      [false, true],
      [false, undefined],
    ]);
    expect(titles(core.search("paint", { status: "open", includeArchived: true }))).toEqual([
      "Paint the door",
      "Ask Jo about the paint",
    ]);
  });

  it("shows the words around what it found, unless the title has them all", () => {
    add("Order the tiles", { description: "Not the **blue** tiles" });
    write("Bathroom", "# Colors\n\n- [ ] Tiles: _light blue_, see [the shop](https://e.com)");
    const asked = add("Call the shop");
    core.createItemComment({ itemId: asked.id, body: "They have *blue* tiles", kind: "note" });
    core.createItemComment({ itemId: asked.id, body: "Something else", kind: "note" });

    const found = core.search("blue tiles");
    expect(found.map(({ title, snippet, matchSource }) => [title, snippet, matchSource])).toEqual([
      ["Order the tiles", "Not the blue tiles", "item"],
      ["Bathroom", "Tiles: light blue, see the shop", undefined],
      ["Call the shop", "They have blue tiles", "comment"],
    ]);
    expect(core.search("tiles")[0]).toMatchObject({ title: "Order the tiles", snippet: "" });
  });

  it("shows an item once, however many of its comments have the words", () => {
    const talked = add("Talked about a lot", { description: "Nothing here" });
    for (let count = 0; count < 70; count += 1) {
      core.createItemComment({ itemId: talked.id, body: `Hypernova ${count}`, kind: "note" });
    }
    const quiet = add("Quiet");
    core.createItemComment({ itemId: quiet.id, body: "One hypernova", kind: "note" });
    expect(titles(core.search("hypernova", { limit: 2 })).sort()).toEqual([
      "Quiet",
      "Talked about a lot",
    ]);
    const { comment } = { comment: core.listItemComments(quiet.id)[0] };
    core.deleteItemComment(comment?.id ?? "", quiet.id);
    expect(titles(core.search("hypernova"))).toEqual(["Talked about a lot"]);
  });

  it("finds an item or a page by its ID, or how that starts", () => {
    const item = add("Named by an agent");
    const page = write("A page");
    expect(titles(core.search(item.id.slice(0, 8)))).toEqual(["Named by an agent"]);
    expect(titles(core.search(` ${item.id.toUpperCase()} `))).toEqual(["Named by an agent"]);
    expect(titles(core.search(page.id.slice(0, 13)))).toEqual(["A page"]);
    expect(core.search(item.id.slice(0, 8), { entityType: "page" })).toEqual([]);
    expect(core.search("deadbeef")).toEqual([]);
  });

  it("lists what the filters ask for without any words, the last changed first", () => {
    const { space } = core.createSpace({ name: "Home", template: "life_area" });
    const outside = add("Outside");
    const first = add("First", { spaceId: space.id, priority: "high" });
    write("Notes", "Text", space.id);
    add("Second", { spaceId: space.id });
    expect(titles(core.search("", { spaceId: space.id }))).toEqual(["Second", "Notes", "First"]);
    expect(titles(core.search("", { spaceId: space.id, limit: 1 }))).toEqual(["Second"]);
    // Pages have no priority, and nothing about them is open or done
    expect(titles(core.search("", { priority: "high" }))).toEqual(["First"]);
    finish(first.id);
    expect(titles(core.search("", { status: "done" }))).toEqual(["First"]);
    expect(titles(core.search("", { spaceId: outside.spaceId, status: "open" }))).toEqual([
      "Outside",
    ]);
    expect(core.search("")).toEqual([]);
    expect(core.search("", { includeArchived: true })).toEqual([]);
  });

  it("finds no pages where they are off", () => {
    const { space: home } = core.createSpace({ name: "Home", template: "life_area" });
    const { space: work } = core.createSpace({ name: "Work", template: "project" });
    write("Plan for no Space");
    write("Plan for home", "", home.id);
    write("Plan for work", "", work.id);
    core.setModuleConfig("pages", { spaceId: work.id, enabled: false });
    expect(titles(core.search("plan")).sort()).toEqual(["Plan for home", "Plan for no Space"]);

    core.setModuleConfig("pages", { globalMode: "per_space" });
    core.setModuleConfig("pages", { spaceId: home.id, enabled: true });
    expect(titles(core.search("plan"))).toEqual(["Plan for home"]);
    expect(core.search("plan", { spaceId: null })).toEqual([]);
    core.setModuleConfig("pages", { globalMode: "disabled" });
    expect(core.search("plan")).toEqual([]);
  });

  it("takes any text", () => {
    for (const typed of [
      '"',
      "'",
      "*",
      "(",
      "a OR",
      "NEAR(",
      "\0",
      "  ",
      "-",
      "x:y",
      "é".repeat(90),
    ]) {
      expect(core.search(typed), typed).toEqual([]);
    }
  });
});

describe("results for certain items and pages", () => {
  it("come in the order that was asked for, without what is gone", () => {
    const [kept, gone, old] = [add("Kept"), add("Gone"), add("Old")];
    const page = write("Page");
    core.deleteItem(gone.id);
    archive(old.id);
    const ids = [page.id, gone.id, kept.id, "unknown", old.id];
    const results = core.listSearchResults(ids);
    expect(titles(results)).toEqual(["Page", "Kept", "Old"]);
    expect(results.map(({ snippet, archived }) => [snippet, archived])).toEqual([
      ["", undefined],
      ["", undefined],
      ["", true],
    ]);
    core.setModuleConfig("pages", { globalMode: "disabled" });
    expect(titles(core.listSearchResults(ids))).toEqual(["Kept", "Old"]);
    expect(core.listSearchResults([])).toEqual([]);
  });
});

describe("searching habits and their daily notes (#126)", () => {
  it("finds habits by title, description, unit, ID prefix, and daily notes with exact dateKey", () => {
    const health = core.createSpace({ name: "Health", template: "habits" }).space;
    const pushups = core.createHabit({
      spaceId: health.id,
      title: "Morning strength",
      description: "Floor routine",
      dailyTarget: 30,
      unit: "push-ups",
      targetPerWeek: 5,
    });
    const run = core.createHabit({ title: "Run", targetPerWeek: 3 });
    core.logHabit({
      habitId: run.id,
      dateKey: "2026-06-15",
      completed: true,
      note: "Left knee twinge at 3k",
    });
    core.logHabit({
      habitId: run.id,
      dateKey: "2026-12-20",
      completed: true,
      note: "Knee felt steady along the canal",
    });
    const archived = core.createHabit({ title: "Cold plunge", targetPerWeek: 3 });
    core.updateHabit(archived.id, { archivedAt: now.toISOString() });

    // By unit
    expect(core.search("push-ups")).toMatchObject([
      { entityType: "habit", id: pushups.id, title: "Morning strength", snippet: "push-ups" },
    ]);
    // By ID prefix
    expect(core.search(pushups.id.slice(0, 8))).toMatchObject([
      { entityType: "habit", id: pushups.id, title: "Morning strength" },
    ]);
    // By daily note: returns newest matching note with dateKey & matchSource: "habit_note"
    expect(core.search("knee")).toMatchObject([
      {
        entityType: "habit",
        id: run.id,
        title: "Run",
        matchSource: "habit_note",
        dateKey: "2026-12-20",
        snippet: "Knee felt steady along the canal",
      },
    ]);
    // More specific words pinpoint the older note from 6+ months ago
    expect(core.search("twinge")).toMatchObject([
      {
        entityType: "habit",
        id: run.id,
        matchSource: "habit_note",
        dateKey: "2026-06-15",
      },
    ]);
    // Combined habit title + note word
    expect(core.search("run canal")).toMatchObject([
      { entityType: "habit", id: run.id, matchSource: "habit_note", dateKey: "2026-12-20" },
    ]);
    // Filter by entityType: "habit"
    add("Buy knee brace");
    expect(core.search("knee", { entityType: "habit" }).map((r) => r.entityType)).toEqual([
      "habit",
    ]);
    // Archived habits appear only with includeArchived: true
    expect(core.search("plunge")).toEqual([]);
    expect(core.search("plunge", { includeArchived: true })).toMatchObject([
      { entityType: "habit", id: archived.id, archived: true },
    ]);
    // Module gating & Trash count for trashed habit note
    core.deleteHabit(run.id);
    expect(
      core.countTrashSearchMatches("twinge", { includeHabits: true, entityType: "habit" }),
    ).toBe(1);
    core.setModuleConfig("habits", { globalMode: "disabled" });
    expect(core.search("push-ups")).toEqual([]);
    expect(
      core.countTrashSearchMatches("twinge", { includeHabits: true, entityType: "habit" }),
    ).toBe(0);
  });

  it("filters habit notes in SQL with accent folding, word-boundary checks, and full-note precedence", () => {
    const run = core.createHabit({ title: "Run", targetPerWeek: 3 });

    // Seed many unrelated notes alongside accent-folded, substring-trap, split, and full matches
    core.runInTransaction(() => {
      const insert = core.conn.db.prepare(
        `INSERT INTO habit_entries (id, habit_id, date_key, completed, note, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
      );
      for (let i = 0; i < 400; i += 1) {
        const day = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
        const ts = `${day}T08:00:00.000Z`;
        insert.run(`he-${i}`, run.id, day, `Routine day ${i} with nothing remarkable`, ts, ts);
      }
      insert.run(
        "he-accent",
        run.id,
        "2026-03-10",
        "Stopped at the résumé café after 5k",
        "2026-03-10T08:00:00.000Z",
        "2026-03-10T08:00:00.000Z",
      );
      // Substring trap: newer note contains "open" (has substring "pen"), older note has word "pen"
      insert.run(
        "he-trap",
        run.id,
        "2026-12-20",
        "Opened the gate early",
        "2026-12-20T08:00:00.000Z",
        "2026-12-20T08:00:00.000Z",
      );
      insert.run(
        "he-pen",
        run.id,
        "2026-12-19",
        "Bought a fountain pen",
        "2026-12-19T08:00:00.000Z",
        "2026-12-19T08:00:00.000Z",
      );
      // Split match ("Run" in title + "river" in note) newer than full-note match ("run" + "river")
      insert.run(
        "he-split",
        run.id,
        "2026-12-21",
        "Windy along the river",
        "2026-12-21T08:00:00.000Z",
        "2026-12-21T08:00:00.000Z",
      );
      insert.run(
        "he-full",
        run.id,
        "2026-12-18",
        "Fast run along the river trail",
        "2026-12-18T08:00:00.000Z",
        "2026-12-18T08:00:00.000Z",
      );
    });

    // Verify habit note filtering uses idx_habit_entries_notes without temp sorting
    const habitPlan = (
      core.conn.db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT date_key, note, updated_at
           FROM habit_entries
           WHERE habit_id = ?
             AND note != ''
             AND fold_search(note) LIKE '%resume%' ESCAPE '\\'
           ORDER BY date_key DESC`,
        )
        .all(run.id) as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");
    expect(habitPlan).toContain("idx_habit_entries_notes");
    expect(habitPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

    // Accent-folded note lookup matches ASCII query
    expect(core.search("resume")).toMatchObject([
      {
        entityType: "habit",
        id: run.id,
        matchSource: "habit_note",
        dateKey: "2026-03-10",
      },
    ]);

    // Word-boundary check skips "Opened" and finds "Bought a fountain pen"
    expect(core.search("pen")).toMatchObject([
      {
        entityType: "habit",
        id: run.id,
        matchSource: "habit_note",
        dateKey: "2026-12-19",
        snippet: "Bought a fountain pen",
      },
    ]);

    // Full-note match still takes precedence over a newer split title+note match
    expect(core.search("run river")).toMatchObject([
      {
        entityType: "habit",
        id: run.id,
        matchSource: "habit_note",
        dateKey: "2026-12-18",
      },
    ]);

    // Unmatched query returns empty cleanly
    expect(core.search("xylophone")).toEqual([]);
  });
});

describe("search scaling, pagination bounds, comment CTE filtering, and updated_at index", () => {
  it("stops pagination cleanly at the 2,000-result cap without an infinite empty-page loop", () => {
    const { space } = core.createSpace({ name: "Bench", template: "project" });
    const defaultList = core.listLists(space.id)[0];
    if (!defaultList) throw new Error("Expected default list");
    core.runInTransaction(() => {
      const stmt = core.conn.db.prepare(
        `INSERT INTO items
          (id, space_id, list_id, type, title, description, priority, position, version, created_at, updated_at)
         VALUES (?, ?, ?, 'task', ?, ?, 'none', 'a0', 1, ?, ?)`,
      );
      for (let i = 0; i < 2050; i += 1) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        stmt.run(
          id,
          space.id,
          defaultList.id,
          `Beacon task ${String(i).padStart(4, "0")}`,
          `Body copy for beacon entry ${i}`,
          ts,
          ts,
        );
      }
    });

    const first = core.searchWithTotal("beacon", { offset: 0, limit: 20 });
    expect(first.total).toBe(2050);
    expect(first.results).toHaveLength(20);
    expect(first.hasMore).toBe(true);

    // Crossing the 500-result stable window still advertises hasMore: true
    const at500 = core.searchWithTotal("beacon", { offset: 480, limit: 20 });
    expect(at500.total).toBe(2050);
    expect(at500.results).toHaveLength(20);
    expect(at500.hasMore).toBe(true);

    // Last retrievable page inside the 2,000 cap ends cleanly with hasMore: false
    const lastWindowPage = core.searchWithTotal("beacon", { offset: 1980, limit: 20 });
    expect(lastWindowPage.total).toBe(2050);
    expect(lastWindowPage.results).toHaveLength(20);
    expect(lastWindowPage.hasMore).toBe(false);

    // Requesting offset >= 2000 returns empty results and hasMore: false (never loops!)
    const atCap = core.searchWithTotal("beacon", { offset: 2000, limit: 20 });
    expect(atCap.total).toBe(2050);
    expect(atCap.results).toEqual([]);
    expect(atCap.hasMore).toBe(false);

    const pastCap = core.searchWithTotal("beacon", { offset: 2040, limit: 20 });
    expect(pastCap.total).toBe(2050);
    expect(pastCap.results).toEqual([]);
    expect(pastCap.hasMore).toBe(false);
  });

  it("hydrates excerpts and mention titles accurately on paginated slices", () => {
    const referenced = add("Solar inverter");
    const mentionItem = add("Roof wiring", {
      description: `Check \`task:${referenced.id.slice(0, 8)}\` before cobalt inspection`,
    });
    const commented = add("Garage checklist");
    core.createItemComment({
      itemId: commented.id,
      body: `Inspect cobalt conduit next to \`task:${referenced.id.slice(0, 8)}\``,
      kind: "note",
    });
    const page = write(
      "Electrical notes",
      `Confirmed cobalt breaker size with [old](b4work://item/${referenced.id})`,
    );

    const page1 = core.searchWithTotal("cobalt", { offset: 0, limit: 2 });
    const page2 = core.searchWithTotal("cobalt", { offset: 2, limit: 2 });
    expect(page1.total).toBe(3);
    expect(page1.hasMore).toBe(true);
    expect(page2.hasMore).toBe(false);

    const all = [...page1.results, ...page2.results];
    expect(all.map((r) => r.id).sort()).toEqual([mentionItem.id, commented.id, page.id].sort());
    for (const entry of all) {
      expect(entry.snippet).toContain("cobalt");
      expect(entry.snippet).toContain("Solar inverter");
    }

    // Verify lazy body loading: searching 100 matching items with limit=5 never selects i.description
    // during FTS ranking and only hydrates descriptions for the 5 sliced rows!
    for (let i = 0; i < 60; i += 1) {
      add(`Bulk entry ${i}`, { description: `Large body mentioning sapphire token ${i}` });
      write(`Bulk note ${i}`, `Page markdown mentioning sapphire token ${i}`);
    }
    const preparedSql: string[] = [];
    const hydratedItemBatches: number[] = [];
    const hydratedPageBatches: number[] = [];
    const origPrepare = core.conn.db.prepare.bind(core.conn.db);
    const prepareSpy = vi.spyOn(core.conn.db, "prepare").mockImplementation((sql: string) => {
      preparedSql.push(sql);
      const stmt = origPrepare(sql);
      if (sql.includes("SELECT id, description FROM items")) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: Parameters<typeof stmt.all>) => {
          hydratedItemBatches.push((JSON.parse(String(args[0])) as string[]).length);
          return origAll(...args);
        }) as typeof stmt.all;
      }
      if (sql.includes("SELECT id, content_md FROM pages")) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = ((...args: Parameters<typeof stmt.all>) => {
          hydratedPageBatches.push((JSON.parse(String(args[0])) as string[]).length);
          return origAll(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    });
    try {
      const sliced = core.searchWithTotal("sapphire", { limit: 5 });
      expect(sliced.total).toBe(120);
      expect(sliced.results).toHaveLength(5);
      expect(sliced.results.every((r) => r.snippet.includes("sapphire"))).toBe(true);
      expect(preparedSql.some((s) => s.includes("items_fts") && s.includes("i.description"))).toBe(
        false,
      );
      expect(preparedSql.some((s) => s.includes("pages_fts") && s.includes("p.content_md"))).toBe(
        false,
      );
      const totalHydrated =
        hydratedItemBatches.reduce((a, b) => a + b, 0) +
        hydratedPageBatches.reduce((a, b) => a + b, 0);
      expect(totalHydrated).toBeLessThanOrEqual(5);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("excludes deleted, archived, and closed-Space comments inside findComments before ranking", () => {
    const openSpace = core.createSpace({ name: "Open", template: "project" }).space;
    const closedSpace = core.createSpace({ name: "Closed", template: "project" }).space;
    core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });

    const visibleItem = add("Visible item", { spaceId: openSpace.id });
    const deletedItem = add("Deleted item", { spaceId: openSpace.id });
    const archivedItem = add("Archived item", { spaceId: openSpace.id });
    const closedItem = add("Closed item", { spaceId: closedSpace.id });

    for (const item of [closedItem, deletedItem, archivedItem, visibleItem]) {
      later();
      core.createItemComment({
        itemId: item.id,
        body: `Amber quartz comment on ${item.title}`,
        kind: "note",
      });
    }
    core.deleteItem(deletedItem.id);
    archive(archivedItem.id);

    expect(titles(core.search("amber quartz")).sort()).toEqual(["Closed item", "Visible item"]);
    const withArchived = titles(core.search("amber quartz", { includeArchived: true }));
    expect(withArchived.slice(0, 2).sort()).toEqual(["Closed item", "Visible item"]);
    expect(withArchived[2]).toBe("Archived item");

    const scope = core.getAgentAccess().scope;
    expect(titles(core.search("amber quartz", { agentSpaceScope: scope }))).toEqual([
      "Visible item",
    ]);
    expect(
      titles(core.search("amber quartz", { agentSpaceScope: scope, includeArchived: true })),
    ).toEqual(["Visible item", "Archived item"]);

    // Verify the findComments CTE joins `items` inside MATERIALIZE found before window sorting
    const ctePlan = (
      core.conn.db
        .prepare(
          `EXPLAIN QUERY PLAN
           WITH found AS MATERIALIZED (
             SELECT c.rowid AS comment_rowid, c.item_id, c.created_at, bm25(item_comments_fts) AS rank
             FROM item_comments_fts
             JOIN item_comments c ON c.rowid = item_comments_fts.rowid
             JOIN items i ON i.id = c.item_id
             LEFT JOIN spaces s ON s.id = i.space_id
             WHERE item_comments_fts MATCH 'amber' AND c.deleted_at IS NULL
               AND i.deleted_at IS NULL AND i.archived_at IS NULL
           ),
           best AS (
             SELECT comment_rowid, item_id, created_at, rank,
                    ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY rank, created_at DESC) AS place
             FROM found
           )
           SELECT item_id FROM best WHERE best.place = 1 LIMIT 20`,
        )
        .all() as Array<{ parent: number; id: number; detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");
    const materializeIdx = ctePlan.indexOf("MATERIALIZE found");
    const windowIdx = ctePlan.indexOf("MATERIALIZE best");
    const itemsJoinIdx = ctePlan.indexOf("SEARCH i USING");
    expect(materializeIdx).toBeGreaterThanOrEqual(0);
    expect(itemsJoinIdx).toBeGreaterThan(materializeIdx);
    if (windowIdx > -1) {
      expect(itemsJoinIdx).toBeLessThan(windowIdx);
    }
  });

  it("uses idx_items_updated_id without a temp B-tree sort for filter-only item searches (core:30)", () => {
    const mig = core.conn.db
      .prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 30")
      .get();
    expect(mig).toBeTruthy();

    for (let i = 0; i < 30; i += 1) {
      add(`Task ${i}`, { priority: i % 2 === 0 ? "high" : "low" });
    }

    const plan = (
      core.conn.db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT i.id, i.title, i.updated_at
           FROM items i
           LEFT JOIN spaces s ON s.id = i.space_id
           LEFT JOIN statuses st ON st.id = i.status_id
           LEFT JOIN items parent ON parent.id = i.parent_id AND parent.deleted_at IS NULL
           WHERE (i.deleted_at IS NULL AND (i.space_id IS NULL OR s.deleted_at IS NULL))
             AND (i.archived_at IS NULL)
           ORDER BY i.updated_at DESC, i.id ASC
           LIMIT 20`,
        )
        .all() as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("\n");

    expect(plan).toContain("idx_items_updated_id");
    expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });

  it("places active items and pages before bulk-archived records in filter-only searchWithTotal with archivedLast (#284 c752a8a7)", () => {
    const { space: activeSpace } = core.createSpace({ name: "Active", template: "project" });
    const { space: archivedSpace } = core.createSpace({ name: "Archived", template: "project" });
    core.setModuleConfig("pages", { globalMode: "enabled" });

    // Create 10 older open items and 60 newer archived items in Active space
    const openItemIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      openItemIds.push(add(`Open task ${i}`, { spaceId: activeSpace.id }).id);
    }
    const oldPage = write("Active space note", "Body", activeSpace.id);

    // Create 60 done items and bulk-archive them later so their updated_at is strictly newer
    const archivedItemIds: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const itm = add(`Done task ${i}`, { spaceId: activeSpace.id });
      finish(itm.id);
      archivedItemIds.push(itm.id);
    }
    later();
    for (const id of archivedItemIds) {
      archive(id);
    }

    // Create 60 newer pages in an archived Space
    for (let i = 0; i < 60; i += 1) {
      write(`Archived space note ${i}`, "Body", archivedSpace.id);
    }
    core.updateSpace(archivedSpace.id, { archivedAt: now.toISOString() });

    // Filter-only item search with archivedLast: true must surface all 10 active items FIRST
    const itemPage = core.searchWithTotal("", {
      spaceId: activeSpace.id,
      entityType: "item",
      includeArchived: true,
      archivedLast: true,
      limit: 20,
      offset: 0,
    });
    expect(itemPage.total).toBe(70);
    expect(itemPage.hasMore).toBe(true);
    expect(itemPage.results).toHaveLength(20);
    expect(
      itemPage.results
        .slice(0, 10)
        .map((r) => r.id)
        .sort(),
    ).toEqual(openItemIds.sort());
    expect(itemPage.results.slice(0, 10).every((r) => !r.archived)).toBe(true);
    expect(itemPage.results.slice(10).every((r) => r.archived === true)).toBe(true);

    // Paginating past offset+limit >= 50 in filter-only mode keeps hasMore accurate until total
    const midPage = core.searchWithTotal("", {
      spaceId: activeSpace.id,
      entityType: "item",
      includeArchived: true,
      archivedLast: true,
      limit: 20,
      offset: 40,
    });
    expect(midPage.results).toHaveLength(20);
    expect(midPage.hasMore).toBe(true);
    const tailPage = core.searchWithTotal("", {
      spaceId: activeSpace.id,
      entityType: "item",
      includeArchived: true,
      archivedLast: true,
      limit: 20,
      offset: 60,
    });
    expect(tailPage.results).toHaveLength(10);
    expect(tailPage.hasMore).toBe(false);

    // Filter-only page search with archivedLast: true must surface active-Space page before archived-Space pages
    const pageSearch = core.searchWithTotal("", {
      entityType: "page",
      includeArchived: true,
      archivedLast: true,
      limit: 10,
      offset: 0,
    });
    expect(pageSearch.results[0]?.id).toBe(oldPage.id);
    expect(pageSearch.results[0]?.spaceArchived).toBeUndefined();
    expect(pageSearch.results.slice(1).every((r) => r.spaceArchived === true)).toBe(true);
  });

  it("enforces item-only filters on page/habit entityType and excludes closed/archived items from due:overdue (#284 a26f1355)", () => {
    const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
    const archivedSp = core.createSpace({ name: "Old Garage", template: "project" });
    core.setModuleConfig("habits", { spaceId: kitchen.space.id, enabled: true });
    const doneStatusId = kitchen.statuses.find((s) => s.group === "done")?.id;
    const canceledStatusId = kitchen.statuses.find((s) => s.group === "canceled")?.id;
    const label = core.createLabel({ spaceId: null, name: "UrgentTag" });

    write("Kitchen guide", "Paint tips", kitchen.space.id);
    const activeHabit = core.createHabit({
      spaceId: kitchen.space.id,
      title: "Morning stretch",
      targetPerWeek: 5,
    });
    const trashedHabit = core.createHabit({
      spaceId: kitchen.space.id,
      title: "Evening stretch",
      targetPerWeek: 5,
    });
    const trashedPage = write("Trashed kitchen page", "Paint tips", kitchen.space.id);
    core.deletePage(trashedPage.id);
    core.deleteHabit(trashedHabit.id);
    expect(activeHabit.id).toBeTruthy();

    // Item-only filters with entityType: "page" or "habit" must return 0 matches (never unfiltered pages/habits!)
    expect(core.searchWithTotal("", { entityType: "page", priority: "high" })).toEqual({
      results: [],
      total: 0,
      hasMore: false,
    });
    expect(core.searchWithTotal("Kitchen", { entityType: "page", status: "open" })).toEqual({
      results: [],
      total: 0,
      hasMore: false,
    });
    expect(
      core.searchWithTotal("", {
        entityType: "page",
        dueWindows: ["overdue"],
        dateKey: "2026-12-22",
      }),
    ).toEqual({ results: [], total: 0, hasMore: false });
    expect(core.searchWithTotal("", { entityType: "habit", labelId: label.id })).toEqual({
      results: [],
      total: 0,
      hasMore: false,
    });
    expect(core.countTrashSearchMatches("Kitchen", { entityType: "page", priority: "high" })).toBe(
      0,
    );
    expect(
      core.countTrashSearchMatches("Stretch", {
        entityType: "habit",
        status: "open",
        includeHabits: true,
      }),
    ).toBe(0);

    // due:overdue must exclude completed, done-status, canceled-status, archived, and archived-Space items
    const yesterday = "2026-12-21T23:59:59.000Z";
    const openOverdue = add("Open overdue", { spaceId: kitchen.space.id, dueAt: yesterday });
    const completedOverdue = add("Completed overdue", {
      spaceId: kitchen.space.id,
      dueAt: yesterday,
    });
    finish(completedOverdue.id);
    const doneStatusOverdue = add("Done status overdue", {
      spaceId: kitchen.space.id,
      dueAt: yesterday,
      statusId: doneStatusId,
    });
    // Ensure done-status row without completedAt is also excluded
    core.conn.db
      .prepare("UPDATE items SET completed_at = NULL WHERE id = ?")
      .run(doneStatusOverdue.id);
    add("Canceled overdue", {
      spaceId: kitchen.space.id,
      dueAt: yesterday,
      statusId: canceledStatusId,
    });
    const archivedOverdue = add("Archived overdue", {
      spaceId: kitchen.space.id,
      dueAt: yesterday,
    });
    archive(archivedOverdue.id);
    add("Archived-space overdue", { spaceId: archivedSp.space.id, dueAt: yesterday });
    core.updateSpace(archivedSp.space.id, { archivedAt: now.toISOString() });
    add("Due today", { spaceId: kitchen.space.id, dueAt: "2026-12-22T23:59:59.000Z" });

    const overdueDefault = core.searchWithTotal("", {
      dueWindows: ["overdue"],
      dateKey: "2026-12-22",
    });
    expect(overdueDefault.results.map((r) => r.id)).toEqual([openOverdue.id]);
    expect(overdueDefault.total).toBe(1);

    const overdueWithArchived = core.searchWithTotal("", {
      dueWindows: ["overdue"],
      dateKey: "2026-12-22",
      includeArchived: true,
    });
    expect(overdueWithArchived.results.map((r) => r.id)).toEqual([openOverdue.id]);
    expect(overdueWithArchived.total).toBe(1);
  });

  it("paginates ID-prefix matches past 10 and eliminates cross-page rank drift past 500 matches (#284 d0f6bfa8)", () => {
    const { space } = core.createSpace({ name: "Pagination", template: "project" });
    const defaultList = core.listLists(space.id)[0];
    if (!defaultList) throw new Error("Expected default list");

    // 1. 25 items sharing the same 6-char hex ID prefix must all be reachable (not capped at 10)
    core.runInTransaction(() => {
      const stmt = core.conn.db.prepare(
        `INSERT INTO items
          (id, space_id, list_id, type, title, description, priority, position, version, created_at, updated_at)
         VALUES (?, ?, ?, 'task', ?, '', 'none', 'a0', 1, ?, ?)`,
      );
      for (let i = 0; i < 25; i += 1) {
        const id = `abcdef00-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        stmt.run(id, space.id, defaultList.id, `Prefix match ${i}`, ts, ts);
      }
    });

    const p1 = core.searchWithTotal("abcdef", { offset: 0, limit: 10 });
    const p2 = core.searchWithTotal("abcdef", { offset: 10, limit: 10 });
    const p3 = core.searchWithTotal("abcdef", { offset: 20, limit: 10 });
    expect(p1.total).toBe(25);
    expect(p1.results).toHaveLength(10);
    expect(p1.hasMore).toBe(true);
    expect(p2.results).toHaveLength(10);
    expect(p2.hasMore).toBe(true);
    expect(p3.results).toHaveLength(5);
    expect(p3.hasMore).toBe(false);
    expect(new Set([...p1.results, ...p2.results, ...p3.results].map((r) => r.id)).size).toBe(25);

    // 2. 550 FTS matches where an exact-title match has a long body pushing its BM25 below #500:
    // page 1 must already rank it #1 and walking all pages must have zero duplicates or drops.
    core.runInTransaction(() => {
      const stmt = core.conn.db.prepare(
        `INSERT INTO items
          (id, space_id, list_id, type, title, description, priority, position, version, created_at, updated_at)
         VALUES (?, ?, ?, 'task', ?, ?, 'none', 'a0', 1, ?, ?)`,
      );
      for (let i = 0; i < 549; i += 1) {
        const id = `11111111-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const ts = new Date(Date.UTC(2026, 1, 1, 0, 0, i)).toISOString();
        stmt.run(id, space.id, defaultList.id, `Quartz quartz entry ${i}`, "quartz quartz", ts, ts);
      }
      // Exact title "Quartz" with a very long non-matching description so raw BM25 is worse than the 549 above
      stmt.run(
        "11111111-0000-4000-8000-999999999999",
        space.id,
        defaultList.id,
        "Quartz",
        "filler ".repeat(400),
        "2025-01-01T00:00:00.000Z",
        "2025-01-01T00:00:00.000Z",
      );
    });

    const first = core.searchWithTotal("quartz", { offset: 0, limit: 100 });
    expect(first.total).toBe(550);
    expect(first.results[0]?.id).toBe("11111111-0000-4000-8000-999999999999");

    const seen = new Set<string>();
    let offset = 0;
    let more = true;
    while (more) {
      const page = core.searchWithTotal("quartz", { offset, limit: 100 });
      for (const r of page.results) {
        expect(seen.has(r.id)).toBe(false);
        seen.add(r.id);
      }
      more = page.hasMore;
      offset += page.results.length;
    }
    expect(seen.size).toBe(550);
  });
});

describe("backlinks candidate filtering, NFD combining marks, and excerpt fidelity (#284)", () => {
  it("does not drop older page or item backlinks behind >500 coarse candidates, disabled Spaces, or shadowed Spaces (#284 bc84d8ab)", () => {
    const spaceA = core.createSpace({ name: "Alpha", template: "project" }).space;
    const spaceB = core.createSpace({ name: "Beta", template: "project" }).space;
    const disabledSpace = core.createSpace({ name: "NoPages", template: "project" }).space;
    core.setModuleConfig("pages", { globalMode: "enabled" });
    core.setModuleConfig("pages", { spaceId: disabledSpace.id, enabled: false });

    const targetPage = write("Project Plan", "Target doc", spaceA.id);
    const oldRealBacklink = write("Old Alpha Note", "See [[Project Plan]] for details.", spaceA.id);
    const otherTarget = write("Project Plan", "Beta's own plan", spaceB.id);
    const targetItem = add("Roof Quote", { spaceId: spaceA.id });
    const oldItemBacklinkPage = write(
      "Old Item Mention",
      `Follow [Roof Quote](b4work://item/${targetItem.id}) carefully.`,
      spaceA.id,
    );

    const listA = core.listLists(spaceA.id)[0];
    if (!listA) throw new Error("Expected default list for Alpha");

    // Seed 550 newer coarse false-positive pages:
    // - 200 in Alpha with "project" and "plan" far apart + an unrelated [[Other]] link (filtered by phrase & parser)
    // - 200 in Beta linking to Beta's shadowed [[Project Plan]] (filtered by Space disambiguation in SQL)
    // - 150 in NoPages (pages disabled) linking to [[Project Plan]] (filtered by module scope in SQL)
    // Plus 550 newer coarse false-positive pages with the item prefix in prose + unrelated b4work://item/ link
    const prefix6 = targetItem.id.slice(0, 6);
    core.runInTransaction(() => {
      const insPage = core.conn.db.prepare(
        `INSERT INTO pages (id, space_id, kind, title, content_md, version, created_at, updated_at)
         VALUES (?, ?, 'doc', ?, ?, 1, ?, ?)`,
      );
      for (let i = 0; i < 550; i += 1) {
        const ts = new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString();
        const sid = i < 200 ? spaceA.id : i < 400 ? spaceB.id : disabledSpace.id;
        const body =
          i < 200
            ? `This project has unrelated prose before the word plan and [[Other]] plus ${prefix6} and [x](b4work://item/deadbeef)`
            : `Shadowed or disabled [[Project Plan]] mentioning ${prefix6} and [x](b4work://item/deadbeef)`;
        insPage.run(
          `22222222-0000-4000-8000-${String(i).padStart(12, "0")}`,
          sid,
          `Noise page ${i}`,
          body,
          ts,
          ts,
        );
      }
      // Also seed 550 newer coarse false-positive items mentioning prefix6 in code/other links + 1 old real item backlink
      const insItem = core.conn.db.prepare(
        `INSERT INTO items
          (id, space_id, list_id, type, title, description, priority, position, version, created_at, updated_at)
         VALUES (?, ?, ?, 'task', ?, ?, 'none', 'a0', 1, ?, ?)`,
      );
      insItem.run(
        "33333333-0000-4000-8000-000000000000",
        spaceA.id,
        listA.id,
        "Old real item mention",
        `Real mention \`task:${targetItem.id.slice(0, 8)}\``,
        "2025-01-01T00:00:00.000Z",
        "2025-01-01T00:00:00.000Z",
      );
      for (let i = 1; i <= 550; i += 1) {
        const ts = new Date(Date.UTC(2027, 0, 2, 0, 0, i)).toISOString();
        insItem.run(
          `33333333-0000-4000-8000-${String(i).padStart(12, "0")}`,
          spaceA.id,
          listA.id,
          `Noise item ${i}`,
          `\`\`\`\n[Fake](b4work://item/${targetItem.id})\n\`\`\` and ${prefix6}`,
          ts,
          ts,
        );
      }
    });

    const pageGraph = core.getPageBacklinks(targetPage.id);
    expect(pageGraph.backlinks.map((b) => b.id)).toEqual([oldRealBacklink.id]);
    expect(core.getPageBacklinks(otherTarget.id).backlinks).toHaveLength(200);

    const itemGraph = core.getItemBacklinks(targetItem.id);
    expect(itemGraph.backlinks.map((b) => b.id).sort()).toEqual(
      [oldItemBacklinkPage.id, "33333333-0000-4000-8000-000000000000"].sort(),
    );

    // Closed-Space scope pushed into SQL in getItemBacklinks never drops open-Space backlinks or leaks closed ones
    core.setModuleConfig("agents", { spaceId: spaceB.id, enabled: false });
    const closedMention = write(
      "Closed mention",
      `Secret [Roof Quote](b4work://item/${targetItem.id})`,
      spaceB.id,
    );
    const scopedItemGraph = core.getItemBacklinks(targetItem.id, {
      agentSpaceScope: core.getAgentAccess().scope,
    });
    expect(scopedItemGraph.backlinks.some((b) => b.id === closedMention.id)).toBe(false);
    expect(scopedItemGraph.backlinks.some((b) => b.id === oldItemBacklinkPage.id)).toBe(true);
  });

  it("finds backlinks and refactors wiki-links for NFD-decomposed and combining-mark titles (#284 56ad0b10)", () => {
    const space = core.createSpace({ name: "Unicode", template: "project" }).space;
    const nfdTitle = "Mu\u0308ller";
    const nfcTitle = "M\u00fcller";
    const combinedTitle = "So\u0300\u0301lo";

    const nfdPage = write(nfdTitle, "Bio", space.id);
    const citingNfd = write("Ref NFD", `See [[${nfdTitle}]] for notes.`, space.id);
    const citingNfc = write("Ref NFC", `Also see [[${nfcTitle}]] here.`, space.id);
    const mixedPage = write("Cafe\u0301 Report", "Notes", space.id);
    const citingMixed = write("Ref Mixed", "Check [[Cafe\u0301 Report]] soon.", space.id);
    const multiMarkPage = write(combinedTitle, "Notes", space.id);
    const citingMultiMark = write("Ref Multi", `Read [[${combinedTitle}]].`, space.id);

    expect(
      core
        .getPageBacklinks(nfdPage.id)
        .backlinks.map((b) => b.id)
        .sort(),
    ).toEqual([citingNfd.id, citingNfc.id].sort());
    expect(core.getPageBacklinks(mixedPage.id).backlinks.map((b) => b.id)).toEqual([
      citingMixed.id,
    ]);
    expect(core.getPageBacklinks(multiMarkPage.id).backlinks.map((b) => b.id)).toEqual([
      citingMultiMark.id,
    ]);

    // Rename NFD title with wiki-link refactoring updates both NFD and NFC references
    const refRes = core.updatePageWithRefactor(nfdPage.id, {
      title: "Miller",
      refactorWikiLinks: true,
    });
    expect(refRes.refactoredPages).toBe(2);
    expect(core.getPage(citingNfd.id)?.contentMd).toBe("See [[Miller]] for notes.");
    expect(core.getPage(citingNfc.id)?.contentMd).toBe("Also see [[Miller]] here.");
  });

  it("preserves inline code spans in excerpts and ignores wiki-links in Markdown URLs (#284 bb858e90, bc765d5c)", () => {
    expect(excerptAroundWords("Use `<span>` for inline layout", searchWords("span"))).toBe(
      "Use <span> for inline layout",
    );
    expect(excerptAroundLink("Use `<span>` with [[Plan]]", "Plan")).toBe("Use <span> with Plan");
    expect(excerptAroundLink("See [docs](https://example.com/[[Plan]]) and [[Plan]]", "Plan")).toBe(
      "See docs and Plan",
    );
    expect(excerptAroundLink("[docs](https://example.com/[[Plan]])", "Plan")).toBe("");
    // Round-trip sanity with toMarkdown -> inPlainWords
    for (const sample of [
      "`<span>`",
      "<!-- `a` -->",
      "[[Plan]] | *bold* _italic_",
      "a\\|b `code` &amp;",
    ]) {
      expect(inPlainWords(toMarkdown(sample))).toBe(sample);
    }
  });
});
