import { formatItemMention } from "@b4work/contracts/itemMentions";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageEditor, type PageEditorProps } from "../editor/PageEditor.tsx";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { PagesScreen } from "../modules/pages/PagesView.tsx";
import { makeItem, makePage, makeSpace, show, TODAY } from "./fixtures.tsx";
import { type } from "./openPages.ts";
import { openPanel, textbox } from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

describe("item mentions in the editor", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  function EditorScreen({ start, ...props }: Partial<PageEditorProps> & { start: string }) {
    const [text, setText] = useState(start);
    return <PageEditor label="Page" todayKey={TODAY} value={text} onChange={setText} {...props} />;
  }

  const formatted = () => screen.getByRole("textbox", { name: "Page" });
  const inText = (change: (page: { editor: Editor }) => void) =>
    act(() => change(formatted() as HTMLElement & { editor: Editor }));
  async function typeInText(text: string) {
    inText(({ editor }) => editor.commands.focus());
    await waitFor(() => expect(document.activeElement).toBe(formatted()));
    inText((page) => type(page, text));
  }

  it("suggests both items and pages on [[ with Space and Done badge, and inserts readable item mentions", async () => {
    const roof = makeSpace("roof", "Roof");
    const meeting = makePage("Meeting with the roofer", { spaceId: roof.space.id });
    const openTiles = makeItem("Order the tiles", {
      id: "2a1ced57-1111-4000-8000-000000000001",
      spaceId: roof.space.id,
    });
    const doneQuote = makeItem("Order samples", {
      id: "9f8e7d6c-2222-4000-8000-000000000002",
      spaceId: roof.space.id,
      completedAt: "2026-12-21T10:00:00.000Z",
    });

    vi.spyOn(api, "listPages").mockResolvedValue({ pages: [meeting] });
    vi.spyOn(api, "listItems").mockResolvedValue({
      items: [openTiles, doneQuote],
      total: 2,
      hasMore: false,
      subtaskCounts: {},
    });
    const changed = vi.fn();

    show(
      <EditorScreen
        start="First "
        spaces={[roof]}
        spaceId={roof.space.id}
        onChange={changed}
        onOpenPage={vi.fn()}
        onOpenItem={vi.fn()}
      />,
    );

    await typeInText("[[Order");
    const listbox = await screen.findByRole("listbox", { name: "Pages and items" });
    const tilesOption = await within(listbox).findByRole("option", { name: /Order the tiles/ });
    expect(tilesOption.textContent).toContain("Roof");

    const doneOption = within(listbox).getByRole("option", { name: /Order samples/ });
    expect(doneOption.textContent).toContain("Roof");
    expect(doneOption.textContent).toContain("Done");

    const pageOption = within(listbox).getByRole("option", { name: /Meeting with the roofer/ });
    expect(pageOption.textContent).toContain("Page");

    fireEvent.click(tilesOption);
    expect(changed).toHaveBeenLastCalledWith(
      `First [Order the tiles](b4work://item/${openTiles.id})`,
    );
  });

  it("offers Insert -> Link to an item alongside Link to a page and inserts the picked item", async () => {
    const roof = makeSpace("roof", "Roof");
    const quote = makeItem("Ask for a second quote", {
      id: "2a1ced57-1111-4000-8000-000000000001",
      spaceId: roof.space.id,
    });
    vi.spyOn(api, "listItems").mockResolvedValue({
      items: [quote],
      total: 1,
      hasMore: false,
      subtaskCounts: {},
    });
    const changed = vi.fn();

    show(
      <EditorScreen
        start="See "
        spaces={[roof]}
        spaceId={roof.space.id}
        onChange={changed}
        onOpenPage={vi.fn()}
        onOpenItem={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Link to a page")).toBeTruthy();
    fireEvent.click(within(menu).getByText("Link to an item"));

    const dialog = await screen.findByRole("dialog", { name: "Link to an item" });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Ask for a second quote/ }));

    expect(changed).toHaveBeenLastCalledWith(
      `See [Ask for a second quote](b4work://item/${quote.id})`,
    );
  });

  it("syncs a checklist line checkbox and count with its linked item in both directions", async () => {
    const quoteId = "2a1ced57-1111-4000-8000-000000000001";
    let completedAt: string | null = "2026-12-21T10:00:00.000Z";
    vi.spyOn(api, "listItems").mockImplementation(async () => ({
      items: [makeItem("Ask for a second quote", { id: quoteId, completedAt })],
      total: 1,
      hasMore: false,
      subtaskCounts: {},
    }));
    const onToggleItem = vi.fn((item) => {
      completedAt = item.completedAt ? null : "2026-12-22T12:00:00.000Z";
    });

    const start = `- [ ] Ask for a second quote [Ask for a second quote](b4work://item/${quoteId})\n- [ ] Order samples`;
    show(<EditorScreen start={start} onOpenItem={vi.fn()} onToggleItem={onToggleItem} />);

    // Even though Markdown started as `- [ ]`, the completed linked item ticks the box, count, and Markdown
    const box = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Ask for a second quote",
    });
    await waitFor(() => expect(box.checked).toBe(true));
    expect(screen.getByText("1 of 2 done")).toBeTruthy();
    // Authoritative itemSync must NOT trigger an echo loop on onToggleItem
    expect(onToggleItem).not.toHaveBeenCalled();

    // Clicking the checkbox unticks it and toggles the linked item!
    fireEvent.click(box);
    await waitFor(() => expect(onToggleItem).toHaveBeenCalledOnce());
    expect(onToggleItem.mock.calls[0]?.[0]?.id).toBe(quoteId);
  });

  it("fetches via api.getItem and applies early checklist toggles while linkedItems is still loading", async () => {
    const quoteId = "2a1ced57-1111-4000-8000-000000000001";
    const quote = makeItem("Ask for a second quote", { id: quoteId, completedAt: null });
    let resolveList!: (value: Awaited<ReturnType<typeof api.listItems>>) => void;
    vi.spyOn(api, "listItems").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );
    const getItemSpy = vi.spyOn(api, "getItem").mockResolvedValue({
      item: quote,
      subtasks: [],
      parent: null,
    });
    const onToggleItem = vi.fn();

    const start = `- [ ] Ask for a second quote [Ask for a second quote](b4work://item/${quoteId})`;
    show(<EditorScreen start={start} onOpenItem={vi.fn()} onToggleItem={onToggleItem} />);

    // Click immediately before listItems resolves
    const box = screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Ask for a second quote",
    });
    fireEvent.click(box);

    await waitFor(() => expect(getItemSpy).toHaveBeenCalledExactlyOnceWith(quoteId));
    await waitFor(() => expect(onToggleItem).toHaveBeenCalledExactlyOnceWith(quote));
    resolveList({ items: [quote], total: 1, hasMore: false, subtaskCounts: {} });
  });
});

