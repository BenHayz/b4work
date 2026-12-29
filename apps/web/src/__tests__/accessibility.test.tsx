import type { Item } from "@b4work/contracts";
import { getLocalDateKey } from "@b4work/contracts/date";
import type { Active, Over } from "@dnd-kit/core";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { isModalOrDialogOpen, resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import * as groupDrag from "../lib/useGroupDrag.ts";
import {
  createGroupDragAnnouncements,
  GROUP_DRAG_INSTRUCTIONS,
  groupDropId,
} from "../lib/useGroupDrag.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { createAppRouter } from "../router.tsx";
import { SpaceView } from "../shell/SpaceView.tsx";
import { itemPage, makeItem, makeSpace } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function fakeActive(id: string): Active {
  return {
    id,
    data: { current: undefined },
    rect: { current: { initial: null, translated: null } },
  };
}

function fakeOver(id: string, top = 0, height = 60): Over {
  return {
    id,
    data: { current: undefined },
    disabled: false,
    rect: { left: 0, right: 240, top, bottom: top + height, width: 240, height },
  };
}

describe("Readable drag-and-drop screen reader announcements (#14)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("announces item titles, group names, and 1-based positions without exposing raw UUIDs", () => {
    const todoId = "ef0f35c7-be68-4f10-8a11-000000000001";
    const doingId = "ef0f35c7-be68-4f10-8a11-000000000002";
    const doneId = "ef0f35c7-be68-4f10-8a11-000000000003";
    const itemA = "e8d54810-d68c-4a01-9f00-000000000001";
    const itemB = "e8d54810-d68c-4a01-9f00-000000000002";
    const itemC = "e8d54810-d68c-4a01-9f00-000000000003";
    const itemD = "e8d54810-d68c-4a01-9f00-000000000004";

    const groups = new Map([
      [
        todoId,
        [
          { id: itemA, title: "Write docs" },
          { id: itemB, title: "Check links" },
        ],
      ],
      [
        doingId,
        [
          { id: itemC, title: "Build page" },
          { id: itemD, title: "Texts for the about page" },
        ],
      ],
      [doneId, []],
    ]);
    const groupNames = new Map([
      [todoId, "Todo"],
      [doingId, "In Progress"],
      [doneId, "Done"],
    ]);

    let pointerY: number | null = null;
    const announcements = createGroupDragAnnouncements({
      getGroups: () => groups,
      getGroupNames: () => groupNames,
      getLastPointerY: () => pointerY,
    });

    const start = announcements.onDragStart({ active: fakeActive(itemD) });
    expect(start).toBe('Picked up "Texts for the about page". In Progress, 2 of 2.');

    // Moving up within In Progress (over itemC)
    const overSame = announcements.onDragOver({
      active: fakeActive(itemD),
      over: fakeOver(itemC),
    });
    expect(overSame).toBe("In Progress, 1 of 2.");

    // Moving to Todo over itemA (keyboard drag: pointerY = null -> position 1 of 3)
    const overOther = announcements.onDragOver({
      active: fakeActive(itemD),
      over: fakeOver(itemA),
    });
    expect(overOther).toBe("Todo, 1 of 3.");

    // Moving over the lower half of itemB with pointer -> position 3 of 3
    pointerY = 150;
    const overBelow = announcements.onDragOver({
      active: fakeActive(itemD),
      over: fakeOver(itemB, 100, 60),
    });
    expect(overBelow).toBe("Todo, 3 of 3.");
    pointerY = null;

    // Moving into an empty column (Done)
    const overEmpty = announcements.onDragOver({
      active: fakeActive(itemD),
      over: fakeOver(groupDropId(doneId)),
    });
    expect(overEmpty).toBe("Done, 1 of 1.");

    // Dropped in Todo at position 1 of 3
    const end = announcements.onDragEnd({
      active: fakeActive(itemD),
      over: fakeOver(itemA),
    });
    expect(end).toBe('Dropped "Texts for the about page" in Todo, 1 of 3.');

    // Dropped outside any target
    const endNone = announcements.onDragEnd({ active: fakeActive(itemD), over: null });
    expect(endNone).toBe('Dropped "Texts for the about page". Not moved.');

    // Cancelled drag
    const cancel = announcements.onDragCancel({ active: fakeActive(itemD), over: null });
    expect(cancel).toBe('Cancelled moving "Texts for the about page".');

    // No UUID ever leaks into any announcement
    for (const msg of [start, overSame, overOther, overBelow, overEmpty, end, endNone, cancel]) {
      expect(msg).not.toMatch(UUID_RE);
    }
  });

  it("falls back safely without leaking UUIDs even when group names or titles are omitted", () => {
    const groupUuid = "ef0f35c7-be68-4f10-8a11-000000000009";
    const itemUuid = "e8d54810-d68c-4a01-9f00-000000000009";
    const groups = new Map([[groupUuid, [{ id: itemUuid }]]]);

    const announcements = createGroupDragAnnouncements({ getGroups: () => groups });
    const start = announcements.onDragStart({ active: fakeActive(itemUuid) });
    const over = announcements.onDragOver({
      active: fakeActive(itemUuid),
      over: fakeOver(groupDropId(groupUuid)),
    });
    const end = announcements.onDragEnd({
      active: fakeActive(itemUuid),
      over: fakeOver(groupDropId(groupUuid)),
    });
    const cancel = announcements.onDragCancel({ active: fakeActive(itemUuid), over: null });

    expect(start).toBe("Picked up item. 1 of 1.");
    expect(over).toBe("1 of 1.");
    expect(end).toBe("Dropped item, 1 of 1.");
    expect(cancel).toBe("Cancelled moving item.");
    for (const msg of [start, over, end, cancel]) {
      expect(msg).not.toMatch(UUID_RE);
    }
  });

  it("wires custom announcements, instructions, and clean drag handle attributes on Kanban", async () => {
    const card = makeItem("Texts for the about page", { spaceId: "app", statusId: "doing" });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([card]));
    let capturedResult: ReturnType<typeof groupDrag.useGroupDrag> | undefined;
    const realUseGroupDrag = groupDrag.useGroupDrag;
    vi.spyOn(groupDrag, "useGroupDrag").mockImplementation((opts) => {
      const res = realUseGroupDrag(opts);
      capturedResult = res;
      return res;
    });

    showAt(
      "/s/app",
      <SpaceView entry={makeSpace("app", "App")} initialView="kanban" onOpenItem={() => {}} />,
    );
    await screen.findByText("Texts for the about page");

    expect(capturedResult?.dndProps.accessibility.screenReaderInstructions).toEqual(
      GROUP_DRAG_INSTRUCTIONS,
    );
    expect(
      capturedResult?.dndProps.accessibility.announcements.onDragStart({
        active: fakeActive(card.id),
      }),
    ).toBe('Picked up "Texts for the about page". In Progress, 1 of 1.');

    const handle = screen.getByRole("button", { name: 'Drag "Texts for the about page"' });
    expect(handle.getAttribute("aria-roledescription")).toBeNull();
  });
});

