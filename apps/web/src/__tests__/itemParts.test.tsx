import type { Item } from "@b4work/contracts";
import { MAX_ITEM_LINKS, readItemLinks } from "@b4work/contracts/itemLinks";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { button, choices, click, openPanel, pickAction, textbox, undo } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

type NewItem = Partial<Parameters<typeof api.createItem>[0]>;

const addItem = async (title: string, more: NewItem = {}) =>
  (await api.createItem({ title, type: "task", ...more })).item;
const saved = async ({ id }: Pick<Item, "id">) => (await api.getItem(id)).item;
const fill = (name: string, value: string) =>
  fireEvent.change(textbox(name), { target: { value } });
/** What a list has, from top to bottom. */
const entries = (list: string) =>
  within(screen.getByRole("list", { name: list }))
    .getAllByRole("listitem")
    .map(({ textContent }) => textContent);

describe("the subtasks of an item", () => {
  it("can be added one after the other, ticked off, opened and deleted", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    click("Add subtask");
    const box = textbox("Add subtask to Buy ovens");
    for (const title of ["Measure the kitchen", "Ask the bank"]) {
      fireEvent.change(box, { target: { value: title } });
      fireEvent.submit(box);
    }
    expect(box.value).toBe("");
    await screen.findByText("0 of 2 done");
    const { subtasks } = await api.getItem(item.id);
    expect(subtasks.map(({ title }) => title)).toEqual(["Measure the kitchen", "Ask the bank"]);

    click('Mark "Ask the bank" as complete');
    await screen.findByText("1 of 2 done");
    expect(screen.queryByText('Completed "Ask the bank"')).toBeNull(); // The tick says it

    click('Delete "Measure the kitchen"');
    await screen.findByText("1 of 1 done");
    await undo('Deleted "Measure the kitchen"');
    await screen.findByText("1 of 2 done");

    click("Measure the kitchen");
    await waitFor(() => expect(textbox("Item title").value).toBe("Measure the kitchen"));
    click("Part of Buy ovens");
    await waitFor(() => expect(textbox("Item title").value).toBe("Buy ovens"));
  });

  it("don't lose a title that could not be saved", async () => {
    await openPanel((await addItem("Buy ovens")).id);
    click("Add subtask");
    server.answerInstead = (request) =>
      request === "POST /api/items"
        ? Response.json({ error: "The disk is full." }, { status: 500 })
        : undefined;
    fill("Add subtask to Buy ovens", "Measure the kitchen");
    click("Add");
    await screen.findByText("The disk is full.");
    expect(textbox("Add subtask to Buy ovens").value).toBe("Measure the kitchen");
  });

  it("can leave its parent via More actions and be undone", async () => {
    const { space: home } = await api.createSpace({ name: "Home", template: "project" });
    const parent = await addItem("Paint the fence", { spaceId: home.id });
    const sub = await addItem("Buy the paint", { spaceId: home.id, parentId: parent.id });

    // Top-level item does NOT offer "Make an item of its own"
    await openPanel(parent.id);
    click("More actions");
    expect(screen.queryByRole("menuitem", { name: "Make an item of its own" })).toBeNull();
    cleanup();

    // Subtask offers "Make an item of its own", hides Part of + reveals Space, and supports Undo
    await openPanel(sub.id);
    expect(screen.getByRole("button", { name: "Part of Paint the fence" })).toBeTruthy();
    expect(screen.queryByLabelText("Space")).toBeNull();

    pickAction("Make an item of its own");
    await screen.findByText('"Buy the paint" is an item of its own now.');
    await waitFor(async () => expect((await saved(sub)).parentId).toBeNull());
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Part of Paint the fence" })).toBeNull();
      expect(screen.getByLabelText("Space")).toBeTruthy();
    });

    await undo('"Buy the paint" is an item of its own now.');
    await waitFor(async () => expect((await saved(sub)).parentId).toBe(parent.id));
    await screen.findByRole("button", { name: "Part of Paint the fence" });
    expect(screen.queryByLabelText("Space")).toBeNull();
  });
});

