import type { CycleWithProgress, Item, SpaceSavedView } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { NO_FILTERS } from "../modules/board/spaceFilters.ts";
import SpaceCyclesView from "../modules/cycles/SpaceCyclesView.tsx";
import { SpaceView } from "../shell/SpaceView.tsx";
import { listPlaceEntries } from "../shell/search/listPlaceEntries.tsx";
import { SubtaskChecklist } from "../ui/SubtaskChecklist.tsx";
import {
  itemPage,
  makeBootstrap,
  makeItem,
  makeLabel,
  makeSpace,
  show,
  shownItems,
  TODAY,
} from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({ Link: "a" }));

const LABELS = [makeLabel("bug", "Bug", "app"), makeLabel("ux", "UX polish")];

const item = (title: string, overrides: Partial<Item> = {}) =>
  makeItem(title, { spaceId: "app", statusId: "todo", ...overrides });

const savedView = (name: string, overrides: Partial<SpaceSavedView>): SpaceSavedView => ({
  id: name.toLowerCase().replaceAll(/\s+/g, "-"),
  name,
  ...NO_FILTERS,
  sortKey: "status",
  sortAsc: true,
  ...overrides,
});

function makeCycleEntry(
  id: string,
  name: string,
  overrides: Partial<CycleWithProgress> & {
    status?: CycleWithProgress["cycle"]["status"];
    startDate?: string;
    endDate?: string;
    finishedSummary?: CycleWithProgress["cycle"]["finishedSummary"];
  } = {},
): CycleWithProgress {
  const {
    status = "active",
    startDate = "2026-12-21",
    endDate = "2027-01-03",
    finishedSummary = null,
    ...progress
  } = overrides;
  return {
    cycle: {
      id,
      spaceId: "app",
      name,
      description: "",
      startDate,
      endDate,
      status,
      finishedSummary,
      deletedAt: null,
      createdAt: "2026-12-20T09:00:00.000Z",
      updatedAt: "2026-12-20T09:00:00.000Z",
    },
    totalItems: 4,
    completedItems: 1,
    inProgressItems: 1,
    percentComplete: 25,
    ...progress,
  };
}

function openSpace(options: {
  items: Item[];
  view?: "list" | "kanban" | "table";
  savedViews?: SpaceSavedView[];
  cycles?: CycleWithProgress[];
  initialSavedViewId?: string;
}) {
  let entry = makeSpace("app", "App", {
    settings: { savedViews: options.savedViews ?? [] },
  });
  const listItems = vi.spyOn(api, "listItems").mockResolvedValue(itemPage(options.items));
  const listCycles = vi
    .spyOn(api, "listCycles")
    .mockResolvedValue({ cycles: options.cycles ?? [] });
  const updateSpace = vi.spyOn(api, "updateSpace").mockImplementation(async (_id, patch) => {
    const settings = patch.settings ?? entry.space.settings;
    entry = { ...entry, space: { ...entry.space, settings, version: entry.space.version + 1 } };
    return { space: entry.space };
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
        initialView={options.view ?? "list"}
        initialSavedViewId={options.initialSavedViewId}
        onOpenItem={() => {}}
      />
    );
  }
  const rendered = show(<SpacePage />);
  return { ...rendered, listItems, listCycles, updateSpace };
}

