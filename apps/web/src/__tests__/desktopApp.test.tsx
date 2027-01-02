import { getLocalDateKey } from "@b4work/contracts/date";
import type {
  DesktopApp,
  DesktopCommand,
  DesktopFindResult,
  DesktopSettings,
} from "@b4work/contracts/desktop";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { setTheme } from "../lib/theme.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { createAppRouter } from "../router.tsx";
import { DesktopCards } from "../settings/DesktopCards.tsx";
import "../shell/AddWindow.tsx"; // Otherwise the first test waits for it
import { show } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;
/** Streams of changes that a page listens to. */
let streams: number;
/** What the app does for a page, without a window or a menu bar. */
let app: { [Name in keyof DesktopApp]: ReturnType<typeof vi.fn<DesktopApp[Name]>> };
let settings: DesktopSettings;
/** What the app asks for, as when someone chooses something in a menu. */
let choose: (command: DesktopCommand) => void;
/** Live match counts reported back from Electron's findInPage. */
let reportFind: (result: DesktopFindResult) => void;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  streams = 0;
  vi.stubGlobal(
    "EventSource",
    class {
      constructor() {
        streams += 1;
      }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  );

  settings = {
    atLogin: "off",
    addKeys: "Control+Command+B",
    areAddKeysTaken: false,
    menuBarBadge: "waiting",
  };
  app = {
    showWindow: vi.fn(async () => {}),
    showCount: vi.fn(async () => {}),
    updateMenuBar: vi.fn(async () => {}),
    setTheme: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    renewSession: vi.fn(async () => false),
    readSettings: vi.fn(async () => settings),
    changeSettings: vi.fn(async ({ opensAtLogin, addKeys, menuBarBadge }) => {
      if (opensAtLogin !== undefined) settings = { ...settings, atLogin: "on" };
      if (addKeys !== undefined) settings = { ...settings, addKeys };
      if (menuBarBadge !== undefined) settings = { ...settings, menuBarBadge };
      return settings;
    }),
    closeAddWindow: vi.fn(async () => {}),
    openItem: vi.fn(async () => {}),
    findInPage: vi.fn(async () => {}),
    stopFindInPage: vi.fn(async () => {}),
    pickFolder: vi.fn(async () => null),
    onCommand: vi.fn((listener) => {
      choose = (command) => act(() => listener(command));
      return () => {};
    }),
    onFindResult: vi.fn((listener) => {
      reportFind = (result) => act(() => listener(result));
      return () => {};
    }),
  };
  window.b4workDesktop = app;
});

afterEach(async () => {
  cleanup();
  window.b4workDesktop = undefined;
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  await server.stop();
  resetItemMutationStateForTests();
});

