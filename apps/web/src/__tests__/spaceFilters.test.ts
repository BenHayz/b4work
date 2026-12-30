import type { Item } from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import {
  includesSubtasks,
  matchesFilters,
  NO_FILTERS,
  toListParams,
} from "../modules/board/spaceFilters.ts";

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "item-1",
    spaceId: "space-catering",
    listId: "list-general",
    type: "task",
    title: "Museum gala",
    description: "",
    statusId: "status-booked",
    priority: "none",
    waitingOn: null,
    waitingNote: null,
    agentRef: null,
    repeatRule: null,
    cycleId: null,
    labelIds: [],
    blockedByIds: [],
    scheduledFor: null,
    dueAt: null,
    estimatedMinutes: null,
    daySlot: null,
    parentId: null,
    position: "a0",
    fields: {},
    meta: {},
    source: "user",
    externalRef: null,
    version: 1,
    completedAt: null,
    archivedAt: null,
    deletedAt: null,
    createdAt: "2026-12-22T10:00:00.000Z",
    updatedAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  };
}

describe("Space status filters (#148)", () => {
  it("keeps Space stage status filters about top-level events, never subtasks", () => {
    const event = makeItem({ id: "ev-1", title: "Museum gala", statusId: "status-booked" });
    const step = makeItem({
      id: "sub-1",
      parentId: "ev-1",
      title: "Confirm the date",
      statusId: "status-booked",
    });

    const bookedFilter = { ...NO_FILTERS, statusIds: ["status-booked"] };
    expect(matchesFilters(event, bookedFilter, { todayKey: "2026-12-22" })).toBe(true);
    expect(matchesFilters(step, bookedFilter, { todayKey: "2026-12-22" })).toBe(false);
    expect(toListParams(bookedFilter, "2026-12-22")).toMatchObject({
      statusId: ["status-booked"],
      topLevelOnly: true,
    });

    // Without a status filter, subtasks still match when evaluated directly
    expect(matchesFilters(step, NO_FILTERS, { todayKey: "2026-12-22" })).toBe(true);
  });

  it("includes subtasks only on non-status Space filters or search (#146)", () => {
    expect(includesSubtasks(NO_FILTERS)).toBe(false);
    expect(includesSubtasks({ ...NO_FILTERS, showCompleted: false })).toBe(false);
    expect(includesSubtasks({ ...NO_FILTERS, statusIds: ["status-booked"] })).toBe(false);
    expect(
      includesSubtasks({ ...NO_FILTERS, statusIds: ["status-booked"], labelIds: ["calls"] }),
    ).toBe(false);

    expect(includesSubtasks({ ...NO_FILTERS, filterText: "helpers" })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, labelIds: ["calls"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, priorities: ["urgent"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, waitingOn: ["other"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, blockedState: "blocked" })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, blockedState: "unblocked" })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, dueWindows: ["overdue"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, dueWindows: ["next_7d"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, noLabel: true })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, planned: ["none"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, estimates: ["up_to_15m"] })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, createdWindow: "last_7d" })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, updatedWindow: "not_30d" })).toBe(true);
    expect(includesSubtasks({ ...NO_FILTERS, completedWindow: "last_7d" })).toBe(true);
  });
});
