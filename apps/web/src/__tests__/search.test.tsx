import type { CreateItemInput, ModuleId } from "@b4work/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../lib/api.ts";
import { rememberOpened } from "../lib/recentlyOpened.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import "../shell/search/SearchWindow.tsx"; // Otherwise the first test waits for it
import { TODAY } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, type: "task", ...input })).item;
const addPage = async (title: string, contentMd = "", spaceId: string | null = null) =>
  (await api.createPage({ title, contentMd, spaceId })).page;
const addSpace = async (name: string) =>
  (await api.createSpace({ name, template: "project" })).space.id;
const switchOff = (id: ModuleId) => api.setModule(id, { globalMode: "disabled" });
const listItems = async () => (await api.listItems({ includeCompleted: true })).items;

/** Opens the page and the search on top of it. */
async function openSearch(address = "/today") {
  const page = await openFrame(address);
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  await screen.findByRole("option", { name: /^Today/ });
  return page;
}

async function startAdding(address = "/today") {
  const page = await openFrame(address);
  fireEvent.keyDown(document.body, { key: "c" });
  await screen.findByRole("combobox", { name: "Add an item" });
  return page;
}

const field = () => screen.getByRole<HTMLInputElement>("combobox");
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const press = (key: string, more: { ctrlKey?: boolean } = {}) =>
  fireEvent.keyDown(field(), { key, ...more });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const group = (name: string) => screen.findByRole("group", { name });
const isClosed = () => waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
const message = async (text: string) =>
  within((await screen.findByText(text)).closest<HTMLElement>("[role=status]") as HTMLElement);

/** What a line is called, without its keys and badges. */
const nameOf = (option?: Element | null) => option?.children[1]?.firstElementChild?.textContent;
const names = (list: HTMLElement = document.body) =>
  within(list).queryAllByRole("option").map(nameOf);
const marks = () => [...document.querySelectorAll("mark")].map((mark) => mark.textContent);

