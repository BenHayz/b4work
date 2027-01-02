import type { Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import IntakeView from "../modules/intake/IntakeView.tsx";
import {
  itemPage,
  makeBootstrap,
  makeItem,
  makeSpace,
  pickFromActionPicker,
  shownItems,
  TODAY,
} from "./fixtures.tsx";
import { showAt } from "./showAt.tsx";

interface Queues {
  intake?: Item[];
  putOff?: Item[];
}

function openIntake({ intake = [], putOff = [] }: Queues) {
  vi.spyOn(api, "listItems").mockImplementation(async (params) =>
    itemPage(params?.intake ? intake : putOff),
  );
  const updateItem = vi.spyOn(api, "updateItem").mockImplementation(async (id, patch) => {
    const { expectedVersion: _, ...change } = patch;
    return { item: { ...makeItem(id), ...change, version: 2 } as Item };
  });
  const personalSpace = makeSpace("personal", "Personal", {
    lists: [
      {
        id: "list-general",
        spaceId: "personal",
        slug: "general",
        name: "General",
        description: "",
        color: "#10b981",
        position: "a0",
        version: 1,
        archivedAt: null,
        openItems: 0,
        doneItems: 0,
        totalItems: 0,
        inProgressItems: 0,
      },
      {
        id: "list-inbox",
        spaceId: "personal",
        slug: "inbox",
        name: "Inbox",
        description: "",
        color: "#6366f1",
        position: "a1",
        version: 1,
        archivedAt: null,
        openItems: 0,
        doneItems: 0,
        totalItems: 0,
        inProgressItems: 0,
      },
    ],
  });
  const bootstrap = makeBootstrap({
    spaces: [personalSpace, makeSpace("home", "Home")],
    inboxListId: "list-inbox",
  });
  const module = bootstrap.modules.find(({ manifest }) => manifest.id === "intake");
  if (!module) throw new Error("Intake is missing");
  showAt(
    "/intake",
    <IntakeView bootstrap={bootstrap} moduleState={module} onOpenItem={() => {}} />,
  );
  return { updateItem };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const rowOf = (title: string) =>
  within(document.querySelector(`[data-kb-item-id="${title}"]`) as HTMLElement);

describe("Intake", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    resetItemMutationStateForTests();
  });

  it("gives an item a day or a Space with one click, which can be undone", async () => {
    const { updateItem } = openIntake({ intake: [makeItem("Call the bank"), makeItem("Shelf")] });
    const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    await screen.findByText("Shelf");
    fireEvent.click(rowOf("Call the bank").getByRole("button", { name: "Today" }));
    await screen.findByText('Scheduled "Call the bank" for today');
    expect(updateItem).toHaveBeenLastCalledWith(
      "Call the bank",
      { scheduledFor: TODAY },
      { batchId: expect.any(String) },
    );
    fireEvent.click(button("Undo"));
    await waitFor(() =>
      expect(undoBatch).toHaveBeenCalledWith(updateItem.mock.lastCall?.[2]?.batchId),
    );

    pickFromActionPicker('Move "Shelf" to Space', "Home");
    await screen.findByText('Moved "Shelf" to Home');
    expect(updateItem).toHaveBeenLastCalledWith(
      "Shelf",
      { spaceId: "home" },
      { batchId: expect.any(String) },
    );
  });

  it("shows put-off items in Later", async () => {
    const first = makeItem("Sort photos", { waitingOn: "date" });
    const second = makeItem("Paint the fence", { waitingOn: "date" });
    openIntake({ putOff: [first, second] });
    fireEvent.click(await screen.findByRole("button", { name: "Later (2)" }));
    expect(shownItems()).toEqual(["Sort photos", "Paint the fence"]);
  });

  it("changes several items at once in one atomic request, and Undo takes it back", async () => {
    openIntake({
      putOff: [
        makeItem("Ask Sam", { waitingOn: "date" }),
        makeItem("Paint the fence", { waitingOn: "date" }),
      ],
    });
    const bulkUpdate = vi
      .spyOn(api, "bulkUpdateItems")
      .mockImplementation(async ({ ids }, options) => ({
        batchId: options?.batchId ?? "",
        updatedCount: ids.length,
      }));
    const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    fireEvent.click(await screen.findByRole("button", { name: "Later (2)" }));
    fireEvent.click(screen.getByLabelText('Select "Ask Sam"'));
    fireEvent.click(button("Select all 2"));
    pickFromActionPicker("Bulk set schedule", "Today");
    await screen.findByText("Scheduled for today (2 items)");
    expect(bulkUpdate).toHaveBeenCalledTimes(1);
    expect(bulkUpdate.mock.calls[0]?.[0]).toEqual({
      ids: ["Ask Sam", "Paint the fence"],
      patch: { scheduledFor: TODAY },
    });
    const batchId = bulkUpdate.mock.calls[0]?.[1]?.batchId;
    expect(batchId).toBeTruthy();
    fireEvent.click(button("Undo"));
    await waitFor(() => expect(undoBatch).toHaveBeenCalledWith(batchId));
  });

  it("keeps the selection when a bulk change fails", async () => {
    openIntake({
      putOff: [
        makeItem("Ask Sam", { waitingOn: "date" }),
        makeItem("Paint the fence", { waitingOn: "date" }),
      ],
    });
    const bulkUpdate = vi
      .spyOn(api, "bulkUpdateItems")
      .mockRejectedValueOnce(new Error("The server is not reachable"));
    fireEvent.click(await screen.findByRole("button", { name: "Later (2)" }));
    fireEvent.click(screen.getByLabelText('Select "Ask Sam"'));
    fireEvent.click(button("Select all 2"));
    pickFromActionPicker("Bulk set schedule", "Today");
    await waitFor(() => expect(bulkUpdate).toHaveBeenCalledTimes(1));
    // Still selected, for another try
    expect(screen.getByText("2 selected")).toBeTruthy();
  });

  it("says where a new item went, unless it is right here", async () => {
    openIntake({});
    const createItem = vi.spyOn(api, "createItem").mockImplementation(async (input) => ({
      item: makeItem(input.title, {
        ...(input as Partial<Item>),
        spaceId: input.spaceId ?? "personal",
        listId: input.spaceId ? "list-other" : "list-inbox",
      }),
    }));
    const capture = async (text: string) => {
      fireEvent.change(await screen.findByLabelText("Add something to Intake"), {
        target: { value: text },
      });
      fireEvent.click(button("Add"));
      await waitFor(() => expect(createItem.mock.lastCall?.[0].title).toBe(text.split(" #")[0]));
    };
    await capture("Learn to juggle");
    expect(createItem.mock.lastCall?.[0]).toMatchObject({ spaceId: null });
    expect(screen.queryByText(/^Added/)).toBeNull();
    await capture("Order tiles #home !high");
    expect(createItem.mock.lastCall?.[0]).toMatchObject({ spaceId: "home", priority: "high" });
    await screen.findByText('Added "Order tiles" to Home');
  });

  it("shows a note when a date or time isn't understood, and keeps quoted words in the title", async () => {
    openIntake({});
    const createItem = vi.spyOn(api, "createItem").mockImplementation(async (input) => ({
      item: makeItem(input.title, input as Partial<Item>),
    }));
    const input = await screen.findByLabelText("Add something to Intake");

    fireEvent.change(input, { target: { value: "Renew passport due:feb-3 ~500h" } });
    expect(screen.getByText(/due:feb-3 wasn't understood as a date/i)).toBeTruthy();
    expect(screen.getByText(/~500h is over the 400-hour limit/i)).toBeTruthy();

    fireEvent.change(input, { target: { value: "Paint house ~2 days" } });
    expect(screen.getByText("~16h")).toBeTruthy();
    fireEvent.click(button("Add"));
    await waitFor(() =>
      expect(createItem.mock.lastCall?.[0]).toMatchObject({
        title: "Paint house",
        estimatedMinutes: 960,
      }),
    );

    fireEvent.change(input, { target: { value: 'Watch "The Day After Tomorrow"' } });
    expect(screen.queryByText(/^Scheduled:/)).toBeNull();
    fireEvent.click(button("Add"));
    await waitFor(() =>
      expect(createItem.mock.lastCall?.[0]).toMatchObject({
        title: "Watch The Day After Tomorrow",
        scheduledFor: undefined,
      }),
    );
  });

  it("shows since dates on put-off Later rows, hides it when missing, and toggles sort order", async () => {
    const older = makeItem("Paint the shed", {
      waitingOn: "date",
      meta: { waitingSince: "2026-10-05T12:00:00.000Z" },
    });
    const newer = makeItem("Clean garage", {
      waitingOn: "date",
      meta: { waitingSince: "2026-12-10T12:00:00.000Z" },
    });
    const noTimestamp = makeItem("Sort photos", { waitingOn: "date" });
    openIntake({ putOff: [noTimestamp, newer, older] });

    fireEvent.click(await screen.findByRole("button", { name: "Later (3)" }));
    // Defaults to Longest first, with items lacking waitingSince predictably last
    expect(shownItems()).toEqual(["Paint the shed", "Clean garage", "Sort photos"]);
    expect(rowOf("Paint the shed").getByText("since Oct 5")).toBeTruthy();
    expect(rowOf("Clean garage").getByText("since Dec 10")).toBeTruthy();
    expect(rowOf("Sort photos").queryByText(/^since /)).toBeNull();

    // Snooze on an item already in Later omits the redundant Later option and includes In a month
    fireEvent.click(
      rowOf("Paint the shed").getByRole("button", { name: 'Snooze "Paint the shed"' }),
    );
    expect(screen.queryByRole("menuitem", { name: /^Later/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /^In a month/ })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // Toggle to Newest first and back to Longest first
    fireEvent.click(screen.getByRole("radio", { name: "Newest first" }));
    expect(shownItems()).toEqual(["Clean garage", "Paint the shed", "Sort photos"]);

    fireEvent.click(screen.getByRole("radio", { name: "Longest first" }));
    expect(shownItems()).toEqual(["Paint the shed", "Clean garage", "Sort photos"]);
  });
});
