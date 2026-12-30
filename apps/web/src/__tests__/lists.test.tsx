import type { FieldDefinition, Item, SpaceSavedView } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { NO_FILTERS } from "../modules/board/spaceFilters.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { PriorityBadge } from "../ui/PriorityBadge.tsx";
import {
  itemPage,
  makeItem,
  makeLabel,
  makeSpace,
  pickFromActionPicker,
  show,
  shownItems,
  TODAY,
} from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({ Link: "a" }));

const field = (key: string, type: FieldDefinition["type"], position = 0): FieldDefinition => ({
  id: `field-${key}`,
  spaceId: "app",
  key: key.toLowerCase(),
  label: key,
  type,
  options: [],
  position,
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
});

const item = (title: string, overrides: Partial<Item> = {}) =>
  makeItem(title, { spaceId: "app", statusId: "todo", ...overrides });

const savedView = (name: string, overrides: Partial<SpaceSavedView>): SpaceSavedView => ({
  id: name,
  name,
  ...NO_FILTERS,
  sortKey: "status",
  sortAsc: true,
  ...overrides,
});

const LABELS = [makeLabel("bug", "Bug", "app"), makeLabel("ux", "UX polish")];

interface Page {
  items: Item[];
  /** The items among them that wait for others. */
  blocked?: string[];
  view?: "list" | "kanban" | "table";
  savedViews?: SpaceSavedView[];
  fieldDefinitions?: FieldDefinition[];
  onOpenItem?: (id: string) => void;
}

/** The page of a Space. The server answers with all its items, whatever the page asks for. */
function openSpace({ items, view = "list", savedViews = [], fieldDefinitions = [], ...on }: Page) {
  let entry = makeSpace("app", "App", { settings: { savedViews }, fieldDefinitions });
  const listItems = vi.spyOn(api, "listItems").mockResolvedValue({
    ...itemPage(items),
    activeBlockerCounts: Object.fromEntries((on.blocked ?? []).map((id) => [id, 1])),
  });
  const updateSpace = vi.spyOn(api, "updateSpace").mockImplementation(async (_id, patch) => {
    const settings = patch.settings ?? entry.space.settings;
    entry = { ...entry, space: { ...entry.space, settings, version: entry.space.version + 1 } };
    return { space: entry.space };
  });
  const updateItem = vi.spyOn(api, "updateItem").mockImplementation(async (id, patch) => {
    const { expectedVersion: _, ...change } = patch;
    const saved = items.find((other) => other.id === id) ?? item(id);
    return { item: { ...saved, ...change, version: saved.version + 1 } as Item };
  });

  function SpacePage() {
    const { data } = useQuery({
      queryKey: queryKeys.bootstrap(TODAY),
      queryFn: async () => ({ spaces: [entry] }),
      initialData: { spaces: [entry] },
    });
    return (
      <SpaceView
        entry={data.spaces[0] ?? entry}
        labels={LABELS}
        initialView={view}
        onOpenItem={on.onOpenItem ?? (() => {})}
      />
    );
  }
  const { client } = show(<SpacePage />);
  return { client, listItems, updateSpace, updateItem };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });

/** Switches choices on or off in the menu with all the filters. */
function chooseFilters(...names: string[]) {
  fireEvent.click(button(/^Filter/));
  const menu = within(screen.getByRole("dialog", { name: "Filter items" }));
  for (const name of names) {
    fireEvent.click(menu.queryByRole("button", { name }) ?? menu.getByRole("switch", { name }));
  }
  fireEvent.keyDown(document, { key: "Escape" });
}

