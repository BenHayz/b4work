import type { ClientRect, CollisionDetection, DroppableContainer } from "@dnd-kit/core";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import * as groupDrag from "../lib/useGroupDrag.ts";
import { detectGroupCollision, groupDropId } from "../lib/useGroupDrag.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { itemPage, makeItem, makeSpace, show } from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({ Link: "a" }));

function rect(left: number, top: number, width: number, height: number): ClientRect {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function container(id: string): DroppableContainer {
  return {
    id,
    key: id,
    disabled: false,
    node: { current: null },
    rect: { current: null },
    data: { current: undefined },
  };
}

function buildArgs(options: {
  pointer: { x: number; y: number } | null;
  collisionRect?: ClientRect;
  entries: ReadonlyArray<{ id: string; rect: ClientRect }>;
}): Parameters<CollisionDetection>[0] {
  const droppableContainers = options.entries.map(({ id }) => container(id));
  const droppableRects = new Map(options.entries.map(({ id, rect: r }) => [id, r]));
  const dragged = options.collisionRect ?? rect(0, 0, 240, 60);
  return {
    active: {
      id: "dragged",
      data: { current: undefined },
      rect: { current: { initial: dragged, translated: dragged } },
    },
    collisionRect: dragged,
    droppableRects,
    droppableContainers,
    pointerCoordinates: options.pointer,
  };
}

describe("Board drag collision detection (#97)", () => {
  // Reproduces the exact layout from #97:
  // Todo (x: 0..260, tall: 0..640), In Progress (x: 272..532, short: 0..150),
  // Done (x: 544..804, short: 0..220), Canceled collapsed (x: 816..860, tall: 0..640)
  const groups = new Map<string, readonly { id: string }[]>([
    ["todo", [{ id: "t1" }, { id: "t7" }]],
    ["doing", [{ id: "d1" }]],
    ["done", [{ id: "done1" }, { id: "done2" }]],
    ["canceled", []],
  ]);

  const boardEntries = [
    { id: groupDropId("todo"), rect: rect(0, 0, 260, 640) },
    { id: "t1", rect: rect(8, 40, 244, 60) },
    { id: "t7", rect: rect(8, 460, 244, 60) },
    { id: groupDropId("doing"), rect: rect(272, 0, 260, 150) },
    { id: "d1", rect: rect(280, 40, 244, 60) },
    { id: groupDropId("done"), rect: rect(544, 0, 260, 220) },
    { id: "done1", rect: rect(552, 40, 244, 60) },
    { id: "done2", rect: rect(552, 110, 244, 60) },
    { id: groupDropId("canceled"), rect: rect(816, 0, 44, 640) },
  ];

  it("lands in In Progress when dropped anywhere below a short In Progress column", () => {
    // 1/3 across under In Progress (x=358, y=490) — dragged card rect extends into Todo
    const oneThird = detectGroupCollision(
      buildArgs({
        pointer: { x: 358, y: 490 },
        collisionRect: rect(240, 460, 244, 60),
        entries: boardEntries,
      }),
      groups,
      ["canceled"],
    );
    expect(oneThird[0]?.id).toBe(groupDropId("doing"));

    // 2/3 across under In Progress (x=445, y=490) — dragged card corners are closer to Done
    const twoThirds = detectGroupCollision(
      buildArgs({
        pointer: { x: 445, y: 490 },
        collisionRect: rect(360, 460, 244, 60),
        entries: boardEntries,
      }),
      groups,
      ["canceled"],
    );
    expect(twoThirds[0]?.id).toBe(groupDropId("doing"));
  });

  it("lands in Done when dropped below a short Done column instead of collapsed Canceled", () => {
    const oneThird = detectGroupCollision(
      buildArgs({
        pointer: { x: 630, y: 490 },
        collisionRect: rect(540, 460, 244, 60),
        entries: boardEntries,
      }),
      groups,
      ["canceled"],
    );
    expect(oneThird[0]?.id).toBe(groupDropId("done"));

    const twoThirds = detectGroupCollision(
      buildArgs({
        pointer: { x: 720, y: 490 },
        collisionRect: rect(630, 460, 244, 60),
        entries: boardEntries,
      }),
      groups,
      ["canceled"],
    );
    expect(twoThirds[0]?.id).toBe(groupDropId("done"));
  });

  it("targets the top item when hovering above a column header, and Canceled when directly over it", () => {
    const aboveDone = detectGroupCollision(
      buildArgs({
        pointer: { x: 650, y: -20 },
        collisionRect: rect(560, -40, 244, 60),
        entries: boardEntries,
      }),
      groups,
      ["canceled"],
    );
    expect(aboveDone[0]?.id).toBe("done1");

    const onCanceled = detectGroupCollision(
      buildArgs({
        pointer: { x: 830, y: 490 },
        collisionRect: rect(720, 460, 244, 60),
        entries: boardEntries,
      }),
      groups,
      ["canceled"],
    );
    expect(onCanceled[0]?.id).toBe(groupDropId("canceled"));
  });

  it("still handles vertically stacked DayPlan groups and keyboard drags cleanly", () => {
    const dayGroups = new Map<string, readonly { id: string }[]>([
      ["morning", [{ id: "m1" }]],
      ["afternoon", [{ id: "a1" }]],
    ]);
    const dayEntries = [
      { id: groupDropId("morning"), rect: rect(40, 0, 500, 120) },
      { id: "m1", rect: rect(40, 36, 500, 60) },
      { id: groupDropId("afternoon"), rect: rect(40, 120, 500, 120) },
      { id: "a1", rect: rect(40, 156, 500, 60) },
    ];

    // Below the bottom section -> afternoon
    expect(
      detectGroupCollision(
        buildArgs({ pointer: { x: 200, y: 300 }, entries: dayEntries }),
        dayGroups,
      )[0]?.id,
    ).toBe(groupDropId("afternoon"));

    // Slightly to the left of Afternoon -> afternoon
    expect(
      detectGroupCollision(
        buildArgs({ pointer: { x: 20, y: 180 }, entries: dayEntries }),
        dayGroups,
      )[0]?.id,
    ).toBe("a1");

    // Keyboard drag (no pointer) falls back to closestCorners using collisionRect
    expect(
      detectGroupCollision(
        buildArgs({
          pointer: null,
          collisionRect: rect(40, 156, 500, 60),
          entries: dayEntries,
        }),
        dayGroups,
      )[0]?.id,
    ).toBe("a1");
  });
});

describe("BoardKanbanView column stretching (#97)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("stretches open columns to the full height of the board row", async () => {
    const items = [
      makeItem("Todo 1", { spaceId: "app", statusId: "todo" }),
      makeItem("Doing 1", { spaceId: "app", statusId: "doing" }),
    ];
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage(items));
    show(<SpaceView entry={makeSpace("app", "App")} initialView="kanban" onOpenItem={() => {}} />);
    await screen.findByText("Todo 1");

    const todoCol = screen.getByRole("region", { name: "Todo column" });
    const doingCol = screen.getByRole("region", { name: "In Progress column" });
    const row = todoCol.parentElement;
    expect(row?.className).toContain("items-stretch");
    expect(row?.className).not.toContain("items-start");
    expect(doingCol.className).toContain("min-h-40");

    // AddCardForm stays directly beneath the column header instead of at the bottom of a tall column
    fireEvent.click(screen.getByRole("button", { name: "Add card to In Progress" }));
    expect(screen.getByLabelText("New card in In Progress")).toBeTruthy();
    expect(Array.from(doingCol.children, (el) => el.tagName)).toEqual(["HEADER", "FORM", "DIV"]);
  });

  it("says 'It won't come back.' with Undo when dragging a repeating card to Canceled on Kanban or choosing Canceled in Table (#32)", async () => {
    const plants = makeItem("Water the plants", {
      spaceId: "app",
      statusId: "todo",
      scheduledFor: "2026-12-28",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage([plants]));

    // 1. Kanban drag to Canceled column
    let capturedOnDrop: ((itemId: string, groupId: string, index: number) => void) | undefined;
    const realUseGroupDrag = groupDrag.useGroupDrag;
    vi.spyOn(groupDrag, "useGroupDrag").mockImplementation((options) => {
      capturedOnDrop = options.onDrop;
      return realUseGroupDrag(options);
    });
    vi.spyOn(api, "reorderItems").mockResolvedValueOnce({
      items: [{ ...plants, statusId: "canceled", version: 2 }],
      endedRepeat: true,
      endedRepeatCount: 1,
    });

    show(<SpaceView entry={makeSpace("app", "App")} initialView="kanban" onOpenItem={() => {}} />);
    await screen.findByText("Water the plants");
    expect(capturedOnDrop).toBeTypeOf("function");

    act(() => {
      capturedOnDrop?.(plants.id, "canceled", 0);
    });
    await screen.findByText('Moved "Water the plants" to Canceled. It won\'t come back.');
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    // 2. Table view status select to Canceled
    cleanup();
    vi.spyOn(api, "updateItem").mockResolvedValueOnce({
      item: { ...plants, statusId: "canceled", version: 2 },
      endedRepeat: true,
      endedRepeatCount: 1,
    });
    show(<SpaceView entry={makeSpace("app", "App")} initialView="table" onOpenItem={() => {}} />);
    const statusSelect = await screen.findByLabelText('Table status for "Water the plants"');
    fireEvent.change(statusSelect, { target: { value: "canceled" } });
    await screen.findByText('Moved "Water the plants" to Canceled. It won\'t come back.');
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  });
});
