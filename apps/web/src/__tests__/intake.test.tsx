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

  it("changes several items at once in one atomic request, and Undo takes it back", async () => {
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
      nowhereElse: [makeItem("Ask Sam", { waitingOn: "other" })],
      putOff: [makeItem("Paint the fence", { waitingOn: "date" })],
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
});
