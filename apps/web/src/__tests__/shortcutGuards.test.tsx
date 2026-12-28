import type { Item } from "@b4work/contracts";
import { getLocalDateKey } from "@b4work/contracts/date";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { FIELD_GONE_QUIET_MS, resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { resetOpenDraftsForTests } from "../lib/useTextDraft.ts";
import { createAppRouter } from "../router.tsx";
import "../shell/search/SearchWindow.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  window.localStorage.setItem("b4-edit-markdown", "true");
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  );
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await server.stop();
  resetItemMutationStateForTests();
  resetShortcutStateForTests();
  resetOpenDraftsForTests();
});

function openApp(address: string) {
  window.history.replaceState(null, "", address);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const router = createAppRouter();
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return {
    client,
    where: () => router.state.location.pathname,
    refresh: () => act(() => client.invalidateQueries()),
  };
}

const pressKey = (key: string, options: KeyboardEventInit & { on?: Element | Window } = {}) => {
  const { on = document.activeElement ?? document.body, ...init } = options;
  fireEvent.keyDown(on, { key, ...init });
};

/** Simulates typing prose key-by-key onto whichever element currently has focus. */
function typeProse(text: string) {
  for (const ch of text) {
    const target = document.activeElement ?? document.body;
    fireEvent.keyDown(target, { key: ch });
  }
}

function rowTrigger(id: string): HTMLButtonElement {
  for (const row of document.querySelectorAll<HTMLElement>("[data-kb-item-id]")) {
    if (row.getAttribute("data-kb-item-id") === id) {
      const btn = row.querySelector<HTMLButtonElement>("[data-kb-item-trigger]");
      if (btn) return btn;
    }
  }
  throw new Error(`No row trigger found for item ${id}`);
}

const savedItem = async (id: string): Promise<Item> => (await api.getItem(id)).item;