describe("the links of an item", () => {
  const pickLinkAction = (linkName: string, action: string) => {
    click(`Actions for the link "${linkName}"`);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: action }));
  };

  it("can be added, changed in place, copied, and removed with Undo", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    click("Add link");
    const add = (address: string, name = "") => {
      const form = within(screen.getByRole("form", { name: "New link" }));
      fireEvent.change(form.getByLabelText("Address"), { target: { value: address } });
      fireEvent.change(form.getByLabelText("Name (optional)"), { target: { value: name } });
      fireEvent.click(form.getByRole("button", { name: "Add" }));
    };
    for (const wrong of ["javascript:alert(1)", "ovens", "alex@example.com"]) {
      add(wrong);
      expect(screen.getByRole("alert").textContent).toBe(
        "Enter a web address (such as example.com/plan) or a message:, obsidian:, or notion: link.",
      );
    }
    add("example.com/shop/ovens/7");
    const link = await screen.findByRole("link", { name: "example.com/ovens/7" });
    expect(link.getAttribute("href")).toBe("https://example.com/shop/ovens/7");
    expect(link.getAttribute("target")).toBe("_blank");

    click("Add a link");
    add("https://github.com/bakery/site/pull/7", "New menu");
    await screen.findByRole("link", { name: "New menu" });
    await waitFor(async () =>
      expect(readItemLinks((await saved(item)).meta)).toMatchObject([
        { url: "https://example.com/shop/ovens/7", kind: "url" },
        { url: "https://github.com/bakery/site/pull/7", kind: "pr", title: "New menu" },
      ]),
    );

    // Edit the first link in place (order stays [first, second]!) and Undo restores it
    pickLinkAction("example.com/ovens/7", "Change…");
    const editForm = within(screen.getByRole("form", { name: "Change link" }));
    fireEvent.change(editForm.getByLabelText("Address"), {
      target: { value: "obsidian://open?vault=Bakery&file=Ovens" },
    });
    fireEvent.change(editForm.getByLabelText("Name (optional)"), {
      target: { value: "Oven notes" },
    });
    fireEvent.click(editForm.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(entries("Links")).toEqual(["Oven notes", "New menu"]));
    expect(screen.getByRole("link", { name: "Oven notes" }).getAttribute("href")).toBe(
      "obsidian://open?vault=Bakery&file=Ovens",
    );

    // Copy address copies the exact URL
    pickLinkAction("Oven notes", "Copy address");
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("obsidian://open?vault=Bakery&file=Ovens"),
    );

    await undo('Changed the link "Oven notes"');
    await waitFor(() => expect(entries("Links")).toEqual(["example.com/ovens/7", "New menu"]));

    pickLinkAction("example.com/ovens/7", "Remove");
    await waitFor(() => expect(entries("Links")).toEqual(["New menu"]));
    await undo('Removed the link "example.com/ovens/7"');
    await waitFor(() => expect(entries("Links")).toEqual(["example.com/ovens/7", "New menu"]));
  });

  it("supports message:, obsidian:, and notion: links and explains the 15-link cap without hiding Add", async () => {
    const fifteen = Array.from({ length: MAX_ITEM_LINKS }, (_, i) => ({
      id: `lnk-${i + 1}`,
      url:
        i === 0
          ? "message://%3Cquote@example.com%3E"
          : i === 1
            ? "notion://www.notion.so/Bakery-123"
            : `https://example.com/doc/${i + 1}`,
      title: `Link ${i + 1}`,
      kind: i === 0 ? "url" : "doc",
    }));
    const item = await addItem("Buy ovens", { meta: { links: fifteen } });
    await openPanel(item.id);
    expect(entries("Links")).toHaveLength(MAX_ITEM_LINKS);
    expect(screen.getByRole("link", { name: "Link 1" }).getAttribute("href")).toBe(
      "message://%3Cquote@example.com%3E",
    );
    expect(screen.getByRole("link", { name: "Link 2" }).getAttribute("href")).toBe(
      "notion://www.notion.so/Bakery-123",
    );

    // Add button stays visible at 15 links and explains the limit when clicked
    click("Add a link");
    expect(screen.getByRole("alert").textContent).toContain("At most 15 links per item.");
  });

  it("keep what an agent has added meanwhile, and show those without a name", async () => {
    const links = [{ id: "a", url: "https://example.com/plan", kind: "doc" }];
    const item = await addItem("Buy ovens", { meta: { links, color: "red" } });
    await openPanel(item.id);
    expect(entries("Links")).toEqual(["https://example.com/plan"]);
    const added = { id: "b", url: "https://example.com/offer", title: "Offer", kind: "doc" };
    await server.asAgent("codex", "POST", "/api/commands/items.update", {
      id: item.id,
      meta: { links: [...links, added], color: "red" },
    });
    pickLinkAction("https://example.com/plan", "Remove");
    await waitFor(() => expect(entries("Links")).toEqual(["Offer"]));
    expect((await saved(item)).meta.color).toBe("red");
  });
});

