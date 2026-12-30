import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Status } from "@b4work/contracts";
import { itemStatusName, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../index.ts";

describe("Unlimited outline nesting, atomic reparent reorder, and per-Space nested statuses", () => {
  let dir: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-outline-"));
    core = new B4WorkCore(join(dir, "b4work.sqlite"));
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("supports arbitrarily deep parent chains (12 levels), returns root-first ancestors, and cascades cleanly", () => {
    const { space } = core.createSpace({ name: "Roadmap", template: "project" });
    const ids: string[] = [];
    let parentId: string | undefined;
    for (let i = 0; i < 12; i += 1) {
      const created = core.createItem({
        spaceId: space.id,
        title: `Level ${i + 1}`,
        parentId,
      });
      ids.push(created.id);
      parentId = created.id;
    }

    const leafId = ids[11] as string;
    const ancestors = core.listItemAncestors(leafId);
    expect(ancestors).toHaveLength(11);
    expect(ancestors.map((a) => a.title)).toEqual(
      Array.from({ length: 11 }, (_, i) => `Level ${i + 1}`),
    );
    expect(core.listItemAncestors(ids[0] as string)).toEqual([]);

    // Moving the root to a new Space brings all 11 nested levels along in one atomic batch
    const { space: dest } = core.createSpace({ name: "Archive Space", template: "project" });
    core.updateItem(ids[0] as string, { spaceId: dest.id });
    for (const id of ids) {
      expect(core.getItem(id)?.spaceId).toBe(dest.id);
    }
    expect(core.listItemAncestors(leafId).map((a) => a.id)).toEqual(ids.slice(0, 11));
  });

  it("reparents and reorders atomically in reorderItems with single-step Undo and Redo", () => {
    const { space } = core.createSpace({ name: "Product", template: "project" });
    const a = core.createItem({ spaceId: space.id, title: "Alpha", position: "a0" });
    const b = core.createItem({ spaceId: space.id, title: "Beta", position: "a1" });
    const c = core.createItem({ spaceId: space.id, title: "Gamma", position: "a2" });

    // Indent Beta under Alpha in one reorder batch
    const indentBatch = "batch-indent-beta";
    core.reorderItems(
      { spaceId: space.id, moves: [{ id: b.id, parentId: a.id, siblingPosition: "a0" }] },
      { batchId: indentBatch },
    );
    expect(core.getItem(b.id)?.parentId).toBe(a.id);
    expect(core.getItem(b.id)?.siblingPosition).toBe("a0");

    // Indent Gamma under Beta (depth 2)
    core.reorderItems(
      { spaceId: space.id, moves: [{ id: c.id, parentId: b.id, siblingPosition: "a0" }] },
      { batchId: "batch-indent-gamma" },
    );
    expect(core.listItemAncestors(c.id).map((anc) => anc.title)).toEqual(["Alpha", "Beta"]);

    // Outdent Gamma directly to top-level right before Alpha with explicit position
    const outdentBatch = "batch-outdent-gamma";
    core.reorderItems(
      { spaceId: space.id, moves: [{ id: c.id, parentId: null, position: "Zz" }] },
      { batchId: outdentBatch },
    );
    expect(core.getItem(c.id)?.parentId).toBeNull();
    expect(core.getItem(c.id)?.position).toBe("Zz");

    // Single Undo puts Gamma right back under Beta
    core.undoBatch(outdentBatch);
    expect(core.getItem(c.id)?.parentId).toBe(b.id);
    expect(core.getItem(c.id)?.siblingPosition).toBe("a0");

    // Redo puts Gamma back at top-level Zz
    core.redoBatch(outdentBatch);
    expect(core.getItem(c.id)?.parentId).toBeNull();
    expect(core.getItem(c.id)?.position).toBe("Zz");

    // Reject cycles via reorderItems too
    expect(() =>
      core.reorderItems({ spaceId: space.id, moves: [{ id: a.id, parentId: b.id }] }),
    ).toThrow(/loop/i);
  });

  it("lets a Space opt in to full custom statuses on nested items via settings.subtaskStatuses", () => {
    const { space, statuses: initial } = core.createSpace({ name: "Delivery", template: "blank" });
    const [todo, doing, done] = initial;
    if (!todo || !doing || !done) throw new Error("Missing default statuses");

    const offer = core.updateStatus(todo.id, { name: "Ready" });
    const inDev = core.updateStatus(doing.id, { name: "Building" });
    const qa = core.createStatus({ spaceId: space.id, name: "In QA", group: "in_progress" });
    core.updateStatus(done.id, { name: "Shipped" });
    core.updateStatus(offer.id, { isDefault: true });

    const parent = core.createItem({ spaceId: space.id, title: "Checkout" });

    // Default mode ("plain"): nested item created with "In QA" normalizes to first in_progress ("Building")
    // and displays as "In progress"
    const plainChild = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Plain child",
      statusId: qa.id,
    });
    expect(plainChild.statusId).toBe(inDev.id);
    expect(itemStatusName(plainChild, qa, { fullSubtaskStatuses: false })).toBe("In progress");

    // Turn on Space statuses for nested items (human-only, undoable)
    expect(() =>
      core.updateSpace(
        space.id,
        { settings: { subtaskStatuses: "space" } },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow();

    const updatedSpace = core.updateSpace(space.id, { settings: { subtaskStatuses: "space" } });
    expect(usesSpaceStatusesForSubtasks(updatedSpace)).toBe(true);

    // Space settings change is recorded clearly in History
    const spaceHistory = core.listHistory({ entityType: "space", limit: 5 });
    const settingChange = spaceHistory
      .flatMap((e) => e.changes)
      .find((c) => c.field === "subtaskStatuses");
    expect(settingChange).toEqual({
      field: "subtaskStatuses",
      label: "Nested item statuses",
      before: null,
      after: "Space statuses",
    });

    // Nested items now preserve exact custom Space statuses at every depth
    const fullChild = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Full child",
      statusId: qa.id,
    });
    expect(fullChild.statusId).toBe(qa.id);
    expect(itemStatusName(fullChild, qa as Status, { fullSubtaskStatuses: true })).toBe("In QA");

    // History for nested status transitions shows Space status names instead of plain steps
    core.updateItem(fullChild.id, { statusId: offer.id });
    const itemHistory = core.listHistory({ entityType: "item", limit: 10 });
    const statusDiff = itemHistory
      .find((e) => e.entityId === fullChild.id && e.action === "item.updated")
      ?.changes.find((c) => c.field === "statusId");
    expect(statusDiff).toEqual({
      field: "statusId",
      label: "Status",
      before: "In QA",
      after: "Ready",
    });
  });
});
