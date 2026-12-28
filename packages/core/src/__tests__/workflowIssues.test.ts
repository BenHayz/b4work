import {
  describeCycle,
  describeRecentCyclePace,
  itemCycleCount,
  ordinal,
} from "@b4work/contracts/cycles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";

const normSpaces = (parts: readonly string[]) => parts.map((s) => s.replaceAll(/\s/g, " "));

describe("Workflow issues #102, #45, #47, and #107", () => {
  let core: B4WorkCore;
  let spaceId: string;
  let todoId: string;
  let inProgressId: string;
  let canceledId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    const created = core.createSpace({ name: "Operations", template: "project" });
    spaceId = created.space.id;
    const byGroup = (group: string) => {
      const found = created.statuses.find((st) => st.group === group);
      if (!found) throw new Error(`Missing status group ${group}`);
      return found.id;
    };
    todoId = byGroup("todo");
    inProgressId = byGroup("in_progress");
    canceledId = byGroup("canceled");
  });

  afterEach(() => core.close());

  describe("#102: Subtask checklist ordering and canceled counts", () => {
    it("keeps exact checklist order when ticking, unticking, changing status, undoing, duplicating, and repeating", () => {
      // Seed 30 finished items in the Space first so Done has a long position column
      for (let i = 0; i < 30; i += 1) {
        const seeded = core.createItem({
          spaceId,
          title: `Past item ${i + 1}`,
          statusId: todoId,
        });
        core.updateItem(seeded.id, { completedAt: "2026-12-20T10:00:00.000Z" });
      }

      const parent = core.createItem({
        spaceId,
        title: "Weekly deployment",
        statusId: todoId,
        scheduledFor: "2026-12-22",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const titles = ["Step 1", "Step 2", "Step 3", "Step 4", "Step 5"];
      const subs = titles.map((title) => core.createItem({ spaceId, parentId: parent.id, title }));
      const sub2 = subs[1];
      const sub4 = subs[3];
      const sub5 = subs[4];
      if (!sub2 || !sub4 || !sub5) throw new Error("Missing created subtasks");

      const listOrder = (parentId = parent.id) =>
        core.listItems({ parentId }).map((item) => item.title);

      expect(listOrder()).toEqual(titles);

      // Tick #4 and #2, untick #4, move #5 to In Progress
      core.updateItem(sub4.id, { completedAt: "2026-12-22T11:00:00.000Z" });
      core.updateItem(sub2.id, { completedAt: "2026-12-22T11:05:00.000Z" });
      const tickEv = core.listEvents({ limit: 5 }).find((ev) => ev.entityId === sub2.id);
      core.updateItem(sub4.id, { completedAt: null });
      core.updateItem(sub5.id, { statusId: inProgressId });

      expect(listOrder()).toEqual(titles);

      // Undo the tick on Step 2 — order still holds
      if (!tickEv) throw new Error("Expected tick event");
      core.undoEvent(tickEv.id);
      expect(listOrder()).toEqual(titles);

      // Reorder Step 5 to the front via core-owned items.reorder_subtasks (even with board module off)
      core.setModuleConfig("board", { spaceId, enabled: false });
      const commands = new CommandRegistry(core);
      const reorderBatch = "subtask-reorder-batch";
      commands.execute(
        "items.reorder_subtasks",
        {
          moves: [{ id: sub5.id, siblingPosition: "Z9" }],
        },
        { batchId: reorderBatch },
      );
      const reorderedTitles = ["Step 5", "Step 1", "Step 2", "Step 3", "Step 4"];
      expect(listOrder()).toEqual(reorderedTitles);

      // Pure siblingPosition reorder stays out of item timeline noise
      const timeline = core.getItemTimeline(sub5.id);
      expect(
        timeline.entries.some(
          (entry) => entry.entryType === "event" && entry.summary.includes("Reordered"),
        ),
      ).toBe(false);

      // Duplicate preserves exact custom checklist order
      const copy = core.duplicateItem({ id: parent.id, includeSubtasks: true }).item;
      expect(listOrder(copy.id)).toEqual(reorderedTitles);

      // Completing a repeating parent preserves exact custom checklist order on the next occurrence
      core.updateItem(parent.id, { completedAt: "2026-12-22T12:00:00.000Z" });
      const nextOccurrence = core
        .listItems({ spaceId, topLevelOnly: true })
        .find(
          (item) =>
            item.id !== parent.id &&
            item.id !== copy.id &&
            item.title === "Weekly deployment" &&
            item.completedAt === null,
        );
      if (!nextOccurrence) throw new Error("Expected next repeating occurrence");
      expect(listOrder(nextOccurrence.id)).toEqual(reorderedTitles);

      // Undo & redo subtask reorder cleanly
      core.undoBatch(reorderBatch);
      expect(listOrder()).toEqual(titles);
      core.redoBatch(reorderBatch);
      expect(listOrder()).toEqual(reorderedTitles);
    });

    it("never counts canceled subtasks as open in getSubtaskCounts", () => {
      const parent = core.createItem({ spaceId, title: "Launch checklist" });
      const openSub = core.createItem({ spaceId, parentId: parent.id, title: "Draft notes" });
      const doneSub = core.createItem({ spaceId, parentId: parent.id, title: "Build release" });
      const canceledSub = core.createItem({ spaceId, parentId: parent.id, title: "Print flyers" });

      core.updateItem(doneSub.id, { completedAt: "2026-12-22T10:00:00.000Z" });
      core.updateItem(canceledSub.id, { statusId: canceledId });

      expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ completed: 1, total: 2 });

      // Completing the last non-canceled subtask marks all counted subtasks done
      core.updateItem(openSub.id, { completedAt: "2026-12-22T10:30:00.000Z" });
      expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ completed: 2, total: 2 });

      // A parent whose only subtask is canceled has no open subtasks
      const onlyCanceledParent = core.createItem({ spaceId, title: "Small task" });
      const dropped = core.createItem({
        spaceId,
        parentId: onlyCanceledParent.id,
        title: "Not needed",
      });
      core.updateItem(dropped.id, { statusId: canceledId });
      expect(core.getSubtaskCounts([onlyCanceledParent.id])[onlyCanceledParent.id]).toBeUndefined();
    });
  });

  describe("#45: Grouped Space item counts separate finished and canceled items", () => {
    it("excludes canceled and finished items from earlier/priority/waitingOn open buckets and includes cycle counts", () => {
      const cycle = core.createCycle({
        spaceId,
        name: "Sprint 1",
        startDate: "2026-12-21",
        endDate: "2027-01-03",
      });

      // Open overdue item
      core.createItem({
        spaceId,
        title: "Late open task",
        scheduledFor: "2026-12-20",
        priority: "high",
        waitingOn: "me",
        cycleId: cycle.id,
      });
      // Open today item
      core.createItem({
        spaceId,
        title: "Today open task",
        scheduledFor: "2026-12-22",
        priority: "medium",
      });
      // Finished item with past scheduled date
      const donePast = core.createItem({
        spaceId,
        title: "Done earlier task",
        scheduledFor: "2026-12-19",
        priority: "high",
        waitingOn: "other",
        cycleId: cycle.id,
      });
      core.updateItem(donePast.id, { completedAt: "2026-12-19T16:00:00.000Z" });
      // Canceled item with past scheduled date (must NOT land in "earlier")
      const canceledPast = core.createItem({
        spaceId,
        title: "Canceled past task",
        scheduledFor: "2026-12-18",
        priority: "urgent",
        waitingOn: "me",
      });
      core.updateItem(canceledPast.id, { statusId: canceledId });
      // Canceled item with future scheduled date
      const canceledFuture = core.createItem({
        spaceId,
        title: "Canceled future task",
        scheduledFor: "2026-12-29",
        priority: "low",
      });
      core.updateItem(canceledFuture.id, { statusId: canceledId });

      const { groupCounts } = core.countItemGroups({ spaceId }, { dateKey: "2026-12-22" });

      expect(groupCounts.schedule).toEqual({
        earlier: 1,
        today: 1,
        done: 3,
      });
      expect(groupCounts.priority).toEqual({
        high: 1,
        medium: 1,
        done: 1,
        canceled: 2,
      });
      expect(groupCounts.waitingOn).toEqual({
        me: 1,
        none: 1,
        done: 1,
        canceled: 2,
      });
      expect(groupCounts.cycle).toEqual({
        [cycle.id]: 1,
        none: 1,
        done: 1,
        canceled: 2,
      });
    });
  });

  describe("#107: Cycle snapshots, estimates, carry-over, filters, and pace", () => {
    it("preserves finished cycle stats after moving remaining items out and mutating/deleting items later", () => {
      const sprint1 = core.createCycle({
        spaceId,
        name: "Sprint 1",
        startDate: "2026-12-07",
        endDate: "2026-12-20",
      });
      const sprint2 = core.createCycle({
        spaceId,
        name: "Sprint 2",
        startDate: "2026-12-21",
        endDate: "2027-01-03",
      });

      const doneItems = Array.from({ length: 5 }, (_, idx) => {
        const item = core.createItem({
          spaceId,
          title: `Done ${idx + 1}`,
          cycleId: sprint1.id,
        });
        return core.updateItem(item.id, { completedAt: "2026-12-18T10:00:00.000Z" });
      });
      for (let i = 0; i < 7; i += 1) {
        core.createItem({ spaceId, title: `Open ${i + 1}`, cycleId: sprint1.id });
      }
      const dropped = core.createItem({
        spaceId,
        title: "Dropped from Sprint 1",
        cycleId: sprint1.id,
      });
      core.updateItem(dropped.id, { statusId: canceledId });

      const finishResult = core.finishCycle(sprint1.id, { moveOpenItemsTo: sprint2.id });
      expect(finishResult.movedItems).toBe(7);

      const getSprint1 = () => {
        const found = core.listCyclesWithProgress(spaceId).find((c) => c.cycle.id === sprint1.id);
        if (!found) throw new Error("Sprint 1 missing");
        return found;
      };

      const afterFinish = getSprint1();
      expect(afterFinish.totalItems).toBe(12);
      expect(afterFinish.completedItems).toBe(5);
      expect(afterFinish.canceledItems).toBe(1);
      expect(afterFinish.cycle.finishedSummary).toMatchObject({
        totalItems: 12,
        completedItems: 5,
        canceledItems: 1,
        movedItems: 7,
        movedToCycleId: sprint2.id,
        movedToCycleName: "Sprint 2",
      });
      expect(
        normSpaces(describeCycle({ ...afterFinish.cycle, ...afterFinish }, "2026-12-22")),
      ).toEqual(["Dec 7 – 20", "5 of 12 done", "1 canceled", "7 moved to Sprint 2"]);

      // Archive, delete, and reopen items from Sprint 1 later — snapshot stays intact!
      const [done0, done1, done2] = doneItems;
      if (!done0 || !done1 || !done2) throw new Error("Missing done items");
      core.updateItem(done0.id, { archivedAt: "2026-12-22T12:00:00.000Z" });
      core.deleteItem(done1.id);
      core.updateItem(done2.id, { completedAt: null });

      const afterLaterChanges = getSprint1();
      expect(afterLaterChanges.totalItems).toBe(12);
      expect(afterLaterChanges.completedItems).toBe(5);
      expect(afterLaterChanges.canceledItems).toBe(1);

      // Reopening clears the finished snapshot and returns to live progress
      core.updateCycle(sprint1.id, { endDate: "2026-12-30" });
      const reopened = getSprint1();
      expect(reopened.cycle.status).toBe("active");
      expect(reopened.cycle.finishedSummary).toBeNull();
      expect(reopened.completedItems).toBe(3);

      // Undo of finishCycle in a fresh cycle clears snapshot and puts moved items back
      const sprintA = core.createCycle({
        spaceId,
        name: "Sprint A",
        startDate: "2026-12-07",
        endDate: "2026-12-20",
      });
      const itemA = core.createItem({ spaceId, title: "Carry me", cycleId: sprintA.id });
      const finishedA = core.finishCycle(sprintA.id, { moveOpenItemsTo: null });
      expect(core.getItem(itemA.id)?.cycleId).toBeNull();
      expect(core.getCycle(sprintA.id)?.finishedSummary?.tookOut).toBe(true);
      core.undoBatch(finishedA.batchId);
      expect(core.getItem(itemA.id)?.cycleId).toBe(sprintA.id);
      expect(core.getCycle(sprintA.id)?.finishedSummary).toBeNull();
    });

    it("snapshots auto-completed overdue cycles and undoes auto-completion with the last item", () => {
      const overdue = core.createCycle({
        spaceId,
        name: "Past Sprint",
        startDate: "2026-12-07",
        endDate: "2026-12-20",
      });
      const first = core.createItem({ spaceId, title: "First", cycleId: overdue.id });
      const second = core.createItem({ spaceId, title: "Second", cycleId: overdue.id });
      core.updateItem(first.id, { completedAt: "2026-12-19T10:00:00.000Z" });

      // Completing the last open item ends the overdue cycle on its own
      core.updateItem(second.id, { completedAt: "2026-12-22T10:00:00.000Z" });
      const completeEv = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.action === "item.updated" && ev.entityId === second.id);
      const afterAuto = core.listCyclesWithProgress(spaceId).find((c) => c.cycle.id === overdue.id);
      expect(afterAuto?.cycle.status).toBe("completed");
      expect(afterAuto?.totalItems).toBe(2);
      expect(afterAuto?.completedItems).toBe(2);

      // Deleting an item afterwards freezes its snapshot in the same batch so finished stats stay intact
      core.deleteItem(first.id);
      const afterDelete = core
        .listCyclesWithProgress(spaceId)
        .find((c) => c.cycle.id === overdue.id);
      expect(afterDelete?.cycle.status).toBe("completed");
      expect(afterDelete?.cycle.finishedSummary).toMatchObject({
        totalItems: 2,
        completedItems: 2,
        movedItems: 0,
      });
      expect(afterDelete?.totalItems).toBe(2);
      expect(afterDelete?.completedItems).toBe(2);

      // Undoing the delete via undoChange reverts BOTH the delete and the freeze snapshot;
      // then undoing the last completion returns the cycle to overdue
      const deleteEv = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.action === "item.deleted" && ev.entityId === first.id);
      if (!deleteEv || !completeEv) throw new Error("Missing events");
      core.undoChange(deleteEv.id);
      expect(core.getCycle(overdue.id)?.finishedSummary).toBeNull();
      core.undoChange(completeEv.id);
      const afterUndo = core.listCyclesWithProgress(spaceId).find((c) => c.cycle.id === overdue.id);
      expect(afterUndo?.cycle.status).toBe("overdue");
      expect(afterUndo?.cycle.finishedSummary).toBeNull();
    });

    it("tracks estimates, added-later counts, multi-cycle carry-over, active/none cycle filters, and recent pace", () => {
      const c1 = core.createCycle({
        spaceId,
        name: "Sprint 1",
        startDate: "2026-11-23",
        endDate: "2026-12-06",
      });
      const c2 = core.createCycle({
        spaceId,
        name: "Sprint 2",
        startDate: "2026-12-07",
        endDate: "2026-12-20",
      });
      const active = core.createCycle({
        spaceId,
        name: "Sprint 3",
        startDate: "2026-12-21",
        endDate: "2027-01-03",
      });

      // Carry an item across 3 cycles
      const carried = core.createItem({
        spaceId,
        title: "Refactor billing",
        cycleId: c1.id,
        estimatedMinutes: 90,
      });
      core.updateItem(carried.id, { cycleId: c2.id });
      const movedTo3 = core.updateItem(carried.id, { cycleId: active.id });
      expect(itemCycleCount(movedTo3)).toBe(3);
      expect(ordinal(itemCycleCount(movedTo3))).toBe("3rd");

      // Unestimated item added after Sprint 3 started
      const lateAddition = core.createItem({
        spaceId,
        title: "Urgent hotfix",
        cycleId: active.id,
      });
      // Simulate added on a later day than baseline
      core.conn.db
        .prepare("UPDATE items SET meta_json = ? WHERE id = ?")
        .run(
          JSON.stringify({ cycleAddedOn: "2026-12-25", cycleHistory: [active.id] }),
          lateAddition.id,
        );

      const uncycled = core.createItem({ spaceId, title: "Backlog idea" });

      const activeProgress = core
        .listCyclesWithProgress(spaceId)
        .find((c) => c.cycle.id === active.id);
      if (!activeProgress) throw new Error("Missing active cycle");
      expect(activeProgress.remainingMinutes).toBe(90);
      expect(activeProgress.unestimatedOpenItems).toBe(1);
      expect(activeProgress.addedAfterStart).toBe(1);
      expect(
        normSpaces(describeCycle({ ...activeProgress.cycle, ...activeProgress }, "2026-12-22")),
      ).toEqual([
        "Dec 21 – Jan 3",
        "12 days left",
        "0 of 2 done",
        "~1h 30m, 1 without an estimate",
        "1 added later",
      ]);

      // Multi-value cycleId filtering ("active", "none", combined)
      expect(
        core
          .listItems({ spaceId, cycleId: "active" })
          .map((i) => i.title)
          .sort(),
      ).toEqual(["Refactor billing", "Urgent hotfix"]);
      expect(core.listItems({ spaceId, cycleId: "none" }).map((i) => i.title)).toEqual([
        uncycled.title,
      ]);
      expect(core.listItems({ spaceId, cycleId: ["active", "none"] })).toHaveLength(3);

      // Recent cycle pace summary
      expect(
        describeRecentCyclePace([
          { status: "completed", totalItems: 8, completedItems: 6 },
          { status: "completed", totalItems: 10, completedItems: 7 },
          { status: "completed", totalItems: 6, completedItems: 5 },
        ]),
      ).toBe("In the last three you finished 5, 7 and 6 items.");
      expect(
        describeRecentCyclePace([{ status: "completed", totalItems: 5, completedItems: 1 }]),
      ).toBe("In the last cycle you finished 1 item.");
    });
  });
});