/** Opens B4Work at an address, with everything that a window of it has. */
function open(address: string) {
  window.history.replaceState(null, "", address);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <RouterProvider router={createAppRouter()} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("the small window for a new item", () => {
  const field = () => screen.findByRole<HTMLInputElement>("combobox", { name: "Add an item" });
  const type = async (text: string) => fireEvent.change(await field(), { target: { value: text } });
  const press = async (key: string) => fireEvent.keyDown(await field(), { key });
  const titles = async () => (await api.listItems()).items.map(({ title }) => title);

  it("adds an item, goes away, and is empty the next time", async () => {
    open("/add");
    await type("Water the plants tomorrow");
    await screen.findByRole("option", { name: /for tomorrow/ });
    await press("Enter");
    await waitFor(() => expect(app.closeAddWindow).toHaveBeenCalledOnce());
    expect(await titles()).toEqual(["Water the plants"]);
    await waitFor(async () => expect((await field()).value).toBe(""));
  });

  it("has nothing else in it, and leaves listening to the usual window", async () => {
    open("/add");
    await field();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(app.showCount).not.toHaveBeenCalled();
    expect(streams).toBe(0);
  });

  it("forgets a text that someone gives up", async () => {
    open("/add");
    await type("Something");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(app.closeAddWindow).toHaveBeenCalledOnce();
    expect((await field()).value).toBe("");
    expect(await titles()).toEqual([]);
  });

  it("opens an item that is there already in the usual window", async () => {
    const { item } = await api.createItem({ title: "Paint the fence" });
    open("/add");
    await type("paint fence");
    const found = await screen.findByRole("group", { name: "Already there" });
    fireEvent.click(within(found).getByRole("option", { name: /Paint the fence/ }));
    expect(app.openItem).toHaveBeenCalledWith(item.id);
    expect(app.closeAddWindow).toHaveBeenCalledOnce();
  });

  it("knows what has changed since it was open the last time", async () => {
    open("/add");
    await field();
    await api.createSpace({ name: "Garden", template: "project" });
    choose("add");
    await type("Water the plants #garden");
    await screen.findByRole("option", { name: /to Garden/ });
  });

  it("can start B4Work when it has stopped", async () => {
    server.answerInstead = () => new Response(null, { status: 503 });
    app.start.mockImplementation(async () => {
      server.answerInstead = null;
    });
    open("/add");
    await screen.findByText("B4Work doesn't answer right now.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await field();
  });

  it("asks for the first steps before it adds anything", async () => {
    await server.stop();
    server = await startServer();
    open("/add");
    await screen.findByText("Open B4Work first, and choose what you want to use it for.");
  });

  it("opens pre-filled from a b4work://add link without auto-saving until Enter (#108)", async () => {
    open("/add");
    await field();
    choose({
      add: {
        text: "How to oil teak",
        url: "https://example.com/garden/teak-table",
        notes: "Use two thin coats.",
      },
    });
    await waitFor(async () => expect((await field()).value).toBe("How to oil teak"));
    expect(screen.getByRole("link", { name: "example.com/garden/teak-table" })).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>("Notes").value).toBe("Use two thin coats.");
    // Nothing is saved until Enter
    expect(await titles()).toEqual([]);

    await press("Enter");
    await waitFor(() => expect(app.closeAddWindow).toHaveBeenCalledOnce());
    const { items } = await api.listItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "How to oil teak",
      description: "Use two thin coats.",
    });
    expect(items[0]?.meta.links).toEqual([
      expect.objectContaining({
        url: "https://example.com/garden/teak-table",
        title: "example.com/garden/teak-table",
      }),
    ]);
  });

  it("is only there in the app", async () => {
    window.b4workDesktop = undefined;
    open("/add");
    await screen.findByRole("navigation", { name: "Workspace navigation" });
    await waitFor(() => expect(window.location.pathname).toBe("/today"));
  });
});