describe("what blocks an item", () => {
  it("is picked from the open items, and leads there", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    const item = await addItem("Buy ovens", { spaceId: space.id });
    const rent = await addItem("Rent a shop", { spaceId: space.id });
    const bank = await addItem("Ask the bank");
    const done = await addItem("Ask a friend", { spaceId: space.id });
    await api.updateItem(done.id, { completedAt: new Date().toISOString() });
    await openPanel(item.id);
    click("Add blocker");
    const dialog = within(screen.getByRole("dialog", { name: "What blocks this?" }));
    await dialog.findByRole("button", { name: "Rent a shop" });
    expect(entries("Items")).toEqual(["Rent a shop"]); // Not itself, and nothing that is done
    fireEvent.change(dialog.getByRole("searchbox"), { target: { value: "ask" } });
    fireEvent.click(await dialog.findByRole("button", { name: "Ask the bank" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(entries("Blocked by")).toEqual(["Ask the bank"]));

    click("Add a blocker");
    fireEvent.click(await screen.findByRole("button", { name: "Rent a shop" }));
    await waitFor(() => expect(entries("Blocked by")).toHaveLength(2));
    expect((await saved(item)).blockedByIds.sort()).toEqual([bank.id, rent.id].sort());

    click('Remove "Ask the bank"');
    await undo('"Buy ovens" isn\'t blocked by "Ask the bank" any more');
    await waitFor(() => expect(entries("Blocked by")).toHaveLength(2));

    click("Rent a shop");
    await waitFor(() => expect(textbox("Item title").value).toBe("Rent a shop"));
    expect(entries("Blocks")).toEqual(["Buy ovens"]);
    click('Remove "Buy ovens"');
    await screen.findByText('"Buy ovens" isn\'t blocked by "Rent a shop" any more');
    await waitFor(() => expect(screen.queryByRole("list", { name: "Blocks" })).toBeNull());
    expect((await saved(item)).blockedByIds).toEqual([bank.id]);
  });
});

describe("the pages of an item", () => {
  it("are written about it, and there can be several", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    const item = await addItem("Buy ovens", { spaceId: space.id });
    await openPanel(item.id);
    click("Add page");
    await screen.findByText('Added the page "Buy ovens · Notes"');
    await waitFor(() => expect(entries("Pages")).toEqual(["Buy ovens · Notes"]));
    const { pages } = await api.listPages({ linkedItemId: item.id });
    expect(pages).toMatchObject([{ title: "Buy ovens · Notes", spaceId: space.id }]);

    click("Add a page");
    await waitFor(() => expect(entries("Pages")).toHaveLength(2));
  });

  it("open in the Space, without those from where Pages is off", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    const item = await addItem("Buy ovens", { spaceId: space.id });
    for (const [title, spaceId] of [
      ["Prices", space.id],
      ["Kitchens", null],
    ] as const) {
      await api.createPage({ title, spaceId, kind: "doc", linkedItemId: item.id });
    }
    await api.setModule("pages", { globalMode: "per_space" });
    await api.setModule("pages", { spaceId: space.id, enabled: true });
    const { history } = await openPanel(item.id);
    expect(entries("Pages")).toEqual(["Prices"]);
    click("Prices");
    await waitFor(() => expect(history.location.pathname).toBe("/s/bakery"));
  });

  it("shows which Space a linked page lives in when it differs from the item", async () => {
    const oldFlat = (await api.createSpace({ name: "Old flat", template: "project" })).space;
    const newFlat = (await api.createSpace({ name: "New flat", template: "project" })).space;
    const item = await addItem("Measure the rooms", { spaceId: newFlat.id });
    await api.createPage({
      title: "New flat notes",
      spaceId: newFlat.id,
      kind: "doc",
      linkedItemId: item.id,
    });
    await api.createPage({
      title: "Stranded notes",
      spaceId: oldFlat.id,
      kind: "doc",
      linkedItemId: item.id,
    });
    await api.createPage({
      title: "Loose notes",
      spaceId: null,
      kind: "doc",
      linkedItemId: item.id,
    });

    await openPanel(item.id);
    const list = within(screen.getByRole("list", { name: "Pages" }));
    expect(list.getByRole("button", { name: /^New flat notes$/ })).toBeTruthy();
    expect(list.getByText("In Old flat")).toBeTruthy();
    expect(list.getByText("No Space")).toBeTruthy();
  });
});

