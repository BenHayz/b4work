import type { Item, UpdateItemInput } from "@b4work/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import {
  invalidateWorkspaceItemQueries,
  queueItemText,
  resetItemMutationStateForTests,
  useUpdateItem,
} from "../lib/useItemMutations.ts";
import { makeItem } from "./fixtures.tsx";

const LIST = [...queryKeys.itemsPrefix, "some list"];
const DETAIL = queryKeys.item("Crash");

let client: QueryClient;
/** What was sent and has no answer yet, or what has got one. */
let requests: {
  patch: UpdateItemInput;
  answer: (item: Partial<Item>) => void;
  refuse: (error: Error) => void;
}[];

beforeEach(() => {
  client = new QueryClient();
  requests = [];
  vi.spyOn(api, "updateItem").mockImplementation(
    (id, patch) =>
      new Promise((resolve, reject) => {
        const answer = (item: Partial<Item>) => resolve({ item: makeItem(id, item) });
        requests.push({ patch, answer, refuse: reject });
      }),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

function load(item: Partial<Item> = {}) {
  const crash = makeItem("Crash", item);
  client.setQueryData(LIST, { items: [makeItem("Typo"), crash] });
  client.setQueryData(DETAIL, { item: crash, subtasks: [], parent: null });
}

function startChanging() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useUpdateItem(), { wrapper });
  return (patch: Parameters<typeof result.current.mutate>[0]["patch"]) =>
    act(async () => {
      result.current.mutate({ id: "Crash", patch });
    });
}

/** The item as a list and the item panel show it. */
function shown(): Item {
  const inList = client.getQueryData<{ items: Item[] }>(LIST)?.items[1];
  const inPanel = client.getQueryData<{ item: Item }>(DETAIL)?.item;
  expect(inList).toEqual(inPanel);
  if (!inPanel) throw new Error("It isn't loaded");
  return inPanel;
}
const nextRequest = async (count: number) => {
  await waitFor(() => expect(requests).toHaveLength(count));
  const request = requests[count - 1];
  if (!request) throw new Error("There is no request");
  return request;
};
const isOutdated = () => client.getQueryState(LIST)?.isInvalidated;

describe("changing an item", () => {
  it("shows right away, and stays while earlier changes are saved", async () => {
    load();
    const change = startChanging();
    await change({ priority: "low" });
    await change({ priority: "high" });
    await change({ estimatedMinutes: 30, fields: { oven: "Gas" } });
    const wanted = { priority: "high", estimatedMinutes: 30, fields: { oven: "Gas" } };
    expect(shown()).toMatchObject(wanted);
    expect(requests.map(({ patch }) => patch)).toEqual([{ priority: "low" }]);

    // The answer also has what an agent has done
    await act(async () => requests[0]?.answer({ priority: "low", daySlot: "morning", version: 4 }));
    const second = await nextRequest(2);
    expect(second.patch).toEqual({ priority: "high" });
    expect(shown()).toMatchObject({ ...wanted, daySlot: "morning", version: 4 });
    await act(async () => second.answer({ priority: "high", version: 5 }));
    const third = await nextRequest(3);
    expect(isOutdated()).toBe(false); // The server doesn't have the last one yet
    await act(async () => third.answer({ ...(wanted as Partial<Item>), version: 6 }));
    await waitFor(() => expect(isOutdated()).toBe(true));
    expect(shown()).toMatchObject({ ...wanted, version: 6 });
  });

  it("goes on after a change that didn't work", async () => {
    load();
    const change = startChanging();
    await change({ priority: "low" });
    await change({ estimatedMinutes: 30 });
    await act(async () => requests[0]?.refuse(new Error("The disk is full.")));
    const second = await nextRequest(2);
    await act(async () => second.answer({ estimatedMinutes: 30, version: 2 }));
    await waitFor(() => expect(shown()).toMatchObject({ priority: "none", estimatedMinutes: 30 }));
  });

  it("rolls back only the failed patch when concurrent mutations fail or partially succeed", async () => {
    // M1 succeeds, M2 fails -> M1 stays, M2 rolls back cleanly
    load();
    const change = startChanging();
    await change({ priority: "low" });
    await change({ estimatedMinutes: 30 });
    await act(async () => requests[0]?.answer({ priority: "low", version: 2 }));
    const second = await nextRequest(2);
    await act(async () => second.refuse(new TypeError("Failed to fetch")));
    await waitFor(() =>
      expect(shown()).toMatchObject({ priority: "low", estimatedMinutes: null, version: 2 }),
    );

    // M1 and M2 both fail while offline -> both roll back cleanly to pre-mutation baseline
    requests = [];
    load({ priority: "none", estimatedMinutes: null });
    const todayKey = [...queryKeys.todayPrefix, "2026-12-22"];
    const todayItem = makeItem("Crash", { priority: "none", estimatedMinutes: null });
    client.setQueryData(todayKey, {
      summary: {
        dateKey: "2026-12-22",
        needsMeItems: [],
        rolloverItems: [],
        scheduledItems: [todayItem],
        waitingOnAgentItems: [],
        laterCount: 0,
      },
    });
    await change({ priority: "high" });
    await change({ estimatedMinutes: 45 });
    expect(shown()).toMatchObject({ priority: "high", estimatedMinutes: 45 });
    expect(
      client.getQueryData<{ summary: { scheduledItems: Item[] } }>(todayKey)?.summary
        .scheduledItems[0],
    ).toMatchObject({ priority: "high", estimatedMinutes: 45 });

    await act(async () => requests[0]?.refuse(new TypeError("Failed to fetch")));
    const retrySecond = await nextRequest(2);
    // While M2 is still pending, M1 is already rolled back and M2 stays visible
    expect(shown()).toMatchObject({ priority: "none", estimatedMinutes: 45 });
    await act(async () => retrySecond.refuse(new TypeError("Failed to fetch")));
    await waitFor(() =>
      expect(shown()).toMatchObject({ priority: "none", estimatedMinutes: null }),
    );
    expect(
      client.getQueryData<{ summary: { scheduledItems: Item[] } }>(todayKey)?.summary
        .scheduledItems[0],
    ).toMatchObject({ priority: "none", estimatedMinutes: null });
  });

  it("adds to what the item has by then, however fast someone else is", async () => {
    load({ labelIds: ["bug"] });
    const now = { labelIds: ["bug"], version: 1 };
    vi.spyOn(api, "getItem").mockImplementation(async (id) => ({
      item: makeItem(id, now),
      subtasks: [],
      parent: null,
    }));
    const change = startChanging();
    Object.assign(now, { labelIds: ["bug", "from an agent"], version: 2 });
    await change(({ labelIds }) => ({ labelIds: [...new Set([...labelIds, "urgent"])] }));
    expect(shown().labelIds).toEqual(["bug", "urgent"]);
    const first = await nextRequest(1);
    expect(first.patch).toEqual({
      labelIds: ["bug", "from an agent", "urgent"],
      expectedVersion: 2,
    });

    Object.assign(now, { labelIds: ["from an agent"], version: 3 });
    await act(async () => first.refuse(new ApiError("Changed", 409, "CONFLICT")));
    const second = await nextRequest(2);
    expect(second.patch).toEqual({ labelIds: ["from an agent", "urgent"], expectedVersion: 3 });
    await act(async () => second.refuse(new ApiError("No such label", 422, "VALIDATION")));
    await waitFor(() => expect(isOutdated()).toBe(true));
    expect(requests).toHaveLength(2); // Trying again would not help
  });

  it("saves a text after the choices before it, with the version that it is based on", async () => {
    load();
    const change = startChanging();
    await change({ priority: "low" });
    const saving = queueItemText(client, "Crash", { description: "Oh no", expectedVersion: 1 });
    expect(requests).toHaveLength(1);
    await act(async () => requests[0]?.answer({ priority: "low", version: 2 }));
    const { patch, refuse } = await nextRequest(2);
    expect(patch).toEqual({ description: "Oh no", expectedVersion: 1 });
    expect(shown()).toMatchObject({ priority: "low", description: "" });
    refuse(new ApiError("Changed", 409, "CONFLICT"));
    await expect(saving).rejects.toThrow("Changed"); // Its draft brings both together
  });

  it("also refreshes mentions, the trash and the overview of a Space", () => {
    const refresh = vi.spyOn(client, "invalidateQueries");
    invalidateWorkspaceItemQueries(client);
    const keys = refresh.mock.calls.map(([filters]) => filters?.queryKey);
    expect(keys).toContainEqual(queryKeys.pageBacklinksPrefix);
    expect(keys).toContainEqual(queryKeys.trashPrefix);
    expect(keys).toContainEqual(queryKeys.spaceOverviewPrefix);
  });
});