describe("in a window of the desktop app", () => {
  it("the menus do the same as the keys", async () => {
    const { onOpenItem, where } = await openFrame("/today");
    choose("search");
    await screen.findByRole("dialog", { name: "Search" });
    choose("add"); // Another dialog is open
    expect(screen.queryByRole("dialog", { name: "Add an item" })).toBeNull();
    choose("search");
    expect(screen.queryByRole("dialog")).toBeNull();
    choose("add");
    await screen.findByRole("dialog", { name: "Add an item" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    choose("sidebar");
    screen.getByRole("button", { name: "Expand sidebar" });
    choose("settings");
    await waitFor(() => expect(where()).toBe("/settings"));
    choose({ item: "item-1" });
    expect(onOpenItem).toHaveBeenCalledWith("item-1");
  });

  it("opens a compact find bar on Find, steps with Find Next/Previous, and closes on Escape", async () => {
    await openFrame("/today");
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();

    choose("find");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    fireEvent.change(box, { target: { value: "cuckoo" } });
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: true, isNew: true });

    reportFind({ activeMatch: 1, matches: 3 });
    expect(screen.getByText("1/3")).toBeTruthy();

    choose("findNext");
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: true, isNew: false });

    choose("findPrevious");
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: false, isNew: false });

    fireEvent.keyDown(box, { key: "Enter" });
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: true, isNew: false });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(app.findInPage).toHaveBeenLastCalledWith("cuckoo", { forward: false, isNew: false });

    reportFind({ activeMatch: 0, matches: 0 });
    expect(screen.getByText("0/0")).toBeTruthy();

    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(app.stopFindInPage).toHaveBeenCalled();
  });

  it("focuses the find bar immediately on ⌘F, restores focus on Escape, and closes before an open item (#271)", async () => {
    const { item } = await api.createItem({ title: "Check focus order" });
    open(`/today?item=${item.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    const closeItem = within(panel).getByRole("button", { name: "Close the item" });
    closeItem.focus();
    expect(document.activeElement).toBe(closeItem);

    // Opening Find puts focus straight into the searchbox without waiting for an animation frame
    choose("find");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    expect(document.activeElement).toBe(box);

    // Typing and re-triggering Find after blurring re-focuses and selects the query
    fireEvent.change(box, { target: { value: "focus" } });
    closeItem.focus();
    expect(document.activeElement).toBe(closeItem);
    choose("find");
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe(0);
    expect(box.selectionEnd).toBe("focus".length);

    // Pressing Escape inside the find bar closes it, restores focus, and leaves the item open
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Item" })).toBeTruthy();
    expect(document.activeElement).toBe(closeItem);

    // Re-opening Find, clicking back onto the page, and pressing Escape closes ONLY the find bar
    choose("find");
    const reopenedBox = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    expect(document.activeElement).toBe(reopenedBox);
    reopenedBox.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Item" })).toBeTruthy();
    expect(document.activeElement).toBe(closeItem);

    // Second Escape closes the open item
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());
  });

  it("closes the find bar on Escape before clearing selected rows (#271)", async () => {
    const { space } = await api.createSpace({ name: "Find Test", template: "project" });
    await api.createItem({ spaceId: space.id, title: "Alpha row" });
    await api.createItem({ spaceId: space.id, title: "Beta row" });
    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Alpha row");

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("checkbox", { name: 'Select "Alpha row"' }));
    expect(screen.getByText("1 selected")).toBeTruthy();

    choose("find");
    const box = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find on page" });
    expect(document.activeElement).toBe(box);

    // Move focus out of the find bar (as after clicking the page) and press Escape
    box.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(screen.getByText("1 selected")).toBeTruthy();

    // Second Escape clears the selection
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it("asks the focused page editor first on Edit -> Find... before opening the app Find bar (#149)", async () => {
    const { page } = await api.createPage({
      title: "Bees",
      contentMd: "One beekeeper and another beekeeper",
    });
    open(`/pages?page=${page.id}`);
    const editorBox = await screen.findByRole("textbox", { name: "Bees" });
    editorBox.focus();

    // With focus inside the editor, Edit -> Find... opens the editor's Find & replace bar
    choose("find");
    const editorFind = await screen.findByRole("search", { name: "Find and replace" });
    expect(screen.queryByRole("searchbox", { name: "Find on page" })).toBeNull();
    expect(app.findInPage).not.toHaveBeenCalled();

    const findInput = within(editorFind).getByRole("searchbox", { name: "Find" });
    fireEvent.change(findInput, { target: { value: "beekeeper" } });
    expect(within(editorFind).getByText("1 of 2")).toBeTruthy();

    choose("findNext");
    expect(within(editorFind).getByText("2 of 2")).toBeTruthy();
    choose("findPrevious");
    expect(within(editorFind).getByText("1 of 2")).toBeTruthy();
    expect(app.findInPage).not.toHaveBeenCalled();

    // Close the editor bar, move focus outside the editor, and Edit -> Find... opens the app Find bar
    fireEvent.keyDown(findInput, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();
    const titleField = screen.getByRole("textbox", { name: "Page title" });
    titleField.focus();
    choose("find");
    expect(screen.getByRole("searchbox", { name: "Find on page" })).toBeTruthy();
  });

  it("routes Edit -> Undo/Redo to workspace history, TipTap, Markdown Find & Replace, or native inputs cleanly", async () => {
    const execCommand = vi.fn(() => true);
    const originalExecCommand = document.execCommand;
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
      writable: true,
    });
    try {
      const { item } = await api.createItem({ title: "Fix the hinge" });
      const { page } = await api.createPage({
        title: "Workshop Notes",
        contentMd: "alpha beta alpha",
      });
      open(`/pages?page=${page.id}`);
      const editorBox = await screen.findByRole("textbox", { name: "Workshop Notes" });

      // 1. Focus inside a plain text input delegates to native execCommand, NOT workspace undo
      const titleField = screen.getByRole("textbox", { name: "Page title" });
      titleField.focus();
      choose("undo");
      choose("redo");
      expect(execCommand).toHaveBeenNthCalledWith(1, "undo");
      expect(execCommand).toHaveBeenNthCalledWith(2, "redo");
      expect((await api.getItem(item.id)).item.title).toBe("Fix the hinge");

      // 2. Focus inside formatted TipTap editor runs TipTap undo/redo (via Replace all -> Undo -> Redo)
      editorBox.focus();
      choose("find");
      const editorFind = await screen.findByRole("search", { name: "Find and replace" });
      fireEvent.change(within(editorFind).getByRole("searchbox", { name: "Find" }), {
        target: { value: "alpha" },
      });
      fireEvent.change(within(editorFind).getByRole("textbox", { name: "Replace with" }), {
        target: { value: "gamma" },
      });
      fireEvent.click(within(editorFind).getByRole("button", { name: "Replace all" }));
      await waitFor(() => expect(editorBox.textContent).toContain("gamma beta gamma"));

      editorBox.focus();
      execCommand.mockClear();
      choose("undo");
      await waitFor(() => expect(editorBox.textContent).toContain("alpha beta alpha"));
      expect(execCommand).not.toHaveBeenCalled();

      choose("redo");
      await waitFor(() => expect(editorBox.textContent).toContain("gamma beta gamma"));
      expect(execCommand).not.toHaveBeenCalled();

      // 3. Markdown mode: Find & Replace undo/redo runs markdown-replace history; plain focus delegates to native
      fireEvent.click(screen.getByRole("button", { name: "Markdown" }));
      const mdTextarea = await screen.findByRole<HTMLTextAreaElement>("textbox", {
        name: "Workshop Notes, as Markdown",
      });
      const mdFind = await screen.findByRole("search", { name: "Find and replace" });
      fireEvent.change(within(mdFind).getByRole("searchbox", { name: "Find" }), {
        target: { value: "gamma" },
      });
      fireEvent.change(within(mdFind).getByRole("textbox", { name: "Replace with" }), {
        target: { value: "delta" },
      });
      fireEvent.click(within(mdFind).getByRole("button", { name: "Replace all" }));
      await waitFor(() => expect(mdTextarea.value).toBe("delta beta delta"));

      mdTextarea.focus();
      execCommand.mockClear();
      choose("undo");
      await waitFor(() => expect(mdTextarea.value).toBe("gamma beta gamma"));
      expect(execCommand).not.toHaveBeenCalled();

      // No more markdown-replace undo entries -> delegates to native execCommand without running workspace undo
      choose("undo");
      expect(execCommand).toHaveBeenCalledWith("undo");
      expect((await api.getItem(item.id)).item.title).toBe("Fix the hinge");

      // Redo restores the markdown-replace entry cleanly
      execCommand.mockClear();
      choose("redo");
      await waitFor(() => expect(mdTextarea.value).toBe("delta beta delta"));
      expect(execCommand).not.toHaveBeenCalled();

      // 4. Focus inside a modal's text input delegates to native execCommand; non-input modal blocks workspace undo
      choose("search");
      const searchDialog = await screen.findByRole("dialog", { name: "Search" });
      const searchInput = within(searchDialog).getByRole("combobox");
      searchInput.focus();
      execCommand.mockClear();
      choose("undo");
      expect(execCommand).toHaveBeenCalledWith("undo");

      const closeModalBtn = within(searchDialog).getByRole("button", { name: "Close" });
      closeModalBtn.focus();
      execCommand.mockClear();
      choose("undo");
      expect(execCommand).not.toHaveBeenCalled();
      expect((await api.getItem(item.id)).item.title).toBe("Fix the hinge");
      fireEvent.click(closeModalBtn);

      // 5. Focus outside text inputs runs workspace Undo / Redo (useUndoLast)
      await api.updateItem(item.id, { title: "Fix the garden hinge" });
      (document.activeElement as HTMLElement | null)?.blur?.();
      document.body.focus();
      choose("undo");
      await waitFor(async () =>
        expect((await api.getItem(item.id)).item.title).toBe("Fix the hinge"),
      );
      choose("redo");
      await waitFor(async () =>
        expect((await api.getItem(item.id)).item.title).toBe("Fix the garden hinge"),
      );
    } finally {
      Object.defineProperty(document, "execCommand", {
        value: originalExecCommand,
        configurable: true,
        writable: true,
      });
    }
  });

  it("asks the focused rich-text editor to open Link dialog on View -> Search (Cmd+K) when text is selected or cursor is in a link", async () => {
    const { page } = await api.createPage({
      title: "Links Page",
      contentMd: "Visit [Example](https://example.com) or select words here",
    });
    open(`/pages?page=${page.id}`);
    const editorBox = await screen.findByRole("textbox", { name: "Links Page" });
    editorBox.focus();

    const getSelectionRange = () => window.getSelection();

    // 1. Selected text inside formatted editor -> View -> Search opens Link dialog, NOT workspace Search
    const paragraph = editorBox.querySelector("p");
    expect(paragraph).toBeTruthy();
    const trailingText = paragraph?.lastChild;
    expect(trailingText?.nodeType).toBe(Node.TEXT_NODE);
    const selectRange = document.createRange();
    selectRange.setStart(trailingText as Node, 4);
    selectRange.setEnd(trailingText as Node, 10);
    getSelectionRange()?.removeAllRanges();
    getSelectionRange()?.addRange(selectRange);
    document.dispatchEvent(new Event("selectionchange"));

    await waitFor(() => {
      choose("search");
      expect(screen.getByRole("dialog", { name: "Add a link" })).toBeTruthy();
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a link" })).toBeNull());

    // 2. Cursor inside an existing link -> View -> Search opens Edit link dialog
    const anchor = editorBox.querySelector("a");
    expect(anchor?.firstChild).toBeTruthy();
    const linkRange = document.createRange();
    linkRange.setStart(anchor?.firstChild as Node, 2);
    linkRange.collapse(true);
    editorBox.focus();
    getSelectionRange()?.removeAllRanges();
    getSelectionRange()?.addRange(linkRange);
    document.dispatchEvent(new Event("selectionchange"));

    await waitFor(() => {
      choose("search");
      expect(screen.getByRole("dialog", { name: "Edit link" })).toBeTruthy();
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit link" })).toBeNull());

    // 3. Collapsed cursor outside any link -> View -> Search falls back to workspace Search
    const plainRange = document.createRange();
    plainRange.setStart(trailingText as Node, 5);
    plainRange.collapse(true);
    editorBox.focus();
    getSelectionRange()?.removeAllRanges();
    getSelectionRange()?.addRange(plainRange);
    document.dispatchEvent(new Event("selectionchange"));

    await waitFor(() => {
      choose("search");
      expect(screen.getByRole("dialog", { name: "Search" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());

    // 4. Focus outside the editor (Page title) -> View -> Search opens workspace Search
    const titleField = screen.getByRole("textbox", { name: "Page title" });
    titleField.focus();
    choose("search");
    await screen.findByRole("dialog", { name: "Search" });
  });

  it("the buttons of the window take the place of the name", async () => {
    await openFrame("/today");
    expect(screen.queryByText("B4Work")).toBeNull();
    cleanup();
    window.b4workDesktop = undefined;
    await openFrame("/today");
    screen.getByText("B4Work");
  });

  it("the app gets the colors, and says how much waits for you", async () => {
    await api.createItem({ title: "Paint the fence", waitingOn: "me" });
    open("/today");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.waitingCount).toBe(1);
    });
    // When updateMenuBar is present, legacy showCount is not called to avoid clobbering state
    expect(app.showCount).not.toHaveBeenCalled();
    setTheme("light");
    expect(app.setTheme).toHaveBeenLastCalledWith("light");

    // Legacy desktop bridges without updateMenuBar still receive showCount
    cleanup();
    window.b4workDesktop = { ...app, updateMenuBar: undefined as never };
    open("/today");
    await waitFor(() => expect(app.showCount).toHaveBeenLastCalledWith(1));
  });

  it("sends waiting items, today's plan, focus timer, and Go places to the Mac menu bar (#119)", async () => {
    const todayKey = getLocalDateKey();
    const { space } = await api.createSpace({ name: "Garden", template: "project" });
    const { space: workshop } = await api.createSpace({ name: "Workshop", template: "project" });
    const { space: archived } = await api.createSpace({ name: "Old Shed", template: "project" });
    await api.updateSpace(archived.id, { archivedAt: new Date().toISOString() });
    await api.reorderSpaces({ spaceIds: [workshop.id, space.id] });
    await api.createItem({
      title: "Fence",
      waitingOn: "me",
      waitingNote: "20 or 30 metres?",
    });
    const { item: doneItem } = await api.createItem({
      title: "Buy oil",
      scheduledFor: todayKey,
    });
    await api.updateItem(doneItem.id, { completedAt: new Date().toISOString() });
    await api.createItem({
      title: "Sand the bench",
      scheduledFor: todayKey,
    });

    open("/today");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last).toBeDefined();
      expect(last?.waitingCount).toBe(1);
      expect(last?.waitingItems).toEqual([
        expect.objectContaining({ kind: "item", label: "Fence: 20 or 30 metres?" }),
      ]);
      expect(last?.today).toMatchObject({
        doneCount: 1,
        totalCount: 2,
        openCount: 1,
        nextItems: [expect.objectContaining({ title: "Sand the bench" })],
      });
      expect(last?.places.some((place) => place.name === "Today" && place.key === "T")).toBe(true);
      // Go menu skips archived Spaces and follows user Space order (#59)
      expect(
        last?.places
          .filter((place) => place.section === "spaces")
          .map((place) => ({ name: place.name, key: place.key })),
      ).toEqual([
        { name: workshop.name, key: "1" },
        { name: space.name, key: "2" },
        { name: "Personal", key: "3" },
      ]);
      expect(last?.places.some((place) => place.name === "History" && place.key === "U")).toBe(
        true,
      );
    });

    // Go menu navigation command
    choose({ navigate: { path: `/s/${space.slug}` } });
    await waitFor(() => expect(window.location.pathname).toBe(`/s/${space.slug}`));

    // Focus timer commands from Dock / menu bar (including pause & resume from #221)
    choose("focusStart");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.focus?.plannedMinutes).toBe(25);
      expect(last?.focus?.status).toBe("running");
    });
    choose("focusPause");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.focus?.status).toBe("paused");
      expect(last?.focus?.pausedAt).toBeTruthy();
    });
    choose("focusResume");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.focus?.status).toBe("running");
    });
    choose("focusExtend5");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.focus?.plannedMinutes).toBe(30);
    });
    choose("focusStop");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.focus).toBeNull();
    });
  });

  it("does not poison /agents 'Needs me' cache when Today is off and uses urgentFirst for menu bar", async () => {
    await api.setModule("today", { globalMode: "disabled" });
    await api.setModule("agents", { globalMode: "enabled" });

    for (let i = 1; i <= 11; i += 1) {
      await api.createItem({
        title: `Regular waiting ${String(i).padStart(2, "0")}`,
        waitingOn: "me",
        priority: "low",
      });
    }
    await api.createItem({
      title: "Urgent waiting item",
      waitingOn: "me",
      priority: "urgent",
    });

    open("/agents");

    // Menu bar fallback query puts urgent item first AND includes needsMe in waitingCount when Today is off
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.todayEnabled).toBe(false);
      expect(last?.waitingCount).toBe(12);
      expect(last?.waitingOverflowTarget).toEqual({ path: "/agents" });
      expect(last?.waitingItems[0]).toMatchObject({
        kind: "item",
        label: "Urgent waiting item",
      });
    });

    // /agents 'Needs me' renders ALL 12 items (not truncated to 10) with urgent first
    const needsMe = await screen.findByRole("region", { name: /^Needs me/ });
    await waitFor(() => {
      const labels = within(needsMe)
        .getAllByRole("button")
        .map((btn) => btn.textContent?.trim() ?? "")
        .filter((text) => text === "Urgent waiting item" || text.startsWith("Regular waiting "));
      expect(labels).toHaveLength(12);
      expect(labels[0]).toBe("Urgent waiting item");
    });
  });

  it("one button starts B4Work again", async () => {
    server.answerInstead = () => new Response(null, { status: 503 });
    app.start.mockImplementation(async () => {
      server.answerInstead = null;
    });
    open("/today");
    await screen.findByText("B4Work is not running");
    expect(screen.queryByText(/in a terminal/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Start it" }));
    await screen.findByRole("navigation", { name: "Workspace navigation" });
    expect(app.start).toHaveBeenCalledOnce();
  });

  it("opens the linked item when visiting /?item=<id> (as from a calendar event URL)", async () => {
    const { item } = await api.createItem({ title: "Renew the web address" });
    open(`/?item=${item.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    await within(panel).findByDisplayValue("Renew the web address");
  });

  it("resolves short hex b4work://item/<prefix> deep links and dismisses blocking shell overlays", async () => {
    const { item } = await api.createItem({ title: "Inspect the chimney" });
    const { item: archivedItem } = await api.createItem({ title: "Old warranty receipt" });
    await api.updateItem(archivedItem.id, { archivedAt: new Date().toISOString() });

    open("/today");
    await screen.findByRole("navigation", { name: "Workspace navigation" });

    // 1. Short 8-char hex prefix (even uppercase) resolves cleanly instead of 404ing
    choose({ item: item.id.slice(0, 8).toUpperCase() });
    await within(await screen.findByRole("complementary", { name: "Item" })).findByDisplayValue(
      "Inspect the chimney",
    );

    // 2. Opening a short prefix for an archived item also resolves cleanly
    choose({ item: archivedItem.id.slice(0, 8) });
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Item" })).getByDisplayValue(
          "Old warranty receipt",
        ),
      ).toBeTruthy(),
    );

    // 3. Open Search dialog -> { item } dismisses Search so ItemPanel isn't hidden behind it
    choose("search");
    await screen.findByRole("dialog", { name: "Search" });
    choose({ item: item.id.slice(0, 8) });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Item" })).getByDisplayValue(
          "Inspect the chimney",
        ),
      ).toBeTruthy(),
    );

    // 4. Open Shortcuts dialog -> { item } dismisses Shortcuts
    choose("help");
    await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    choose({ item: item.id });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull(),
    );

    // 5. Open Focus window -> { item } dismisses Focus window
    choose("focusStart");
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.focus).toBeTruthy();
    });
    choose("focusOpen");
    await screen.findByRole("dialog", { name: /Focus/i });
    choose({ item: item.id.slice(0, 8) });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Focus/i })).toBeNull());

    // 6. Ambiguous prefix (multiple matches) refuses guessing and shows clean not-found behavior
    const listSpy = vi.spyOn(api, "listItems").mockResolvedValueOnce({
      items: [item, archivedItem],
      total: 2,
      hasMore: false,
      subtaskCounts: {},
    });
    choose({ item: "abcdef12" });
    await waitFor(() => expect(listSpy).toHaveBeenCalledOnce());
    await screen.findByText("There is no such item.");
    listSpy.mockRestore();

    // 7. Unknown short hex prefix shows clean not-found behavior
    choose({ item: "deadbeef" });
    await screen.findByText("There is no such item.");
  });

  it("ignores { item } deep links during first-run WelcomeDialog", async () => {
    await server.stop();
    server = await startServer();
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
    open("/");
    await screen.findByRole("heading", { name: "Welcome to B4Work" });

    choose({ item: "deadbeef" });
    choose({ item: "item-1" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("counts needsMe and pending proposals in per-Space Agents mode with Today off and targets the Space Agents route for overflow", async () => {
    const { space: work } = await api.createSpace({ name: "Work", template: "project" });
    await api.setModule("today", { globalMode: "disabled" });
    await api.setModule("agents", { globalMode: "per_space" });
    await api.setModule("agents", { spaceId: work.id, enabled: true });

    await api.createItem({ spaceId: work.id, title: "Confirm budget", waitingOn: "me" });
    await server.asAgent("claude", "POST", "/api/proposals", {
      commandId: "items.create",
      title: "Create Draft memo",
      spaceId: work.id,
      payload: { spaceId: work.id, title: "Draft memo" },
    });

    open(`/s/${work.slug}`);
    await waitFor(() => {
      const last = app.updateMenuBar.mock.calls.at(-1)?.[0];
      expect(last?.todayEnabled).toBe(false);
      expect(last?.waitingCount).toBe(2);
      expect(last?.waitingOverflowTarget).toEqual({
        path: `/s/${work.slug}`,
        search: { view: "agents" },
      });
      expect(last?.waitingItems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "item", label: "Confirm budget" }),
          expect.objectContaining({
            kind: "proposal",
            path: `/s/${work.slug}`,
            search: { view: "agents" },
          }),
        ]),
      );
    });
    expect(document.title).toMatch(/^\(2\) /);
  });
});