describe("Keyboard focus management & focus-loss fixes (#14)", () => {
  let server: RealServer;

  beforeEach(async () => {
    server = await startServer();
    await api.completeOnboarding({ presetId: "builder_pm", seedStarterSpaces: false });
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

  const press = (key: string, options: KeyboardEventInit & { on?: Element | Window } = {}) => {
    const { on = document.activeElement ?? document.body, ...init } = options;
    fireEvent.keyDown(on, { key, ...init });
  };

  function rowTrigger(id: string): HTMLButtonElement {
    for (const row of document.querySelectorAll<HTMLElement>("[data-kb-item-id]")) {
      if (row.getAttribute("data-kb-item-id") === id) {
        const btn = row.querySelector<HTMLButtonElement>("[data-kb-item-trigger]");
        if (btn) return btn;
      }
    }
    throw new Error(`No row trigger found for item ${id}`);
  }

  it("moves focus into ItemPanel on open, restores it on close, and keeps Space selecting without opening", async () => {
    const { space } = await api.createSpace({ name: "Work", template: "project" });
    const items: Item[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const { item } = await api.createItem({
        title: `Task ${i}`,
        type: "task",
        spaceId: space.id,
      });
      items.push(item);
    }
    const [task1, task2] = items as [Item, Item, Item];

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Task 3");

    // J focuses Task 1's title trigger button
    press("j");
    expect(document.activeElement).toBe(rowTrigger(task1.id));

    // Space selects the row WITHOUT opening the item panel (both keydown and keyup)
    const trigger1 = rowTrigger(task1.id);
    fireEvent.keyDown(trigger1, { key: " " });
    fireEvent.keyUp(trigger1, { key: " " });
    expect(screen.getByText("1 selected")).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull();

    // Space again clears selection without opening
    fireEvent.keyDown(trigger1, { key: " " });
    fireEvent.keyUp(trigger1, { key: " " });
    expect(screen.queryByText("1 selected")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull();

    // Enter opens ItemPanel and moves focus directly onto the panel container
    press("Enter", { on: trigger1 });
    const panel = await screen.findByRole("complementary", { name: "Item" });
    await waitFor(() =>
      expect(
        within(panel).getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" }).value,
      ).toBe("Task 1"),
    );
    expect(document.activeElement).toBe(panel);

    // Pressing J while panel is open advances to Task 2 and keeps focus on the new panel
    press("j");
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Item" })).getByRole<HTMLTextAreaElement>(
          "textbox",
          { name: "Item title" },
        ).value,
      ).toBe("Task 2"),
    );
    expect(document.activeElement).toBe(screen.getByRole("complementary", { name: "Item" }));

    // Pressing Escape closes the panel and returns focus directly to Task 2's row trigger
    press("Escape");
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());
    expect(document.activeElement).toBe(rowTrigger(task2.id));
  });

  it("keeps focus off <body> after Today in open item, Add link + Escape, opening/deleting subtasks", async () => {
    const { space } = await api.createSpace({ name: "Work", template: "project" });
    const { item: parent } = await api.createItem({
      title: "Build launch page",
      type: "task",
      spaceId: space.id,
    });
    await api.createItem({
      title: "Draft hero copy",
      type: "task",
      spaceId: space.id,
      parentId: parent.id,
    });
    await api.createItem({
      title: "Check spacing",
      type: "task",
      spaceId: space.id,
      parentId: parent.id,
    });

    open(`/s/${space.slug}?view=list`);
    await screen.findByText("Build launch page");

    // Open parent item from list
    const parentRowBtn = rowTrigger(parent.id);
    parentRowBtn.focus();
    fireEvent.click(parentRowBtn);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    await waitFor(() =>
      expect(
        within(panel).getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" }).value,
      ).toBe("Build launch page"),
    );

    // 1. Clicking Today inside the open item keeps focus inside the panel (on Clear the day)
    const todayBtn = within(panel).getByRole("button", { name: "Today" });
    todayBtn.focus();
    fireEvent.click(todayBtn);
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "Today" })).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(
      within(panel).getByRole("button", { name: "Clear the day" }),
    );

    // 2. Add link -> Escape returns focus to the Add a link button
    const addLinkPart = within(panel).getByRole("button", { name: "Add link" });
    addLinkPart.focus();
    fireEvent.click(addLinkPart);
    const addressInput = within(panel).getByRole("textbox", { name: "Address" });
    expect(document.activeElement).toBe(addressInput);
    fireEvent.keyDown(addressInput, { key: "Escape" });
    expect(within(panel).queryByRole("textbox", { name: "Address" })).toBeNull();
    expect(document.activeElement).toBe(within(panel).getByRole("button", { name: "Add a link" }));

    // 3. Opening a subtask focuses cleanly inside the opened subtask panel, and Back/Close restores focus
    const subtaskBtn = within(panel).getByRole("button", { name: "Draft hero copy" });
    subtaskBtn.focus();
    fireEvent.click(subtaskBtn);
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Item" })).getByRole<HTMLTextAreaElement>(
          "textbox",
          { name: "Item title" },
        ).value,
      ).toBe("Draft hero copy"),
    );
    const subtaskPanel = screen.getByRole("complementary", { name: "Item" });
    expect(document.activeElement).toBe(subtaskPanel);

    // Navigating back to parent keeps focus cleanly in parent panel
    const backBtn = within(subtaskPanel).getByRole("button", { name: /Part of Build launch page/ });
    backBtn.focus();
    fireEvent.click(backBtn);
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Item" })).getByRole<HTMLTextAreaElement>(
          "textbox",
          { name: "Item title" },
        ).value,
      ).toBe("Build launch page"),
    );
    const restoredPanel = screen.getByRole("complementary", { name: "Item" });
    expect(document.activeElement).toBe(restoredPanel);

    // Closing directly from an opened subtask still restores focus to the parent item's row
    const openSubtaskAgain = within(restoredPanel).getByRole("button", { name: "Draft hero copy" });
    openSubtaskAgain.focus();
    fireEvent.click(openSubtaskAgain);
    await waitFor(() =>
      expect(
        within(screen.getByRole("complementary", { name: "Item" })).getByRole<HTMLTextAreaElement>(
          "textbox",
          { name: "Item title" },
        ).value,
      ).toBe("Draft hero copy"),
    );
    press("Escape");
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());
    expect(document.activeElement).toBe(rowTrigger(parent.id));

    // Re-open parent to test subtask deletion focus handoff
    fireEvent.click(rowTrigger(parent.id));
    const reopenedPanel = await screen.findByRole("complementary", { name: "Item" });
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" })
          .value,
      ).toBe("Build launch page"),
    );

    // 4. Deleting a subtask moves focus to the remaining subtask, then to the Add subtask input
    const deleteFirst = within(reopenedPanel).getByRole("button", {
      name: 'Delete "Draft hero copy"',
    });
    deleteFirst.focus();
    fireEvent.click(deleteFirst);
    await waitFor(() =>
      expect(within(reopenedPanel).queryByRole("button", { name: "Draft hero copy" })).toBeNull(),
    );
    expect(document.activeElement).toBe(
      within(reopenedPanel).getByRole("button", { name: "Check spacing" }),
    );

    const deleteSecond = within(reopenedPanel).getByRole("button", {
      name: 'Delete "Check spacing"',
    });
    deleteSecond.focus();
    fireEvent.click(deleteSecond);
    await waitFor(() =>
      expect(within(reopenedPanel).queryByRole("button", { name: "Check spacing" })).toBeNull(),
    );
    expect(document.activeElement).toBe(
      within(reopenedPanel).getByRole("textbox", { name: "Add subtask to Build launch page" }),
    );

    // Closing the panel restores focus back to the parent item's row in the list
    fireEvent.click(within(reopenedPanel).getByRole("button", { name: "Close the item" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());
    expect(document.activeElement).toBe(rowTrigger(parent.id));
  });

  it("keeps focus off <body> on New view + Escape and Escape in Page title", async () => {
    const { page: createdPage } = await api.createPage({
      title: "Launch checklist",
      contentMd: "- First step",
    });

    // 1. New view -> Escape returns focus to New view button
    open("/views");
    const newViewBtn = await screen.findByRole("button", { name: "New view" });
    newViewBtn.focus();
    fireEvent.click(newViewBtn);
    const nameInput = screen.getByLabelText("View name");
    expect(document.activeElement).toBe(nameInput);
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(screen.queryByLabelText("View name")).toBeNull();
    expect(document.activeElement).toBe(newViewBtn);

    // 2. Escape in Page title reverts title and moves focus to a control in the page header
    cleanup();
    open(`/pages?page=${createdPage.id}`);
    const pageTitle = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Page title",
    });
    await waitFor(() => expect(pageTitle.value).toBe("Launch checklist"));
    pageTitle.focus();
    fireEvent.change(pageTitle, { target: { value: "Temporary edit" } });
    fireEvent.keyDown(pageTitle, { key: "Escape" });
    expect(pageTitle.value).toBe("Launch checklist");
    expect(document.activeElement).not.toBe(pageTitle);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Keep in the sidebar" }),
    );
  });

  it("moves focus to the same button on the next row when completing or planning removes a row", async () => {
    const todayKey = getLocalDateKey();
    const { space } = await api.createSpace({ name: "Home", template: "project" });
    await api.createItem({ title: "Wash dishes", type: "task", spaceId: space.id });
    await api.createItem({ title: "Sweep floor", type: "task", spaceId: space.id });

    // 1. Space list: finishing Wash dishes focuses Sweep floor's Complete button
    open(`/s/${space.slug}?view=list`);
    const finishDishes = await screen.findByRole("button", {
      name: 'Mark "Wash dishes" as complete',
    });
    finishDishes.focus();
    fireEvent.click(finishDishes);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: 'Mark "Wash dishes" as complete' })).toBeNull(),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: 'Mark "Sweep floor" as complete' }),
    );

    // 2. Today -> Plan for today & Plan the day picker
    cleanup();
    await api.createItem({ title: "Plan one", type: "task", scheduledFor: todayKey });
    await api.createItem({ title: "Plan two", type: "task", scheduledFor: todayKey });
    await api.createItem({ title: "Unscheduled A", type: "task", spaceId: space.id });
    await api.createItem({ title: "Unscheduled B", type: "task", spaceId: space.id });

    open("/today");
    const finishPlanOne = await screen.findByRole("button", {
      name: 'Mark "Plan one" as complete',
    });
    finishPlanOne.focus();
    fireEvent.click(finishPlanOne);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: 'Mark "Plan one" as incomplete' })).toBeTruthy(),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: 'Mark "Plan two" as complete' }),
    );

    // Open Plan the day picker -> adding Unscheduled A moves focus directly to the next row's Add button
    fireEvent.click(screen.getByRole("button", { name: "Plan the day" }));
    const addA = await screen.findByRole("button", {
      name: 'Add "Unscheduled A" to the plan',
    });
    addA.focus();
    fireEvent.click(addA);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: 'Add "Unscheduled A" to the plan' })).toBeNull(),
    );
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.getAttribute("data-row-action")).toBe("add");
  });

  it("wires readable drag announcements on Today and keeps focus when clearing Due soon rows", async () => {
    const todayKey = getLocalDateKey();
    const { item: planItem } = await api.createItem({
      title: "Draft newsletter",
      type: "task",
      scheduledFor: todayKey,
    });
    await api.createItem({
      title: "Pay electricity",
      type: "task",
      dueAt: `${todayKey}T23:59:59.000Z`,
    });
    await api.createItem({
      title: "Renew domain",
      type: "task",
      dueAt: `${todayKey}T23:59:59.000Z`,
    });

    let capturedResult: ReturnType<typeof groupDrag.useGroupDrag> | undefined;
    const realUseGroupDrag = groupDrag.useGroupDrag;
    vi.spyOn(groupDrag, "useGroupDrag").mockImplementation((opts) => {
      const res = realUseGroupDrag(opts);
      capturedResult = res;
      return res;
    });

    open("/today");
    await screen.findByText("Draft newsletter");

    // Today's drag handle has readable announcements and no "sortable" roledescription
    expect(
      capturedResult?.dndProps.accessibility.announcements.onDragStart({
        active: fakeActive(planItem.id),
      }),
    ).toBe('Picked up "Draft newsletter". Plan for today, 1 of 1.');
    const handle = screen.getByRole("button", { name: 'Drag "Draft newsletter"' });
    expect(handle.getAttribute("aria-roledescription")).toBeNull();

    // Pressing Today in Due soon moves focus to the next Due soon row's Today button
    const dueFirst = await screen.findByRole("button", {
      name: 'Schedule "Pay electricity" for today',
    });
    dueFirst.focus();
    fireEvent.click(dueFirst);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: 'Schedule "Pay electricity" for today' }),
      ).toBeNull(),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: 'Schedule "Renew domain" for today' }),
    );
  });

  it("excludes overlay ItemPanel from isModalOrDialogOpen() while still detecting real dialogs and drawers", () => {
    const overlayPanel = document.createElement("aside");
    overlayPanel.setAttribute("data-item-panel", "");
    overlayPanel.setAttribute("role", "dialog");
    overlayPanel.setAttribute("aria-modal", "true");
    document.body.appendChild(overlayPanel);
    expect(isModalOrDialogOpen()).toBe(false);

    const drawer = document.createElement("aside");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-modal", "true");
    document.body.appendChild(drawer);
    expect(isModalOrDialogOpen()).toBe(true);
    drawer.remove();
    expect(isModalOrDialogOpen()).toBe(false);

    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    expect(isModalOrDialogOpen()).toBe(true);
    dialog.remove();
    overlayPanel.remove();
  });

  it("manages focus, Tab trapping, inert backdrop, and focus return for the narrow navigation drawer", async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    try {
      open("/today");
      const openMenuBtn = await screen.findByRole("button", { name: "Open navigation menu" });
      openMenuBtn.focus();
      fireEvent.click(openMenuBtn);

      // Opening moves focus into the modal drawer and marks sibling shell content inert
      const drawer = screen.getByRole("dialog", { name: "Navigation" });
      expect(drawer.getAttribute("aria-modal")).toBe("true");
      const closeBtn = within(drawer).getByRole("button", { name: "Close navigation" });
      expect(document.activeElement).toBe(closeBtn);
      expect(document.querySelector("main")?.closest("[inert]")).not.toBeNull();
      expect(document.querySelector("header")?.closest("[inert]")).not.toBeNull();

      // Tab and Shift+Tab wrap inside the drawer without escaping behind the backdrop
      fireEvent.keyDown(closeBtn, { key: "Tab", shiftKey: true });
      expect(drawer.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(closeBtn);
      const lastFocusable = document.activeElement as HTMLElement;
      fireEvent.keyDown(lastFocusable, { key: "Tab" });
      expect(document.activeElement).toBe(closeBtn);

      // Closing via Escape restores focus to the trigger button and clears inert
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
      expect(document.querySelector("main")?.closest("[inert]")).toBeNull();
      expect(document.activeElement).toBe(openMenuBtn);

      // Closing via backdrop click restores focus to the trigger button
      fireEvent.click(openMenuBtn);
      screen.getByRole("dialog", { name: "Navigation" });
      fireEvent.click(screen.getByRole("button", { name: "Close navigation menu" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
      expect(document.activeElement).toBe(openMenuBtn);

      // Closing via Close navigation button restores focus to the trigger button
      fireEvent.click(openMenuBtn);
      const drawerAgain = screen.getByRole("dialog", { name: "Navigation" });
      fireEvent.click(within(drawerAgain).getByRole("button", { name: "Close navigation" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
      expect(document.activeElement).toBe(openMenuBtn);

      // Navigating via a drawer link closes the drawer without forcing focus back to the trigger
      fireEvent.click(openMenuBtn);
      const drawerNav = screen.getByRole("dialog", { name: "Navigation" });
      const intakeLink = within(drawerNav).getByRole("link", { name: "Intake" });
      fireEvent.click(intakeLink);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
      await waitFor(() => expect(window.location.pathname).toBe("/intake"));
      expect(document.activeElement).not.toBe(openMenuBtn);
    } finally {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("applies modal dialog semantics, inert shell, and Tab trapping to overlay ItemPanel while keeping J/K and Escape focus return", async () => {
    const originalInnerWidth = window.innerWidth;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "innerWidth", {
      value: 900,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: query.includes("48rem"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    try {
      const { space } = await api.createSpace({ name: "Work", template: "project" });
      const { item: task1 } = await api.createItem({
        title: "First overlay task",
        type: "task",
        spaceId: space.id,
      });
      const { item: task2 } = await api.createItem({
        title: "Second overlay task",
        type: "task",
        spaceId: space.id,
      });

      open(`/s/${space.slug}?view=list`);
      await screen.findByText("Second overlay task");

      const trigger1 = rowTrigger(task1.id);
      trigger1.focus();
      press("Enter", { on: trigger1 });

      const dialog = await screen.findByRole("dialog", { name: "Item" });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.getAttribute("data-overlay")).toBe("true");
      await waitFor(() =>
        expect(
          within(dialog).getByRole<HTMLTextAreaElement>("textbox", { name: "Item title" }).value,
        ).toBe("First overlay task"),
      );
      expect(document.activeElement).toBe(dialog);
      expect(document.querySelector("main")?.hasAttribute("inert")).toBe(true);

      // Tab and Shift+Tab wrap inside the overlay dialog
      fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(dialog);
      const lastInDialog = document.activeElement as HTMLElement;
      fireEvent.keyDown(lastInDialog, { key: "Tab" });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(lastInDialog);

      // J shortcut still navigates to Task 2 while overlay dialog is open
      dialog.focus();
      press("j", { on: dialog });
      await waitFor(() =>
        expect(
          within(screen.getByRole("dialog", { name: "Item" })).getByRole<HTMLTextAreaElement>(
            "textbox",
            { name: "Item title" },
          ).value,
        ).toBe("Second overlay task"),
      );

      // Escape closes the overlay dialog, clears inert, and restores focus to Task 2's row
      press("Escape", { on: screen.getByRole("dialog", { name: "Item" }) });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Item" })).toBeNull());
      expect(document.querySelector("main")?.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(rowTrigger(task2.id));
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: originalInnerWidth,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("keeps nested modal dialogs (such as PictureViewer) interactive and non-inert inside an overlay ItemPanel", async () => {
    const originalInnerWidth = window.innerWidth;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    try {
      const { item } = await api.createItem({
        title: "Check floor plan",
        type: "task",
        description: "![Floor plan](/files/0123456789abcdef0123456789abcdef/Floor-plan.svg)",
      });

      open(`/intake?item=${item.id}`);
      const panelDialog = await screen.findByRole("dialog", { name: "Item" });
      expect(panelDialog.getAttribute("aria-modal")).toBe("true");
      expect(document.querySelector("main")?.hasAttribute("inert")).toBe(true);
      expect(panelDialog.closest("[inert]")).toBeNull();

      // Clicking the picture inside the overlay item panel opens PictureViewer titled "Floor plan"
      const pictureImg = await within(panelDialog).findByRole("img", {
        name: "Floor plan",
      });
      fireEvent.click(pictureImg);

      const pictureDialog = await screen.findByRole("dialog", { name: "Floor plan" });
      expect(pictureDialog.closest("[inert]")).toBeNull();
      expect(isModalOrDialogOpen()).toBe(true);
      const originalLink = within(pictureDialog).getByRole<HTMLAnchorElement>("link", {
        name: "Open the original",
      });
      expect(originalLink.getAttribute("href")).toBe(
        "/files/0123456789abcdef0123456789abcdef/Floor-plan.svg",
      );
      expect(originalLink.getAttribute("target")).toBe("_blank");

      // Closing the nested dialog keeps the overlay ItemPanel open underneath
      fireEvent.click(within(pictureDialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Floor plan" })).toBeNull());
      expect(screen.getByRole("dialog", { name: "Item" })).toBeTruthy();
      expect(isModalOrDialogOpen()).toBe(false);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: originalInnerWidth,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });
});