describe("the search window", () => {
  it("starts with what was open last, what is pinned, and what people do most", async () => {
    const { id: open } = await addItem("Open right now");
    const { id: last } = await addItem("Paint the fence");
    const { id: gone } = await addItem("Thrown away");
    const page = await addPage("Garden plan");
    const { id: pinned } = await addItem("Pay the rent");
    await api.togglePin({ entityType: "item", id: pinned });
    await api.deleteItem(gone);
    for (const id of [gone, page.id, pinned, last, open]) rememberOpened(id);

    const { onOpenItem } = await openSearch(`/today?item=${open}`);
    expect(names(await group("Recent"))).toEqual(["Paint the fence", "Garden plan"]);
    expect(names(await group("Pinned"))).toEqual(["Pay the rent"]);
    expect(names(await group("Actions"))).toEqual([
      "Add an item",
      "New page",
      "Open today's log",
      "Focus for 25 minutes",
      "New Space",
      "Undo the last change",
      "Keyboard shortcuts",
    ]);
    expect(names(await group("Go to")).slice(0, 3)).toEqual(["Today", "Intake", "Calendar"]);
    // Nobody has to press an arrow key first
    press("Enter");
    expect(onOpenItem).toHaveBeenCalledWith(last);
    await isClosed();
  });

  it("finds items and pages by words, and says where they are", async () => {
    const website = await addSpace("Website");
    const { id } = await addItem("Paint the fence", { spaceId: website });
    await api.addItemComment(id, { kind: "note", body: "The **blue** one from the shed" });
    await addPage("Colors", "# Colors\n\nBlue for the `kitchen`", website);
    const { id: old } = await addItem("Blueprint");
    await api.updateItem(old, { archivedAt: new Date().toISOString() });
    await addItem("Something else");

    await openSearch();
    type("blue");
    const found = await group("Items, pages and habits");
    await within(found).findByText("Blueprint");
    const options = within(found).getAllByRole("option");
    const read = (option: HTMLElement) => option.textContent?.trim().replaceAll(/\s+/g, " ");
    expect(options.map(read)).toEqual([
      "Blueprint ArchivedPersonal",
      "Paint the fence In a comment: The blue one from the shed Website",
      "Colors Blue for the kitchen Website",
    ]);
    expect(marks()).toEqual(["Blueprint", "blue", "Blue"]);
  });

  it("goes to a place when someone types its name", async () => {
    await addSpace("Website");
    const { where } = await openSearch();
    type("sett");
    expect(names()[0]).toBe("Settings");
    press("Enter");
    await isClosed();
    expect(where()).toBe("/settings");

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("combobox");
    type("webs");
    // The Space itself is enough, without everything in it
    expect(names()[0]).toBe("Website");
    expect(screen.queryByRole("option", { name: /^Board/ })).toBeNull();
    type("website board");
    fireEvent.click(await screen.findByRole("option", { name: /^Board/ }));
    await isClosed();
    expect(where()).toBe("/s/website?view=kanban");
  });

  it("opens what comes for the words, even when Enter was faster than the server", async () => {
    const fence = await addItem("Paint the fence");
    const plumber = await addItem("Call the plumber");
    const { onOpenItem } = await openSearch();
    type("paint");
    press("Enter");
    await isClosed();
    expect(onOpenItem.mock.calls).toEqual([[fence.id]]);

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("combobox");
    type("paint");
    await screen.findByRole("option", { name: /^Paint the fence/ });
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.answerInstead = async (request) => {
      if (request.includes("/api/search?")) await answered;
      return undefined;
    };
    type("plumber");
    press("Enter");
    // What still shows was for other words
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(onOpenItem).toHaveBeenCalledOnce();
    answer();
    await isClosed();
    expect(onOpenItem.mock.calls).toEqual([[fence.id], [plumber.id]]);
  });

  it("doesn't add or change anything when Enter was faster than the server", async () => {
    await openSearch();
    server.answerInstead = async (request) => {
      if (request.includes("/api/search?")) await new Promise((done) => setTimeout(done, 100));
      return undefined;
    };
    type("change"); // Undo the last change
    press("Enter");
    await screen.findByText("No items, pages or habits with these words.");
    expect(await listItems()).toEqual([]);
    field();
  });

  it("narrows down with buttons, or with words such as is:open", async () => {
    const website = await addSpace("Website");
    await addItem("Paint the logo", { spaceId: website, priority: "high" });
    await addItem("Paint the fence");
    const { id: done } = await addItem("Paint the door", { spaceId: website });
    await api.updateItem(done, { completedAt: new Date().toISOString() });
    await addPage("Paint colors");

    await openSearch("/s/website");
    type("paint");
    const found = async (...titles: string[]) =>
      waitFor(() => expect(names(screen.getByRole("listbox")).sort()).toEqual(titles.sort()));
    const add = ["Add “paint” to Website", "Add “paint” to Intake", "Add “paint” for today"];
    await found("Paint the logo", "Paint the fence", "Paint the door", "Paint colors", ...add);
    // Filters say that someone is looking for something, so there is nothing to add
    fireEvent.click(screen.getByRole("radio", { name: "Pages" }));
    await group("Pages");
    await found("Paint colors");
    fireEvent.click(screen.getByRole("radio", { name: "Items" }));
    await group("Items");
    await found("Paint the logo", "Paint the fence", "Paint the door");
    fireEvent.click(button("Open only"));
    await found("Paint the logo", "Paint the fence");
    fireEvent.click(button("In Website"));
    await found("Paint the logo");
    for (const name of ["Open only", "In Website"]) fireEvent.click(button(name));
    fireEvent.click(screen.getByRole("radio", { name: "All" }));

    type("in:website is:open priority:high paint");
    await found("Paint the logo");
    screen.getByText("In Website");
    screen.getByText("Open");
    // The same twice would only confuse
    expect(screen.queryByRole("button", { name: "Open only" })).toBeNull();
    fireEvent.click(button('Remove the filter "High priority"'));
    expect(field().value).toBe("in:website is:open paint");
    type("is:done");
    await found("Paint the door");
    type("is:done priority:urgent");
    await screen.findByText("There are no items, pages or habits like that.");
  });

  it('searches a Space called "Personal" with in:personal, including untargeted Inbox items routed there', async () => {
    const personal = await addSpace("Personal");
    await addItem("Buy milk", { spaceId: personal });
    await addItem("Loose milk item");

    await openSearch();
    const found = async (...titles: string[]) =>
      waitFor(() => expect(names(screen.getByRole("listbox")).sort()).toEqual(titles.sort()));

    type("in:personal milk");
    await found("Buy milk", "Loose milk item");
    screen.getByText("In Personal");
  });

  it("shows more when there is more", async () => {
    for (let number = 1; number <= 14; number += 1) await addItem(`Fence post ${number}`);
    await openSearch();
    type("fence");
    fireEvent.click(await screen.findByRole("option", { name: "Show more" }));
    await waitFor(() =>
      expect(screen.getAllByRole("option", { name: /^Fence post/ })).toHaveLength(14),
    );
    expect(screen.queryByRole("option", { name: "Show more" })).toBeNull();
    // The next arrow key goes on with the first of the new ones
    const selected = () =>
      screen
        .getAllByRole("option")
        .findIndex((each) => each.getAttribute("aria-selected") === "true");
    expect(selected()).toBe(11);
    press("ArrowDown");
    expect(selected()).toBe(12);
  });

  it("goes through the list with the arrow keys, and around it", async () => {
    await openSearch();
    const selected = () => {
      const id = field().getAttribute("aria-activedescendant") ?? "";
      expect(document.getElementById(id)?.getAttribute("aria-selected")).toBe("true");
      return nameOf(document.getElementById(id));
    };
    expect(selected()).toBe("Add an item");
    press("ArrowDown");
    expect(selected()).toBe("New page");
    press("ArrowUp");
    press("ArrowUp");
    expect(selected()).toBe(names().at(-1));
    press("ArrowDown");
    expect(selected()).toBe("Add an item");
    // Typing starts over
    press("ArrowDown");
    type("today");
    expect(selected()).toBe("Today");
  });

  it("plans what it found for today, and can take that back", async () => {
    const { id } = await addItem("Paint the fence", {
      waitingOn: "date",
    });
    const { onOpenItem } = await openSearch();
    type("fence");
    await screen.findByRole("option", { name: /^Paint the fence/ });
    press("Enter", { ctrlKey: true });
    const said = await message('Scheduled "Paint the fence" for today');
    await isClosed();
    expect((await api.getItem(id)).item).toMatchObject({ scheduledFor: TODAY, waitingOn: null });
    expect(onOpenItem).not.toHaveBeenCalled();
    fireEvent.click(said.getByRole("button", { name: "Undo" }));
    await waitFor(async () =>
      expect((await api.getItem(id)).item).toMatchObject({
        scheduledFor: null,
        waitingOn: "date",
      }),
    );
  });

  it("has nothing of what is switched off", async () => {
    const website = await addSpace("Website");
    await addPage("Paint colors");
    const { id } = await addItem("Paint the fence", { spaceId: website });
    await api.updateItem(id, { waitingOn: "agent" });
    rememberOpened((await api.listPages()).pages[0]?.id ?? "");
    for (const module of ["pages", "habits", "agents", "today", "intake"] as const) {
      await switchOff(module);
    }

    await openFrame("/views");
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("option", { name: /^Views/ });
    expect(screen.queryByRole("group", { name: "Recent" })).toBeNull();
    expect(names(await group("Actions"))).toEqual([
      "Add an item",
      "New Space",
      "Undo the last change",
      "Keyboard shortcuts",
    ]);
    type("type:page waiting:agent paint");
    // These are only words now
    await screen.findByText("No items with these words.");
    expect(screen.queryByRole("radio", { name: "Pages" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Habits" })).toBeNull();
    type("paint");
    await screen.findByRole("option", { name: /^Paint the fence/ });
    expect(names(await group("Items"))).toEqual(["Paint the fence"]);
    expect(screen.queryByText("With an agent")).toBeNull();
    // Without Intake and Today, a new item has to go to a Space
    expect(names(await group("Something new"))).toEqual([
      "Add “paint” to Website",
      "Add “paint” to Personal",
    ]);
  });

  it("only leads to pages where they can be seen", async () => {
    const website = await addSpace("Website");
    await addPage("My journal");
    await addPage("Paint colors", "", website);
    await api.setModule("pages", { globalMode: "per_space" });
    await api.setModule("pages", { spaceId: website, enabled: true });
    const { where } = await openSearch();
    expect(screen.queryByRole("option", { name: /^New page/ })).toBeNull();
    type("journal");
    await screen.findByText("No items, pages or habits with these words.");
    type("paint colors");
    press("Enter");
    await isClosed();
    expect(where()).toMatch(/^\/s\/website\?.*view=pages/);
    expect(where()).toContain("find=paint+colors");
  });

  it("says when it can't search, and tries again", async () => {
    await addItem("Paint the fence");
    await openSearch();
    server.answerInstead = (request) =>
      request.includes("/api/search?") ? new Response("{}", { status: 500 }) : undefined;
    type("fence");
    await screen.findByText("The search doesn't work right now.");
    // Everything else still does
    expect(names(await group("Something new"))).toContain("Add “fence” to Intake");
    server.answerInstead = null;
    fireEvent.click(button("Try again"));
    await screen.findByRole("option", { name: /^Paint the fence/ });
  });

  it("keeps listbox/option ARIA valid: no nested buttons in options, LoadError/Note outside listbox, dynamic aria-expanded", async () => {
    const { id } = await addItem("Paint the fence");
    await openSearch();

    // Active option with an alternative action has NO interactive descendants inside role="option",
    // does not mutate its accessible name, and exposes a clickable button outside role="listbox"
    type("fence");
    const option = await screen.findByRole("option", { name: /^Paint the fence/ });
    expect(field().getAttribute("aria-expanded")).toBe("true");
    expect(option.querySelector("button, a, input, [role='button']")).toBeNull();
    expect(option.getAttribute("aria-selected")).toBe("true");
    const listbox = screen.getByRole("listbox");
    const altButton = button("Plan it for today");
    expect(listbox.contains(altButton)).toBe(false);
    fireEvent.click(altButton);
    await message('Scheduled "Paint the fence" for today');
    await isClosed();
    expect((await api.getItem(id)).item).toMatchObject({ scheduledFor: TODAY });

    // LoadError and Try again button render OUTSIDE role="listbox"
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("combobox");
    server.answerInstead = (request) =>
      request.includes("/api/search?") ? new Response("{}", { status: 500 }) : undefined;
    type("zzzz-no-match");
    const errorMsg = await screen.findByText("The search doesn't work right now.");
    const retryBtn = button("Try again");
    const currentListbox = document.querySelector("[role='listbox']");
    expect(currentListbox?.contains(errorMsg)).toBe(false);
    expect(currentListbox?.contains(retryBtn)).toBe(false);
    server.answerInstead = null;

    // When there are zero options (empty Add mode or filtered empty results), aria-expanded is false
    // and empty-state Note lives outside role="listbox"
    type("is:done priority:urgent");
    const emptyNote = await screen.findByText("There are no items, pages or habits like that.");
    expect(field().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[role='listbox']")?.contains(emptyNote)).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("adding an item", () => {
  it("puts it where the page behind the window would show it, stays open for more, and closes with Esc", async () => {
    const website = await addSpace("Website");
    await startAdding("/s/website");
    type("Draw a logo");
    expect(names()).toEqual([
      "Add “Draw a logo” to Website",
      "Add “Draw a logo” to Intake",
      "Add “Draw a logo” for today",
    ]);
    press("Enter");
    const said = await message("Added “Draw a logo” to Website");
    await waitFor(() => expect(field().value).toBe(""));
    const [logo] = await listItems();
    expect(logo).toMatchObject({ title: "Draw a logo", spaceId: website, scheduledFor: null });
    fireEvent.click(said.getByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(await listItems()).toEqual([]));
    press("Escape");
    await isClosed();
    cleanup();

    await startAdding("/today");
    type("Buy milk");
    expect(names()).toEqual(["Add “Buy milk” for today", "Add “Buy milk” to Intake"]);
    press("Enter");
    await message("Added “Buy milk” for today");
    await waitFor(() => expect(field().value).toBe(""));
    // Can add a second item right away without reopening C
    type("Check the fuses");
    press("Enter", { ctrlKey: true });
    await message('Added "Check the fuses" for today');
    await isClosed();
    cleanup();

    // Today shows other days as well
    await startAdding("/today?date=2026-12-24");
    type("Wrap the presents");
    press("Enter");
    await message("Added “Wrap the presents” for Thu, Dec 24");
    cleanup();

    const { onOpenItem } = await startAdding("/pages");
    type("An idea");
    press("Enter");
    const idea = await message("Added “An idea” to Intake");
    const items = await listItems();
    const added = (title: string) => items.find((each) => each.title === title);
    expect(added("Buy milk")).toMatchObject({ scheduledFor: TODAY, type: "task" });
    expect(added("Check the fuses")).toMatchObject({ scheduledFor: TODAY, type: "task" });
    expect(added("Wrap the presents")).toMatchObject({ scheduledFor: "2026-12-24" });
    expect(added("An idea")).toMatchObject({ scheduledFor: null, type: "task" });
    const boot = await api.getBootstrap(TODAY);
    expect(added("An idea")?.listId).toBe(boot.inboxListId);
    fireEvent.click(idea.getByRole("button", { name: "Open" }));
    expect(onOpenItem).toHaveBeenCalledWith(added("An idea")?.id);
    await isClosed();
  });

  it("understands details in the text, and can take the text as it is", async () => {
    const website = await addSpace("Website");
    await startAdding("/today");
    type("Call Sam tomorrow !high #website");
    expect(names()).toEqual([
      "Add “Call Sam” to Website for tomorrow",
      "Add “Call Sam tomorrow !high #website” for today, word for word",
    ]);
    screen.getByText("Priority: high");
    press("Enter");
    await message("Added “Call Sam” to Website for tomorrow");
    await waitFor(() => expect(field().value).toBe(""));
    expect(await listItems()).toMatchObject([
      { title: "Call Sam", spaceId: website, scheduledFor: "2026-12-23", priority: "high" },
    ]);

    type("Compare due:feb-3 vs due:feb-3");
    screen.getByText(/due:feb-3 wasn't understood as a date/i);
    type('Read "Dune"');
    expect(names(await group("Add"))).toEqual([
      'Add “Read "Dune"” for today',
      'Add “Read "Dune"” to Intake',
    ]);
    type('Ask about the "P1" incident');
    expect(names(await group("Add"))).toEqual([
      "Add “Ask about the P1 incident” for today",
      "Add “Ask about the P1 incident” to Intake",
      'Add “Ask about the "P1" incident” for today, word for word',
    ]);
    type("Read “Tomorrow never dies” tomorrow");
    press("ArrowDown");
    press("Enter");
    await message("Added “Read “Tomorrow never dies” tomorrow” for today");
    expect((await listItems()).find(({ title }) => title.startsWith("Read"))).toMatchObject({
      title: "Read “Tomorrow never dies” tomorrow",
      scheduledFor: TODAY,
    });
  });

  it("shows what is there already", async () => {
    const { id } = await addItem("Buy milk and bread");
    const { onOpenItem } = await startAdding("/pages");
    type("buy milk tomorrow");
    const there = await group("Already there");
    // The first line still adds something
    expect(names()[0]).toBe("Add “buy milk” for tomorrow");
    fireEvent.click(within(there).getByRole("option", { name: /^Buy milk and bread/ }));
    expect(onOpenItem).toHaveBeenCalledWith(id);
  });

  it("keeps the text when it can't be added, and says so", async () => {
    await startAdding("/pages");
    server.answerInstead = (request) =>
      request === "POST /api/items"
        ? new Response(JSON.stringify({ error: "The disk is full" }), { status: 500 })
        : undefined;
    type("Buy milk");
    press("Enter");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "That didn't work: The disk is full",
    );
    expect(field().value).toBe("Buy milk");
    server.answerInstead = null;
    press("Enter");
    await message("Added “Buy milk” to Intake");
    await waitFor(() => expect(field().value).toBe(""));
    expect((await listItems()).map(({ title }) => title)).toEqual(["Buy milk"]);
  });

  it("adds it only once, however often someone presses Enter", async () => {
    await startAdding("/pages");
    type("Buy milk");
    press("Enter");
    press("Enter");
    await message("Added “Buy milk” to Intake");
    await waitFor(() => expect(field().value).toBe(""));
    expect(await listItems()).toHaveLength(1);
  });

  it("starts with the text of a link, waits for Enter, and closes once confirmed", async () => {
    await openFrame("/today", { linkedCapture: "Buy milk tomorrow" });
    expect(
      (await screen.findByRole<HTMLInputElement>("combobox", { name: "Add an item" })).value,
    ).toBe("Buy milk tomorrow");
    expect(await listItems()).toEqual([]);
    press("Enter");
    await message('Added "Buy milk" for tomorrow');
    await isClosed();
    expect(await listItems()).toMatchObject([{ title: "Buy milk", scheduledFor: "2026-12-23" }]);
  });

  it("explains what can be in the line, and where the item goes", async () => {
    await addSpace("Website");
    await openSearch("/s/website");
    fireEvent.click(screen.getByRole("option", { name: /^Add an item/ }));
    screen.getByRole("combobox", { name: "Add an item" });
    screen.getByText(/press Enter to add it to Website\./);
    screen.getByText("#website");
    expect(screen.queryAllByRole("option")).toEqual([]);
  });
});

describe("doing something from the search", () => {
  it("starts pages and items from templates", async () => {
    const website = await addSpace("Website");
    await api.createItemTemplate({
      spaceId: website,
      name: "Bug report",
      title: "Bug: ",
      subtasks: ["Reproduce it"],
    });
    const { onOpenItem, where } = await openSearch();
    type("bug report");
    fireEvent.click(await screen.findByRole("option", { name: /^New item: Bug report/ }));
    const said = await message('Created "Bug:" with 1 subtask');
    await isClosed();
    fireEvent.click(said.getByRole("button", { name: "Open" }));
    expect(onOpenItem).toHaveBeenCalledOnce();

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("combobox");
    type("meeting notes");
    fireEvent.click(await screen.findByRole("option", { name: /^New page: Meeting notes/ }));
    await isClosed();
    await waitFor(() => expect(where()).toMatch(/^\/pages\?page=/));
    expect((await api.listPages()).pages[0]?.title).toBe("Meeting · Tue, Dec 22");
  });

  it("puts a new page into the Space whose page is open", async () => {
    const website = await addSpace("Website");
    const { where } = await openSearch("/s/website");
    fireEvent.click(screen.getByRole("option", { name: /^New page/ }));
    await waitFor(() => expect(where()).toMatch(/^\/s\/website\?.*page=/));
    expect((await api.listPages()).pages).toMatchObject([{ spaceId: website }]);
  });

  it("makes a new Space and goes there", async () => {
    const { where } = await openSearch();
    fireEvent.click(screen.getByRole("option", { name: "New Space" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New Space" }));
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Create" }).disabled).toBe(true);
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), {
      target: { value: "Garden" },
    });
    fireEvent.click(dialog.getByRole("radio", { name: /^Life area/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(where()).toBe("/s/garden"));
    expect(screen.queryByRole("dialog")).toBeNull();
    const { spaces } = await api.getBootstrap(TODAY);
    expect(spaces.map(({ space }) => space)).toMatchObject([
      { name: "Garden", template: "life_area" },
    ]);
  });

  it("starts the focus timer, and then offers to stop it", async () => {
    const { client } = await openSearch();
    type("pomodoro");
    fireEvent.click(await screen.findByRole("option", { name: "Focus for 25 minutes" }));
    await isClosed();
    await waitFor(async () =>
      expect((await api.getBootstrap(TODAY)).activeFocusSession).toMatchObject({
        plannedMinutes: 25,
      }),
    );
    await act(() => client.invalidateQueries());
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("option", { name: "Open the focus timer" });
    type("stop");
    fireEvent.click(
      await screen.findByRole("option", { name: "Stop the focus timer and save the time" }),
    );
    await waitFor(async () =>
      expect((await api.getBootstrap(TODAY)).activeFocusSession).toBeNull(),
    );
  });

  it("finds views and the parts of the settings by what they are for", async () => {
    const { where } = await openSearch();
    type("overdue");
    fireEvent.click(await screen.findByRole("option", { name: /^Overdue/ }));
    await isClosed();
    expect(where()).toMatch(/^\/views\?view=/);

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await screen.findByRole("combobox");
    type("restore");
    fireEvent.click(await screen.findByRole("option", { name: /^Trash/ }));
    await isClosed();
    expect(where()).toBe("/activity?section=trash");
  });

  it("finds items across all Spaces for #phone even with an unused global label, and scopes with in:<space>", async () => {
    const home = await addSpace("Home");
    const shop = await addSpace("Shop");
    const { label: homePhone } = await api.createLabel({ spaceId: home, name: "phone" });
    const { label: shopPhone } = await api.createLabel({ spaceId: shop, name: "phone" });
    await api.createLabel({ spaceId: null, name: "phone" }); // 0 items

    await addItem("Call plumber", { spaceId: home, labelIds: [homePhone.id] });
    await addItem("Call roofer", { spaceId: home, labelIds: [homePhone.id] });
    await addItem("Call baker", { spaceId: shop, labelIds: [shopPhone.id] });

    await openSearch();
    type("#phone");
    const allFound = await group("Items, pages and habits");
    await within(allFound).findByText("Call baker");
    expect(names(allFound).sort()).toEqual(["Call baker", "Call plumber", "Call roofer"]);

    type("in:home #phone");
    await waitFor(() =>
      expect(names(screen.getByRole("group", { name: "Items, pages and habits" })).sort()).toEqual([
        "Call plumber",
        "Call roofer",
      ]),
    );
  });

  it("finds habits by name and daily note, filters by Habits, and opens the habit at that exact day (#126)", async () => {
    const { habit: run } = await api.createHabit({
      title: "Morning run",
      targetPerWeek: 3,
      dailyTarget: 5,
      unit: "km",
    });
    await api.logHabit({
      habitId: run.id,
      dateKey: "2026-10-14",
      completed: true,
      value: 5,
      note: "Foggy canal path",
    });

    const { where } = await openSearch();
    type("foggy");
    const found = await group("Items, pages and habits");
    await within(found).findByText("Morning run");
    expect(within(found).getByText(/Oct 14:/)).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "Habits" }));
    await group("Habits");
    press("Enter");
    await isClosed();
    expect(where()).toBe(`/habits?habit=${run.id}&habitDate=2026-10-14`);
  });
});