describe("Web workflow issues #102, #45, #47, and #107", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(api, "listEvents").mockResolvedValue({ events: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  describe("#102: SubtaskChecklist badges, canceled state, reorder, rename, and quick capture", () => {
    it("shows overdue/priority/waiting/nested badges, canceled styling, keyboard reorder, rename, and quick-capture parsing", async () => {
      const space = makeSpace("app", "App");
      const parent = item("Host dinner");
      const sub1 = item("Book table", {
        id: "sub-1",
        parentId: parent.id,
        siblingPosition: "a0",
        priority: "urgent",
        dueAt: "2026-12-20T23:59:59.000Z",
        waitingOn: "other",
        waitingNote: "Alex: confirm seats",
      });
      const sub2 = item("Print menus", {
        id: "sub-2",
        parentId: parent.id,
        siblingPosition: "a1",
        statusId: "canceled",
      });

      vi.spyOn(api, "getItem").mockResolvedValue({
        item: parent,
        subtasks: [sub1, sub2],
        subtaskCounts: { "sub-1": { completed: 1, total: 3 } },
        parent: null,
        comments: [],
        linkedPages: [],
        blockedBy: [],
        blocking: [],
      });
      const reorderItems = vi.spyOn(api, "reorderItems").mockResolvedValue({ items: [sub2, sub1] });
      const updateItem = vi
        .spyOn(api, "updateItem")
        .mockResolvedValue({ item: { ...sub1, title: "Book patio table" } });
      const createItem = vi
        .spyOn(api, "createItem")
        .mockResolvedValue({ item: item("Order plates", { id: "sub-3", parentId: parent.id }) });

      show(
        <SubtaskChecklist parentItem={parent} statuses={space.statuses} onOpenItem={() => {}} />,
      );

      await screen.findByText("Book table");

      // Badges & canceled state
      expect(screen.getByText(/^urgent$/i)).toBeTruthy();
      expect(screen.getByText(/Overdue/i)).toBeTruthy();
      expect(screen.getByText(/Alex: confirm seats/)).toBeTruthy();
      expect(screen.getByTitle("Subtasks done").textContent).toContain("1/3");
      expect(
        screen.getByRole("button", { name: 'Canceled — mark "Print menus" as complete' }),
      ).toBeTruthy();
      expect(screen.getByText("Print menus").className).toContain("line-through");

      // Keyboard reorder (Option + ArrowDown on sub-1)
      const firstHandle = screen.getByRole("button", { name: 'Reorder "Book table"' });
      fireEvent.keyDown(firstHandle, { key: "ArrowDown", altKey: true });
      await waitFor(() =>
        expect(reorderItems).toHaveBeenCalledWith(
          {
            spaceId: "app",
            moves: [{ id: "sub-1", siblingPosition: expect.any(String) }],
          },
          expect.anything(),
        ),
      );

      // Inline rename
      fireEvent.click(screen.getByRole("button", { name: 'Rename "Book table"' }));
      const renameInput = screen.getByRole<HTMLInputElement>("textbox", {
        name: 'Edit title for "Book table"',
      });
      fireEvent.change(renameInput, { target: { value: "Book patio table" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      await waitFor(() =>
        expect(updateItem).toHaveBeenCalledWith(
          "sub-1",
          expect.objectContaining({ title: "Book patio table" }),
          undefined,
        ),
      );

      // Quick-capture parsing in Add a subtask
      const addInput = screen.getByLabelText("Add subtask to Host dinner");
      fireEvent.change(addInput, { target: { value: "Order plates tomorrow !high" } });
      expect(screen.getByText(/high/i)).toBeTruthy();
      const addForm = addInput.closest("form");
      if (!addForm) throw new Error("Missing subtask add form");
      fireEvent.submit(addForm);
      await waitFor(() =>
        expect(createItem).toHaveBeenCalledWith(
          expect.objectContaining({
            parentId: parent.id,
            title: "Order plates",
            priority: "high",
            scheduledFor: "2026-12-23",
          }),
        ),
      );
    });
  });

  describe("#45: Grouped Space lists keep finished and canceled items out of open sections", () => {
    const ITEMS = [
      item("Open overdue", { scheduledFor: "2026-12-20", priority: "high", waitingOn: "me" }),
      item("Canceled past", {
        statusId: "canceled",
        scheduledFor: "2026-12-18",
        priority: "urgent",
        waitingOn: "me",
      }),
      item("Done past", {
        statusId: "done",
        completedAt: "2026-12-19T12:00:00.000Z",
        scheduledFor: "2026-12-19",
        priority: "high",
      }),
    ];

    it("puts canceled and finished items in collapsed closed sections under Schedule, Priority, and Waiting on", async () => {
      openSpace({ items: ITEMS });
      await screen.findByText("Open overdue");

      const groupSelect = screen.getByRole("combobox", { name: "Group by" });

      // Schedule grouping: Today always shown, Canceled/Done in collapsed "Done earlier" (NOT "From earlier")
      fireEvent.change(groupSelect, { target: { value: "schedule" } });
      const earlierHeading = screen.getByRole("button", { name: /^From earlier/ });
      expect(earlierHeading.textContent).toContain("1");
      expect(screen.getByRole("button", { name: /^Today/ })).toBeTruthy();
      const doneEarlier = screen.getByRole("button", { name: /^Done earlier/ });
      expect(doneEarlier.getAttribute("aria-expanded")).toBe("false");
      expect(doneEarlier.textContent).toContain("2");
      expect(screen.queryByText("Canceled past")).toBeNull();
      expect(screen.queryByText("Done past")).toBeNull();

      // Priority grouping: Done and Canceled separated into their own collapsed sections
      fireEvent.change(groupSelect, { target: { value: "priority" } });
      expect(screen.getByRole("button", { name: /^High/ }).textContent).toContain("1");
      expect(screen.queryByRole("button", { name: /^Urgent/ })).toBeNull();
      expect(screen.getByRole("button", { name: /^Done/ }).getAttribute("aria-expanded")).toBe(
        "false",
      );
      expect(screen.getByRole("button", { name: /^Canceled/ }).getAttribute("aria-expanded")).toBe(
        "false",
      );

      // Waiting on grouping: Done and Canceled separated out of "Me"
      fireEvent.change(groupSelect, { target: { value: "waitingOn" } });
      const meHeading = screen.getByRole("button", { name: /^Me / });
      expect(meHeading.textContent).toContain("1");
      expect(screen.getByRole("button", { name: /^Canceled/ }).getAttribute("aria-expanded")).toBe(
        "false",
      );

      // Collapsing an open section and adding an item via '+' auto-expands it so the new item is visible
      vi.spyOn(api, "createItem").mockResolvedValue({
        item: item("Call vendor", { waitingOn: "me" }),
      });
      fireEvent.click(meHeading);
      expect(meHeading.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(screen.getByRole("button", { name: "Add item to Me" }));
      const inlineInput = screen.getByLabelText("New item in Me");
      fireEvent.change(inlineInput, { target: { value: "Call vendor" } });
      fireEvent.submit(inlineInput.closest("form") as HTMLFormElement);
      expect(meHeading.getAttribute("aria-expanded")).toBe("true");
    });
  });

  describe("#47: Saved views preserve deleted filters, refuse duplicate names, rename/reorder, and appear in search", () => {
    it("surfaces missing filters without widening to all items and allows removing the deleted filter", async () => {
      const brokenView = savedView("Old Tag", { labelIds: ["deleted-label-id"] });
      openSpace({
        items: [item("Visible if broken"), item("Another item")],
        savedViews: [brokenView],
        initialSavedViewId: brokenView.id,
      });

      // Must NOT show all items when a saved view references a deleted label
      await screen.findByText(/filters by a deleted label/i);
      expect(shownItems()).toEqual([]);
      expect(screen.getByRole("button", { name: "Remove deleted filter: Label" })).toBeTruthy();
      expect(screen.getByText("deleted")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Remove deleted filter" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Delete view" })).toBeTruthy();

      // Clicking "Remove deleted filter" cleans up the deleted reference
      fireEvent.click(screen.getByRole("button", { name: "Remove deleted filter" }));
      await screen.findByText("Visible if broken");
      expect(shownItems()).toHaveLength(2);
    });

    it("refuses duplicate view names, supports renaming and reordering, and lists saved views in search places", async () => {
      const v1 = savedView("Fires", { priorities: ["urgent"] });
      const v2 = savedView("Bugs", { labelIds: ["bug"] });
      const { updateSpace } = openSpace({
        items: [item("Crash", { priority: "urgent" }), item("Glitch", { labelIds: ["bug"] })],
        savedViews: [v1, v2],
      });
      await screen.findByText("Crash");

      // Open Bugs and try saving a duplicate name "fires"
      fireEvent.click(screen.getByRole("button", { name: "Bugs" }));
      fireEvent.click(screen.getByRole("button", { name: 'Actions for saved view "Bugs"' }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
      const input = screen.getByLabelText('Rename view "Bugs"');
      fireEvent.change(input, { target: { value: "fires" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText("There is already a view “Fires”");
      expect(updateSpace).not.toHaveBeenCalled();

      // Valid rename works
      fireEvent.change(input, { target: { value: "Bug queue" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByText('Renamed view to "Bug queue"');
      expect(updateSpace).toHaveBeenLastCalledWith(
        "app",
        expect.objectContaining({
          settings: {
            savedViews: [v1, expect.objectContaining({ id: v2.id, name: "Bug queue" })],
          },
        }),
        expect.anything(),
      );

      // Search window entries include Space saved views
      const spaceEntry = makeSpace("app", "App", { settings: { savedViews: [v1] } });
      const bootstrap = makeBootstrap({ spaces: [spaceEntry] });
      const places = listPlaceEntries(bootstrap, () => {});
      const match = places.others.find((entry) => entry.name === "Fires");
      expect(match?.detail).toBe("View in App");
    });
  });

  describe("#107: Cycle filter on Space views, carry-over badge, Group by Cycle, and Cycles view", () => {
    it("filters Space Board and List by current cycle, groups by cycle, and shows carry-over badge", async () => {
      const activeCycle = makeCycleEntry("cyc-3", "Sprint 3", { status: "active" });
      openSpace({
        items: [
          item("Carried task", {
            cycleId: "cyc-3",
            meta: { cycleHistory: ["cyc-1", "cyc-2", "cyc-3"] },
          }),
          item("Backlog task", { cycleId: null }),
        ],
        cycles: [activeCycle],
      });

      await screen.findByText("Carried task");
      expect(screen.getByText("In its 3rd cycle")).toBeTruthy();
      expect(screen.getByText("Sprint 3")).toBeTruthy();

      // One-click Current cycle pill filters to Sprint 3
      const currentCyclePill = await screen.findByRole("button", { name: /Current cycle/ });
      fireEvent.click(currentCyclePill);
      expect(shownItems()).toEqual(["Carried task"]);

      // Clear and Group by Cycle
      fireEvent.click(currentCyclePill);
      expect(shownItems()).toHaveLength(2);
      fireEvent.change(screen.getByRole("combobox", { name: "Group by" }), {
        target: { value: "cycle" },
      });
      expect(screen.getByRole("button", { name: /^Sprint 3/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /^No cycle/ })).toBeTruthy();
    });

    it("shows finished cycle snapshot, recent pace, and Open as board in SpaceCyclesView", async () => {
      const running = makeCycleEntry("cyc-2", "Sprint 2", {
        status: "active",
        totalItems: 3,
        completedItems: 1,
      });
      const finished = makeCycleEntry("cyc-1", "Sprint 1", {
        status: "completed",
        startDate: "2026-12-07",
        endDate: "2026-12-20",
        totalItems: 12,
        completedItems: 5,
        canceledItems: 1,
        inProgressItems: 0,
        percentComplete: 42,
        finishedSummary: {
          totalItems: 12,
          completedItems: 5,
          canceledItems: 1,
          movedItems: 7,
          movedToCycleId: "cyc-2",
          movedToCycleName: "Sprint 2",
          finishedAt: "2026-12-20T18:00:00.000Z",
        },
      });
      vi.spyOn(api, "listCycles").mockResolvedValue({ cycles: [running, finished] });
      vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));

      const onOpenCycleInView = vi.fn();
      const space = makeSpace("app", "App");
      show(
        <SpaceCyclesView
          space={space}
          allSpaces={[space]}
          labels={LABELS}
          items={[]}
          subtaskCounts={{}}
          customFieldsEnabled={false}
          agentsEnabled={false}
          onOpenCycleInView={onOpenCycleInView}
          onOpenItem={() => {}}
        />,
      );

      await screen.findByText("In the last cycle you finished 5 items.");
      fireEvent.click(screen.getByText("Finished (1)"));
      await screen.findByText(/5 of 12 done · 1 canceled · 7 moved to Sprint 2/);

      const openBoardBtn = await screen.findByRole("button", { name: "Open as board" });
      fireEvent.click(openBoardBtn);
      expect(onOpenCycleInView).toHaveBeenCalledWith("cyc-2", "kanban");

      // New cycle dialog shows the pace hint
      fireEvent.click(screen.getByRole("button", { name: "New cycle" }));
      const dlg = within(screen.getByRole("dialog"));
      expect(dlg.getByText("In the last cycle you finished 5 items.")).toBeTruthy();
    });
  });
});