describe("Lists and boards", () => {
  beforeEach(() => {
    vi.spyOn(api, "listEvents").mockResolvedValue({ events: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("tells the address which tab is open, and opens with that one the next time", () => {
    const onChangeView = vi.fn();
    const space = makeSpace("app", "App");
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));
    const open = () =>
      show(<SpaceView entry={space} onChangeView={onChangeView} onOpenItem={() => {}} />);
    const { unmount } = open();
    fireEvent.click(button("Board"));
    expect(onChangeView).toHaveBeenCalledWith("kanban");
    unmount();
    open();
    expect(button("Board").getAttribute("aria-pressed")).toBe("true");
  });

  describe("Filters", () => {
    const ITEMS = [
      item("Crash", { priority: "urgent", labelIds: ["bug"] }),
      item("Login", { priority: "high" }),
      item("Typo", { priority: "low", labelIds: ["ux"] }),
    ];

    it("show the items with any of the chosen values, and say what is on", async () => {
      const { listItems } = openSpace({ items: ITEMS });
      await screen.findByText("Crash");
      chooseFilters("Urgent", "High");
      expect(shownItems()).toEqual(["Crash", "Login"]);
      expect(screen.getByText("Urgent or High")).toBeTruthy();
      expect(screen.getByText("2 open")).toBeTruthy();
      await waitFor(() =>
        expect(listItems).toHaveBeenLastCalledWith(
          expect.objectContaining({ spaceId: "app", priority: ["urgent", "high"], labelId: [] }),
        ),
      );

      chooseFilters("Bug");
      expect(shownItems()).toEqual(["Crash"]);
      fireEvent.click(button("Remove filter: Priority"));
      fireEvent.click(button("Remove filter: Label"));
      expect(shownItems()).toEqual(["Crash", "Login", "Typo"]);
    });

    it("ask the server for a search, which also finds items that are not loaded", async () => {
      const { listItems } = openSpace({ items: ITEMS });
      await screen.findByText("Crash");
      fireEvent.change(screen.getByLabelText("Search items"), { target: { value: " log " } });
      expect(shownItems()).toEqual(["Login"]);
      await waitFor(() =>
        expect(listItems).toHaveBeenLastCalledWith(
          expect.objectContaining({ titleContains: "log" }),
        ),
      );
      fireEvent.change(screen.getByLabelText("Search items"), { target: { value: "nothing" } });
      expect(screen.getByText("No items match these filters.")).toBeTruthy();
      fireEvent.click(button("Clear filters"));
      expect(shownItems()).toHaveLength(3);
    });

    it("are still on when the Space opens again, but not the search", async () => {
      openSpace({ items: ITEMS });
      await screen.findByText("Crash");
      chooseFilters("Low");
      fireEvent.change(screen.getByLabelText("Search items"), { target: { value: "crash" } });
      expect(shownItems()).toEqual([]);
      cleanup();

      openSpace({ items: ITEMS });
      await screen.findByText("Typo");
      expect(shownItems()).toEqual(["Typo"]);
    });

    it("surfaces a deleted label filter instead of silently widening to everything (#47)", async () => {
      openSpace({ items: ITEMS, savedViews: [savedView("Old", { labelIds: ["deleted"] })] });
      await screen.findByText("Crash");
      fireEvent.click(button(/^Old/));
      expect(button(/^Old/).getAttribute("aria-pressed")).toBe("true");
      expect(shownItems()).toEqual([]);
      expect(screen.getByText(/filters by a deleted label/i)).toBeTruthy();
      fireEvent.click(button("Remove deleted filter"));
      expect(shownItems()).toHaveLength(3);
    });

    it("leave out completed items", async () => {
      openSpace({
        items: [item("Open"), item("Finished", { statusId: "done", completedAt: "2026-12-21" })],
        view: "table",
      });
      await screen.findByText("Finished");
      chooseFilters("Show completed");
      expect(shownItems()).toEqual(["Open"]);
    });

    const due = (dateKey: string) => ({ dueAt: `${dateKey}T23:59:59.000Z` });
    const DONE = { statusId: "done", completedAt: "2026-12-21T09:00:00.000Z" };

    it("show what is due by then (including multi-select overdue + upcoming), but nothing that is done", async () => {
      const { listItems } = openSpace({
        items: [
          item("Late", due("2026-12-21")),
          item("Handed in", { ...due("2026-12-21"), ...DONE }),
          item("Now", due(TODAY)),
          item("In a week", due("2026-12-28")),
          item("Later", due("2026-12-29")),
          item("Whenever"),
        ],
        view: "table",
      });
      await screen.findByText("Late");
      chooseFilters("Overdue");
      expect(shownItems()).toEqual(["Late"]);
      await waitFor(() =>
        expect(listItems).toHaveBeenLastCalledWith(
          expect.objectContaining({ dueBefore: "2026-12-21", includeCompleted: false }),
        ),
      );
      // Multi-select: Overdue + In the next 7 days in one view!
      chooseFilters("In the next 7 days");
      expect(shownItems()).toEqual(["In a week", "Late", "Now"]);
      expect(button("Remove filter: Due").parentElement?.textContent).toBe(
        "Due: Overdue or In the next 7 days",
      );
      chooseFilters("Overdue");
      expect(shownItems()).toEqual(["In a week", "Now"]);
      expect(button("Remove filter: Due").parentElement?.textContent).toBe(
        "Due: In the next 7 days",
      );
      chooseFilters("In the next 7 days");
      expect(shownItems()).toHaveLength(6);
    });

    it("supports No label, More filters (Planned, Estimate, Finished), and legacy dueWindow in localStorage", async () => {
      openSpace({
        items: [
          item("Quick unscheduled", { estimatedMinutes: 15 }),
          item("Long scheduled", {
            estimatedMinutes: 90,
            scheduledFor: TODAY,
            labelIds: ["bug"],
          }),
          item("Finished today", {
            ...DONE,
            completedAt: `${TODAY}T10:00:00.000Z`,
          }),
        ],
        view: "table",
      });
      await screen.findByText("Quick unscheduled");

      // No label filter (table defaults to status sort: open todo before done)
      chooseFilters("No label");
      expect(shownItems()).toEqual(["Quick unscheduled", "Finished today"]);
      fireEvent.click(button("Remove filter: Label"));

      // More filters: Estimate <= 15m and Planned: No day
      fireEvent.click(button(/^Filter/));
      const menu = within(screen.getByRole("dialog", { name: "Filter items" }));
      fireEvent.click(menu.getByText("More filters"));
      fireEvent.click(
        within(menu.getByRole("group", { name: "Estimate" })).getByRole("button", {
          name: "Up to 15 minutes",
        }),
      );
      fireEvent.click(
        within(menu.getByRole("group", { name: "Planned" })).getByRole("button", {
          name: "No day",
        }),
      );
      fireEvent.keyDown(document, { key: "Escape" });
      expect(shownItems()).toEqual(["Quick unscheduled"]);
      fireEvent.click(button("Clear filters"));

      // Finished still appears even when Show completed is turned off
      chooseFilters("Show completed");
      expect(shownItems()).toEqual(["Long scheduled", "Quick unscheduled"]);
      fireEvent.click(button(/^Filter/));
      const menu2 = within(screen.getByRole("dialog", { name: "Filter items" }));
      fireEvent.click(menu2.getByText("More filters"));
      fireEvent.click(
        within(menu2.getByRole("group", { name: "Finished" })).getByRole("button", {
          name: "Today",
        }),
      );
      fireEvent.keyDown(document, { key: "Escape" });
      expect(shownItems()).toEqual(["Finished today"]);
      cleanup();

      // Legacy dueWindow stored in localStorage upgrades cleanly to dueWindows
      localStorage.setItem(
        "b4work-space-filters:app",
        JSON.stringify({ filters: { dueWindow: "overdue" } }),
      );
      openSpace({ items: [item("Late", due("2026-12-21")), item("Soon", due(TODAY))] });
      await screen.findByText("Late");
      expect(shownItems()).toEqual(["Late"]);
    });

    it("show only what is blocked, or everything else", async () => {
      const { listItems } = openSpace({
        items: [item("Paint"), item("Furniture"), item("Moved in", DONE)],
        blocked: ["Furniture", "Moved in"],
        view: "table",
      });
      await screen.findByText("Paint");
      chooseFilters("Only blocked");
      expect(shownItems()).toEqual(["Furniture"]);
      await waitFor(() =>
        expect(listItems).toHaveBeenLastCalledWith(
          expect.objectContaining({ blockedOnly: true, unblockedOnly: false }),
        ),
      );
      chooseFilters("Without blocked");
      expect(shownItems()).toEqual(["Paint", "Moved in"]);
      fireEvent.click(button("Remove filter: Without blocked"));
      expect(shownItems()).toHaveLength(3);
    });

    it("that an older version left on still hide what is blocked", async () => {
      localStorage.setItem(
        "b4work-space-filters:app",
        JSON.stringify({ filters: { hideBlocked: true } }),
      );
      openSpace({ items: [item("Paint"), item("Furniture")], blocked: ["Furniture"] });
      await screen.findByText("Paint");
      expect(shownItems()).toEqual(["Paint"]);
    });
  });

  describe("Saved views", () => {
    const ITEMS = [
      item("Crash", { priority: "urgent" }),
      item("Broken link", { priority: "urgent" }),
      item("Typo", { priority: "low" }),
    ];

    it("keep the filters and the order, and can be changed and deleted", async () => {
      const { updateSpace } = openSpace({ items: ITEMS, view: "table" });
      const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
      await screen.findByText("Crash");
      expect(screen.queryByRole("button", { name: "Save view" })).toBeNull();
      chooseFilters("Urgent");
      fireEvent.click(button("Title"));
      expect(shownItems()).toEqual(["Broken link", "Crash"]);

      fireEvent.click(button("Save view"));
      fireEvent.change(screen.getByLabelText("Name of the view"), {
        target: { value: "  Fires  " },
      });
      fireEvent.click(button("Save"));
      await screen.findByText('Saved view "Fires"');
      expect(updateSpace).toHaveBeenLastCalledWith(
        "app",
        {
          settings: {
            savedViews: [
              {
                ...NO_FILTERS,
                id: expect.any(String),
                name: "Fires",
                priorities: ["urgent"],
                sortKey: "title",
                sortAsc: true,
              },
            ],
          },
        },
        { batchId: expect.any(String) },
      );

      // Back to everything, and to the view again
      fireEvent.click(button("All"));
      expect(shownItems()).toHaveLength(3);
      fireEvent.click(button("Fires"));
      expect(shownItems()).toEqual(["Broken link", "Crash"]);

      chooseFilters("Low");
      fireEvent.click(button("Update “Fires”"));
      await screen.findByText('Updated view "Fires"');
      expect(updateSpace.mock.lastCall?.[1].settings).toMatchObject({
        savedViews: [{ name: "Fires", priorities: ["urgent", "low"] }],
      });

      fireEvent.click(button('Delete saved view "Fires"'));
      await screen.findByText('Deleted view "Fires"');
      expect(screen.queryByRole("group", { name: "Saved views" })).toBeNull();
      expect(shownItems()).toHaveLength(3);
      const undo = screen.getAllByRole("button", { name: "Undo" }).at(-1);
      fireEvent.click(undo as HTMLElement);
      await waitFor(() =>
        expect(undoBatch).toHaveBeenCalledWith(updateSpace.mock.lastCall?.[2]?.batchId),
      );
    });
  });

  describe("Adding an item", () => {
    const add = (text: string) => {
      fireEvent.change(screen.getByLabelText("Add item to App"), { target: { value: text } });
      fireEvent.click(button("Add item"));
    };
    const added = async () => {
      await waitFor(() => expect(api.createItem).toHaveBeenCalledTimes(1));
      return vi.mocked(api.createItem).mock.lastCall?.[0];
    };

    beforeEach(() => {
      vi.spyOn(api, "createItem").mockImplementation(async (input) => ({
        item: item(input.title, input as Partial<Item>),
      }));
    });

    it("understands a priority, a label and a deadline", async () => {
      openSpace({ items: [] });
      add("Fix header !high #bug due:fri");
      expect(await added()).toMatchObject({
        spaceId: "app",
        title: "Fix header",
        priority: "high",
        labelIds: ["bug"],
        dueAt: "2026-12-25T23:59:59.000Z",
      });
    });

    it("gives it what the page is filtered by, so that it shows", async () => {
      openSpace({ items: [item("Crash", { priority: "urgent", labelIds: ["bug"] })] });
      await screen.findByText("Crash");
      chooseFilters("Urgent", "Bug", "In Progress");
      add("Broken link");
      expect(await added()).toMatchObject({
        priority: "urgent",
        labelIds: ["bug"],
        statusId: "doing",
      });
      expect(screen.queryByText(/the filters hide it/)).toBeNull();
    });

    it("says so when the filters hide it", async () => {
      openSpace({ items: [item("Crash")] });
      await screen.findByText("Crash");
      fireEvent.change(screen.getByLabelText("Search items"), { target: { value: "crash" } });
      add("Header");
      await screen.findByText('Added "Header", but the filters hide it');
      fireEvent.click(button("Clear filters"));
      expect((screen.getByLabelText("Search items") as HTMLInputElement).value).toBe("");
    });
  });

  describe("The list", () => {
    const FINISHED = item("Finished", {
      statusId: "done",
      completedAt: "2026-12-21T09:00:00.000Z",
    });

    it("starts with finished work closed, and remembers what someone opened", async () => {
      openSpace({ items: [item("Open"), FINISHED] });
      await screen.findByText("Open");
      expect(shownItems()).toEqual(["Open"]);
      fireEvent.click(button(/^Done/));
      expect(shownItems()).toEqual(["Open", "Finished"]);
      cleanup();

      openSpace({ items: [item("Open"), FINISHED] });
      await screen.findByText("Open");
      expect(shownItems()).toEqual(["Open", "Finished"]);
    });

    it("opens finished work for someone who filters by it", async () => {
      openSpace({ items: [item("Open"), FINISHED] });
      await screen.findByText("Open");
      chooseFilters("Done");
      expect(shownItems()).toEqual(["Finished"]);
    });

    it("marks an item as done with one click, which can be undone", async () => {
      const { updateItem } = openSpace({ items: [item("Crash")] });
      const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
      await screen.findByText("Crash");
      fireEvent.click(button('Mark "Crash" as complete'));
      await screen.findByText('Completed "Crash"');
      expect(updateItem).toHaveBeenCalledWith(
        "Crash",
        { completedAt: expect.any(String) },
        { batchId: expect.any(String) },
      );
      fireEvent.click(button("Undo"));
      await waitFor(() =>
        expect(undoBatch).toHaveBeenCalledWith(updateItem.mock.lastCall?.[2]?.batchId),
      );
    });

    it("changes the status with the menu of a row, which can be undone", async () => {
      const { updateItem } = openSpace({ items: [item("Crash")] });
      await screen.findByText("Crash");
      fireEvent.click(button('Actions for "Crash"'));
      const choice = (name: string) => screen.getByRole("menuitemradio", { name });
      expect(choice("Todo").getAttribute("aria-checked")).toBe("true");
      expect(choice("In Progress").getAttribute("aria-checked")).toBe("false");
      fireEvent.click(choice("In Progress"));
      expect(screen.queryByRole("menu")).toBeNull();
      await screen.findByText('Moved "Crash" to In Progress');
      expect(updateItem).toHaveBeenCalledWith(
        "Crash",
        { statusId: "doing" },
        { batchId: expect.any(String) },
      );
      expect(button("Undo")).toBeTruthy();
    });

    it("selects a range with Shift, changes all of it, and lets go with Escape", async () => {
      openSpace({ items: [item("One"), item("Two"), item("Three")] });
      const bulkUpdate = vi
        .spyOn(api, "bulkUpdateItems")
        .mockResolvedValue({ batchId: "batch", updatedCount: 3 });
      await screen.findByText("One");
      fireEvent.click(screen.getByLabelText('Select "One"'));
      fireEvent.click(screen.getByLabelText('Select "Three"'), { shiftKey: true });
      expect(screen.getByText("3 selected")).toBeTruthy();
      pickFromActionPicker("Bulk set priority", "High");
      await screen.findByText("Set priority to high (3 items)");
      expect(bulkUpdate).toHaveBeenCalledWith(
        { ids: ["One", "Two", "Three"], patch: { priority: "high" }, spaceId: "app" },
        { batchId: expect.any(String) },
      );
      expect(screen.queryByText("3 selected")).toBeNull();

      fireEvent.click(screen.getByLabelText('Select "Two"'));
      fireEvent.click(button("Select all 3"));
      expect(screen.getByText("3 selected")).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByText("3 selected")).toBeNull();
    });

    it("can be grouped in another way", async () => {
      openSpace({
        items: [
          item("Someday"),
          item("Now", { scheduledFor: TODAY }),
          item("Late", { scheduledFor: "2026-12-20" }),
        ],
      });
      await screen.findByText("Now");
      // Default Group by: None shows status picker directly on rows; Status hides it because the section names it
      expect(screen.getByLabelText('Status for "Now"')).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "status" } });
      expect(screen.queryByLabelText('Status for "Now"')).toBeNull();
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "schedule" } });
      expect(screen.getByLabelText('Status for "Now"')).toBeTruthy();
      expect(shownItems()).toEqual(["Late", "Now", "Someday"]);
      expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "From earlier1",
        "Today1",
        "Not scheduled1",
      ]);
    });
  });

  describe("The board", () => {
    it("marks a card as done without opening it, and closes its form with Escape", async () => {
      const onOpenItem = vi.fn();
      const { updateItem } = openSpace({ items: [item("Crash")], view: "kanban", onOpenItem });
      await screen.findByText("Crash");
      fireEvent.click(button('Mark "Crash" as complete'));
      await waitFor(() => expect(updateItem).toHaveBeenCalledTimes(1));
      expect(onOpenItem).not.toHaveBeenCalled();
      fireEvent.click(button("Crash"));
      expect(onOpenItem).toHaveBeenCalledWith("Crash");

      fireEvent.click(button("Add card to Todo"));
      const title = screen.getByLabelText("New card in Todo");
      expect(document.activeElement).toBe(title);
      fireEvent.keyDown(title, { key: "Escape" });
      expect(screen.queryByLabelText("New card in Todo")).toBeNull();
    });

    it("closes empty columns on request, and remembers it", async () => {
      openSpace({ items: [item("Crash")], view: "kanban" });
      await screen.findByText("Crash");
      // Canceled work starts closed
      expect(screen.getAllByRole("button", { name: /^Expand .* column$/ })).toHaveLength(1);
      fireEvent.click(button("Collapse empty"));
      expect(screen.getAllByRole("button", { name: /^Expand .* column$/ })).toHaveLength(3);
      cleanup();

      openSpace({ items: [item("Crash")], view: "kanban" });
      await screen.findByText("Crash");
      expect(screen.getAllByRole("button", { name: /^Expand .* column$/ })).toHaveLength(3);
      fireEvent.click(button("Expand all"));
      expect(screen.queryByRole("button", { name: /^Expand .* column$/ })).toBeNull();
    });

    it("points out that a lot is in progress", async () => {
      const inProgress = (count: number) =>
        Array.from({ length: count }, (_, i) => item(`Task ${i}`, { statusId: "doing" }));
      openSpace({ items: inProgress(5), view: "kanban" });
      await screen.findByText("Task 0");
      expect(screen.queryByTitle(/a lot to have in progress/)).toBeNull();
      cleanup();

      openSpace({ items: inProgress(6), view: "kanban" });
      await screen.findByText("Task 0");
      expect(screen.getByTitle(/a lot to have in progress/).textContent).toBe("6");
    });

    it("only has the columns that someone filters by", async () => {
      openSpace({ items: [item("Crash")], view: "kanban" });
      await screen.findByText("Crash");
      chooseFilters("Todo", "In Progress");
      expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "Todo",
        "In Progress",
      ]);
    });
  });

  describe("The table", () => {
    it("changes a deadline and the fields of the Space in place", async () => {
      const { updateItem } = openSpace({
        items: [item("Launch", { fields: { estimate: 3 } })],
        view: "table",
        fieldDefinitions: [field("Estimate", "number"), field("Reviewed", "checkbox", 1)],
      });
      await screen.findByText("Launch");
      const due = screen.getByLabelText('Table due date for "Launch"');
      fireEvent.focus(due);
      fireEvent.change(due, { target: { value: "2026-12-30" } });
      fireEvent.keyDown(due, { key: "Enter" });
      fireEvent.click(screen.getByLabelText('Reviewed for "Launch"'));
      const estimate = screen.getByLabelText<HTMLInputElement>('Estimate for "Launch"');
      expect(estimate.type).toBe("text");
      expect(estimate.inputMode).toBe("decimal");
      expect(estimate.className).toContain("text-right");
      expect(estimate.className).toContain("tabular-nums");
      expect(screen.getByRole("columnheader", { name: "Estimate" }).className).toContain(
        "text-right",
      );
      fireEvent.focus(estimate);
      fireEvent.change(estimate, { target: { value: "ca. 8" } });
      fireEvent.keyDown(estimate, { key: "Enter" });
      expect(screen.getByRole("alert").textContent).toBe("Not a number (still 3)");
      fireEvent.change(estimate, { target: { value: "8" } });
      fireEvent.keyDown(estimate, { key: "Enter" });
      fireEvent.blur(estimate);
      await waitFor(() => expect(updateItem).toHaveBeenCalledTimes(3));
      expect(updateItem.mock.calls.map(([, patch]) => patch)).toEqual([
        { dueAt: "2026-12-30T23:59:59.000Z" },
        { fields: { reviewed: true } },
        { fields: { estimate: 8 } },
      ]);
    });

    it("starts with a few fields, shows others on request, and can be used with the keyboard", async () => {
      const onOpenItem = vi.fn();
      openSpace({
        items: [item("Launch")],
        view: "table",
        fieldDefinitions: ["One", "Two", "Three", "Four", "Five"].map((key, i) =>
          field(key, "text", i),
        ),
        onOpenItem,
      });
      await screen.findByText("Launch");
      expect(screen.getByRole("columnheader", { name: "Four" })).toBeTruthy();
      expect(screen.queryByRole("columnheader", { name: "Five" })).toBeNull();
      fireEvent.click(button("Fields (4/5)"));
      fireEvent.click(screen.getByLabelText("Five"));
      expect(screen.getByRole("columnheader", { name: "Five" })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Field columns" })).toBeNull();

      fireEvent.keyDown(window, { key: "j" });
      fireEvent.keyDown(window, { key: "o" });
      expect(onOpenItem).toHaveBeenCalledWith("Launch");
    });

    it("sorts by a column, and the other way around", async () => {
      openSpace({
        items: [
          item("Typo", { priority: "low" }),
          item("Crash", { priority: "urgent" }),
          item("Login", { priority: "high" }),
        ],
        view: "table",
      });
      await screen.findByText("Crash");
      const header = () => screen.getByRole("columnheader", { name: "Priority" });
      fireEvent.click(within(header()).getByRole("button"));
      expect(shownItems()).toEqual(["Crash", "Login", "Typo"]);
      expect(header().getAttribute("aria-sort")).toBe("ascending");
      fireEvent.click(within(header()).getByRole("button"));
      expect(shownItems()).toEqual(["Typo", "Login", "Crash"]);
      expect(header().getAttribute("aria-sort")).toBe("descending");
    });

    it("selects everything with the box in the header", async () => {
      openSpace({ items: [item("One"), item("Two")], view: "table" });
      await screen.findByText("One");
      fireEvent.click(screen.getByLabelText("Select all visible items"));
      expect(screen.getByText("2 selected")).toBeTruthy();
      fireEvent.click(screen.getByLabelText("Select all visible items"));
      expect(screen.queryByText("2 selected")).toBeNull();
    });

    it("renders valid CSS column and table widths for Choice fields with empty options", async () => {
      openSpace({
        items: [item("Launch")],
        view: "table",
        fieldDefinitions: [field("Channel", "select")],
      });
      await screen.findByText("Launch");
      expect(screen.getByRole("columnheader", { name: "Channel" })).toBeTruthy();

      const table = screen.getByRole("table");
      const tableStyleAttr = table.getAttribute("style") ?? "";
      expect(tableStyleAttr).not.toContain("Infinity");
      expect(tableStyleAttr).not.toContain("NaN");
      expect(table.style.minWidth).toContain("max(calc(5.95ch + 2.5rem), calc(0ch + 3rem))");

      for (const col of table.querySelectorAll("colgroup col")) {
        const colStyleAttr = col.getAttribute("style") ?? "";
        expect(colStyleAttr).not.toContain("Infinity");
        expect(colStyleAttr).not.toContain("NaN");
      }
    });
  });

  describe.each(["list", "kanban"] as const)("Details in the %s", (view) => {
    const rowOf = async (title: string) =>
      (await screen.findByRole("button", { name: title })).closest(
        "[data-kb-item-id], [data-card-id]",
      ) as HTMLElement;

    it("have the same priority colors as the rest of the app", async () => {
      openSpace({
        items: (["urgent", "high", "medium", "low"] as const).map((priority) =>
          item(`Is ${priority}`, { priority }),
        ),
        view,
      });
      for (const priority of ["urgent", "high", "medium", "low"] as const) {
        const badge = within(await rowOf(`Is ${priority}`)).getByText(priority);
        const { container } = render(<PriorityBadge priority={priority} />);
        expect(badge.className).toBe(container.querySelector("span")?.className);
      }
    });

    it("say when an open item is due", async () => {
      const late = { dueAt: "2026-12-15T23:59:59.000Z" };
      openSpace({
        items: [
          item("Late", late),
          item("Soon", { dueAt: "2026-12-23T23:59:59.000Z" }),
          item("No deadline"),
          item("Finished", { ...late, statusId: "done", completedAt: "2026-12-16T09:00:00.000Z" }),
          item("Dropped", { ...late, statusId: "canceled", completedAt: null }),
        ],
        view,
      });
      const deadlineOf = async (title: string) =>
        within(await rowOf(title)).queryByText(/^(Overdue|Due)/)?.textContent;
      expect(await deadlineOf("Late")).toBe("Overdue · Dec 15");
      expect(await deadlineOf("Soon")).toBe("Due tomorrow");
      expect(await deadlineOf("No deadline")).toBeUndefined();
      if (view === "list") {
        fireEvent.click(button(/^Done/));
        fireEvent.click(button(/^Canceled/));
      } else {
        fireEvent.click(button(/^Expand Canceled/));
      }
      expect(await deadlineOf("Finished")).toBeUndefined();
      expect(await deadlineOf("Dropped")).toBeUndefined();
    });
  });

  describe("A long list", () => {
    it("loads more on request, and keeps all of it up to date", async () => {
      const first = Array.from({ length: 200 }, (_, index) => item(`Item ${index + 1}`));
      let last = item("The last one");
      const { client, listItems } = openSpace({ items: first });
      listItems.mockImplementation(async (params) =>
        params?.offset
          ? { ...itemPage([last]), total: 201 }
          : { ...itemPage(first), total: 201, hasMore: true },
      );
      await screen.findByText("Item 1");
      await act(() => client.invalidateQueries());
      fireEvent.click(await screen.findByRole("button", { name: "Load more (1 remaining)" }));
      await screen.findByText("The last one");
      last = { ...last, title: "Another last one" };
      await act(() => client.invalidateQueries());
      await screen.findByText("Another last one");
    });

    it("shows real server totals per group in List and loads Done directly on expand (#96)", async () => {
      const loadedTodo = Array.from({ length: 75 }, (_, i) =>
        item(`Todo ${i + 1}`, { statusId: "todo", priority: "high" }),
      );
      const loadedDoing = Array.from({ length: 50 }, (_, i) =>
        item(`Doing ${i + 1}`, { statusId: "doing", priority: "urgent" }),
      );
      const loadedDone = Array.from({ length: 2 }, (_, i) =>
        item(`Done ${i + 1}`, {
          statusId: "done",
          priority: "low",
          completedAt: "2026-12-20T09:00:00.000Z",
        }),
      );
      const groupCounts = {
        status: { todo: 150, doing: 50, done: 300 },
        priority: { urgent: 50, high: 150, done: 300 },
        waitingOn: { none: 200, done: 300 },
        schedule: { none: 200, done: 300 },
      };
      const entry = makeSpace("app", "App");
      const listItems = vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        if (params?.statusId?.length === 1 && params.statusId[0] === "done") {
          return { ...itemPage(loadedDone), total: 300, hasMore: true };
        }
        return {
          ...itemPage([...loadedTodo, ...loadedDoing]),
          total: 500,
          hasMore: true,
          groupCounts,
        };
      });
      show(<SpaceView entry={entry} initialView="list" onOpenItem={() => {}} />);

      await screen.findByText("Showing 125 of 500 items");
      expect(screen.getByRole("button", { name: "Load more (375 remaining)" })).toBeTruthy();
      expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "Items125 of 200",
        "Done0 of 300",
      ]);

      // Group by Status shows exact server totals per status column
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "status" } });
      expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "Todo75 of 150",
        "In Progress50",
        "Done0 of 300",
        "Canceled0",
      ]);

      // Expanding Done (0 of 300) fetches Done items directly without waiting for open items
      fireEvent.click(button(/^Done/));
      await screen.findByText("Done 1");
      expect(listItems).toHaveBeenCalledWith(
        expect.objectContaining({ spaceId: "app", statusId: ["done"], offset: 0 }),
      );

      // Grouping by priority also shows real server totals including partially loaded groups (with Done separated)
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "priority" } });
      expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "Urgent50",
        "High75 of 150",
        "Done2 of 300",
      ]);
    });

    it("shows real column totals in Board, keeps unloaded columns open on Collapse empty, and loads Done directly (#96)", async () => {
      const loadedTodo = [item("Todo 1", { statusId: "todo" })];
      const loadedDone = [
        item("Done 1", { statusId: "done", completedAt: "2026-12-20T09:00:00.000Z" }),
      ];
      const groupCounts = {
        status: { todo: 150, doing: 0, done: 300 },
        priority: { none: 450 },
        waitingOn: { none: 450 },
        schedule: { none: 450 },
      };
      const entry = makeSpace("app", "App");
      const listItems = vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        if (params?.statusId?.length === 1 && params.statusId[0] === "done") {
          return { ...itemPage(loadedDone), total: 300, hasMore: true };
        }
        return { ...itemPage(loadedTodo), total: 450, hasMore: true, groupCounts };
      });
      show(<SpaceView entry={entry} initialView="kanban" onOpenItem={() => {}} />);

      await screen.findByText("Showing 1 of 450 items");
      const doneCol = screen.getByRole("region", { name: "Done column" });
      expect(within(doneCol).getByText("0 of 300")).toBeTruthy();

      // Collapse empty collapses In Progress (total 0), NOT Done (total 300)
      fireEvent.click(button("Collapse empty"));
      expect(screen.getByRole("button", { name: "Expand In Progress column" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Expand Done column" })).toBeNull();

      // Clicking "300 more" in Done loads Done items directly
      fireEvent.click(within(doneCol).getByRole("button", { name: "300 more" }));
      await within(doneCol).findByText("Done 1");
      expect(listItems).toHaveBeenCalledWith(
        expect.objectContaining({ spaceId: "app", statusId: ["done"], offset: 0 }),
      );
    });

    it("asks the server to sort all items when sorting the Table (#96)", async () => {
      const entry = makeSpace("app", "App");
      const early = item("Due first", { dueAt: "2026-12-01T23:59:59.000Z" });
      const late = item("Due later", { dueAt: "2026-12-20T23:59:59.000Z" });
      const listItems = vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        if (params?.sortBy === "dueAt") {
          return {
            ...itemPage(params.sortDir === "desc" ? [late, early] : [early, late]),
            total: 400,
            hasMore: true,
          };
        }
        return { ...itemPage([late]), total: 400, hasMore: true };
      });
      show(<SpaceView entry={entry} initialView="table" onOpenItem={() => {}} />);

      await screen.findByText("Showing 1 of 400 items");
      expect(listItems).toHaveBeenLastCalledWith(
        expect.objectContaining({ spaceId: "app", sortBy: "status", sortDir: "asc" }),
      );
      // Table view skips the 4-dimension group-count query
      expect(listItems.mock.lastCall?.[0]).not.toHaveProperty("includeCounts");
      expect(listItems.mock.lastCall?.[0]).not.toHaveProperty("date");

      fireEvent.click(
        within(screen.getByRole("columnheader", { name: "Due" })).getByRole("button"),
      );
      await screen.findByText("Due first");
      expect(listItems).toHaveBeenLastCalledWith(
        expect.objectContaining({ spaceId: "app", sortBy: "dueAt", sortDir: "asc" }),
      );
      expect(shownItems()).toEqual(["Due first", "Due later"]);

      fireEvent.click(
        within(screen.getByRole("columnheader", { name: "Due" })).getByRole("button"),
      );
      await waitFor(() =>
        expect(listItems).toHaveBeenLastCalledWith(
          expect.objectContaining({ spaceId: "app", sortBy: "dueAt", sortDir: "desc" }),
        ),
      );
      expect(shownItems()).toEqual(["Due later", "Due first"]);
    });

    it("uses sequential group offsets so switching Group by never skips missing items (#96)", async () => {
      // 250 High items: 100 open loaded on main page 0, 50 open on later main pages, 100 Done
      const openLoaded = Array.from({ length: 100 }, (_, i) =>
        item(`OpenHigh ${i + 1}`, { statusId: "todo", priority: "high" }),
      );
      const openMissing = Array.from({ length: 50 }, (_, i) =>
        item(`MissingHigh ${i + 1}`, { statusId: "todo", priority: "high" }),
      );
      const doneHigh = Array.from({ length: 100 }, (_, i) =>
        item(`DoneHigh ${i + 1}`, {
          statusId: "done",
          priority: "high",
          completedAt: "2026-12-20T09:00:00.000Z",
        }),
      );
      const openHigh = [...openLoaded, ...openMissing];
      const allHigh = [...openHigh, ...doneHigh];
      const groupCounts = {
        status: { todo: 150, done: 100 },
        priority: { high: 150, done: 100 },
        waitingOn: { none: 150, done: 100 },
        schedule: { none: 150, done: 100 },
      };
      const entry = makeSpace("app", "App");
      const listItems = vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        const offset = params?.offset ?? 0;
        const limit = params?.limit ?? 200;
        if (params?.statusId?.length === 1 && params.statusId[0] === "done") {
          const slice = doneHigh.slice(offset, offset + limit);
          return {
            ...itemPage(slice),
            total: doneHigh.length,
            hasMore: offset + slice.length < doneHigh.length,
          };
        }
        if (params?.priority?.length === 1 && params.priority[0] === "high") {
          const source = params.includeCompleted === false ? openHigh : allHigh;
          const slice = source.slice(offset, offset + limit);
          return {
            ...itemPage(slice),
            total: source.length,
            hasMore: offset + slice.length < source.length,
          };
        }
        return { ...itemPage(openLoaded), total: 250, hasMore: true, groupCounts };
      });
      show(<SpaceView entry={entry} initialView="list" onOpenItem={() => {}} />);

      await screen.findByText("Showing 100 of 250 items");
      // Main page 0 passes local date so schedule buckets agree with browser clock
      expect(listItems).toHaveBeenCalledWith(
        expect.objectContaining({ includeCounts: true, date: TODAY }),
      );

      // Expand Done -> loads 100 Done High items
      fireEvent.click(button(/^Done/));
      await screen.findByText("DoneHigh 1");

      // Switch Group by to Priority -> High has 100 of 150 open loaded (50 missing) and Done has 100 separated!
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "priority" } });
      expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "High100 of 150",
        "Done100",
      ]);

      // Clicking "Load 50 more" starts sequentially at offset 0 (NOT offset 100) and finds the 50 missing open items
      fireEvent.click(button("Load 50 more"));
      await screen.findByText("MissingHigh 1");
      expect(listItems).toHaveBeenCalledWith(
        expect.objectContaining({ priority: ["high"], includeCompleted: false, offset: 0 }),
      );
      await waitFor(() =>
        expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
          "High150",
          "Done100",
        ]),
      );
    });

    it("advances past a full duplicate group page automatically without deadlocking (#96)", async () => {
      const allTodo = Array.from({ length: 250 }, (_, i) =>
        item(`Todo ${i + 1}`, { statusId: "todo" }),
      );
      const groupCounts = {
        status: { todo: 250 },
        priority: { none: 250 },
        waitingOn: { none: 250 },
        schedule: { none: 250 },
      };
      const entry = makeSpace("app", "App");
      const listItems = vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        const offset = params?.offset ?? 0;
        const limit = params?.limit ?? 200;
        const slice = allTodo.slice(offset, offset + limit);
        const hasMore = offset + slice.length < allTodo.length;
        return {
          ...itemPage(slice),
          total: allTodo.length,
          hasMore,
          ...(params?.includeCounts ? { groupCounts } : {}),
        };
      });
      show(<SpaceView entry={entry} initialView="list" onOpenItem={() => {}} />);

      await screen.findByText("Showing 200 of 250 items");
      // Switch to Status grouping to verify per-group sequential offset pagination
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "status" } });
      // Main page 0 already has Todo 1..200; clicking "Load 50 more" fetches offset 0, sees 0 new
      // items, and advances automatically to offset 200 to deliver Todo 201..250 in one click.
      fireEvent.click(button("Load 50 more"));
      await screen.findByText("Todo 250");
      expect(listItems).toHaveBeenCalledWith(
        expect.objectContaining({ statusId: ["todo"], offset: 200 }),
      );
    });

    it("retries a failed group page when clicking the group button again (#96)", async () => {
      const loadedTodo = [item("Todo 1", { statusId: "todo" })];
      const loadedDone = [
        item("Done 1", { statusId: "done", completedAt: "2026-12-20T09:00:00.000Z" }),
      ];
      const groupCounts = {
        status: { todo: 1, done: 300 },
        priority: { none: 301 },
        waitingOn: { none: 301 },
        schedule: { none: 301 },
      };
      let doneAttempts = 0;
      const entry = makeSpace("app", "App");
      vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        if (params?.statusId?.length === 1 && params.statusId[0] === "done") {
          doneAttempts += 1;
          if (doneAttempts === 1) throw new Error("Temporary failure");
          return { ...itemPage(loadedDone), total: 300, hasMore: true };
        }
        return { ...itemPage(loadedTodo), total: 301, hasMore: true, groupCounts };
      });
      show(<SpaceView entry={entry} initialView="kanban" onOpenItem={() => {}} />);

      const doneCol = await screen.findByRole("region", { name: "Done column" });
      fireEvent.click(within(doneCol).getByRole("button", { name: "300 more" }));
      await screen.findByRole("button", { name: "Could not load more. Try again" });
      expect(doneAttempts).toBe(1);

      // Clicking "300 more" again retries the failed offset: 0 request instead of silently no-oping
      fireEvent.click(within(doneCol).getByRole("button", { name: "300 more" }));
      await within(doneCol).findByText("Done 1");
      expect(doneAttempts).toBe(2);
    });

    it("shows Loading... on schedule group Load more while main pagination is in flight (#96)", async () => {
      const loaded = [item("Unscheduled 1", { statusId: "todo" })];
      const groupCounts = {
        status: { todo: 250 },
        priority: { none: 250 },
        waitingOn: { none: 250 },
        schedule: { none: 250 },
      };
      let resolveNextPage: ((value: ReturnType<typeof itemPage>) => void) | null = null;
      const entry = makeSpace("app", "App");
      vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        if ((params?.offset ?? 0) > 0) {
          return new Promise((resolve) => {
            resolveNextPage = resolve;
          });
        }
        return { ...itemPage(loaded), total: 250, hasMore: true, groupCounts };
      });
      show(<SpaceView entry={entry} initialView="list" onOpenItem={() => {}} />);

      await screen.findByText("Showing 1 of 250 items");
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "schedule" } });
      const section = screen.getByRole("region", { name: "Not scheduled" });
      const loadBtn = within(section).getByRole("button", { name: "Load 249 more" });
      fireEvent.click(loadBtn);

      await waitFor(() =>
        expect(within(section).getByRole("button", { name: "Loading..." })).toBeTruthy(),
      );
      expect(
        (within(section).getByRole("button", { name: "Loading..." }) as HTMLButtonElement).disabled,
      ).toBe(true);

      await act(async () => {
        resolveNextPage?.({
          ...itemPage([item("Unscheduled 2", { statusId: "todo" })]),
          total: 250,
        });
      });
      await within(section).findByText("Unscheduled 2");
    });

    it("retries a failed main page instead of skipping it when clicking Load more on a Schedule section (#96)", async () => {
      const page0 = [item("Unscheduled 1", { statusId: "todo" })];
      const page1 = [item("Unscheduled 201", { statusId: "todo" })];
      const groupCounts = {
        status: { todo: 450 },
        priority: { none: 450 },
        waitingOn: { none: 450 },
        schedule: { none: 450 },
      };
      const requestedOffsets: number[] = [];
      let page1Attempts = 0;
      const entry = makeSpace("app", "App");
      vi.spyOn(api, "listItems").mockImplementation(async (params) => {
        const offset = params?.offset ?? 0;
        requestedOffsets.push(offset);
        if (offset === 200) {
          page1Attempts += 1;
          if (page1Attempts === 1) throw new Error("Page 1 failed");
          return { ...itemPage(page1), total: 450, hasMore: true };
        }
        return { ...itemPage(page0), total: 450, hasMore: true, groupCounts };
      });
      show(<SpaceView entry={entry} initialView="list" onOpenItem={() => {}} />);

      await screen.findByText("Showing 1 of 450 items");
      fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "schedule" } });
      const section = screen.getByRole("region", { name: "Not scheduled" });

      // First click requests offset 200, which fails
      fireEvent.click(within(section).getByRole("button", { name: "Load 449 more" }));
      await screen.findByRole("button", { name: "Could not load more. Try again" });
      expect(page1Attempts).toBe(1);
      expect(requestedOffsets).toEqual([0, 200]);

      // Clicking "Load 449 more" again retries offset 200 instead of advancing to offset 400
      fireEvent.click(within(section).getByRole("button", { name: "Load 449 more" }));
      await within(section).findByText("Unscheduled 201");
      expect(page1Attempts).toBe(2);
      expect(requestedOffsets).toEqual([0, 200, 200]);
      expect(screen.getByText("Showing 2 of 450 items")).toBeTruthy();
    });
  });

  describe("Edge cases", () => {
    it("recovers cleanly from malformed saved filter state in localStorage", async () => {
      localStorage.setItem(
        "b4work-space-filters:app",
        JSON.stringify({ filters: { statusIds: null, priorities: "bad" }, sort: { key: "bogus" } }),
      );
      openSpace({ items: [item("Still works")] });
      await screen.findByText("Still works");
    });

    it("hides canceled items when Show completed is turned off", async () => {
      openSpace({
        items: [
          item("Today task", { scheduledFor: TODAY }),
          item("Dropped", { statusId: "canceled", completedAt: null }),
        ],
      });
      await screen.findByText("Today task");
      chooseFilters("Show completed");
      expect(screen.queryByText("Dropped")).toBeNull();
    });

    it("does not schedule an item for the day that it is on already", async () => {
      const { updateItem } = openSpace({ items: [item("Today task", { scheduledFor: TODAY })] });
      await screen.findByText("Today task");
      fireEvent.click(button('Actions for "Today task"'));
      screen.getByRole("menuitem", { name: "Schedule for tomorrow" });
      expect(screen.queryByRole("menuitem", { name: "Schedule for today" })).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });

      fireEvent.keyDown(window, { key: "j" });
      fireEvent.keyDown(window, { key: "t" });
      expect(updateItem).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });

    it("auto-expands the Canceled column in Kanban when filtering specifically by Canceled", async () => {
      openSpace({
        items: [item("Open"), item("Dropped", { statusId: "canceled" })],
        view: "kanban",
      });
      await screen.findByText("Open");
      expect(screen.queryByText("Dropped")).toBeNull();
      chooseFilters("Canceled");
      expect(await screen.findByText("Dropped")).toBeTruthy();
    });

    it("clears selection on first Escape before clearing keyboard focus", async () => {
      openSpace({ items: [item("Alpha"), item("Beta")] });
      await screen.findByText("Alpha");
      fireEvent.keyDown(window, { key: "j" });
      expect(document.querySelector('[data-kb-focused="true"]')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Select "Alpha"'));
      expect(screen.getByText("1 selected")).toBeTruthy();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByText("1 selected")).toBeNull();
      expect(document.querySelector('[data-kb-focused="true"]')).toBeTruthy();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(document.querySelector('[data-kb-focused="true"]')).toBeNull();
    });
  });
});