describe("item mentions end-to-end with real server", () => {
  let server: RealServer;
  const onOpenItem = vi.fn();

  beforeEach(async () => {
    server = await startServer();
    window.localStorage.setItem("b4-edit-markdown", "false");
    onOpenItem.mockReset();
  });

  afterEach(async () => {
    cleanup();
    await server.stop();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("asks 'Make a page, or link to the item?' when clicking [[Order the tiles]] and an item matches", async () => {
    const { space: roof } = await api.createSpace({ name: "Roof", template: "project" });
    const { item: tiles } = await api.createItem({
      spaceId: roof.id,
      title: "Order the tiles",
    });
    const { page: meeting } = await api.createPage({
      spaceId: roof.id,
      title: "Meeting with the roofer",
      contentMd: "Remember [[Order the tiles]] soon.",
    });

    const { modules, spaces, pins } = await api.getBootstrap(TODAY);
    showAt(
      `/pages?page=${meeting.id}`,
      <PagesScreen modules={modules} spaces={spaces} pins={pins ?? []} onOpenItem={onOpenItem} />,
    );

    const clickWikiLink = async (label: string) => {
      const box = await screen.findByRole("textbox", { name: label });
      const { view } = (box as HTMLElement & { editor: Editor }).editor;
      const link = await waitFor(() => {
        const found = view.dom.querySelector("a[data-page]");
        if (!found) throw new Error("Expected page link");
        return found;
      });
      const event = new MouseEvent("click", { bubbles: true, button: 0 });
      Object.defineProperty(event, "target", { value: link });
      act(() => {
        view.someProp("handleClick", (handle) => handle(view, 1, event));
      });
    };

    await clickWikiLink("Meeting with the roofer");

    const dialog = await screen.findByRole("dialog", {
      name: "Make a page, or link to the item?",
    });
    expect(dialog.textContent).toContain("Order the tiles");
    expect(dialog.textContent).toContain("Roof");

    // Pick "Link to the item": rewrites [[Order the tiles]] to an item mention, opens item, no new page!
    fireEvent.click(within(dialog).getByRole("button", { name: "Link to the item" }));
    expect(onOpenItem).toHaveBeenCalledExactlyOnceWith(tiles.id);
    await waitFor(async () => {
      const updated = (await api.getPage(meeting.id)).page;
      expect(updated.contentMd).toBe(`Remember [Order the tiles](b4work://item/${tiles.id}) soon.`);
    });
    expect((await api.listPages()).pages.map((p) => p.title)).toEqual(["Meeting with the roofer"]);

    // Now test choosing "Make a page" on a second page mentioning the same item
    const { page: meetingTwo } = await api.createPage({
      spaceId: roof.id,
      title: "Meeting two",
      contentMd: "Check [[Order the tiles]].",
    });
    cleanup();
    showAt(
      `/pages?page=${meetingTwo.id}`,
      <PagesScreen modules={modules} spaces={spaces} pins={pins ?? []} onOpenItem={onOpenItem} />,
    );
    await clickWikiLink("Meeting two");
    const secondDialog = await screen.findByRole("dialog", {
      name: "Make a page, or link to the item?",
    });
    fireEvent.click(within(secondDialog).getByRole("button", { name: "Make a page" }));
    await waitFor(async () => {
      expect((await api.listPages()).pages.map((p) => p.title)).toContain("Order the tiles");
    });
  });

  it("shows 'Mentioned in' backlinks on OpenItem and supports [[ autocomplete in comments", async () => {
    const { space: roof } = await api.createSpace({ name: "Roof", template: "project" });
    const { item: quote } = await api.createItem({
      spaceId: roof.id,
      title: "Ask for a second quote",
    });
    const { item: tiles } = await api.createItem({
      spaceId: roof.id,
      title: "Order the tiles",
      description: `First ${formatItemMention(quote.title, quote.id)}, then these.`,
    });
    const { item: gutters } = await api.createItem({
      spaceId: roof.id,
      title: "Clean the gutters",
    });
    await api.addItemComment(gutters.id, {
      kind: "note",
      body: `After \`task:${quote.id.slice(0, 8)}\` is settled.`,
    });
    await api.createPage({
      spaceId: roof.id,
      title: "Meeting with the roofer",
      contentMd: `- [ ] ${formatItemMention(quote.title, quote.id)}`,
    });

    await openPanel(quote.id);

    // 1. OpenItem displays "Mentioned in" with page, item notes, and comment's parent item
    const mentions = await screen.findByRole("region", { name: "Mentioned in" });
    expect(within(mentions).getByRole("button", { name: /Meeting with the roofer/ })).toBeTruthy();
    expect(within(mentions).getByRole("button", { name: /Order the tiles/ })).toBeTruthy();
    const guttersBtn = within(mentions).getByRole("button", { name: /Clean the gutters/ });
    expect(guttersBtn.textContent).toContain("Ask for a second quote");

    // 2. Typing [[ in the comment box suggests both pages and items with Space name
    const commentBox = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Write a comment",
    });
    commentBox.focus();
    fireEvent.change(commentBox, { target: { value: "See [[Order" } });
    commentBox.setSelectionRange("See [[Order".length, "See [[Order".length);
    fireEvent.select(commentBox);

    const list = await screen.findByRole("listbox", { name: "Pages and items" });
    expect(commentBox.getAttribute("aria-expanded")).toBe("true");
    expect(commentBox.getAttribute("aria-controls")).toBe(list.id);
    expect(commentBox.getAttribute("aria-activedescendant")).toBeTruthy();
    const tilesOpt = await within(list).findByRole("option", { name: /Order the tiles/ });
    expect(tilesOpt.textContent).toContain("Roof");
    fireEvent.click(tilesOpt);

    expect(commentBox.value).toBe(`See [Order the tiles](b4work://item/${tiles.id}) `);

    // 3. Clicking a backlink opens the mentioning item directly
    fireEvent.click(guttersBtn);
    await waitFor(() => expect(textbox("Item title").value).toBe("Clean the gutters"));
  });

  it("keeps a page checklist checkbox and toolbar count synced with a live item on the server", async () => {
    const { space: roof } = await api.createSpace({ name: "Roof", template: "project" });
    const { item: quote } = await api.createItem({
      spaceId: roof.id,
      title: "Ask for a second quote",
    });
    const { page: meeting } = await api.createPage({
      spaceId: roof.id,
      title: "Meeting with the roofer",
      contentMd: `- [ ] Ask for a second quote ${formatItemMention(quote.title, quote.id)}`,
    });

    const { modules, spaces, pins } = await api.getBootstrap(TODAY);
    const shown = showAt(
      `/pages?page=${meeting.id}`,
      <PagesScreen modules={modules} spaces={spaces} pins={pins ?? []} onOpenItem={onOpenItem} />,
    );

    const box = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: "Ask for a second quote",
    });
    expect(box.checked).toBe(false);
    expect(screen.getByText("0 of 1 done")).toBeTruthy();

    // Complete the item externally (e.g. from Today or Item panel) -> page checkbox, count, AND saved Markdown follow
    await api.updateItem(quote.id, { completedAt: "2026-12-22T15:00:00.000Z" });
    await act(async () => {
      await shown.client.invalidateQueries();
    });
    await waitFor(() => expect(box.checked).toBe(true));
    expect(screen.getByText("1 of 1 done")).toBeTruthy();
    await waitFor(async () => {
      const updatedPage = (await api.getPage(meeting.id)).page;
      expect(updatedPage.contentMd).toBe(
        `- [x] Ask for a second quote ${formatItemMention(quote.title, quote.id)}`,
      );
    });

    // Unticking the checkbox on the page reopens the linked item on the server
    fireEvent.click(box);
    await waitFor(async () => {
      const latest = (await api.getItem(quote.id)).item;
      expect(latest.completedAt).toBeNull();
    });
    expect(screen.getByText("0 of 1 done")).toBeTruthy();

    // Pressing Cmd+Z (editor undo) reconciles the linked item back to completed AND keeps DOM/Markdown synced
    const editorEl = screen.getByRole("textbox", {
      name: "Meeting with the roofer",
    }) as HTMLElement & {
      editor: Editor;
    };
    act(() => {
      editorEl.editor.commands.undo();
    });
    await waitFor(() => expect(box.checked).toBe(true));
    await waitFor(async () => {
      const latest = (await api.getItem(quote.id)).item;
      expect(latest.completedAt).not.toBeNull();
    });
    await waitFor(async () => {
      const updatedPage = (await api.getPage(meeting.id)).page;
      expect(updatedPage.contentMd).toBe(
        `- [x] Ask for a second quote ${formatItemMention(quote.title, quote.id)}`,
      );
    });
  });
});
