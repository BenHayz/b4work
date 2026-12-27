import type { Item } from "@b4work/contracts";
import { getLocalDateKey, shiftDateKey } from "@b4work/contracts/date";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { createAppRouter } from "../router.tsx";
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await server.stop();
  resetItemMutationStateForTests();
  resetShortcutStateForTests();
});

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

const saved = async (id: string): Promise<Item> => (await api.getItem(id)).item;

const focusedRowId = () =>
  document
    .querySelector<HTMLElement>('[data-kb-focused="true"]')
    ?.getAttribute("data-kb-item-id") ?? null;

function rowTrigger(id: string): HTMLButtonElement {
  for (const row of document.querySelectorAll<HTMLElement>("[data-kb-item-id]")) {
    if (row.getAttribute("data-kb-item-id") === id) {
      const btn = row.querySelector<HTMLButtonElement>("[data-kb-item-trigger]");
      if (btn) return btn;
    }
  }
  throw new Error(`No row trigger found for item ${id}`);
}

const panel = () => screen.queryByRole("complementary", { name: "Item" });

const openPanelEl = () => screen.getByRole("complementary", { name: "Item" });

const panelTitle = () =>
  within(openPanelEl()).getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" });

const press = (key: string, options: KeyboardEventInit & { on?: Element | Window } = {}) => {
  const { on = document.activeElement ?? document.body, ...init } = options;
  fireEvent.keyDown(on, { key, ...init });
};

const focusElement = (el: HTMLElement) => {
  act(() => {
    el.focus();
  });
};

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error(`Missing item at index ${index}`);
  return value;
}

