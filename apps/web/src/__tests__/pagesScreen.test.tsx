import type { Page } from "@b4work/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { PagesScreen } from "../modules/pages/PagesView.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;
let shown: ReturnType<typeof showAt>;
const openItem = vi.fn();

beforeEach(async () => {
  server = await startServer();
  window.localStorage.setItem("b4-edit-markdown", "true"); // A plain text box is easier to fill in
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  openItem.mockReset();
});

const addPage = async (title: string, contentMd = "", spaceId: string | null = null) => {
  const { page } = await api.createPage({ title, contentMd, spaceId });
  await new Promise((resolve) => setTimeout(resolve, 2)); // The latest one comes first in the list
  return page;
};

/** Shows all pages, or those of one Space, as after a click in the sidebar or on a tab. */
async function open(page?: Page, spaceId?: string) {
  const { modules, spaces, pins } = await api.getBootstrap(TODAY);
  const space = spaces.find((entry) => entry.space.id === spaceId);
  const path = space ? `/s/${space.space.slug}` : "/pages";
  shown = showAt(
    page ? `${path}?page=${page.id}` : path,
    <PagesScreen
      modules={space?.modules ?? modules}
      spaces={spaces}
      pins={pins ?? []}
      spaceId={spaceId}
      onOpenItem={openItem}
    />,
  );
  await screen.findByRole("button", { name: "New page" });
  if (page) await waitFor(() => expect([title().value, text().value]).toEqual(contentOf(page)));
}

const contentOf = ({ title, contentMd }: Page) => [title, contentMd];
const address = () => shown.history.location.href;
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const pick = async (menu: string | RegExp, entry: string) => {
  await click(menu);
  fireEvent.click(within(screen.getByRole("menu")).getByText(entry));
};
const title = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Page title" });
const text = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: /, as Markdown$/ });
const write = (value: string) => fireEvent.change(text(), { target: { value } });
const rename = (value: string) => {
  title().focus();
  fireEvent.change(title(), { target: { value } });
  title().blur();
};
const rows = () =>
  screen
    .getAllByRole("link")
    .filter((link) => link.dataset.page)
    .map((link) => link.querySelector("span span")?.textContent);
const saved = async (page: Page) => (await api.getPage(page.id)).page;
/** What the live connection does when someone else changes a page. */
const refresh = () => act(() => shown.client.invalidateQueries());