describe("Issue #28: text typed after a field closes never fires shortcuts", () => {
  it("blocks shortcuts when an open item is deleted while typing notes, keeps it deleted after failed autosave, focuses the message, and saves notes on Restore", async () => {
    const todayKey = getLocalDateKey();
    const { space } = await api.createSpace({ name: "Workshop", template: "project" });
    const titles = [
      "Paint the fence",
      "Sweep the floor",
      "Oil the hinges",
      "Fix the latch",
      "Stack the firewood",
      "Check the gutters",
      "Clear the drain",
    ];
    const created: Item[] = [];
    for (const title of titles) {
      const { item } = await api.createItem({
        title,
        type: "task",
        spaceId: space.id,
        scheduledFor: todayKey,
      });
      created.push(item);
    }
    const fence = created[0] as Item;
    const others = created.slice(1);

    const { where, refresh } = openApp(`/s/${space.slug}?view=list&item=${fence.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    await within(panel).findByDisplayValue("Paint the fence");

    fireEvent.click(within(panel).getByRole("button", { name: "Add notes" }));
    const notesBox = await within(panel).findByRole<HTMLTextAreaElement>("textbox", {
      name: "Notes, as Markdown",
    });
    notesBox.focus();
    fireEvent.keyDown(notesBox, { key: "S" });
    fireEvent.change(notesBox, { target: { value: "Start by sanding it do" } });

    // Another window deletes the item mid-sentence
    await api.deleteItem(fence.id);
    await refresh();

    // Panel shows plain-language deleted notice with Restore and focuses the message container
    const message = await within(panel).findByText(
      "“Paint the fence” was deleted while you were writing. Restore it, and your text is saved.",
    );
    const statusBox = message.closest<HTMLElement>('[role="status"]');
    expect(statusBox).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(statusBox));

    // Wait a moment for the failed unmount autosave (404) to settle: item MUST stay deleted
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(within(panel).queryByText(/Item not found/)).toBeNull();
    expect(within(panel).queryByRole("textbox", { name: "Item title" })).toBeNull();
    expect(
      within(panel).getByText(
        "“Paint the fence” was deleted while you were writing. Restore it, and your text is saved.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Could not save/)).toBeNull();

    // Person keeps typing the rest of the sentence (contains "g t", "k", "e", "c", "x", "1", spaces)
    typeProse("wn. Then I think going to the timber yard for the next box makes sense. Check 1.");

    // Stayed on the Space (no G+T jump), no dialog opened, and none of the other items changed
    expect(where()).toBe(`/s/${space.slug}`);
    expect(screen.queryByRole("dialog", { name: "Add an item" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "Restore" })).toBeTruthy();
    for (const item of others) {
      const fresh = await savedItem(item.id);
      expect(fresh.archivedAt).toBeNull();
      expect(fresh.completedAt).toBeNull();
      expect(fresh.priority).toBe("none");
    }

    // Clicking Restore brings the item back and immediately saves the kept notes
    fireEvent.click(within(panel).getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(
        within(panel).getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" }).value,
      ).toBe("Paint the fence"),
    );
    await waitFor(async () =>
      expect((await savedItem(fence.id)).description).toBe("Start by sanding it do"),
    );
    expect(within(panel).getByText("Start by sanding it do")).toBeTruthy();
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("preserves an unsaved title edit across deletion and saves it on Restore", async () => {
    const { item } = await api.createItem({ title: "Paint the fence", type: "task" });
    const { refresh } = openApp(`/today?item=${item.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    const titleBox = await within(panel).findByRole<HTMLTextAreaElement>("textbox", {
      name: "Item title",
    });

    titleBox.focus();
    fireEvent.keyDown(titleBox, { key: "P" });
    fireEvent.change(titleBox, { target: { value: "Paint the front fence" } });

    await api.deleteItem(item.id);
    await refresh();

    await within(panel).findByText(
      "“Paint the fence” was deleted while you were writing. Restore it, and your text is saved.",
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Restore" }));

    await waitFor(async () =>
      expect((await savedItem(item.id)).title).toBe("Paint the front fence"),
    );
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("blocks shortcuts when a page is deleted while typing, focuses the message, and saves text on Restore", async () => {
    const todayKey = getLocalDateKey();
    const { item: sweep } = await api.createItem({
      title: "Sweep the floor",
      type: "task",
      scheduledFor: todayKey,
    });
    const { page } = await api.createPage({ title: "Timber notes", contentMd: "" });

    const { where, refresh } = openApp(`/pages?page=${page.id}`);
    const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Timber notes, as Markdown",
    });
    editor.focus();
    fireEvent.keyDown(editor, { key: "S" });
    fireEvent.change(editor, { target: { value: "Start by sanding it do" } });

    await api.deletePage(page.id);
    await refresh();

    const message = await screen.findByText(
      "“Timber notes” was deleted while you were writing. Restore it, and your text is saved.",
    );
    const statusBox = message.closest<HTMLElement>('[role="status"]');
    expect(statusBox).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(statusBox));
    expect(screen.queryByText(/Could not save/)).toBeNull();

    // Keep typing: must NOT jump to Today via G+T or archive items on Today
    typeProse("wn. Then I think going to the timber yard for the next box makes sense.");
    expect(where()).toBe("/pages");
    expect((await savedItem(sweep.id)).archivedAt).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(async () =>
      expect((await api.getPage(page.id)).page.contentMd).toBe("Start by sanding it do"),
    );
  });

  it("keeps the disappearing-field guard active right after pressing Enter for a newline in Notes", async () => {
    const { space } = await api.createSpace({ name: "Yard", template: "project" });
    const { item: fence } = await api.createItem({
      title: "Paint the fence",
      type: "task",
      spaceId: space.id,
    });
    const { item: other } = await api.createItem({
      title: "Sweep the floor",
      type: "task",
      spaceId: space.id,
    });

    const { where, refresh } = openApp(`/s/${space.slug}?view=list&item=${fence.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Add notes" }));
    const notesBox = await within(panel).findByRole<HTMLTextAreaElement>("textbox", {
      name: "Notes, as Markdown",
    });
    notesBox.focus();
    fireEvent.keyDown(notesBox, { key: "A" });
    fireEvent.change(notesBox, { target: { value: "Line one" } });
    // Press Enter for a new line — focus stays in the textarea!
    fireEvent.keyDown(notesBox, { key: "Enter" });
    await act(async () => {
      await Promise.resolve();
    });

    await api.deleteItem(fence.id);
    await refresh();
    await within(panel).findByText(
      "“Paint the fence” was deleted while you were writing. Restore it, and your text is saved.",
    );

    typeProse("going to make sense");
    expect(where()).toBe(`/s/${space.slug}`);
    expect((await savedItem(other.id)).archivedAt).toBeNull();
  });

  it("ends 'G then ...' immediately on space or punctuation while keeping Shift+digit chords intact", async () => {
    const { space: first } = await api.createSpace({ name: "Alpha", template: "project" });
    const { space: second } = await api.createSpace({ name: "Beta", template: "project" });
    expect(first.slug).toBe("alpha");
    expect(second.slug).toBe("beta");

    const { where } = openApp("/pages");
    await screen.findByRole("heading", { name: "Pages" });

    // "g", space, "t" (as in "going to") must NOT navigate to /today
    pressKey("g");
    pressKey(" ");
    pressKey("t");
    expect(where()).toBe("/pages");

    // "g", ".", "i" must NOT navigate to /intake
    pressKey("g");
    pressKey(".");
    pressKey("i");
    expect(where()).toBe("/pages");

    // "g", Shift (modifier keydown), "2" (AZERTY Shift+2) still navigates to the 2nd Space
    pressKey("g");
    pressKey("Shift", { shiftKey: true });
    pressKey("2", { code: "Digit2", shiftKey: true });
    await waitFor(() => expect(where()).toBe("/s/beta"));

    // Normal "g" then "t" still works immediately
    pressKey("g");
    pressKey("t");
    await waitFor(() => expect(where()).toBe("/today"));
  });

  it("takes multiple items in a row from C without losing titles or mutating the list behind it", async () => {
    const { space } = await api.createSpace({ name: "Shed", template: "project" });
    const { item: wire } = await api.createItem({
      title: "Wire the lamp",
      type: "task",
      spaceId: space.id,
    });
    const { item: board } = await api.createItem({
      title: "Lay the boards",
      type: "task",
      spaceId: space.id,
    });
    const { item: hatch } = await api.createItem({
      title: "Fit the hatch",
      type: "task",
      spaceId: space.id,
    });

    openApp(`/s/${space.slug}?view=list`);
    await screen.findByText("Fit the hatch");

    // Move cursor to 2nd item with J, J, then press C
    pressKey("j");
    pressKey("j");
    pressKey("c");
    const addInput = await screen.findByRole<HTMLInputElement>("combobox", { name: "Add an item" });

    // Add first item -> dialog stays open, shows confirmation above empty field
    fireEvent.change(addInput, { target: { value: "Buy nails" } });
    fireEvent.keyDown(addInput, { key: "Enter" });
    await screen.findByText("Added “Buy nails” to Shed");
    await waitFor(() => expect(addInput.value).toBe(""));
    expect(document.activeElement).toBe(addInput);

    // Add a second, third, and fourth item (including "Check the fuses" starting with C!)
    for (const nextTitle of ["Get the extra timber", "Take the bins out", "Check the fuses"]) {
      fireEvent.change(addInput, { target: { value: nextTitle } });
      fireEvent.keyDown(addInput, { key: "Enter" });
      await screen.findByText(`Added “${nextTitle}” to Shed`);
      await waitFor(() => expect(addInput.value).toBe(""));
    }

    // Escape closes the window
    fireEvent.keyDown(addInput, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Add an item" })).toBeNull());

    const allTitles = (await api.listItems({ spaceId: space.id })).items.map((it) => it.title);
    expect(allTitles).toContain("Buy nails");
    expect(allTitles).toContain("Get the extra timber");
    expect(allTitles).toContain("Take the bins out");
    expect(allTitles).toContain("Check the fuses");
    expect(allTitles).not.toContain("heck the fuses");

    for (const existing of [wire, board, hatch]) {
      const fresh = await savedItem(existing.id);
      expect(fresh.completedAt).toBeNull();
      expect(fresh.archivedAt).toBeNull();
      expect(fresh.scheduledFor).toBeNull();
    }
  });

  it("requires moving the list cursor once after typing in a field (even after a pause) and ignores off-screen rows", async () => {
    const { space } = await api.createSpace({ name: "Garage", template: "project" });
    const { item: first } = await api.createItem({
      title: "Wire the lamp",
      type: "task",
      spaceId: space.id,
    });
    const { item: second } = await api.createItem({
      title: "Lay the boards",
      type: "task",
      spaceId: space.id,
    });
    const { item: third } = await api.createItem({
      title: "Fit the hatch",
      type: "task",
      spaceId: space.id,
    });

    openApp(`/s/${space.slug}?view=list`);
    await screen.findByText("Fit the hatch");

    // Put cursor on second item, open C, type a title, close with Esc
    pressKey("j");
    pressKey("j");
    pressKey("c");
    const addInput = await screen.findByRole<HTMLInputElement>("combobox", { name: "Add an item" });
    fireEvent.keyDown(addInput, { key: "B" });
    fireEvent.change(addInput, { target: { value: "Buy nails" } });
    fireEvent.keyDown(addInput, { key: "Enter" });
    await screen.findByText("Added “Buy nails” to Garage");
    fireEvent.keyDown(addInput, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Add an item" })).toBeNull());

    // Simulate pausing > 1s after closing C, then typing "Get the extra timber" without moving cursor
    const baseNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(baseNow + FIELD_GONE_QUIET_MS + 500);
    typeProse("Get the extra timber");

    // None of the existing items were touched, nor was the item panel opened by Space
    expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull();
    for (const existing of [first, second, third]) {
      const fresh = await savedItem(existing.id);
      expect(fresh.completedAt).toBeNull();
      expect(fresh.archivedAt).toBeNull();
      expect(fresh.scheduledFor).toBeNull();
    }

    // Moving the cursor once with J unlocks E/X/T immediately
    pressKey("j");
    pressKey("e");
    await screen.findByText('Archived "Fit the hatch"');
    expect((await savedItem(third.id)).archivedAt).not.toBeNull();

    // Intentional workflow: Enter ending a title allows C right away
    fireEvent.click(rowTrigger(first.id));
    const panel = await screen.findByRole("complementary", { name: "Item" });
    const titleBox = await within(panel).findByRole<HTMLTextAreaElement>("textbox", {
      name: "Item title",
    });
    titleBox.focus();
    fireEvent.keyDown(titleBox, { key: "W" });
    fireEvent.keyDown(titleBox, { key: "Enter" });
    pressKey("c");
    await screen.findByRole("combobox", { name: "Add an item" });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Add an item" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Add an item" })).toBeNull());
    pressKey("Escape");
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());

    // Off-screen row guard: if the focused row is scrolled out of view, E must NOT archive it
    pressKey("j");
    const row = rowTrigger(second.id).closest<HTMLElement>("[data-kb-item-id]");
    expect(row).not.toBeNull();
    vi.spyOn(row as HTMLElement, "getBoundingClientRect").mockReturnValue({
      top: -120,
      bottom: -80,
      left: 0,
      right: 300,
      width: 300,
      height: 40,
      x: 0,
      y: -120,
      toJSON: () => ({}),
    });
    pressKey("e");
    expect((await savedItem(second.id)).archivedAt).toBeNull();
  });
});