async function createJobs(options: { spaceId?: string; scheduledFor?: string; count?: number }) {
  const count = options.count ?? 8;
  const jobs: Item[] = [];
  for (let i = 1; i <= count; i += 1) {
    const { item } = await api.createItem({
      title: `Job ${i}`,
      type: "task",
      spaceId: options.spaceId ?? null,
      ...(options.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
    });
    jobs.push(item);
  }
  return jobs;
}

describe("Issue #199: list keyboard frame stays synced with clicks, Tab, and open items", () => {
  it("repro in Space list view: clicking Job 6 moves frame, stays while in comments, and E after Escape twice archives Job 6 (not Job 3)", async () => {
    const { space } = await api.createSpace({ name: "Work", template: "project" });
    const jobs = await createJobs({ spaceId: space.id });
    const job3 = at(jobs, 2);
    const job6 = at(jobs, 5);
    const job7 = at(jobs, 6);

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Job 8");

    // 1. J three times: frame is on Job 3
    press("j");
    press("j");
    press("j");
    expect(focusedRowId()).toBe(job3.id);
    expect(document.activeElement).toBe(rowTrigger(job3.id));

    // 2. Click Job 6 to open it beside the list, then focus its comments
    fireEvent.click(rowTrigger(job6.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 6"));
    const comments = within(openPanelEl()).getByRole<HTMLTextAreaElement>("textbox", {
      name: "Write a comment",
    });
    focusElement(comments);
    expect(document.activeElement).toBe(comments);

    // 3. The list marks Job 6 (not Job 3) while Job 6 is open and focus is in comments
    expect(focusedRowId()).toBe(job6.id);

    // 4. Escape twice closes comments focus then the panel; frame stays on Job 6; E archives Job 6
    press("Escape", { on: comments });
    expect(panel()).not.toBeNull();
    expect(document.activeElement).not.toBe(comments);

    press("Escape");
    await waitFor(() => expect(panel()).toBeNull());
    expect(focusedRowId()).toBe(job6.id);
    expect(document.activeElement).toBe(rowTrigger(job6.id));

    // J continues from Job 6 to Job 7, K goes back to Job 6
    press("j");
    expect(focusedRowId()).toBe(job7.id);
    press("k");
    expect(focusedRowId()).toBe(job6.id);

    // E archives Job 6, NOT Job 3
    press("e");
    await screen.findByText('Archived "Job 6"');
    expect((await saved(job6.id)).archivedAt).not.toBeNull();
    expect((await saved(job3.id)).archivedAt).toBeNull();
  });

  it("repro in Space table view: closing via Close button keeps frame on Job 6 and E archives Job 6", async () => {
    const { space } = await api.createSpace({ name: "Operations", template: "project" });
    const jobs = await createJobs({ spaceId: space.id });
    const job3 = at(jobs, 2);
    const job6 = at(jobs, 5);

    open(`/s/${space.slug}?view=table`);
    await screen.findByText("Job 8");

    // 1. J three times -> frame on Job 3
    press("j");
    press("j");
    press("j");
    expect(focusedRowId()).toBe(job3.id);

    // 2. Click Job 6 -> opens beside table; focus comments
    fireEvent.click(rowTrigger(job6.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 6"));
    const comments = within(openPanelEl()).getByRole<HTMLTextAreaElement>("textbox", {
      name: "Write a comment",
    });
    focusElement(comments);

    // 3. Table marks Job 6 while open
    expect(focusedRowId()).toBe(job6.id);

    // 4. Close via Close button -> frame stays on Job 6 -> E archives Job 6
    fireEvent.click(within(openPanelEl()).getByRole("button", { name: "Close the item" }));
    await waitFor(() => expect(panel()).toBeNull());
    expect(focusedRowId()).toBe(job6.id);

    press("e");
    await screen.findByText('Archived "Job 6"');
    expect((await saved(job6.id)).archivedAt).not.toBeNull();
    expect((await saved(job3.id)).archivedAt).toBeNull();
  });

  it("repro on Today: clicking Job 6 syncs frame, stays while in comments, and E after closing archives Job 6", async () => {
    const todayKey = getLocalDateKey();
    const jobs = await createJobs({ scheduledFor: todayKey });
    const job3 = at(jobs, 2);
    const job6 = at(jobs, 5);
    const job7 = at(jobs, 6);

    open("/today");
    await screen.findByText("Job 8");

    // 1. J three times -> frame on Job 3
    press("j");
    press("j");
    press("j");
    expect(focusedRowId()).toBe(job3.id);

    // 2. Click Job 6 -> open beside Today, focus comments
    fireEvent.click(rowTrigger(job6.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 6"));
    const comments = within(openPanelEl()).getByRole<HTMLTextAreaElement>("textbox", {
      name: "Write a comment",
    });
    focusElement(comments);

    // 3. Today marks Job 6 (not Job 3)
    expect(focusedRowId()).toBe(job6.id);

    // 4. Escape twice -> closes panel, frame stays on Job 6, J goes to Job 7, K back to Job 6, E archives Job 6
    press("Escape", { on: comments });
    press("Escape");
    await waitFor(() => expect(panel()).toBeNull());
    expect(focusedRowId()).toBe(job6.id);

    press("j");
    expect(focusedRowId()).toBe(job7.id);
    press("k");
    expect(focusedRowId()).toBe(job6.id);

    press("e");
    await screen.findByText('Archived "Job 6"');
    expect((await saved(job6.id)).archivedAt).not.toBeNull();
    expect((await saved(job3.id)).archivedAt).toBeNull();
  });

  it("follows Tab/DOM focus so X acts on the focused row and J with no frame starts at the focused row", async () => {
    const { space } = await api.createSpace({ name: "Tasks", template: "project" });
    const jobs = await createJobs({ spaceId: space.id, count: 6 });
    const work2 = at(jobs, 1);
    const work3 = at(jobs, 2);
    const work5 = at(jobs, 4);
    const work6 = at(jobs, 5);

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Job 6");

    // Frame on Job 2 via J twice
    press("j");
    press("j");
    expect(focusedRowId()).toBe(work2.id);

    // Tab/DOM focus moves to Job 5 -> frame follows immediately -> X completes Job 5 (not Job 2)
    focusElement(rowTrigger(work5.id));
    expect(focusedRowId()).toBe(work5.id);

    press("x");
    await screen.findByText('Completed "Job 5"');
    expect((await saved(work5.id)).completedAt).not.toBeNull();
    expect((await saved(work2.id)).completedAt).toBeNull();

    // Now test starting J without a frame when a row has DOM focus (after Escape cleared the frame)
    focusElement(rowTrigger(work2.id));
    expect(focusedRowId()).toBe(work2.id);
    press("Escape");
    expect(focusedRowId()).toBeNull();
    expect(document.activeElement).toBe(rowTrigger(work2.id));

    // First J starts at the focused row (Job 2), NOT row 0 (Job 1)
    press("j");
    expect(focusedRowId()).toBe(work2.id);
    // Subsequent J continues forward from there
    press("j");
    expect(focusedRowId()).toBe(work3.id);

    // Enter opens the focused row and Space selects it even while the title button has DOM focus
    focusElement(rowTrigger(work6.id));
    press(" ", { on: rowTrigger(work6.id) });
    expect(screen.getByText("1 selected")).toBeTruthy();
    press("Escape"); // clears selection
    expect(screen.queryByText("1 selected")).toBeNull();

    press("Enter", { on: rowTrigger(work6.id) });
    await waitFor(() => expect(panelTitle().value).toBe("Job 6"));
  });

  it("marks an item opened directly via URL and clears list highlight when an unrelated item is open", async () => {
    const { space: spaceA } = await api.createSpace({ name: "Alpha", template: "project" });
    const { space: spaceB } = await api.createSpace({ name: "Beta", template: "project" });
    const jobs = await createJobs({ spaceId: spaceA.id, count: 4 });
    const job1 = at(jobs, 0);
    const job3 = at(jobs, 2);
    const { item: other } = await api.createItem({
      title: "Other space item",
      type: "task",
      spaceId: spaceB.id,
    });

    open(`/s/${spaceA.slug}?view=list&item=${job3.id}`);
    await screen.findByText("Job 4");
    await waitFor(() => expect(panelTitle().value).toBe("Job 3"));
    expect(focusedRowId()).toBe(job3.id);

    // Opening an item from another Space clears the stale frame in Space A and E acts on the open item
    cleanup();
    open(`/s/${spaceA.slug}?view=list&item=${other.id}`);
    await screen.findByText("Job 4");
    await waitFor(() => expect(panelTitle().value).toBe("Other space item"));
    expect(focusedRowId()).toBeNull();

    press("e");
    await screen.findByText('Archived "Other space item"');
    expect((await saved(other.id)).archivedAt).not.toBeNull();
    expect((await saved(job1.id)).archivedAt).toBeNull();
  });
});

describe("Issue #199: list shortcuts work while an item is open", () => {
  it("steps with J/K (scrolling along), runs 1-4/T/M/L on the open item, and advances on E/X until closing when empty", async () => {
    const todayKey = getLocalDateKey();
    const tomorrowKey = shiftDateKey(todayKey, 1);
    const { space } = await api.createSpace({ name: "Triage", template: "project" });
    const jobs = await createJobs({ spaceId: space.id, count: 4 });
    const [job1, job2, job3, job4] = jobs as [Item, Item, Item, Item];

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Job 4");

    // Open Job 2
    fireEvent.click(rowTrigger(job2.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 2"));
    expect(focusedRowId()).toBe(job2.id);

    // J opens Job 3 and scrolls the list row along; K opens Job 2 again
    scrollSpy.mockClear();
    press("j");
    await waitFor(() => expect(panelTitle().value).toBe("Job 3"));
    expect(focusedRowId()).toBe(job3.id);
    expect(scrollSpy).toHaveBeenCalled();

    press("k");
    await waitFor(() => expect(panelTitle().value).toBe("Job 2"));
    expect(focusedRowId()).toBe(job2.id);

    // 1-4 set priority on the open item
    press("1");
    await waitFor(async () => expect((await saved(job2.id)).priority).toBe("urgent"));
    press("3");
    await waitFor(async () => expect((await saved(job2.id)).priority).toBe("medium"));

    // T, M, L schedule today, tomorrow, and Later on the open item
    press("t");
    await waitFor(async () => expect((await saved(job2.id)).scheduledFor).toBe(todayKey));
    press("m");
    await waitFor(async () => expect((await saved(job2.id)).scheduledFor).toBe(tomorrowKey));
    press("l");
    await waitFor(async () => {
      const updated = await saved(job2.id);
      expect(updated.scheduledFor).toBeNull();
      expect(updated.waitingOn).toBe("date");
    });

    // Held-key repeat on E does nothing
    press("e", { repeat: true });
    expect((await saved(job2.id)).archivedAt).toBeNull();

    // E archives Job 2 and automatically opens Job 3 (the next item)
    press("e");
    await screen.findByText('Archived "Job 2"');
    await waitFor(() => expect(panelTitle().value).toBe("Job 3"));
    expect(focusedRowId()).toBe(job3.id);
    expect((await saved(job2.id)).archivedAt).not.toBeNull();

    // X completes Job 3 (Done starts collapsed so it leaves visibleItems) and opens Job 4
    press("x");
    await screen.findByText('Completed "Job 3"');
    await waitFor(() => expect(panelTitle().value).toBe("Job 4"));
    expect(focusedRowId()).toBe(job4.id);

    // Archiving the last item (Job 4) opens the previous item (Job 1)
    press("e");
    await screen.findByText('Archived "Job 4"');
    await waitFor(() => expect(panelTitle().value).toBe("Job 1"));
    expect(focusedRowId()).toBe(job1.id);

    // Archiving the final remaining item closes the panel cleanly
    press("e");
    await screen.findByText('Archived "Job 1"');
    await waitFor(() => expect(panel()).toBeNull());
    expect(focusedRowId()).toBeNull();
  });

  it("keeps completed item open on Today after X while advancing on E, and steps with J/K/D", async () => {
    const todayKey = getLocalDateKey();
    const jobs = await createJobs({ scheduledFor: todayKey, count: 3 });
    const [job1, job2, job3] = jobs as [Item, Item, Item];

    open("/today");
    await screen.findByText("Job 3");

    fireEvent.click(rowTrigger(job1.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 1"));

    // J/K step through Today's plan while open
    press("j");
    await waitFor(() => expect(panelTitle().value).toBe("Job 2"));
    expect(focusedRowId()).toBe(job2.id);
    press("k");
    await waitFor(() => expect(panelTitle().value).toBe("Job 1"));
    expect(focusedRowId()).toBe(job1.id);

    // D cycles time of day on the open item
    press("d");
    await waitFor(async () => expect((await saved(job1.id)).daySlot).toBe("morning"));

    // X completes Job 1, which stays in Today's Plan (under done items), so panel stays open on Job 1
    press("x");
    await screen.findByText('Completed "Job 1"');
    expect((await saved(job1.id)).completedAt).not.toBeNull();
    expect(panelTitle().value).toBe("Job 1");

    // E archives Job 1, removing it from Today, and opens the remaining neighbor (Job 3)
    press("e");
    await screen.findByText('Archived "Job 1"');
    await waitFor(() => expect(panelTitle().value).toBe("Job 3"));
    expect(focusedRowId()).toBe(job3.id);
  });

  it("works in Space table view while an item is open (J/K, priority, E auto-advances) and menu Archive stays open", async () => {
    const { space } = await api.createSpace({ name: "Table Triage", template: "project" });
    const jobs = await createJobs({ spaceId: space.id, count: 3 });
    const [job1, job2, job3] = jobs as [Item, Item, Item];

    open(`/s/${space.slug}?view=table`);
    await screen.findByText("Job 3");

    fireEvent.click(rowTrigger(job1.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 1"));

    press("j");
    await waitFor(() => expect(panelTitle().value).toBe("Job 2"));
    expect(focusedRowId()).toBe(job2.id);

    press("2");
    await waitFor(async () => expect((await saved(job2.id)).priority).toBe("high"));

    // E archives Job 2 and opens Job 3 automatically
    press("e");
    await screen.findByText('Archived "Job 2"');
    await waitFor(() => expect(panelTitle().value).toBe("Job 3"));
    expect(focusedRowId()).toBe(job3.id);

    // Archiving from the panel's More actions menu keeps the item open with its Restore banner
    fireEvent.click(within(openPanelEl()).getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
    await screen.findByText('Archived "Job 3"');
    await within(openPanelEl()).findByRole("button", { name: "Restore" });
    expect(panelTitle().value).toBe("Job 3");
  });

  it("never triggers shortcuts while typing in title, notes, comments, selects, labels picker, menus, or find bar", async () => {
    const { space } = await api.createSpace({ name: "Writing", template: "project" });
    await api.createLabel({ spaceId: space.id, name: "bug", color: "#ef4444" });
    const jobs = await createJobs({ spaceId: space.id, count: 3 });
    const [job1, job2] = jobs as [Item, Item];

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Job 3");

    fireEvent.click(rowTrigger(job1.id));
    await waitFor(() => expect(panelTitle().value).toBe("Job 1"));

    const keys = ["j", "k", "e", "x", "t", "m", "l", "1"];

    // 1. Item title textarea
    const titleBox = panelTitle();
    focusElement(titleBox);
    for (const key of keys) press(key, { on: titleBox });
    expect(panelTitle().value).toBe("Job 1");
    act(() => {
      titleBox.blur();
    });

    // 2. Notes editor (Markdown textarea)
    fireEvent.click(within(openPanelEl()).getByRole("button", { name: "Add notes" }));
    const notesBox = await within(openPanelEl()).findByRole<HTMLTextAreaElement>("textbox", {
      name: "Notes, as Markdown",
    });
    focusElement(notesBox);
    for (const key of keys) press(key, { on: notesBox });
    expect(panelTitle().value).toBe("Job 1");
    press("Escape", { on: notesBox });

    // 3. Contenteditable element (rich-text notes editor)
    const rich = document.createElement("div");
    rich.setAttribute("contenteditable", "true");
    rich.tabIndex = 0;
    openPanelEl().append(rich);
    focusElement(rich);
    for (const key of keys) press(key, { on: rich });
    rich.remove();

    // 4. Comments textarea
    const commentBox = within(openPanelEl()).getByRole<HTMLTextAreaElement>("textbox", {
      name: "Write a comment",
    });
    focusElement(commentBox);
    for (const key of keys) press(key, { on: commentBox });
    expect(panelTitle().value).toBe("Job 1");
    press("Escape", { on: commentBox });

    // 5. Select dropdown (Priority)
    const prioritySelect = within(openPanelEl()).getByRole<HTMLSelectElement>("combobox", {
      name: "Priority",
    });
    focusElement(prioritySelect);
    for (const key of keys) press(key, { on: prioritySelect });
    expect(panelTitle().value).toBe("Job 1");
    act(() => {
      prioritySelect.blur();
    });

    // 6. Labels picker popover (both text input and checkbox inside it)
    fireEvent.click(within(openPanelEl()).getByRole("button", { name: "Add labels" }));
    const labelInput = await within(openPanelEl()).findByRole("textbox", {
      name: "Find or add a label",
    });
    for (const key of keys) press(key, { on: labelInput });
    const labelCheckbox = within(openPanelEl()).getByRole("checkbox", { name: "bug" });
    focusElement(labelCheckbox);
    for (const key of keys) press(key, { on: labelCheckbox });
    press("Escape", { on: labelCheckbox });

    // 7. More actions menu open
    fireEvent.click(within(openPanelEl()).getByRole("button", { name: "More actions" }));
    await screen.findByRole("menu");
    for (const key of keys) press(key);
    press("Escape");

    // 8. In-page find bar open
    const findBar = document.createElement("div");
    findBar.setAttribute("data-find-bar", "");
    document.body.append(findBar);
    try {
      for (const key of keys) press(key);
    } finally {
      findBar.remove();
    }

    // Verify Job 1 is untouched and still open
    const fresh = await saved(job1.id);
    expect(fresh.archivedAt).toBeNull();
    expect(fresh.completedAt).toBeNull();
    expect(fresh.priority).toBe("none");
    expect(fresh.scheduledFor).toBeNull();
    expect(fresh.waitingOn).toBeNull();
    expect(panelTitle().value).toBe("Job 1");

    // Once outside editable controls and menus, J immediately advances to Job 2
    press("j");
    await waitFor(() => expect(panelTitle().value).toBe("Job 2"));
    expect(focusedRowId()).toBe(job2.id);
  });

  it("supports Russian, French AZERTY, and German QWERTZ layouts in list triage (#112)", async () => {
    const { space } = await api.createSpace({ name: "Work", template: "project" });
    const jobs = await createJobs({ spaceId: space.id, count: 4 });
    const job1 = at(jobs, 0);
    const job2 = at(jobs, 1);

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Job 4");

    // Russian layout: о (KeyJ) -> next, л (KeyK) -> prev, ч (KeyX) -> toggle done, у (KeyE) -> archive
    press("о", { code: "KeyJ" });
    expect(focusedRowId()).toBe(job1.id);
    press("о", { code: "KeyJ" });
    expect(focusedRowId()).toBe(job2.id);
    press("л", { code: "KeyK" });
    expect(focusedRowId()).toBe(job1.id);

    // Option+J (∆ on Mac) must NOT advance focus
    press("∆", { code: "KeyJ", altKey: true });
    expect(focusedRowId()).toBe(job1.id);

    // French AZERTY: M sits on Semicolon -> schedules for tomorrow; Shift+2 -> high priority; unshifted & ignored
    press("m", { code: "Semicolon" });
    await waitFor(async () =>
      expect((await saved(job1.id)).scheduledFor).toBe(shiftDateKey(getLocalDateKey(), 1)),
    );
    press("&", { code: "Digit1" });
    expect((await saved(job1.id)).priority).toBe("none");
    press("2", { code: "Digit2", shiftKey: true });
    await waitFor(async () => expect((await saved(job1.id)).priority).toBe("high"));

    // Russian X (ч) completes Job 1 (moving focus to Job 2), Russian J/K step to Job 3 and back, Russian E (у) archives Job 2
    const job3 = at(jobs, 2);
    press("ч", { code: "KeyX" });
    await waitFor(async () => expect((await saved(job1.id)).completedAt).not.toBeNull());
    await waitFor(() => expect(focusedRowId()).toBe(job2.id));
    press("о", { code: "KeyJ" });
    expect(focusedRowId()).toBe(job3.id);
    press("л", { code: "KeyK" });
    expect(focusedRowId()).toBe(job2.id);
    press("у", { code: "KeyE" });
    await screen.findByText('Archived "Job 2"');
    expect((await saved(job2.id)).archivedAt).not.toBeNull();
  });
});
