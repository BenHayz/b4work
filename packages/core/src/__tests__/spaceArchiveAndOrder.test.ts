import { describe, expect, it } from "vitest";
import {
  B4WorkCore,
  buildWorkspaceJsonExport,
  commitWorkspaceImport,
  returnSilentAgentItems,
} from "../index.ts";

const TODAY = "2026-12-28";
const YESTERDAY = "2026-12-27";
const AGENT = { type: "agent" as const, id: "claude-code" };

function makeCore(iso = `${TODAY}T14:00:00.000Z`): B4WorkCore {
  const core = new B4WorkCore(":memory:", { clock: () => new Date(iso) });
  core.setModuleConfig("habits", { globalMode: "enabled" });
  core.setModuleConfig("cycles", { globalMode: "enabled" });
  core.setModuleConfig("pages", { globalMode: "enabled" });
  core.setModuleConfig("agents", { globalMode: "enabled" });
  core.setModuleConfig("metrics", { globalMode: "enabled" });
  return core;
}

describe("Space archiving and ordering (#59)", () => {
  it("archives and unarchives a Space with History, Undo/Redo, and Trash preservation", () => {
    const core = makeCore();
    try {
      const kitchen = core.createSpace({ name: "Kitchen renovation", template: "project" });
      const garden = core.createSpace({ name: "Garden", template: "project" });

      expect(kitchen.space.archivedAt).toBeNull();
      expect(kitchen.space.position).toBe(0);
      expect(garden.space.position).toBe(1);

      const archivedAt = `${TODAY}T15:00:00.000Z`;
      const archived = core.updateSpace(kitchen.space.id, { archivedAt });
      expect(archived.archivedAt).toBe(archivedAt);

      // listSpaces supports includeArchived: false and archivedOnly: true
      expect(core.listSpaces({ includeArchived: false }).map((s) => s.name)).toEqual(["Garden"]);
      expect(core.listSpaces({ archivedOnly: true }).map((s) => s.name)).toEqual([
        "Kitchen renovation",
      ]);

      // History describes archive state change cleanly
      const history = core.listHistory({ limit: 5 });
      const archiveEntry = history.find((e) => e.summary.includes("Archived the Space"));
      expect(archiveEntry).toBeDefined();
      expect(archiveEntry?.changes).toContainEqual({
        field: "archivedAt",
        label: "State",
        before: "Active",
        after: "Archived",
      });

      // Undo brings Space back to active; Redo archives it again
      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(core.getSpace(kitchen.space.id)?.archivedAt).toBeNull();

      const redone = core.redoLatestUserAction();
      expect(redone?.status).toBe("redone");
      expect(core.getSpace(kitchen.space.id)?.archivedAt).toBe(archivedAt);

      // Deleting an archived Space and restoring from Trash preserves archivedAt
      core.deleteSpace(kitchen.space.id);
      expect(core.getSpace(kitchen.space.id)).toBeNull();
      core.restoreFromTrash({ entityType: "space", id: kitchen.space.id });
      expect(core.getSpace(kitchen.space.id)?.archivedAt).toBe(archivedAt);

      // Unarchiving brings it back cleanly with Undo support
      const unarchived = core.updateSpace(kitchen.space.id, { archivedAt: null });
      expect(unarchived.archivedAt).toBeNull();
      expect(core.listSpaces({ includeArchived: false }).map((s) => s.name)).toEqual([
        "Kitchen renovation",
        "Garden",
      ]);
      expect(core.listHistory({ limit: 1 })[0]?.summary).toBe(
        'Unarchived the Space "Kitchen renovation"',
      );
    } finally {
      core.close();
    }
  });

  it("keeps completed items, focus time, and search hits from archived Spaces while hiding active clutter", () => {
    const core = makeCore();
    try {
      const kitchen = core.createSpace({ name: "Kitchen renovation", template: "project" });
      const garden = core.createSpace({ name: "Garden", template: "project" });

      // Completed items + focus time + page in Kitchen
      const ceiling = core.createItem({
        spaceId: kitchen.space.id,
        title: "Paint the ceiling",
      });
      core.updateItem(ceiling.id, { completedAt: `${TODAY}T10:00:00.000Z` });
      core.logManualFocusSession({
        itemId: ceiling.id,
        label: "Ceiling coat",
        actualMinutes: 45,
        dateKey: TODAY,
      });
      const kitchenPage = core.createPage({
        spaceId: kitchen.space.id,
        title: "Paint colors spec",
        contentMd: "Eggshell white for the ceiling.",
      });

      // Active clutter in Kitchen (open scheduled, rollover, due soon, needs me, later, habit, cycle, pin)
      const leftoverOpen = core.createItem({
        spaceId: kitchen.space.id,
        title: "Return spare rollers",
        scheduledFor: TODAY,
        dueAt: `${TODAY}T23:59:59.000Z`,
        waitingOn: "me",
        waitingNote: "Check receipt",
      });
      core.createItem({
        spaceId: kitchen.space.id,
        title: "Old kitchen rollover",
        scheduledFor: YESTERDAY,
      });
      core.createItem({
        spaceId: kitchen.space.id,
        title: "Kitchen later idea",
        waitingOn: "date",
      });
      core.setModuleConfig("habits", { spaceId: kitchen.space.id, enabled: true });
      core.createHabit({
        spaceId: kitchen.space.id,
        title: "Wipe counters",
        targetPerWeek: 7,
      });
      core.createCycle({
        spaceId: kitchen.space.id,
        name: "Tile week",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });
      core.togglePin({ entityType: "item", id: leftoverOpen.id });
      core.togglePin({ entityType: "page", id: kitchenPage.id });

      // Active work in Garden
      const prune = core.createItem({
        spaceId: garden.space.id,
        title: "Prune roses",
      });
      core.updateItem(prune.id, { completedAt: `${TODAY}T11:00:00.000Z` });
      const gardenOpen = core.createItem({
        spaceId: garden.space.id,
        title: "Order mulch",
        scheduledFor: TODAY,
      });
      core.togglePin({ entityType: "item", id: gardenOpen.id });

      // Delete info reports completed items and focus minutes before deletion
      const deleteInfo = core.getSpaceDeleteInfo(kitchen.space.id);
      expect(deleteInfo.completedItemsCount).toBe(1);
      expect(deleteInfo.focusMinutes).toBe(45);

      // Archive Kitchen renovation
      core.updateSpace(kitchen.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });

      // 1. Metrics still counts Kitchen's completed item & focus time
      const metrics = core.getMetricsSummary({ days: 7, dateKey: TODAY });
      expect(metrics.total.itemsDone).toBe(2);
      expect(metrics.total.focusMinutes).toBe(45);
      const kitchenMetric = metrics.spaces.find((s) => s.space?.id === kitchen.space.id);
      expect(kitchenMetric).toMatchObject({
        itemsDone: 1,
        focusMinutes: 45,
        space: {
          id: kitchen.space.id,
          name: "Kitchen renovation",
          archivedAt: `${TODAY}T12:00:00.000Z`,
        },
      });

      // 2. Weekly review keeps Kitchen in done numbers, excludes Kitchen's active clutter
      const review = core.getWeeklyReview({ date: TODAY, week: "this" });
      expect(review.done.total.itemsDone).toBe(2);
      expect(review.done.total.focusMinutes).toBe(45);
      expect(review.needsMe.map((i) => i.id)).not.toContain(leftoverOpen.id);
      expect(review.dueSoon.map((i) => i.id)).not.toContain(leftoverOpen.id);
      expect(review.cycles.some((c) => c.spaceId === kitchen.space.id)).toBe(false);

      // 3. Today & Bootstrap exclude Kitchen's active clutter & pins
      const today = core.getTodaySummary(TODAY);
      expect(today.needsMeItems.map((i) => i.id)).not.toContain(leftoverOpen.id);
      expect(today.scheduledItems.map((i) => i.id)).toEqual([gardenOpen.id]);
      expect(today.rolloverItems).toHaveLength(0);
      expect(today.dueItems).toHaveLength(0);
      expect(today.laterCount).toBe(0);

      const bootstrap = core.getBootstrap({ dateKey: TODAY });
      expect(bootstrap.counts.today).toBe(1);
      expect(bootstrap.counts.needsMe).toBe(0);
      expect(bootstrap.counts.later).toBe(0);
      expect(bootstrap.activeCycles?.some((c) => c.spaceId === kitchen.space.id)).toBe(false);
      expect(bootstrap.pins.map((p) => p.id)).toEqual([gardenOpen.id]);

      // 4. Cross-Space active lists (items, pages, habits, cycles, calendar .ics) exclude Kitchen,
      //    while explicit spaceId and completedFrom/completedTo still work
      expect(core.listItems({ includeCompleted: false }).map((i) => i.spaceId)).not.toContain(
        kitchen.space.id,
      );
      expect(
        core
          .listItems({ completedFrom: TODAY, completedTo: TODAY, includeCompleted: true })
          .map((i) => i.id),
      ).toContain(ceiling.id);
      expect(core.listItems({ spaceId: kitchen.space.id }).map((i) => i.id)).toContain(
        leftoverOpen.id,
      );
      expect(core.listPages({}).map((p) => p.id)).not.toContain(kitchenPage.id);
      expect(core.listPages({ spaceId: kitchen.space.id }).map((p) => p.id)).toContain(
        kitchenPage.id,
      );
      expect(core.listHabits({ dateKey: TODAY })).toHaveLength(0);
      expect(core.listHabits({ dateKey: TODAY, spaceId: kitchen.space.id })).toHaveLength(1);
      expect(core.exportCalendarIcs()).not.toContain("Return spare rollers");
      expect(core.exportCalendarIcs()).toContain("Order mulch");

      // 5. Search still finds Kitchen's items and pages (marked spaceArchived), hides on status: "open"
      const ceilingHits = core.search("ceiling", { includeArchived: true });
      expect(ceilingHits).toContainEqual(
        expect.objectContaining({
          entityType: "item",
          id: ceiling.id,
          spaceId: kitchen.space.id,
          spaceArchived: true,
        }),
      );
      const pageHits = core.search("Eggshell", { includeArchived: true });
      expect(pageHits).toContainEqual(
        expect.objectContaining({
          entityType: "page",
          id: kitchenPage.id,
          spaceId: kitchen.space.id,
          spaceArchived: true,
        }),
      );
      expect(core.search("rollers", { status: "open" })).toHaveLength(0);

      // 6. Unarchiving restores the pinned entries automatically
      core.updateSpace(kitchen.space.id, { archivedAt: null });
      expect(core.getBootstrap({ dateKey: TODAY }).pins.map((p) => p.id)).toEqual([
        leftoverOpen.id,
        kitchenPage.id,
        gardenOpen.id,
      ]);
    } finally {
      core.close();
    }
  });

  it("excludes archived Spaces from silent-agent handbacks", () => {
    const core = makeCore("2026-12-26T10:00:00.000Z");
    try {
      const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
      const task = core.createItem({ spaceId: kitchen.space.id, title: "Spec tile" });
      core.startAgentWork({ itemId: task.id, agentRef: "Claude Code" }, { actor: AGENT });
      core.updateSpace(kitchen.space.id, { archivedAt: "2026-12-26T12:00:00.000Z" });

      // Advance time by 3 days via new clock instance? Simulate directly by updating agentStartedAt
      core.conn.db
        .prepare(
          `UPDATE items
           SET meta_json = json_set(meta_json, '$.agentStartedAt', '2026-12-20T10:00:00.000Z', '$.agentLastSignAt', '2026-12-20T10:00:00.000Z', '$.waitingSince', '2026-12-20T10:00:00.000Z')
           WHERE id = ?`,
        )
        .run(task.id);
      expect(returnSilentAgentItems(core)).toHaveLength(0);
    } finally {
      core.close();
    }
  });

  it("reorders Spaces with Undo/Redo, conflict detection, and archived-slot preservation", () => {
    const core = makeCore();
    try {
      const a = core.createSpace({ name: "Moving" });
      const b = core.createSpace({ name: "Kitchen" });
      const c = core.createSpace({ name: "Flat" });
      const d = core.createSpace({ name: "Garden" });

      expect(core.listSpaces().map((s) => s.name)).toEqual(["Moving", "Kitchen", "Flat", "Garden"]);

      // Archive Kitchen (slot 1), then reorder active Spaces to [Garden, Moving, Flat]
      core.updateSpace(b.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });
      core.reorderSpaces({
        spaceIds: [d.space.id, a.space.id, c.space.id],
        movedSpaceId: d.space.id,
      });

      expect(core.listSpaces({ includeArchived: false }).map((s) => s.name)).toEqual([
        "Garden",
        "Moving",
        "Flat",
      ]);

      // Unarchiving Kitchen keeps it in slot 1 (between Garden and Moving)
      core.updateSpace(b.space.id, { archivedAt: null });
      expect(core.listSpaces({ includeArchived: false }).map((s) => s.name)).toEqual([
        "Garden",
        "Kitchen",
        "Moving",
        "Flat",
      ]);

      // Undo unarchive, then undo reorder -> back to [Moving, Flat, Garden] active
      expect(core.undoLatestUserAction()?.status).toBe("undone");
      expect(core.undoLatestUserAction()?.status).toBe("undone");
      expect(core.listSpaces({ includeArchived: false }).map((s) => s.name)).toEqual([
        "Moving",
        "Flat",
        "Garden",
      ]);

      // Redo reorder -> back to [Garden, Moving, Flat]
      expect(core.redoLatestUserAction()?.status).toBe("redone");
      expect(core.listSpaces({ includeArchived: false }).map((s) => s.name)).toEqual([
        "Garden",
        "Moving",
        "Flat",
      ]);

      // Conflict detection when trying to undo an older reorder out of order
      const firstReorderEvent = core
        .listEvents({ limit: 20 })
        .find((ev) => ev.action === "spaces.reordered" && !ev.isUndone);
      core.reorderSpaces({ spaceIds: [c.space.id, d.space.id, a.space.id] });
      expect(firstReorderEvent).toBeDefined();
      if (firstReorderEvent) {
        expect(() => core.undoEvent(firstReorderEvent.id)).toThrow(/order of Spaces was changed/i);
      }

      // Agent cannot reorder Spaces
      expect(() =>
        core.reorderSpaces({ spaceIds: [a.space.id, c.space.id, d.space.id] }, { actor: AGENT }),
      ).toThrow(/Only a human user can reorder Spaces/i);
    } finally {
      core.close();
    }
  });

  it("round-trips archived Spaces and Space order through JSON export and import", () => {
    const src = makeCore();
    const dst = makeCore();
    try {
      const one = src.createSpace({ name: "Alpha" });
      const two = src.createSpace({ name: "Beta" });
      const three = src.createSpace({ name: "Gamma" });

      src.reorderSpaces({ spaceIds: [three.space.id, one.space.id, two.space.id] });
      src.updateSpace(two.space.id, { archivedAt: `${TODAY}T13:00:00.000Z` });
      const betaDone = src.createItem({
        spaceId: two.space.id,
        title: "Finished Beta work",
      });
      src.updateItem(betaDone.id, { completedAt: `${TODAY}T10:00:00.000Z` });

      const exported = buildWorkspaceJsonExport(src);
      const imported = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: JSON.stringify(exported),
      });
      expect(imported.created.spaces).toBe(3);

      const dstSpaces = dst.listSpaces();
      expect(dstSpaces.map((s) => s.name)).toEqual(["Gamma", "Alpha", "Beta"]);
      expect(dstSpaces.find((s) => s.name === "Beta")?.archivedAt).toBe(`${TODAY}T13:00:00.000Z`);
      expect(dstSpaces.find((s) => s.name === "Gamma")?.archivedAt).toBeNull();

      // Metrics on destination counts completed work from imported archived Space
      expect(dst.getMetricsSummary({ days: 7, dateKey: TODAY }).total.itemsDone).toBe(1);

      // Undoing the import batch cleanly removes the imported archived Space and items
      dst.undoBatch(imported.batchId);
      expect(dst.listSpaces()).toHaveLength(0);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("enforces agent write boundaries and never leaks archive state of closed Spaces", () => {
    const core = makeCore();
    try {
      const openArchived = core.createSpace({ name: "Old Project", template: "project" });
      const closedArchived = core.createSpace({ name: "Private Notes", template: "project" });
      core.setModuleConfig("agents", { spaceId: closedArchived.space.id, enabled: false });

      const openItem = core.createItem({ spaceId: openArchived.space.id, title: "Open archived" });
      const closedItem = core.createItem({
        spaceId: closedArchived.space.id,
        title: "Closed archived",
      });

      core.updateSpace(openArchived.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });
      core.updateSpace(closedArchived.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });

      // Agent cannot directly archive/unarchive Spaces
      expect(() =>
        core.updateSpace(openArchived.space.id, { archivedAt: null }, { actor: AGENT }),
      ).toThrow(/Only a human user can archive or unarchive a Space/i);

      // Agent writes into an open archived Space fail with clear archived message
      expect(() =>
        core.createItem({ spaceId: openArchived.space.id, title: "New" }, { actor: AGENT }),
      ).toThrow(/is archived\. Unarchive it first/i);
      expect(() => core.updateItem(openItem.id, { title: "Edit" }, { actor: AGENT })).toThrow(
        /is archived\. Unarchive it first/i,
      );
      expect(() => core.startAgentWork({ itemId: openItem.id }, { actor: AGENT })).toThrow(
        /is archived\. Unarchive it first/i,
      );
      expect(() =>
        core.createPage({ spaceId: openArchived.space.id, title: "Doc" }, { actor: AGENT }),
      ).toThrow(/is archived\. Unarchive it first/i);

      // Closed archived Space MUST fail with closed-Space MODULE_DISABLED first (never leaking archived!)
      expect(() =>
        core.createItem({ spaceId: closedArchived.space.id, title: "New" }, { actor: AGENT }),
      ).toThrow(/Agents are switched off in Private Notes/i);
      expect(() => core.updateItem(closedItem.id, { title: "Edit" }, { actor: AGENT })).toThrow(
        /Agents are switched off in Private Notes/i,
      );
      expect(() => core.startAgentWork({ itemId: closedItem.id }, { actor: AGENT })).toThrow(
        /Agents are switched off in Private Notes/i,
      );
    } finally {
      core.close();
    }
  });

  it("clears cross-Space blockers in archived Spaces for lists, counts, and startAgentWork, and restores them on unarchive", () => {
    const core = makeCore();
    try {
      const activeSpace = core.createSpace({ name: "Active", template: "project" });
      const otherSpace = core.createSpace({ name: "Other", template: "project" });

      const blockerInOther = core.createItem({
        spaceId: otherSpace.space.id,
        title: "Blocker in Other",
      });
      const activeItem = core.createItem({
        spaceId: activeSpace.space.id,
        title: "Blocked in Active",
        blockedByIds: [blockerInOther.id],
      });
      const upstreamActive = core.createItem({
        spaceId: activeSpace.space.id,
        title: "Upstream in Active",
      });
      const downstreamInOther = core.createItem({
        spaceId: otherSpace.space.id,
        title: "Downstream in Other",
        blockedByIds: [upstreamActive.id],
      });

      // Before archiving Other: blocker is active everywhere
      expect(core.listItems({ blockedOnly: true }).map((i) => i.id)).toContain(activeItem.id);
      expect(core.listItems({ unblockedOnly: true }).map((i) => i.id)).not.toContain(activeItem.id);
      expect(core.getActiveBlockerCounts([activeItem.id])).toEqual({ [activeItem.id]: 1 });
      expect(core.getActiveBlockingCounts([blockerInOther.id, upstreamActive.id])).toEqual({
        [blockerInOther.id]: 1,
        [upstreamActive.id]: 1,
      });
      expect(core.listBlockedByItems(activeItem).map((i) => i.id)).toEqual([blockerInOther.id]);
      expect(core.listBlockingItems(blockerInOther.id).map((i) => i.id)).toEqual([activeItem.id]);
      expect(core.listBlockingItems(upstreamActive.id).map((i) => i.id)).toEqual([
        downstreamInOther.id,
      ]);
      expect(() => core.startAgentWork({ itemId: activeItem.id }, { actor: AGENT })).toThrow(
        /is blocked by/,
      );

      // Archive Other: cross-Space blockers and archived downstream targets clear immediately
      core.updateSpace(otherSpace.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });
      expect(core.listItems({ blockedOnly: true }).map((i) => i.id)).not.toContain(activeItem.id);
      expect(core.listItems({ unblockedOnly: true }).map((i) => i.id)).toContain(activeItem.id);
      expect(core.getActiveBlockerCounts([activeItem.id])).toEqual({});
      expect(core.getActiveBlockingCounts([blockerInOther.id, upstreamActive.id])).toEqual({});
      expect(core.listBlockedByItems(activeItem)).toEqual([]);
      expect(core.listBlockingItems(upstreamActive.id)).toEqual([]);
      expect(core.getItemForAgent(activeItem.id).id).toBe(activeItem.id);
      expect(core.startAgentWork({ itemId: activeItem.id }, { actor: AGENT }).item.id).toBe(
        activeItem.id,
      );

      // Unarchiving Other restores the blocker relationship automatically
      core.updateSpace(otherSpace.space.id, { archivedAt: null });
      expect(core.getActiveBlockerCounts([activeItem.id])).toEqual({ [activeItem.id]: 1 });
      expect(core.getActiveBlockingCounts([blockerInOther.id, upstreamActive.id])).toEqual({
        [blockerInOther.id]: 1,
        [upstreamActive.id]: 1,
      });
      expect(core.listBlockedByItems(activeItem).map((i) => i.id)).toEqual([blockerInOther.id]);
      expect(core.listBlockingItems(upstreamActive.id).map((i) => i.id)).toEqual([
        downstreamInOther.id,
      ]);
    } finally {
      core.close();
    }
  });
});
