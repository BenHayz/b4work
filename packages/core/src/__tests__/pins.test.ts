import { EMPTY_SMART_VIEW_FILTER } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";
import { isEntityPinned, MAX_PINNED_ENTRIES } from "../pins.ts";

describe("Sidebar pins visibility and cap consistency", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", { clock: () => new Date("2026-12-22T10:00:00") });
  });

  afterEach(() => core.close());

  function isPinnedRaw(entityType: "item" | "page" | "smart_view", id: string): boolean {
    return isEntityPinned(
      (core as unknown as { ctx: Parameters<typeof isEntityPinned>[0] }).ctx,
      entityType,
      id,
    );
  }

  it("does not count module-disabled pinned pages toward the 12-pin cap (global, per-space, or Space override)", () => {
    const space = core.createSpace({ name: "Handbook", template: "project" }).space;
    const personalPages = Array.from({ length: MAX_PINNED_ENTRIES }, (_, i) =>
      core.createPage({ title: `Personal page ${i + 1}`, contentMd: "Notes" }),
    );
    for (const page of personalPages) {
      core.togglePin({ entityType: "page", id: page.id });
    }
    expect(core.listPinnedEntries()).toHaveLength(MAX_PINNED_ENTRIES);

    // Switching pages to per_space hides personal pages -> 0 visible pins -> user can pin 12 items
    core.setModuleConfig("pages", { globalMode: "per_space" });
    expect(core.listPinnedEntries()).toHaveLength(0);

    const items = Array.from({ length: MAX_PINNED_ENTRIES }, (_, i) =>
      core.createItem({ spaceId: space.id, title: `Item ${i + 1}` }),
    );
    for (const item of items) {
      expect(core.togglePin({ entityType: "item", id: item.id }).pinned).toBe(true);
    }
    expect(core.listPinnedEntries()).toHaveLength(MAX_PINNED_ENTRIES);

    // 13th visible item is still rejected with plain-English sidebar wording
    const extra = core.createItem({ spaceId: space.id, title: "Overflow item" });
    expect(() => core.togglePin({ entityType: "item", id: extra.id })).toThrow(
      `You can keep up to ${MAX_PINNED_ENTRIES} things in the sidebar. Remove one first.`,
    );

    // Unpinning and undoing works cleanly while hidden pages remain stored
    core.togglePin({ entityType: "item", id: items[0]?.id ?? "" });
    expect(core.listPinnedEntries()).toHaveLength(MAX_PINNED_ENTRIES - 1);
    core.undoLatestUserAction();
    expect(core.listPinnedEntries()).toHaveLength(MAX_PINNED_ENTRIES);

    // Turning pages back on does not drop any active item pins and keeps isEntityPinned consistent
    core.setModuleConfig("pages", { globalMode: "enabled" });
    const allVisible = core.listPinnedEntries();
    expect(allVisible).toHaveLength(MAX_PINNED_ENTRIES * 2);
    for (const item of items) {
      expect(isPinnedRaw("item", item.id)).toBe(true);
      expect(allVisible.some((p) => p.entityType === "item" && p.id === item.id)).toBe(true);
    }
  });

  it("does not count Space-level disabled pages or disabled Agents Smart Views toward the 12-pin cap", () => {
    const space = core.createSpace({ name: "Docs", template: "project" }).space;
    const spacePages = Array.from({ length: MAX_PINNED_ENTRIES }, (_, i) =>
      core.createPage({ spaceId: space.id, title: `Doc ${i + 1}`, contentMd: "Body" }),
    );
    for (const page of spacePages) {
      core.togglePin({ entityType: "page", id: page.id });
    }
    core.setModuleConfig("pages", { spaceId: space.id, enabled: false });
    expect(core.listPinnedEntries()).toHaveLength(0);

    // Pin builtin + custom agent Smart Views up to the cap
    core.togglePin({ entityType: "smart_view", id: "builtin:with_agents" });
    for (let i = 1; i < MAX_PINNED_ENTRIES; i += 1) {
      const sv = core.createSmartView({
        name: `Agent View ${i}`,
        filter: { ...EMPTY_SMART_VIEW_FILTER, waitingOn: ["agent"] },
      });
      core.togglePin({ entityType: "smart_view", id: sv.id });
    }
    expect(core.listPinnedEntries()).toHaveLength(MAX_PINNED_ENTRIES);

    // Disabling Agents hides all 12 agent Smart Views -> user is NOT locked out of pinning items
    core.setModuleConfig("agents", { globalMode: "disabled" });
    expect(core.listPinnedEntries()).toHaveLength(0);

    const task = core.createItem({ title: "Pin after disabling agents" });
    const res = core.togglePin({ entityType: "item", id: task.id });
    expect(res.pinned).toBe(true);
    expect(res.pins.map((p) => p.id)).toEqual([task.id]);
  });

  it("never silently truncates active pins when restoring or unarchiving a previously pinned item past 12", () => {
    const space = core.createSpace({ name: "Work", template: "project" }).space;
    const first = core.createItem({ spaceId: space.id, title: "Pinned A" });
    core.togglePin({ entityType: "item", id: first.id });

    // Archive A, then pin 12 active items B1..B12
    core.updateItem(first.id, { archivedAt: core.nowIso() });
    expect(core.listPinnedEntries()).toEqual([]);

    const others = Array.from({ length: MAX_PINNED_ENTRIES }, (_, i) =>
      core.createItem({ spaceId: space.id, title: `Pinned B${i + 1}` }),
    );
    for (const item of others) {
      core.togglePin({ entityType: "item", id: item.id });
    }
    expect(core.listPinnedEntries().map((p) => p.id)).toEqual(others.map((i) => i.id));

    // Unarchiving A must NOT silently drop B12 from listHydratedPins while isEntityPinned(B12) is true
    core.updateItem(first.id, { archivedAt: null });
    const hydrated = core.listPinnedEntries();
    const lastB = others[MAX_PINNED_ENTRIES - 1];
    expect(lastB).toBeDefined();
    expect(hydrated).toHaveLength(MAX_PINNED_ENTRIES + 1);
    expect(hydrated.map((p) => p.id)).toEqual([first.id, ...others.map((i) => i.id)]);
    for (const item of [first, ...others]) {
      expect(isPinnedRaw("item", item.id)).toBe(true);
      expect(hydrated.some((p) => p.entityType === "item" && p.id === item.id)).toBe(true);
    }

    // Adding a new pin while over the cap is still blocked
    const extra = core.createItem({ spaceId: space.id, title: "Extra C" });
    expect(() => core.togglePin({ entityType: "item", id: extra.id })).toThrow(B4WorkError);

    // Unpinning B12 works cleanly and keeps listHydratedPins and isEntityPinned in sync
    const unpinned = core.togglePin({ entityType: "item", id: lastB?.id ?? "" });
    expect(unpinned.pinned).toBe(false);
    expect(unpinned.pins).toHaveLength(MAX_PINNED_ENTRIES);
    expect(isPinnedRaw("item", lastB?.id ?? "")).toBe(false);
    expect(unpinned.pins.some((p) => p.id === lastB?.id)).toBe(false);
  });

  it("reorders sidebar pins (human-only), preserves hidden module-disabled pins, and supports Undo/Redo (#127)", () => {
    const space = core.createSpace({ name: "Workshop", template: "project" }).space;
    const itemA = core.createItem({ spaceId: space.id, title: "Item A" });
    const hiddenPage = core.createPage({
      spaceId: space.id,
      title: "Hidden page",
      contentMd: "Notes",
    });
    const itemB = core.createItem({ spaceId: space.id, title: "Item B" });
    const itemC = core.createItem({ spaceId: space.id, title: "Item C" });

    core.togglePin({ entityType: "item", id: itemA.id });
    core.togglePin({ entityType: "page", id: hiddenPage.id });
    core.togglePin({ entityType: "item", id: itemB.id });
    core.togglePin({ entityType: "item", id: itemC.id });

    // Hide pages so only [itemA, itemB, itemC] are visible
    core.setModuleConfig("pages", { globalMode: "disabled" });
    expect(core.listPinnedEntries().map((p) => p.id)).toEqual([itemA.id, itemB.id, itemC.id]);

    // Agents cannot reorder sidebar pins
    expect(() =>
      core.reorderPins(
        {
          pins: [
            { entityType: "item", id: itemC.id },
            { entityType: "item", id: itemA.id },
            { entityType: "item", id: itemB.id },
          ],
        },
        { actor: { type: "agent", id: "codex" } },
      ),
    ).toThrow(B4WorkError);

    // Reorder visible pins to [C, A, B]
    const reordered = core.reorderPins({
      pins: [
        { entityType: "item", id: itemC.id },
        { entityType: "item", id: itemA.id },
        { entityType: "item", id: itemB.id },
      ],
    });
    expect(reordered.pins.map((p) => p.id)).toEqual([itemC.id, itemA.id, itemB.id]);

    // Undo restores [A, B, C]; Redo puts back [C, A, B]
    core.undoLatestUserAction();
    expect(core.listPinnedEntries().map((p) => p.id)).toEqual([itemA.id, itemB.id, itemC.id]);
    const undoEvent = core.listHistory({ limit: 1 })[0];
    expect(undoEvent?.action).toBe("event.undone");
    core.undoChange(undoEvent?.id ?? "");
    expect(core.listPinnedEntries().map((p) => p.id)).toEqual([itemC.id, itemA.id, itemB.id]);

    // Re-enabling Pages preserves the hidden page in its slot without losing it
    core.setModuleConfig("pages", { globalMode: "enabled" });
    expect(core.listPinnedEntries().map((p) => p.id)).toEqual([
      itemC.id,
      hiddenPage.id,
      itemA.id,
      itemB.id,
    ]);
  });
});
