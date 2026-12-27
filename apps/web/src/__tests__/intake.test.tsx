import type { Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import IntakeView from "../modules/intake/IntakeView.tsx";
import {
  TODAY,
  itemPage,
  makeBootstrap,
  makeItem,
  makeSpace,
  pickFromActionPicker,
  show,
  shownItems,
} from "./fixtures.tsx";

interface Queues {
  intake?: Item[];
  /** Tasks without a Space or a day. */
  nowhereElse?: Item[];
  putOff?: Item[];
}

function openIntake({ intake = [], nowhereElse = [], putOff = [] }: Queues) {
  vi.spyOn(api, "listItems").mockImplementation(async (params) =>
    itemPage(params?.type === "intake" ? intake : params?.unscheduled ? nowhereElse : putOff),
  );
  const updateItem = vi.spyOn(api, "updateItem").mockImplementation(async (id, patch) => {
    const { expectedVersion: _, ...change } = patch;
    return { item: { ...makeItem(id), ...change, version: 2 } as Item };
  });
  const bootstrap = makeBootstrap({ spaces: [makeSpace("home", "Home")] });
  const module = bootstrap.modules.find(({ manifest }) => manifest.id === "intake");
  if (!module) throw new Error("Intake is missing");
  show(<IntakeView bootstrap={bootstrap} moduleState={module} onOpenItem={() => {}} />);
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

  it("shows an item once in Later, also when it is there for two reasons", async () => {
    const both = makeItem("Paint the fence", { waitingOn: "date" });
    openIntake({ nowhereElse: [makeItem("Sort photos"), both], putOff: [both] });
    fireEvent.click(await screen.findByRole("button", { name: "Later (2)" }));
    expect(shownItems()).toEqual(["Sort photos", "Paint the fence"]);
  });

  it("changes several items at once. A new day ends the wait for one, but not for a person", async () => {
    openIntake({
      nowhereElse: [makeItem("Ask Sam", { waitingOn: "other" })],
      putOff: [makeItem("Paint the fence", { waitingOn: "date" })],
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
    expect(bulkUpdate.mock.calls.map(([input]) => input)).toEqual([
      { ids: ["Paint the fence"], patch: { scheduledFor: TODAY, waitingOn: null } },
      { ids: ["Ask Sam"], patch: { scheduledFor: TODAY } },
    ]);
    const batchIds = bulkUpdate.mock.calls.map(([, options]) => options?.batchId);
    expect(batchIds[0]).toBe(batchIds[1]);
    fireEvent.click(button("Undo"));
    await waitFor(() => expect(undoBatch).toHaveBeenCalledWith(batchIds[0]));
  });

  it("takes back the first part of a change when the second one fails", async () => {
    openIntake({
      nowhereElse: [makeItem("Ask Sam", { waitingOn: "other" })],
      putOff: [makeItem("Paint the fence", { waitingOn: "date" })],
    });
    const bulkUpdate = vi
      .spyOn(api, "bulkUpdateItems")
      .mockResolvedValueOnce({ batchId: "batch", updatedCount: 1 })
      .mockRejectedValueOnce(new Error("The server is not reachable"));
    const undoBatch = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    fireEvent.click(await screen.findByRole("button", { name: "Later (2)" }));
    fireEvent.click(screen.getByLabelText('Select "Ask Sam"'));
    fireEvent.click(button("Select all 2"));
    pickFromActionPicker("Bulk set schedule", "Today");
    await waitFor(() =>
      expect(undoBatch).toHaveBeenCalledWith(bulkUpdate.mock.calls[0]?.[1]?.batchId),
    );
    // Still selected, for another try
    expect(screen.getByText("2 selected")).toBeTruthy();
  });

  it("says where a new item went, unless it is right here", async () => {
    openIntake({});
    const createItem = vi.spyOn(api, "createItem").mockImplementation(async (input) => ({
      item: makeItem(input.title, input as Partial<Item>),
    }));
    const capture = async (text: string) => {
      fireEvent.change(screen.getByLabelText("Add something to Intake"), {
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
    const input = screen.getByLabelText("Add something to Intake");

    fireEvent.change(input, { target: { value: "Renew passport due:feb-3 ~9h" } });
    expect(screen.getByText(/due:feb-3 wasn't understood as a date/i)).toBeTruthy();
    expect(screen.getByText(/~9h is over the 8-hour limit/i)).toBeTruthy();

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

  it("shows since dates on put-off Later rows, hides it on unspaced tasks, and toggles sort order", async () => {
    const older = makeItem("Paint the shed", {
      waitingOn: "date",
      meta: { waitingSince: "2026-10-05T12:00:00.000Z" },
    });
    const newer = makeItem("Clean garage", {
      waitingOn: "date",
      meta: { waitingSince: "2026-12-10T12:00:00.000Z" },
    });
    const unspaced = makeItem("Sort photos");
    openIntake({ nowhereElse: [unspaced], putOff: [newer, older] });

    fireEvent.click(await screen.findByRole("button", { name: "Later (3)" }));
    // Defaults to Longest first, with unspaced/never-put-off tasks predictably last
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