describe("the comments about an item", () => {
  const comments = () =>
    [...document.querySelectorAll("article")].map(
      (comment) => comment.querySelector("[class*='text-sm']")?.textContent,
    );
  const openWith = async (more: NewItem = {}) => {
    const item = await addItem("Buy ovens", more);
    return { item, ...(await openPanel(item.id)) };
  };

  it("are added with a click or the keyboard, and can be deleted", async () => {
    await openWith();
    const box = textbox("Write a comment");
    expect(button("Comment").disabled).toBe(true);
    fill("Write a comment", "  Two are **enough**  ");
    click("Comment");
    await waitFor(() => expect(comments()).toEqual(["Two are enough"]));
    expect(box.value).toBe("");
    fill("Write a comment", "Or three");
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(comments()).toEqual(["Two are enough", "Or three"]));

    fireEvent.click(screen.getAllByRole("button", { name: "Delete this comment" })[0] as Element);
    await waitFor(() => expect(comments()).toEqual(["Or three"]));
    await undo("Deleted a comment");
    await waitFor(() => expect(comments()).toEqual(["Two are enough", "Or three"]));
  });

  it("keep what someone has not sent yet, for each item", async () => {
    const { item } = await openWith();
    const other = await addItem("Ask the bank", { parentId: item.id });
    fill("Write a comment", "Two are enough");
    fireEvent.keyDown(textbox("Write a comment"), { key: "Escape" });
    click("Close the item");
    cleanup();

    await openPanel(other.id);
    expect(textbox("Write a comment").value).toBe("");
    click("Part of Buy ovens");
    await waitFor(() => expect(textbox("Write a comment").value).toBe("Two are enough"));

    server.answerInstead = (request) =>
      request.startsWith("POST")
        ? Response.json({ error: "The disk is full." }, { status: 500 })
        : undefined;
    click("Comment");
    await screen.findByText("The disk is full.");
    expect(textbox("Write a comment").value).toBe("Two are enough");
  });

  it("answer an agent, who can go on then", async () => {
    const { item, refresh } = await openWith();
    const ask = (question: string) =>
      server.asAgent("codex", "POST", "/api/commands/agents.ask_human", {
        itemId: item.id,
        question,
      });
    await ask("Gas or electric?");
    await refresh();
    const [question] = document.querySelectorAll("article");
    expect(question?.textContent).toMatch(/^Codex.*Question.*Gas or electric\?/);
    fill('Reply to "Buy ovens"', "What do they cost?");
    click("Only comment");
    await waitFor(() => expect(comments()).toHaveLength(2));
    expect(choices("Waiting on")[0]).toBe("Me");

    fill('Reply to "Buy ovens"', "Electric");
    click("Reply to the agent");
    await waitFor(() => expect(choices("Waiting on")[0]).toBe("Agent"));
    expect(comments()).toEqual(["Gas or electric?", "What do they cost?", "Electric"]);
    expect(button("Comment")).toBeTruthy();

    await ask("Two?");
    await refresh();
    fill('Reply to "Buy ovens"', "Yes, and that is all");
    click("Reply and finish");
    await screen.findByRole("button", { name: 'Mark "Buy ovens" as incomplete' });
  });

  it("show what else has happened when someone wants to know", async () => {
    const { item, refresh } = await openWith({ priority: "low" });
    await server.asAgent("codex", "POST", "/api/commands/items.update", {
      id: item.id,
      priority: "high",
    });
    fill("Write a comment", "Two are enough");
    click("Comment");
    await waitFor(() => expect(comments()).toHaveLength(1));
    expect(screen.queryByText(/^Priority:/)).toBeNull();

    click("Show history");
    await refresh();
    const [change] = screen.getAllByText(/^Priority:/);
    expect(change?.textContent).toBe("Priority: low → high");
    expect(change?.closest("li li")?.closest("ol > li")?.textContent).toMatch(/^Codex/);
    click("Show history");
    expect(screen.queryByText(/^Priority:/)).toBeNull();
  });

  it("removes sensitive notes details from an item's history and shows a backup notice", async () => {
    const { item, refresh } = await openWith({
      description: "The login is admin / plum-tart-4821",
    });
    await api.updateItem(item.id, { description: "The login is in the safe." });
    await refresh();

    click("Show history");
    await screen.findByText(/plum-tart-4821/);

    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove details from history: Changed the notes of "Buy ovens"/,
      }),
    );
    const confirm = within(screen.getByRole("dialog", { name: "Remove details from history?" }));
    fireEvent.click(confirm.getByRole("button", { name: "Remove details from history" }));

    await waitFor(() => expect(screen.queryByText(/plum-tart-4821/)).toBeNull());
    expect(screen.getByText("Notes changed")).toBeTruthy();
    expect(screen.getByText("(removed from history)")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Backup notice" }).textContent).toContain(
      "Removed details from history (Notes changed).",
    );
  });

  it("loads earlier comments with a button and auto-loads older comments found by search", async () => {
    const item = await addItem("Plumber work");
    for (let i = 1; i <= 110; i += 1) {
      await api.addItemComment(item.id, {
        kind: "note",
        body: i === 5 ? "The plumber is called Quimby" : `Note ${i}`,
      });
    }

    await openPanel(item.id);
    const loadEarlier = await screen.findByRole("button", {
      name: "Show earlier comments (10 more)",
    });
    expect(comments()).toHaveLength(100);
    expect(screen.queryByText("The plumber is called Quimby")).toBeNull();

    fireEvent.click(loadEarlier);
    await screen.findByText("The plumber is called Quimby");
    expect(comments()).toHaveLength(110);
    expect(screen.queryByRole("button", { name: /Show earlier comments/ })).toBeNull();
    cleanup();

    // Opening from search with find="Quimby" auto-loads older comments and highlights comment #5
    await openPanel(item.id, { find: "Quimby" });
    const matchText = await screen.findByText("The plumber is called Quimby");
    await waitFor(() => {
      const li = matchText.closest("li");
      expect(li?.className).toContain("b4-search-hit");
    });
    expect(comments()).toHaveLength(110);
  });

  it("loads earlier history changes beyond the latest 50 via Show earlier changes", async () => {
    const item = await addItem("Evolving task");
    for (let i = 1; i <= 55; i += 1) {
      await api.updateItem(item.id, { title: `Evolving task ${i}` });
    }

    await openPanel(item.id);
    click("Show history");
    const moreBtn = await screen.findByRole("button", { name: "Show earlier changes" });
    expect(screen.queryByText('Created task "Evolving task"')).toBeNull();

    await waitFor(() => expect((moreBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(moreBtn);
    await screen.findByText('Created task "Evolving task"');
    expect(screen.queryByRole("button", { name: "Show earlier changes" })).toBeNull();
  });

  it("edits only own unsent comments, shows Edited + History diff + Undo, and asks on concurrent conflict", async () => {
    // Enable T3 Code so we can test both a delivered reply and a waiting reply end-to-end
    server.t3.isInstalled = true;
    server.t3.isOpen = true;
    server.t3.addProject("proj-1", "Home");
    server.t3.addPastChat("chat-9", "claude-opus-5-5");
    await api.updateT3({
      enabled: true,
      model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [] },
    });

    const item = await addItem("Sink repair");
    const { comment: own } = await api.addItemComment(item.id, {
      kind: "note",
      body: "The plumber comes at 8",
    });
    // Start a real T3 Code chat on the item (adds a sent hand-off comment)
    await api.workOnItem(item.id, { projectId: "proj-1" });
    // Agent comment in that T3 chat
    await server.asAgent(
      "codex",
      "POST",
      "/api/commands/agents.ask_human",
      { itemId: item.id, question: "Which tap?" },
      "chat-1",
    );
    // Reply delivered to T3 Code (T3 is open)
    await api.replyToItem(item.id, { body: "Kitchen tap", handback: "agent" });
    // Reply queued for T3 Code (T3 is closed)
    server.t3.isOpen = false;
    await api.replyToItem(item.id, { body: "Bring spare washers", handback: "agent" });

    await openPanel(item.id);
    await screen.findByText("The plumber comes at 8");
    // Only the user's own unsent comment offers an Edit button (agent, sent T3, waiting T3 do not)
    expect(screen.getAllByRole("button", { name: "Edit this comment" })).toHaveLength(1);

    // Edit own comment -> shows Edited, History says "Comment: before → after", Undo clears Edited
    click("Edit this comment");
    fill("Edit comment", "The plumber comes at 9");
    click("Save");
    await screen.findByText("The plumber comes at 9");
    expect(screen.getByText("Edited")).toBeTruthy();

    click("Show history");
    const change = await screen.findByText(/^Comment:/);
    expect(change.textContent).toBe("Comment: The plumber comes at 8 → The plumber comes at 9");
    click("Show history");

    await undo("Updated a comment");
    await waitFor(() => expect(comments()).toContain("The plumber comes at 8"));
    await waitFor(() => expect(screen.queryByText("Edited")).toBeNull());

    // Conflict in another window asks which version to keep
    click("Edit this comment");
    fill("Edit comment", "The plumber comes at 10");
    await api.updateItemComment(item.id, own.id, { body: "The plumber comes at 11" });
    click("Save");

    const dialog = within(
      await screen.findByRole("dialog", { name: "Which text do you want to keep?" }),
    );
    expect(dialog.getByText("The plumber comes at 10")).toBeTruthy();
    expect(dialog.getByText("The plumber comes at 11")).toBeTruthy();

    fireEvent.click(dialog.getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText("The plumber comes at 10");
  });
});