describe("the settings of the desktop app", () => {
  const theSwitch = (name: string) => screen.findByRole("switch", { name });
  const isOn = async (name: string) =>
    (await theSwitch(name)).getAttribute("aria-checked") === "true";

  it("switch the keys for every app off and on", async () => {
    show(<DesktopCards app={app} />);
    expect(await isOn("Add from any app")).toBe(true);
    screen.getByText("⌃⌘B");
    fireEvent.click(await theSwitch("Add from any app"));
    await waitFor(async () => expect(await isOn("Add from any app")).toBe(false));
    expect(settings.addKeys).toBeNull();
    screen.getByText("⌃⌘B"); // So that everyone knows what they switch on
    fireEvent.click(await theSwitch("Add from any app"));
    await waitFor(async () => expect(await isOn("Add from any app")).toBe(true));
    expect(settings.addKeys).toBe("Control+Command+B");
  });

  it("lets the user pick what the menu bar number counts (#119)", async () => {
    show(<DesktopCards app={app} />);
    const waiting = await screen.findByRole<HTMLInputElement>("radio", { name: "What waits" });
    const leftToday = screen.getByRole<HTMLInputElement>("radio", { name: "Left today" });
    const nothing = screen.getByRole<HTMLInputElement>("radio", { name: "Nothing" });
    expect(waiting.checked).toBe(true);

    fireEvent.click(leftToday);
    await waitFor(() => expect(leftToday.checked).toBe(true));
    expect(app.changeSettings).toHaveBeenCalledWith({ menuBarBadge: "today" });

    fireEvent.click(nothing);
    await waitFor(() => expect(nothing.checked).toBe(true));
    expect(app.changeSettings).toHaveBeenCalledWith({ menuBarBadge: "none" });
  });

  it("open the app at login, unless the computer doesn't allow it", async () => {
    show(<DesktopCards app={app} />);
    fireEvent.click(await theSwitch("Open at login"));
    await waitFor(async () => expect(await isOn("Open at login")).toBe(true));
    expect(app.changeSettings).toHaveBeenCalledWith({ opensAtLogin: true });
    cleanup();

    settings = { ...settings, atLogin: "blocked", areAddKeysTaken: true };
    show(<DesktopCards app={app} />);
    expect(await isOn("Open at login")).toBe(false);
    screen.getByText(/^Your computer doesn't allow it/);
    screen.getByText(/^Another app uses these keys already/);
  });
});