describe("the list of pages", () => {
  it("opens the page that someone picks, and finds it again in the address", async () => {
    const plan = await addPage("Plan", "Open on Monday");
    const shop = await addPage("Shopping");
    await open(plan);
    fireEvent.click(await screen.findByRole("link", { name: /^Shopping/ }));
    await waitFor(() => expect(title().value).toBe("Shopping"));
    expect(address()).toBe(`/pages?page=${shop.id}`);
    expect(screen.getByRole("link", { current: "page" }).textContent).toContain("Shopping");

    act(() => shown.history.back());
    await waitFor(() => expect(title().value).toBe("Plan"));
  });

  it("only opens a page by itself where there is room for both", async () => {
    await addPage("Plan");
    const latest = await addPage("Shopping");
    await open();
    await waitFor(() => expect(rows()).toEqual(["Shopping", "Plan"]));
    expect(address()).toBe("/pages");
    cleanup();

    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(700);
    await open();
    await waitFor(() => expect(title().value).toBe("Shopping"));
    expect(address()).toBe(`/pages?page=${latest.id}`);
    expect(shown.history.length).toBe(1); // "Back" leads to where someone came from
  });

  it("goes back to the row of a page that someone closes on a phone", async () => {
    const plan = await addPage("Plan");
    await addPage("Shopping");
    await open(plan);
    fireEvent.click(screen.getByRole("link", { name: "All pages" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("link", { name: /^Plan/ })),
    );
    expect(address()).toBe("/pages");
  });

  it("finds pages by their words, their kind and their Space", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    await addPage("Opening", "Bake 200 rolls", space.id);
    await addPage("Recipes", "Rolls and bread");
    await addPage("Shopping");
    await api.upsertDailyLog({ dateKey: TODAY, spaceId: null, contentMd: "Slept well" });
    await open();
    const all = ["Daily log · Tue, Dec 22", "Shopping", "Recipes", "Opening"];
    await waitFor(() => expect(rows()).toEqual(all));

    await pick("Sort by: Last changed", "Title");
    await waitFor(() => expect(rows()).toEqual([...all].sort()));
    await pick("Show: All pages", "Without daily logs");
    await waitFor(() => expect(rows()).toEqual(["Opening", "Recipes", "Shopping"]));

    const search = screen.getByRole("searchbox", { name: "Search pages" });
    fireEvent.change(search, { target: { value: "rolls" } });
    await waitFor(() => expect(rows().sort()).toEqual(["Opening", "Recipes"]));
    await pick("Show: Without daily logs", "Bakery");
    await waitFor(() => expect(rows()).toEqual(["Opening"]));
    expect(button("Show: Bakery, Without daily logs")).toBeTruthy();
    fireEvent.change(search, { target: { value: "sugar" } });
    await screen.findByText("No pages match.");
  });

  it("loads more pages on request", async () => {
    for (let count = 1; count <= 53; count += 1) await addPage(`Page ${count}`);
    await open();
    await waitFor(() => expect(rows()).toHaveLength(50));
    await click("Show more (3 left)");
    await waitFor(() => expect(rows()).toHaveLength(53));
    expect(rows().at(-1)).toBe("Page 1");
    expect(screen.queryByRole("button", { name: /^Show more/ })).toBeNull();
  });

  it("says what pages are for until there is one", async () => {
    await open();
    await screen.findByText(/^Pages are for what needs more room than an item/);
    await click("Today's log");
    await waitFor(() => expect(title().value).toBe("Daily log · Tue, Dec 22"));
  });

  it("keeps the pages of a Space in its tab", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    await addPage("Shopping");
    const plan = await addPage("Plan", "", space.id);
    await open(plan, space.id);
    expect(rows()).toEqual(["Plan"]);
    expect(screen.queryByRole("heading", { name: "Pages" })).toBeNull();
    await click("New page");
    await waitFor(() => expect(title().value).toBe("Untitled"));
    await waitFor(() => expect(rows()).toEqual(["Untitled", "Plan"]));
    expect(address()).toMatch(/^\/s\/bakery\?page=/);
  });

  it("shows a retryable error instead of stale pages when changing a list filter fails", async () => {
    await addPage("Plan");
    await addPage("Shopping");
    await open();
    await waitFor(() => expect(rows()).toEqual(["Shopping", "Plan"]));

    server.answerInstead = (request) =>
      request.startsWith("GET /api/pages")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    await pick("Sort by: Last changed", "Title");

    await screen.findByText("Could not load the pages.");
    expect(screen.queryByRole("link", { name: /^Shopping/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /^Plan/ })).toBeNull();

    server.answerInstead = null;
    await click("Try again");
    await waitFor(() => expect(rows()).toEqual(["Plan", "Shopping"]));
  });
});

