import type { CreateItemInput, Item } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { pickFromActionPicker, TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const TOMORROW = "2026-12-23";

let server: RealServer;
let spaceId: string;

beforeEach(async () => {
  server = await startServer();
  spaceId = (await api.createSpace({ name: "Workshop", template: "project" })).space.id;
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, spaceId, ...input })).item;
const saved = async ({ id }: Pick<Item, "id">) => (await api.getItem(id)).item;

function TableScreen() {
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  const entry = data?.spaces.find(({ space }) => space.id === spaceId);
  return (
    data &&
    entry && (
      <SpaceView
        entry={entry}
        spaces={data.spaces}
        labels={data.labels}
        initialView="table"
        onOpenItem={() => {}}
      />
    )
  );
}

async function openTable() {
  showAt("/s/workshop", <TableScreen />);
  await screen.findByRole("button", { name: "Table", pressed: true });
}

function commitTableDate(title: string, dateKey: string) {
  const input = screen.getByLabelText<HTMLInputElement>(`Table schedule for "${title}"`);
  input.focus();
  fireEvent.keyDown(input, { key: "2" });
  fireEvent.change(input, { target: { value: dateKey } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("Table view and bulk bar keep Scheduled and Later mutually exclusive (#151)", () => {
  it("clears Later when picking a scheduled day in the table, and clears the day when picking A later date", async () => {
    const parked = await addItem("Fix the porch", { waitingOn: "date" });
    const planned = await addItem("Call supplier", { scheduledFor: TODAY });
    await openTable();
    await screen.findByText("Fix the porch");

    const parkedWaiting = screen.getByLabelText<HTMLSelectElement>(
      'Table waiting for "Fix the porch"',
    );
    expect(parkedWaiting.value).toBe("date");

    // Pick a day in Scheduled on a Later item -> Waiting on clears optimistically BEFORE server replies, then persists
    let releaseSchedulePatch: (() => void) | null = null;
    server.answerInstead = (req) => {
      if (req === `PATCH /api/items/${parked.id}`) {
        return new Promise<undefined>((resolve) => {
          releaseSchedulePatch = () => resolve(undefined);
        });
      }
      return undefined;
    };
    commitTableDate("Fix the porch", TOMORROW);
    await waitFor(() => expect(parkedWaiting.value).toBe("none"));
    // Server has not responded yet, proving the optimistic update used the shared helper
    expect(releaseSchedulePatch).not.toBeNull();
    server.answerInstead = null;
    (releaseSchedulePatch as unknown as () => void)();
    await waitFor(async () =>
      expect(await saved(parked)).toMatchObject({ scheduledFor: TOMORROW, waitingOn: null }),
    );

    // Waiting on -> Someone else keeps the scheduled day
    const plannedWaiting = screen.getByLabelText<HTMLSelectElement>(
      'Table waiting for "Call supplier"',
    );
    const plannedSchedule = screen.getByLabelText<HTMLInputElement>(
      'Table schedule for "Call supplier"',
    );
    expect(plannedSchedule.value).toBe(TODAY);

    fireEvent.change(plannedWaiting, { target: { value: "other" } });
    await waitFor(async () =>
      expect(await saved(planned)).toMatchObject({ scheduledFor: TODAY, waitingOn: "other" }),
    );
    expect(plannedSchedule.value).toBe(TODAY);

    // Waiting on -> A later date clears the scheduled day optimistically BEFORE server replies, then persists
    let releaseLaterPatch: (() => void) | null = null;
    server.answerInstead = (req) => {
      if (req === `PATCH /api/items/${planned.id}`) {
        return new Promise<undefined>((resolve) => {
          releaseLaterPatch = () => resolve(undefined);
        });
      }
      return undefined;
    };
    fireEvent.change(plannedWaiting, { target: { value: "date" } });
    await waitFor(() => expect(plannedSchedule.value).toBe(""));
    expect(releaseLaterPatch).not.toBeNull();
    server.answerInstead = null;
    (releaseLaterPatch as unknown as () => void)();
    await waitFor(async () =>
      expect(await saved(planned)).toMatchObject({ scheduledFor: null, waitingOn: "date" }),
    );
  });

  it("bulk scheduling and bulk Waiting on -> A later date reconcile cleanly against the real server with Undo", async () => {
    const parked = await addItem("Order lumber", { waitingOn: "date" });
    const withPerson = await addItem("Ask Alex", { waitingOn: "other" });
    await openTable();
    await screen.findByText("Order lumber");

    // Select both and bulk schedule Today: Later clears, Someone else stays
    fireEvent.click(screen.getByLabelText('Select "Order lumber"'));
    fireEvent.click(screen.getByLabelText('Select "Ask Alex"'));
    pickFromActionPicker("Bulk set schedule", "Today");
    await screen.findByText("Scheduled for today (2 items)");

    await waitFor(async () => {
      expect(await saved(parked)).toMatchObject({ scheduledFor: TODAY, waitingOn: null });
      expect(await saved(withPerson)).toMatchObject({ scheduledFor: TODAY, waitingOn: "other" });
    });

    // Undo restores both items
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(async () => {
      expect(await saved(parked)).toMatchObject({ scheduledFor: null, waitingOn: "date" });
      expect(await saved(withPerson)).toMatchObject({ scheduledFor: null, waitingOn: "other" });
    });

    // Give both a day, then bulk Waiting on -> A later date: clears both days, Undo restores them
    await api.updateItem(parked.id, { scheduledFor: TODAY });
    await api.updateItem(withPerson.id, { scheduledFor: TOMORROW });
    fireEvent.click(screen.getByLabelText('Select "Order lumber"'));
    fireEvent.click(screen.getByLabelText('Select "Ask Alex"'));
    pickFromActionPicker("Bulk set waiting on", "A later date");
    await screen.findByText("Waiting on a later date (2 items)");

    await waitFor(async () => {
      expect(await saved(parked)).toMatchObject({ scheduledFor: null, waitingOn: "date" });
      expect(await saved(withPerson)).toMatchObject({ scheduledFor: null, waitingOn: "date" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(async () => {
      expect(await saved(parked)).toMatchObject({ scheduledFor: TODAY, waitingOn: null });
      expect(await saved(withPerson)).toMatchObject({ scheduledFor: TOMORROW, waitingOn: "other" });
    });
  });
});
