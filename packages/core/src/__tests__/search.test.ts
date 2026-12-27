import type { SearchResult } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../index.ts";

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
    add("Outside");
    const first = add("First", { spaceId: space.id, priority: "high" });
    write("Notes", "Text", space.id);
    add("Second", { spaceId: space.id });
    expect(titles(core.search("", { spaceId: space.id }))).toEqual(["Second", "Notes", "First"]);
    expect(titles(core.search("", { spaceId: space.id, limit: 1 }))).toEqual(["Second"]);
    // Pages have no priority, and nothing about them is open or done
    expect(titles(core.search("", { priority: "high" }))).toEqual(["First"]);
    finish(first.id);
    expect(titles(core.search("", { status: "done" }))).toEqual(["First"]);
    expect(titles(core.search("", { spaceId: null, status: "open" }))).toEqual(["Outside"]);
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