describe("a new page", () => {
  const takesInput = () => title().closest("[inert]") === null;

  /** Holds the answer to "New page" until the test wants to go on. */
  function holdAnswer(other?: Response): () => void {
    let goOn = () => {};
    const answer = new Promise<Response | undefined>((resolve) => {
      goOn = () => resolve(other);
    });
    server.answerInstead = (request) => (request === "POST /api/pages" ? answer : undefined);
    return () => goOn();
  }

  it("keeps typing out of the page before it, and starts with its title", async () => {
    await open(await addPage("Plan"));
    const answer = holdAnswer();
    await click("New page");
    await waitFor(() => expect(takesInput()).toBe(false));
    expect(title().value).toBe("Plan");

    answer();
    await waitFor(() => expect(title().value).toBe("Untitled"));
    expect(takesInput()).toBe(true);
    expect(document.activeElement).toBe(title());
    expect([title().selectionStart, title().selectionEnd]).toEqual([0, "Untitled".length]);

    fireEvent.change(title(), { target: { value: "Shopping" } });
    fireEvent.keyDown(title(), { key: "Enter" });
    expect(document.activeElement).toBe(text());
    await waitFor(async () =>
      expect((await api.listPages()).pages.map((page) => page.title)).toEqual(["Shopping", "Plan"]),
    );
  });

  it("gives the page before it back when there can't be a new one", async () => {
    await open(await addPage("Plan"));
    const answer = holdAnswer(Response.json({ error: "No" }, { status: 500 }));
    await click("New page");
    await waitFor(() => expect(takesInput()).toBe(false));
    answer();
    await waitFor(() => expect(takesInput()).toBe(true));
    expect(title().value).toBe("Plan");
  });

  it("can start with a template, which someone can also make and delete", async () => {
    await open(await addPage("Plan", "## Goal"));
    await pick("More actions", "Save as a template...");
    const dialog = screen.getByRole("dialog", { name: "Save as a template" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "My plan" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("Saved the template “My plan”");

    await click("New page");
    await click("My plan");
    await waitFor(() => expect(title().value).toBe("My plan"));
    expect(text().value).toBe("## Goal");
    expect(screen.queryByText("Start with")).toBeNull();

    await click("New page");
    await click("Your templates...");
    const templates = within(screen.getByRole("dialog", { name: "Your templates" }));
    fireEvent.click(templates.getByRole("button", { name: 'Delete the template "My plan"' }));
    fireEvent.click(await templates.findByRole("button", { name: "Undo" }));
    await templates.findByRole("button", { name: 'Delete the template "My plan"' });
    fireEvent.click(templates.getByRole("button", { name: "Done" }));
    await click("Meeting notes");
    await waitFor(() => expect(title().value).toBe("Meeting · Tue, Dec 22"));
  });
});

describe("a page", () => {
  it("saves by itself, and its title once someone is done with it", async () => {
    const plan = await addPage("Plan", "One");
    await open(plan);
    write("One, two");
    await screen.findByRole("button", { name: "Saving..." });
    await screen.findByRole("button", { name: /^Edited today at/ });
    expect(await saved(plan)).toMatchObject({ contentMd: "One, two" });

    rename("Better plan");
    await waitFor(async () => expect((await saved(plan)).title).toBe("Better plan"));
    rename("  ");
    await waitFor(() => expect(title().value).toBe("Better plan"));
    fireEvent.change(title(), { target: { value: "Oops" } });
    fireEvent.keyDown(title(), { key: "Escape" });
    await waitFor(() => expect(title().value).toBe("Better plan"));
  });

  it("takes the links to it along when it gets another title", async () => {
    const plan = await addPage("Plan");
    const shop = await addPage("Shopping", "For the [[Plan]]");
    await api.createItem({ title: "Call", description: "See [[Plan]]" });
    await open(plan);
    const mentions = await screen.findByRole("region", { name: "Mentioned in" });
    expect(within(mentions).getByRole("button", { name: /^Shopping/ }).textContent).toBe(
      "ShoppingFor the Plan",
    );

    rename("Better plan");
    await screen.findByText("Renamed, and updated the links to it in 2 places");
    expect((await saved(shop)).contentMd).toBe("For the [[Better plan]]");
    await click("Undo");
    await waitFor(async () => expect((await saved(shop)).contentMd).toBe("For the [[Plan]]"));

    // No link can have these letters, so it can't follow
    await refresh();
    rename("Plan #2");
    await screen.findByText(/^Links to this page still have its old title/);
    expect((await saved(shop)).contentMd).toBe("For the [[Plan]]");
  });

  it("shows what each version changed, and goes back to one", async () => {
    const plan = await addPage("Plan", "Flour\nSugar\nSalt\nYeast\nMilk");
    await server.asAgent("codex", "POST", "/api/commands/pages.update", {
      id: plan.id,
      contentMd: "Flour\nSugar\nSalt\nYeast\nOat milk",
    });
    await open(await saved(plan));
    await screen.findByRole("button", { name: /^Edited by Codex today at/ });
    write("Flour");
    await pick("More actions", "Versions"); // What isn't saved yet becomes a version too

    const dialog = within(await screen.findByRole("dialog", { name: "Versions" }));
    const changes = await dialog.findByRole("region", { name: "What this version changed" });
    const lines = (selector: string) =>
      [...changes.querySelectorAll(selector)].map((line) => line.textContent);
    await waitFor(() => expect(lines("del")).toEqual(["−Sugar", "−Salt", "−Yeast", "−Oat milk"]));
    expect(dialog.queryByRole("button", { name: "Go back to this version" })).toBeNull();

    fireEvent.click(dialog.getByRole("button", { name: /Codex$/ }));
    expect([lines("del"), lines("ins")]).toEqual([["−Milk"], ["+Oat milk"]]);
    expect(changes.textContent).not.toContain("Flour");
    fireEvent.click(within(changes).getByRole("button", { name: "2 lines without changes" }));
    expect(changes.textContent).toContain("Flour");

    fireEvent.click(dialog.getByRole("button", { name: "Go back to this version" }));
    await screen.findByText("Went back to an earlier version");
    expect(text().value).toBe("Flour\nSugar\nSalt\nYeast\nOat milk");
    await click("Undo");
    await waitFor(async () => expect((await saved(plan)).contentMd).toBe("Flour"));
    await refresh();
    await waitFor(() => expect(text().value).toBe("Flour"));
  });

  it("brings together what you and an agent write at the same time", async () => {
    const plan = await addPage("Plan", "Flour\n\nSugar");
    await open(plan);
    write("Flour\n\nBrown sugar");
    await server.asAgent("codex", "POST", "/api/commands/pages.update", {
      id: plan.id,
      contentMd: "Rye flour\n\nSugar",
    });
    await waitFor(() => expect(text().value).toBe("Rye flour\n\nBrown sugar"));
    await waitFor(async () =>
      expect((await saved(plan)).contentMd).toBe("Rye flour\n\nBrown sugar"),
    );
  });

  it("asks which lines to keep when both have changed the same ones", async () => {
    const plan = await addPage("Plan", "Sugar");
    await open(plan);
    write("Brown sugar");
    await server.asAgent("codex", "POST", "/api/commands/pages.update", {
      id: plan.id,
      contentMd: "Honey",
    });
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Codex has changed the same lines as you.",
    );
    expect(button("Not saved")).toBeTruthy();
    await click("Choose...");
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("region", { name: "You wrote" }).textContent).toBe(
      "You wroteBrown sugar",
    );
    expect(dialog.getByRole("region", { name: "Codex wrote" }).textContent).toBe(
      "Codex wroteHoney",
    );
    fireEvent.click(dialog.getByRole("button", { name: "Use the ones by Codex" }));
    await waitFor(() => expect(text().value).toBe("Honey"));
    expect(screen.queryByRole("alert")).toBeNull();
    const { revisions } = await api.listPageRevisions(plan.id);
    expect(revisions.map(({ contentMd }) => contentMd)).toContain("Brown sugar");
  });

  it("says when something isn't saved, also after someone has left the page", async () => {
    const plan = await addPage("Plan", "Sugar");
    await addPage("Shopping");
    await open(plan);
    server.answerInstead = (request) =>
      request.startsWith("PATCH")
        ? Response.json({ error: "The page is too long." }, { status: 413 })
        : undefined;
    write("A lot of sugar");
    const problem = await screen.findByRole("alert");
    expect(problem.textContent).toContain("Not saved. The page is too long.");
    expect(button("Not saved")).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: /^Shopping/ }));
    await waitFor(() => expect(title().value).toBe("Shopping"));
    await screen.findByText("Could not save “Plan”. The page is too long.");
    server.answerInstead = null;
    await click("Try again");
    await waitFor(async () => expect((await saved(plan)).contentMd).toBe("A lot of sugar"));
  });

  it("comes back after it was deleted, and makes room for the next one", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(700);
    await addPage("Recipes");
    const plan = await addPage("Plan", "Sugar");
    await addPage("Shopping");
    await open(plan);
    write("Brown sugar");
    await pick("More actions", "Delete");
    await waitFor(() => expect(title().value).toBe("Recipes"));
    expect(rows()).toEqual(["Shopping", "Recipes"]);
    await click("Undo");
    await waitFor(async () => expect((await saved(plan)).contentMd).toBe("Brown sugar"));
    cleanup();

    await api.deletePage(plan.id);
    await open();
    act(() => shown.history.push(`/pages?page=${plan.id}`));
    await screen.findByText(/^This page was deleted\./);
    expect(screen.getByRole("link", { name: "trash" }).getAttribute("href")).toBe(
      "/activity?section=trash",
    );
  });

  it("can be copied, downloaded and kept in the sidebar", async () => {
    await open(await addPage("Plan für März!", "Sugar"));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await pick("More actions", "Copy as Markdown");
    await screen.findByText("Copied the page as Markdown");
    expect(writeText).toHaveBeenCalledWith("Sugar");

    let file: { name: string; content: Blob } | undefined;
    let content = new Blob();
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      content = blob as Blob;
      return "blob:page";
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      file = { name: this.download, content };
    });
    await pick("More actions", "Download");
    expect(file?.name).toBe("plan-für-märz.md");
    expect(await file?.content.text()).toBe("Sugar");

    await click("Keep in the sidebar");
    await screen.findByText("The page is in the sidebar now");
    expect((await api.getBootstrap(TODAY)).pins).toMatchObject([{ title: "Plan für März!" }]);

    await pick("More actions", "Duplicate");
    await waitFor(() => expect(title().value).toBe("Plan für März! (copy)"));
    expect(text().value).toBe("Sugar");
    await click("Undo");
    await waitFor(async () => expect((await api.listPages()).pages).toHaveLength(1));
  });

  it("can belong to an item, and to another Space", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    const { item } = await api.createItem({ title: "Open the shop", spaceId: space.id });
    const plan = await addPage("Plan");
    await open(plan);
    await pick("Space: No Space", "Bakery");
    await screen.findByRole("button", { name: "Space: Bakery" });
    expect((await saved(plan)).spaceId).toBe(space.id);

    await pick("More actions", "Link to an item...");
    const dialog = within(screen.getByRole("dialog", { name: "Link to an item" }));
    fireEvent.click(await dialog.findByRole("button", { name: "Open the shop" }));
    await click("Belongs to Open the shop");
    expect(openItem).toHaveBeenCalledWith(item.id);

    await pick("More actions", "Change the linked item...");
    await click("Remove the link");
    await waitFor(async () => expect((await saved(plan)).linkedItemId).toBeNull());
  });

  it("omits No Space in per_space Pages mode and navigates and refreshes lists when moving pages between Spaces", async () => {
    const alpha = (await api.createSpace({ name: "Alpha", template: "project" })).space;
    const beta = (await api.createSpace({ name: "Beta", template: "project" })).space;
    await api.setModule("pages", { globalMode: "per_space" });
    await api.setModule("pages", { spaceId: alpha.id, enabled: true });
    await api.setModule("pages", { spaceId: beta.id, enabled: true });

    const spec = await addPage("Architecture Spec", "Details", alpha.id);
    await open(spec, alpha.id);
    await waitFor(() => expect(rows()).toEqual(["Architecture Spec"]));

    // Space menu omits "No Space" when pages is in per_space mode
    await click("Space: Alpha");
    const menu = within(screen.getByRole("menu"));
    expect(menu.queryByText("No Space")).toBeNull();
    expect(menu.getByText("Alpha")).toBeTruthy();
    fireEvent.click(menu.getByText("Beta"));

    // Page moves cleanly to Beta, URL switches to Beta's Pages tab, and Alpha's list no longer shows it
    await waitFor(async () => expect((await saved(spec)).spaceId).toBe(beta.id));
    await waitFor(() => expect(address()).toBe(`/s/beta?view=pages&page=${spec.id}`));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /^Architecture Spec/ })).toBeNull(),
    );
  });

  it("navigates to /s/<slug>?view=pages or /pages when moving a page out of a Space tab in global Pages mode", async () => {
    const alpha = (await api.createSpace({ name: "Alpha", template: "project" })).space;
    const beta = (await api.createSpace({ name: "Beta", template: "project" })).space;

    const noteA = await addPage("Alpha Note", "Text", alpha.id);
    await open(noteA, alpha.id);

    // Global enabled mode offers No Space and navigates Space A -> Space B cleanly
    await click("Space: Alpha");
    const menu = within(screen.getByRole("menu"));
    expect(menu.getByText("No Space")).toBeTruthy();
    fireEvent.click(menu.getByText("Beta"));

    await waitFor(async () => expect((await saved(noteA)).spaceId).toBe(beta.id));
    await waitFor(() => expect(address()).toBe(`/s/beta?view=pages&page=${noteA.id}`));

    // Moving Space B -> No Space from Space B's tab navigates to /pages?page=<id>
    cleanup();
    await open(await saved(noteA), beta.id);
    await pick("Space: Beta", "No Space");
    await waitFor(async () => expect((await saved(noteA)).spaceId).toBeNull());
    await waitFor(() => expect(address()).toBe(`/pages?page=${noteA.id}`));
  });

  it("has an outline as soon as there are two headings", async () => {
    await open(await addPage("Plan", "# Costs\n\nMuch\n\n## Rent\n\nMore"));
    await pick("Outline", "Rent");
    await waitFor(() => expect(document.activeElement).toBe(text()));
    expect(text().value.slice(0, text().selectionStart ?? 0)).toBe("# Costs\n\nMuch\n\n## Rent");
    write("# Costs");
    expect(screen.queryByRole("button", { name: "Outline" })).toBeNull();
  });

  it("scrolls to and highlights matching text instead of jumping to the top when opened from search", async () => {
    localStorage.setItem("b4-edit-markdown", "false");
    const longBody = Array.from({ length: 40 }, (_, i) =>
      i === 35
        ? "Step 36: wind the cuckoo clock above the counter."
        : `Step ${i + 1}: routine note.`,
    ).join("\n\n");
    const manual = await addPage("Manual", longBody);
    const { modules, spaces } = await api.getBootstrap(TODAY);
    const scrollTo = vi.fn();
    const scrollIntoView = vi.fn();
    Element.prototype.scrollTo = scrollTo;
    Element.prototype.scrollIntoView = scrollIntoView;

    shown = showAt(
      `/pages?page=${manual.id}&find=cuckoo`,
      <main>
        <PagesScreen modules={modules} spaces={spaces} pins={[]} onOpenItem={openItem} />
      </main>,
    );

    await waitFor(() => {
      const hit = document.querySelector(".b4-search-hit");
      expect(hit?.textContent).toBe("cuckoo");
    });
    // One-shot ?find= is consumed and cleared from the URL without triggering scrollTo({ top: 0 })
    await waitFor(() => expect(address()).not.toContain("find="));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    expect(document.querySelector(".b4-search-hit")?.textContent).toBe("cuckoo");

    // Switching to Markdown and back does not re-jump or yank scroll to the top
    scrollIntoView.mockClear();
    fireEvent.click(button("Markdown"));
    await screen.findByRole("textbox", { name: /, as Markdown$/ });
    fireEvent.click(button("Markdown"));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Manual" })).toBeTruthy());
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("removes an older page version from history after confirmation", async () => {
    const plan = await addPage("Plan", "Password plum-tart-4821");
    await server.asAgent("codex", "POST", "/api/commands/pages.update", {
      id: plan.id,
      contentMd: "Password is in the safe.",
    });
    await open({ ...plan, contentMd: "Password is in the safe." });

    await pick("More actions", "Versions");
    const versionsDialog = within(await screen.findByRole("dialog", { name: "Versions" }));
    const versionButtons = await versionsDialog.findAllByRole("button", { name: /You|Codex/ });
    expect(versionButtons.length).toBeGreaterThanOrEqual(2);
    // Select the older version (index 1)
    fireEvent.click(versionButtons[1] as HTMLElement);
    expect(versionsDialog.getByText(/plum-tart-4821/)).toBeTruthy();

    fireEvent.click(
      versionsDialog.getByRole("button", { name: "Remove this version from history" }),
    );
    const confirm = within(
      screen.getByRole("dialog", { name: "Remove this version from history?" }),
    );
    fireEvent.click(confirm.getByRole("button", { name: "Remove from history" }));

    await waitFor(() => expect(screen.queryByText(/plum-tart-4821/)).toBeNull());
    expect(screen.getByRole("status", { name: "Backup notice" }).textContent).toContain(
      "Removed that version from history.",
    );
  });

  it("shows a quiet notice when an agent has a waiting request for the open page (#267)", async () => {
    const { space } = await api.createSpace({ name: "Workshop", template: "project" });
    const doc = await addPage("Runbook", "Step 1", space.id);
    const { proposal } = (await server.asAgent("claude-code", "POST", "/api/proposals", {
      commandId: "pages.update",
      title: "Add rollback steps",
      spaceId: space.id,
      payload: { id: doc.id, contentMd: "Step 1\n\nStep 2" },
    })) as { proposal: { id: string } };

    await open(doc, space.id);
    const notice = await screen.findByRole("note");
    expect(notice.textContent).toContain('Claude Code asks: "Add rollback steps"');
    const look = within(notice).getByRole<HTMLAnchorElement>("link", { name: "Look at it" });
    expect(look.getAttribute("href")).toBe("/agents");

    await api.rejectProposal(proposal.id);
    await refresh();
    await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
  });

  it("shows a quiet word count that updates for selected text and opens Find and replace from the menu (#149)", async () => {
    const page = await addPage("Article", "The wild bees gather honey before autumn.");
    await open(page);

    expect(screen.getByText("7 words")).toBeTruthy();

    // Selecting part of the text counts the selection next to the total
    const box = text();
    const start = box.value.indexOf("wild bees gather");
    box.setSelectionRange(start, start + "wild bees gather".length);
    fireEvent.select(box);
    expect(screen.getByText("3 of 7 words")).toBeTruthy();

    // Collapsing selection returns to the whole page count
    box.setSelectionRange(0, 0);
    fireEvent.select(box);
    expect(screen.getByText("7 words")).toBeTruthy();

    // Emptying the page hides the word count quietly
    write("");
    expect(screen.queryByText(/\bwords?\b/)).toBeNull();

    // More actions menu opens Find and replace directly
    write("Beekeeper and beekeeper");
    expect(screen.getByText("3 words")).toBeTruthy();
    await pick("More actions", "Find and replace…");
    expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();
  });

  it("compares an old version with now, takes back a single part with Undo, and shows the full old text (#149)", async () => {
    const v1 = [
      "## Intro",
      "Original intro.",
      "",
      "## Second part",
      "Yesterday's stronger paragraph.",
      "",
      "## Closing",
      "See you in spring.",
    ].join("\n");
    const v2 = [
      "## Intro",
      "Updated intro today.",
      "",
      "## Second part",
      "Today's rushed rewrite.",
      "",
      "## Closing",
      "See you in spring.",
    ].join("\n");

    const article = await addPage("Bees v1", v1);
    await api.updatePage(article.id, { title: "Bees v2", contentMd: v2 });
    await open(await saved(article));

    await pick("More actions", "Versions");
    const dialog = within(await screen.findByRole("dialog", { name: "Versions" }));
    const versionButtons = await dialog.findAllByRole("button", { name: /You/ });
    // Pick the older version (v1)
    fireEvent.click(versionButtons[1] as HTMLElement);

    // Switch to "Full text" so the whole older version can be read and copied in parts
    fireEvent.click(dialog.getByRole("radio", { name: "Full text" }));
    const fullSection = dialog.getByRole("region", { name: "Full text of this version" });
    expect(fullSection.textContent).toContain("Bees v1");
    expect(fullSection.textContent).toContain("Yesterday's stronger paragraph.");
    expect(fullSection.textContent).toContain("See you in spring.");

    // Switch to "Different from now" to see what differs from today and take back ONLY part 2
    fireEvent.click(dialog.getByRole("radio", { name: "Different from now" }));
    const diffSection = dialog.getByRole("region", { name: "Different from now" });
    expect(diffSection.textContent).toContain("Updated intro today.");
    expect(diffSection.textContent).toContain("Yesterday's stronger paragraph.");

    // Buttons: title (0), first section hunk (1), second section hunk (2)
    const takeBackButtons = within(diffSection).getAllByRole("button", { name: "Take this back" });
    expect(takeBackButtons).toHaveLength(3);
    fireEvent.click(takeBackButtons[2] as HTMLElement);

    await waitFor(() =>
      expect(dialog.getByRole("status").textContent).toContain("Took that part back."),
    );
    const expectedMerged = [
      "## Intro",
      "Updated intro today.",
      "",
      "## Second part",
      "Yesterday's stronger paragraph.",
      "",
      "## Closing",
      "See you in spring.",
    ].join("\n");
    expect(text().value).toBe(expectedMerged);
    expect((await saved(article)).contentMd).toBe(expectedMerged);
    // Title and first section stayed as today's version
    expect((await saved(article)).title).toBe("Bees v2");

    // Inline Undo inside Versions reverts that partial restore cleanly
    fireEvent.click(dialog.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(text().value).toBe(v2));
    expect((await saved(article)).contentMd).toBe(v2);
  });

  it("preserves concurrent edits or aborts stale hunks, and never poisons TextDraft when version restore fails", async () => {
    const v1 = [
      "## First",
      "Old first.",
      "",
      "## Second",
      "Old second.",
      "",
      "## Third",
      "Same.",
    ].join("\n");
    const v2 = [
      "## First",
      "New first.",
      "",
      "## Second",
      "New second.",
      "",
      "## Third",
      "Same.",
    ].join("\n");
    const article = await addPage("Article", v1);
    await api.updatePage(article.id, { contentMd: v2 });
    await open(await saved(article));

    // 1. Concurrent server edit while Versions is open: PATCH with stale expectedVersion returns 409
    //    and leaves the live TextDraft clean (not overwritten, not stuck).
    await pick("More actions", "Versions");
    const dialog = within(await screen.findByRole("dialog", { name: "Versions" }));
    const versionButtons = await dialog.findAllByRole("button", { name: /You/ });
    fireEvent.click(versionButtons[1] as HTMLElement);
    fireEvent.click(dialog.getByRole("radio", { name: "Different from now" }));

    // Agent updates the server behind the open Versions dialog (bumping version)
    const agentContent = [
      "## First",
      "New first.",
      "",
      "## Second",
      "Agent edit.",
      "",
      "## Third",
      "Same.",
    ].join("\n");
    await server.asAgent("codex", "POST", "/api/commands/pages.update", {
      id: article.id,
      contentMd: agentContent,
    });

    // Attempting full goBackTo fails with 409 without poisoning the draft
    fireEvent.click(dialog.getByRole("button", { name: "Go back to this version" }));
    await waitFor(() =>
      expect(dialog.getByRole("alert").textContent).toContain("Could not go back to this version."),
    );
    // Live editor/draft is never poisoned with v1 or stuck in "Not saved"
    expect(text().value).not.toBe(v1);
    expect(screen.queryByRole("button", { name: "Not saved" })).toBeNull();
    // Refresh after 409 brings in the agent's text cleanly
    await waitFor(() => expect(text().value).toBe(agentContent));
    expect((await saved(article)).contentMd).toBe(agentContent);

    // 2. Failing server 500 during takeBackPart also leaves draft untouched & clean
    server.answerInstead = (request) =>
      request.startsWith("PATCH")
        ? Response.json({ error: "Disk error" }, { status: 500 })
        : undefined;
    const diffSection = dialog.getByRole("region", { name: "Different from now" });
    const takeBackBtns = within(diffSection).getAllByRole("button", { name: "Take this back" });
    fireEvent.click(takeBackBtns[0] as HTMLElement);
    await waitFor(() =>
      expect(dialog.getByRole("alert").textContent).toContain("Could not take that part back."),
    );
    expect(text().value).toBe(agentContent);
    expect(screen.queryByRole("button", { name: "Not saved" })).toBeNull();
    server.answerInstead = null;

    // Close Versions, make a local unsaved edit + concurrent agent edit, then test stale hunk abort
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    write(agentContent.replace("Same.", "User local line."));
    await pick("More actions", "Versions");
    const dialog2 = within(await screen.findByRole("dialog", { name: "Versions" }));
    const vButtons2 = await dialog2.findAllByRole("button", { name: /You/ });
    // Pick the original v1 version (last button)
    fireEvent.click(vButtons2.at(-1) as HTMLElement);
    fireEvent.click(dialog2.getByRole("radio", { name: "Different from now" }));
    const diff2 = dialog2.getByRole("region", { name: "Different from now" });
    // Edit the page locally to alter "## First" before taking back hunk 0 ("New first." -> "Old first.")
    // (draft.save() merges the concurrent edit into draft first, so hunk 0's lines no longer match!)
    await server.asAgent("codex", "POST", "/api/commands/pages.update", {
      id: article.id,
      contentMd: [
        "## First",
        "Changed again by agent.",
        "",
        "## Second",
        "Agent edit.",
        "",
        "## Third",
        "User local line.",
      ].join("\n"),
    });
    // Also queue a local non-conflicting change on ## Third so draft.save() loads & merges the agent's ## First change
    write(
      [
        "## First",
        "New first.",
        "",
        "## Second",
        "Agent edit.",
        "",
        "## Third",
        "User local line 2.",
      ].join("\n"),
    );
    // Hunk 0 expects "New first." on line 2, which draft.save() merges to "Changed again by agent."
    const staleButtons = within(diff2).getAllByRole("button", { name: "Take this back" });
    fireEvent.click(staleButtons[0] as HTMLElement);
    await waitFor(() =>
      expect(dialog2.getByRole("alert").textContent).toContain("Those lines changed"),
    );
    expect((await saved(article)).contentMd).toContain("Changed again by agent.");
    expect((await saved(article)).contentMd).toContain("User local line 2.");
  });

  it("shows a clean empty state instead of hanging on Loading... when a page has no saved versions", async () => {
    const emptyRevPage = await addPage("Empty revisions", "Hello");
    await open(emptyRevPage);
    vi.spyOn(api, "listPageRevisions").mockResolvedValueOnce({ revisions: [] });

    await pick("More actions", "Versions");
    const dialog = within(await screen.findByRole("dialog", { name: "Versions" }));
    await dialog.findByText("There are no saved versions yet.");
    expect(dialog.queryByText("Loading...")).toBeNull();
  });
});
