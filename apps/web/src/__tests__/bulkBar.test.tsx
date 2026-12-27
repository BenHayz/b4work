import type { Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { UniversalBulkBar } from "../shell/UniversalBulkBar.tsx";
import { makeItem, makeSpace, pickFromActionPicker, show } from "./fixtures.tsx";

const inSpace = (id: string, agentsOn: boolean) => {
  const entry = makeSpace(id, id);
  return {
    ...entry,
    modules: entry.modules.map((module) =>
      module.manifest.id === "agents" ? { ...module, effectiveEnabled: agentsOn } : module,
    ),
  };
};
const SPACES = [inSpace("shop", true), inSpace("home", false)];

/** Whether these items can all go to an agent, when only some Spaces have agents. */
function offersAgents(...items: Item[]): boolean {
  show(
    <UniversalBulkBar
      selectedItems={items}
      spaces={SPACES}
      agentsEnabled
      globalAgentsMode="per_space"
      onClear={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Bulk set waiting on" }));
  const listbox = screen.getByRole("listbox", { name: "Bulk set waiting on" });
  const labels = within(listbox)
    .getAllByRole("option")
    .map((option) => option.textContent?.trim() ?? "");
  cleanup();
  return labels.includes("Agent");
}

describe("changing several items at once", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("only offers agents when all of the items can have one", () => {
    const [ovens, lamp, idea] = [
      makeItem("Buy ovens", { spaceId: "shop" }),
      makeItem("Buy a lamp", { spaceId: "home" }),
      makeItem("Learn to swim"),
    ];
    expect(offersAgents(ovens)).toBe(true);
    expect(offersAgents(ovens, lamp)).toBe(false);
    expect(offersAgents(idea)).toBe(false);
  });

  it("chunks >200 open subtasks, handles zero-update no-ops without Undo, and surfaces errors on Complete them", async () => {
    const [shop] = SPACES;
    const doneStatus = shop?.statuses.find((s) => s.group === "done");
    if (!shop || !doneStatus) throw new Error("Missing fixture space/status");
    const parent = makeItem("Big project", { spaceId: "shop" });
    const manySubtaskIds = Array.from({ length: 250 }, (_, i) => `sub-${i + 1}`);

    const bulkSpy = vi
      .spyOn(api, "bulkUpdateItems")
      .mockResolvedValueOnce({
        batchId: "b-parent",
        updatedCount: 1,
        openSubtaskIds: manySubtaskIds,
      })
      .mockResolvedValueOnce({ batchId: "b-sub", updatedCount: 200 })
      .mockResolvedValueOnce({ batchId: "b-sub", updatedCount: 50 });

    show(
      <UniversalBulkBar
        selectedItems={[parent]}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );

    pickFromActionPicker("Bulk set status", doneStatus.name);
    await screen.findByText(/250 subtasks are still open/);
    fireEvent.click(screen.getByRole("button", { name: "Complete them" }));
    await screen.findByText("Completed 250 subtasks");

    expect(bulkSpy).toHaveBeenCalledTimes(3);
    expect(bulkSpy.mock.calls[1]?.[0].ids).toHaveLength(200);
    expect(bulkSpy.mock.calls[2]?.[0].ids).toHaveLength(50);
    expect(bulkSpy.mock.calls[1]?.[1]?.batchId).toBe(bulkSpy.mock.calls[2]?.[1]?.batchId);
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    // When subtasks are already done (updatedCount: 0, batchId: ""), shows info toast with NO Undo
    cleanup();
    bulkSpy.mockReset();
    bulkSpy
      .mockResolvedValueOnce({
        batchId: "b-parent-2",
        updatedCount: 1,
        openSubtaskIds: ["sub-1", "sub-2"],
      })
      .mockResolvedValueOnce({ batchId: "", updatedCount: 0 });
    show(
      <UniversalBulkBar
        selectedItems={[parent]}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );
    pickFromActionPicker("Bulk set status", doneStatus.name);
    await screen.findByText(/2 subtasks are still open/);
    fireEvent.click(screen.getByRole("button", { name: "Complete them" }));
    await screen.findByText("All subtasks are already done");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();

    // When a later chunk fails, rolls back earlier chunk and displays an error alert (no unhandled rejection)
    cleanup();
    bulkSpy.mockReset();
    const undoSpy = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    bulkSpy
      .mockResolvedValueOnce({
        batchId: "b-parent-3",
        updatedCount: 1,
        openSubtaskIds: manySubtaskIds,
      })
      .mockResolvedValueOnce({ batchId: "b-partial", updatedCount: 200 })
      .mockRejectedValueOnce(new Error("Disk full"));
    show(
      <UniversalBulkBar
        selectedItems={[parent]}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );
    pickFromActionPicker("Bulk set status", doneStatus.name);
    await screen.findByText(/250 subtasks are still open/);
    fireEvent.click(screen.getByRole("button", { name: "Complete them" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Disk full");
    await waitFor(() => expect(undoSpy).toHaveBeenCalledWith("b-partial"));
  });

  it("reports moved pages and dropped labels/cycles when moving selected items to another Space", async () => {
    const [shop, home] = SPACES;
    if (!shop || !home) throw new Error("Missing fixture spaces");
    const items = [
      makeItem("Order flour", { spaceId: shop.space.id }),
      makeItem("Order yeast", { spaceId: shop.space.id }),
    ];

    vi.spyOn(api, "bulkUpdateItems").mockResolvedValueOnce({
      batchId: "b-move",
      updatedCount: 2,
      movedPagesCount: 2,
      droppedLabels: ["oven"],
      droppedCycles: ["January"],
    });

    show(
      <UniversalBulkBar
        selectedItems={items}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );

    pickFromActionPicker("Bulk move to space", home.space.name);
    await screen.findByText(
      'Moved to home (2 items and 2 pages). The label "oven" and the cycle "January" stayed in shop.',
    );
  });

  it("says when moving a subtask to another Space detaches it from its parent", async () => {
    const [shop, home] = SPACES;
    if (!shop || !home) throw new Error("Missing fixture spaces");
    const subtask = makeItem("Buy the paint", { spaceId: home.space.id, parentId: "fence-1" });

    vi.spyOn(api, "bulkUpdateItems").mockResolvedValueOnce({
      batchId: "b-detach",
      updatedCount: 1,
      detachedParents: ["Paint the fence"],
    });

    show(<UniversalBulkBar selectedItems={[subtask]} spaces={SPACES} onClear={() => {}} />);

    pickFromActionPicker("Bulk move to space", shop.space.name);
    await screen.findByText(
      'Moved to shop (1 item). It is no longer a subtask of "Paint the fence".',
    );
  });

  it("says when bulk archiving or canceling ends repeating items, in singular, plural, and single-item forms (#32)", async () => {
    const [shop] = SPACES;
    const canceledStatus = shop?.statuses.find((s) => s.group === "canceled");
    if (!shop || !canceledStatus) throw new Error("Missing fixture space/status");
    const items = ["A", "B", "C", "D", "E"].map((title) =>
      makeItem(title, { spaceId: shop.space.id }),
    );

    const bulkSpy = vi
      .spyOn(api, "bulkUpdateItems")
      .mockResolvedValueOnce({ batchId: "b-rep-3", updatedCount: 5, endedRepeatCount: 3 })
      .mockResolvedValueOnce({ batchId: "b-rep-1", updatedCount: 4, endedRepeatCount: 1 })
      .mockResolvedValueOnce({ batchId: "b-rep-single", updatedCount: 1, endedRepeatCount: 1 });

    // Plural: 3 of 5 repeat
    show(
      <UniversalBulkBar
        selectedItems={items}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Bulk archive selected items" }));
    await screen.findByText("Archived (5 items). 3 of them repeat and won't come back.");
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    // Singular: 1 of 4 repeats
    cleanup();
    show(
      <UniversalBulkBar
        selectedItems={items.slice(0, 4)}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Bulk archive selected items" }));
    await screen.findByText("Archived (4 items). 1 of them repeats and won't come back.");

    // Single selected item moved to Canceled
    cleanup();
    show(
      <UniversalBulkBar
        selectedItems={[items[0] as Item]}
        spaces={SPACES}
        contextSpace={shop}
        onClear={() => {}}
      />,
    );
    pickFromActionPicker("Bulk set status", canceledStatus.name);
    await screen.findByText("Set status to Canceled (1 item). It won't come back.");
    expect(bulkSpy).toHaveBeenCalledTimes(3);
  });
});
