import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import type { MutationOptions } from "../context.ts";
import { B4WorkError } from "../errors.ts";
import { takeReply } from "../t3.ts";
import { updateT3Settings } from "../t3Settings.ts";

const AGENT: MutationOptions = { actor: { type: "agent", id: "codex" } };

describe("Undo/Redo integrity regressions", () => {
  let core: B4WorkCore;
  let clockMs: number;

  beforeEach(() => {
    clockMs = new Date(2026, 11, 26, 10, 0, 0).getTime();
    core = new B4WorkCore(":memory:", {
      clock: () => new Date(clockMs),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    core.close();
  });

  const advanceMs = (ms: number) => {
    clockMs += ms;
  };

  describe("1. Undoing a Space move into a deleted Space", () => {
    it("refuses to undo an item Space move when the previous Space is in Trash, without moving the item or subtasks", () => {
      const spaceA = core.createSpace({ name: "Origin", template: "project" });
      const spaceB = core.createSpace({ name: "Target", template: "project" });
      const item = core.createItem({ spaceId: spaceA.space.id, title: "Active task" });

      // Move item from Origin -> Target
      core.updateItem(item.id, { spaceId: spaceB.space.id });
      const moveEvent = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.action === "item.updated" && ev.entityId === item.id);
      expect(moveEvent).toBeDefined();
      if (!moveEvent) return;

      // Add a subtask in Target after the move (would be pulled by followSubtasks if move reverted)
      const sub = core.createItem({
        spaceId: spaceB.space.id,
        parentId: item.id,
        title: "Follow-up subtask",
      });

      // Delete Origin Space into Trash
      core.deleteSpace(spaceA.space.id);
      expect(core.getSpace(spaceA.space.id)).toBeNull();

      // Direct undo of the Space move must refuse cleanly instead of swallowing the item into Trash
      expect(() => core.undoEvent(moveEvent.id)).toThrow(B4WorkError);
      expect(() => core.undoEvent(moveEvent.id)).toThrow(
        "Can't move this item back because that Space is in the Trash. Restore the Space first.",
      );

      // Both item and subtask must remain active in Target
      expect(core.getItem(item.id)?.spaceId).toBe(spaceB.space.id);
      expect(core.getItem(sub.id)?.spaceId).toBe(spaceB.space.id);

      // Batch undo of a Space move into a deleted Space also refuses with the same message
      const item2 = core.createItem({ spaceId: spaceB.space.id, title: "Moved to Target" });
      core.restoreFromTrash({ entityType: "space", id: spaceA.space.id });
      core.updateItem(item2.id, { spaceId: spaceA.space.id });
      core.updateItem(item2.id, { spaceId: spaceB.space.id }, { batchId: "move-out-of-a" });
      core.deleteSpace(spaceA.space.id);

      expect(() => core.undoBatch("move-out-of-a")).toThrow(
        "Can't move this item back because that Space is in the Trash. Restore the Space first.",
      );
      expect(core.getItem(item2.id)?.spaceId).toBe(spaceB.space.id);

      // Once Origin is restored from Trash, undoing the move succeeds cleanly (and pulls subtask along)
      core.restoreFromTrash({ entityType: "space", id: spaceA.space.id });
      core.undoEvent(moveEvent.id);
      expect(core.getItem(item.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(sub.id)?.spaceId).toBe(spaceA.space.id);
    });

    it("still allows undoing a batch that restored a Space and moved an item inside it (pendingDeletedSpaceIds)", () => {
      const spaceA = core.createSpace({ name: "Archived Origin", template: "project" });
      const spaceB = core.createSpace({ name: "Other Space", template: "project" });
      const item = core.createItem({ spaceId: spaceA.space.id, title: "Inside Origin" });

      core.deleteSpace(spaceA.space.id);
      const batchId = "restore-and-move";
      core.restoreFromTrash({ entityType: "space", id: spaceA.space.id }, { batchId });
      core.updateItem(item.id, { spaceId: spaceB.space.id }, { batchId });

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(2);
      expect(core.getSpace(spaceA.space.id)).toBeNull();
      // Item returned to its pre-batch home inside trashed spaceA
      expect(core.getItem(item.id)).toBeNull();
    });

    it("refuses to undo a habit Space move when the previous Space is in Trash", () => {
      const spaceA = core.createSpace({ name: "Health", template: "habits" });
      const spaceB = core.createSpace({ name: "Daily", template: "habits" });
      const habit = core.createHabit({ spaceId: spaceA.space.id, title: "Stretch" });

      // Move habit from Health -> Daily
      core.updateHabit(habit.id, { spaceId: spaceB.space.id });
      const moveEvent = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.action === "habit.updated" && ev.entityId === habit.id);
      expect(moveEvent).toBeDefined();
      if (!moveEvent) return;

      // Delete Health Space into Trash
      core.deleteSpace(spaceA.space.id);

      expect(() => core.undoEvent(moveEvent.id)).toThrow(B4WorkError);
      expect(() => core.undoEvent(moveEvent.id)).toThrow(
        "Can't move this habit back because that Space is in the Trash. Restore the Space first.",
      );
      expect(core.getHabit(habit.id)?.spaceId).toBe(spaceB.space.id);

      // Moving to another Space and deleting origin also refuses cleanly
      core.restoreFromTrash({ entityType: "space", id: spaceA.space.id });
      const habit2 = core.createHabit({ spaceId: spaceA.space.id, title: "Walk" });
      core.updateHabit(habit2.id, { spaceId: spaceB.space.id });
      const moveToB = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.action === "habit.updated" && ev.entityId === habit2.id);
      expect(moveToB).toBeDefined();
      if (!moveToB) return;
      core.deleteSpace(spaceA.space.id);

      expect(() => core.undoEvent(moveToB.id)).toThrow(
        "Can't move this habit back because that Space is in the Trash. Restore the Space first.",
      );
      expect(core.getHabit(habit2.id)?.spaceId).toBe(spaceB.space.id);
    });
  });

  describe("2. Atomic rollback in undoChange and commit-frame isolation in undoBatch", () => {
    it("rolls back partial SQLite writes when a brought-along sibling throws B4WorkError in undoChange", () => {
      const sp = core.createSpace({ name: "Board", template: "project" });
      const todo = sp.statuses.find((s) => s.isDefault);
      const review = core.createStatus({ spaceId: sp.space.id, name: "Review", group: "todo" });
      const extra = core.createStatus({ spaceId: sp.space.id, name: "Extra", group: "todo" });
      expect(todo).toBeDefined();
      if (!todo) return;

      // One batch: rename Review + make it default (saving defaultStatusId=todo) AND delete Extra
      const batchId = "status-change-and-delete";
      core.updateStatus(review.id, { name: "In Review", isDefault: true }, { batchId });
      core.deleteStatus(extra.id, review.id, { batchId });
      const deleteExtraEv = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.action === "status.deleted" && ev.entityId === extra.id);
      expect(deleteExtraEv).toBeDefined();
      if (!deleteExtraEv) return;

      // Now delete Todo separately so restoring Review's old defaultStatusId fails mid-changeStatus
      // AFTER `UPDATE statuses SET name = 'Review'` has already executed!
      core.deleteStatus(todo.id, review.id);

      const { event, keptCount } = core.undoChange(deleteExtraEv.id);
      expect(event.action).toBe("event.undone");
      expect(keptCount).toBe(1);

      // Extra was restored, and Review's partial rename rolled back atomically!
      const statuses = core.listStatuses(sp.space.id);
      expect(statuses.some((s) => s.id === extra.id)).toBe(true);
      const reviewNow = statuses.find((s) => s.id === review.id);
      expect(reviewNow?.name).toBe("In Review");
      expect(reviewNow?.isDefault).toBe(true);
    });

    it("rolls back partial SQLite writes and discards rolled-back afterCommit callbacks in undoBatch", () => {
      const sp = core.createSpace({ name: "Work", template: "project" });
      const todo = sp.statuses.find((s) => s.isDefault);
      const review = core.createStatus({ spaceId: sp.space.id, name: "Review", group: "todo" });
      const item = core.createItem({ spaceId: sp.space.id, title: "Fix leak", priority: "none" });
      expect(todo).toBeDefined();
      if (!todo) return;

      const batchId = "mixed-item-and-status";
      core.updateItem(item.id, { priority: "high" }, { batchId });
      core.updateStatus(review.id, { name: "In Review", isDefault: true }, { batchId });

      // Delete Todo separately so Review's revert writes `name='Review'` then throws B4WorkError
      core.deleteStatus(todo.id, review.id);

      let rolledBackCallbackFired = false;
      const origPrepare = core.conn.db.prepare.bind(core.conn.db);
      vi.spyOn(core.conn.db, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("UPDATE statuses SET name = ?")) {
          core.conn.afterCommit(() => {
            rolledBackCallbackFired = true;
          });
        }
        return origPrepare(sql);
      });

      const observedEvents: string[] = [];
      const unsub = core.onEvent((ev) => {
        observedEvents.push(`${ev.action}:${ev.entityId}`);
      });

      const res = core.undoBatch(batchId);
      unsub();

      expect(res.undoneCount).toBe(1);
      expect(res.skipped).toHaveLength(1);
      expect(res.skipped[0]?.id).toBe(review.id);
      // Item reverted cleanly, Review rolled back completely, and rolled-back afterCommit NEVER fired!
      expect(core.getItem(item.id)?.priority).toBe("none");
      expect(core.listStatuses(sp.space.id).find((s) => s.id === review.id)?.name).toBe(
        "In Review",
      );
      expect(rolledBackCallbackFired).toBe(false);
      expect(observedEvents).toEqual([`event.undone:${item.id}`]);
    });
  });

  describe("3. label.created undo preserves item labels on Redo and keeps Redo stack intact", () => {
    it("records label detachments under system/undo with a shared batchId, propagates undoBatchId on Cmd+Z, and restores labels on Redo", () => {
      const item = core.createItem({ title: "Tag target", priority: "none" });
      core.updateItem(item.id, { priority: "high" });
      const label = core.createLabel({ name: "UrgentTag" });

      // Agent applies the newly created label so `label.created` remains the latest user action
      core.updateItem(item.id, { labelIds: [label.id] }, AGENT);
      expect(core.getItem(item.id)?.labelIds).toEqual([label.id]);

      // ⌘Z #1: undoes standalone `label.created`, minting a batchId shared with system/undo detachment
      const undo1 = core.undoLatestUserAction();
      expect(undo1?.status).toBe("undone");
      expect(undo1?.kind).toBe("batch");
      if (!undo1 || undo1.status === "not_undoable" || !undo1.undoBatchId) return;
      expect(undo1.undoEventId).toBeNull();
      expect(core.getLabel(label.id)).toBeNull();
      expect(core.getItem(item.id)?.labelIds).toEqual([]);

      const detachEvent = core
        .listEvents({ batchId: undo1.undoBatchId, limit: 10 })
        .find((ev) => ev.action === "item.updated" && ev.entityId === item.id);
      expect(detachEvent).toBeDefined();
      expect(detachEvent?.actorType).toBe("system");
      expect(detachEvent?.actorId).toBe("undo");

      // ⌘Z #2: undoes the earlier user priority edit
      const undo2 = core.undoLatestUserAction();
      expect(undo2?.status).toBe("undone");
      expect(core.getItem(item.id)?.priority).toBe("none");

      // ⌘⇧Z #1: redoes the priority edit
      const redo1 = core.redoLatestUserAction();
      expect(redo1?.status).toBe("redone");
      expect(core.getItem(item.id)?.priority).toBe("high");

      // ⌘⇧Z #2: Redo stack was NOT truncated by the detachment — restores BOTH label and item tag!
      const redo2 = core.redoLatestUserAction();
      expect(redo2?.status).toBe("redone");
      expect(core.getLabel(label.id)?.name).toBe("UrgentTag");
      expect(core.getItem(item.id)?.labelIds).toEqual([label.id]);
    });

    it("restores item labels via redoUndoBatch and History undoChange on the undo event", () => {
      const item = core.createItem({ title: "Tagged item" });
      const label = core.createLabel({ name: "Release" });
      core.updateItem(item.id, { labelIds: [label.id] }, AGENT);

      // Direct redoUndoBatch path (toast Redo button)
      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(undone?.kind).toBe("batch");
      if (!undone || undone.status === "not_undoable" || !undone.undoBatchId) return;

      core.redoUndoBatch(undone.undoBatchId);
      expect(core.getLabel(label.id)?.name).toBe("Release");
      expect(core.getItem(item.id)?.labelIds).toEqual([label.id]);

      // History-level undoChange path on the event.undone row
      const labelCreatedEv = core
        .listEvents({ limit: 20 })
        .find((ev) => ev.action === "label.created" && ev.entityId === label.id);
      expect(labelCreatedEv).toBeDefined();
      if (!labelCreatedEv) return;

      const undoRes = core.undoChange(labelCreatedEv.id);
      expect(core.getLabel(label.id)).toBeNull();
      expect(core.getItem(item.id)?.labelIds).toEqual([]);

      core.undoChange(undoRes.event.id);
      expect(core.getLabel(label.id)?.name).toBe("Release");
      expect(core.getItem(item.id)?.labelIds).toEqual([label.id]);
    });

    it("propagates minted undoBatchId and kind='batch' when standalone Cmd+Z triggers followSubtasks", () => {
      const spaceA = core.createSpace({ name: "Alpha", template: "project" });
      const spaceB = core.createSpace({ name: "Beta", template: "project" });
      const parent = core.createItem({ spaceId: spaceA.space.id, title: "Parent" });

      // Standalone parent Space move (no batchId)
      core.updateItem(parent.id, { spaceId: spaceB.space.id });
      // Agent adds a subtask in Beta after the move so parent move stays latest user action
      const child = core.createItem(
        { spaceId: spaceB.space.id, parentId: parent.id, title: "Agent subtask" },
        AGENT,
      );

      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(undone?.kind).toBe("batch");
      if (!undone || undone.status === "not_undoable" || !undone.undoBatchId) return;
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(child.id)?.spaceId).toBe(spaceA.space.id);

      // Toast Redo button (`redoUndoBatch`) moves BOTH parent and subtask back to Beta
      core.redoUndoBatch(undone.undoBatchId);
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceB.space.id);
      expect(core.getItem(child.id)?.spaceId).toBe(spaceB.space.id);
    });
  });

  describe("4. status.updated and smart_view.updated field-level partial batch undo", () => {
    it("partially reverts status.updated in undoBatch without false diffs on describeStatus fields", () => {
      const sp = core.createSpace({ name: "Flow", template: "project" });
      const custom = core.createStatus({
        spaceId: sp.space.id,
        name: "Initial",
        color: "#111111",
        group: "todo",
      });
      const item = core.createItem({ spaceId: sp.space.id, title: "Ship it", priority: "none" });

      const batchId = "status-and-item";
      core.updateItem(item.id, { priority: "high" }, { batchId });
      core.updateStatus(custom.id, { name: "Middle", color: "#222222", position: 0 }, { batchId });

      // Without later conflicts, preview sees 0 conflicts (describeStatus projection matches 0-based position)
      const cleanPreview = core.previewUndoBatch(batchId);
      expect(cleanPreview.undoableCount).toBe(2);
      expect(cleanPreview.skipped).toEqual([]);

      // User later renames the status to "Latest", conflicting only `name`
      core.updateStatus(custom.id, { name: "Latest" });

      const partialPreview = core.previewUndoBatch(batchId);
      expect(partialPreview.undoableCount).toBe(2);
      expect(partialPreview.skipped).toHaveLength(1);
      expect(partialPreview.skipped[0]?.id).toBe(custom.id);
      expect(partialPreview.skipped[0]?.partiallyReverted).toBe(true);
      expect(partialPreview.skipped[0]?.fields).toEqual(["name"]);

      // undoBatch reverts item priority + status color & position while preserving "Latest"
      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(2);
      expect(core.getItem(item.id)?.priority).toBe("none");
      const statusAfterUndo = core.listStatuses(sp.space.id).find((s) => s.id === custom.id);
      expect(statusAfterUndo?.name).toBe("Latest");
      expect(statusAfterUndo?.color).toBe("#111111");

      // Redo re-applies ONLY color & position, keeping "Latest"
      core.redoBatch(batchId);
      const statusAfterRedo = core.listStatuses(sp.space.id).find((s) => s.id === custom.id);
      expect(statusAfterRedo?.name).toBe("Latest");
      expect(statusAfterRedo?.color).toBe("#222222");
    });

    it("skips a fully conflicted status.updated in undoBatch without aborting other events, and preserves trashedItems on group revert", () => {
      const sp = core.createSpace({ name: "Statuses", template: "project" });
      const review = core.createStatus({
        spaceId: sp.space.id,
        name: "Review",
        color: "#111111",
        group: "todo",
      });
      const trashedItem = core.createItem({
        spaceId: sp.space.id,
        title: "Trashed card",
        statusId: review.id,
      });
      core.deleteItem(trashedItem.id);
      const otherItem = core.createItem({ spaceId: sp.space.id, title: "Keep", priority: "none" });

      // Batch changes status group (moving trashed item's completedAt) + item priority
      const groupBatch = "status-group-with-trashed";
      core.updateStatus(review.id, { group: "done" }, { batchId: groupBatch });
      core.updateItem(otherItem.id, { priority: "medium" }, { batchId: groupBatch });

      // Preview must NOT report a false conflict on auxiliary `trashedItems`
      const preview = core.previewUndoBatch(groupBatch);
      expect(preview.undoableCount).toBe(2);
      expect(preview.skipped).toEqual([]);

      const undone = core.undoBatch(groupBatch);
      expect(undone.undoneCount).toBe(2);
      expect(core.listStatuses(sp.space.id).find((s) => s.id === review.id)?.group).toBe("todo");

      // Now test full conflict on status.updated: other batch events still undo cleanly
      const conflictBatch = "status-full-conflict";
      core.updateStatus(review.id, { name: "BatchName" }, { batchId: conflictBatch });
      core.updateItem(otherItem.id, { priority: "urgent" }, { batchId: conflictBatch });
      core.updateStatus(review.id, { name: "NewerName" });

      const partialRes = core.undoBatch(conflictBatch);
      expect(partialRes.undoneCount).toBe(1);
      expect(partialRes.skipped).toHaveLength(1);
      expect(partialRes.skipped[0]?.id).toBe(review.id);
      expect(core.getItem(otherItem.id)?.priority).toBe("none");
      expect(core.listStatuses(sp.space.id).find((s) => s.id === review.id)?.name).toBe(
        "NewerName",
      );
    });

    it("partially reverts smart_view.updated safely, ignores unchanged/updatedAt fields, and normalizes legacy filters", () => {
      const sp = core.createSpace({ name: "Views", template: "project" });
      const view = core.createSmartView({
        name: "My View",
        color: "#111111",
        filter: { spaceIds: [sp.space.id] },
      });
      const item = core.createItem({ spaceId: sp.space.id, title: "Item", priority: "none" });

      advanceMs(1000);
      const batchId = "smart-view-partial";
      core.updateItem(item.id, { priority: "high" }, { batchId });
      core.updateSmartView(
        view.id,
        { name: "Renamed in Batch", color: "#222222", groupBy: "priority", sortBy: "priority" },
        { batchId },
      );

      // User renames the view later (changing both `name` and `updatedAt`)
      advanceMs(1000);
      core.updateSmartView(view.id, { name: "Final Name" });

      // Preview reports ONLY `name` as conflicted (never `updatedAt` or unchanged fields!)
      const preview = core.previewUndoBatch(batchId);
      expect(preview.undoableCount).toBe(2);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.id).toBe(view.id);
      expect(preview.skipped[0]?.partiallyReverted).toBe(true);
      expect(preview.skipped[0]?.fields).toEqual(["name"]);

      // undoBatch reverts color, groupBy, and sortBy without crashing, preserving "Final Name"
      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(2);
      const afterUndo = core.getSmartView(view.id);
      expect(afterUndo?.name).toBe("Final Name");
      expect(afterUndo?.color).toBe("#111111");
      expect(afterUndo?.groupBy).toBe("none");
      expect(afterUndo?.sortBy).toBeNull();
      expect(core.getItem(item.id)?.priority).toBe("none");

      // Redo re-applies color, groupBy, and sortBy while keeping "Final Name"
      core.redoBatch(batchId);
      const afterRedo = core.getSmartView(view.id);
      expect(afterRedo?.name).toBe("Final Name");
      expect(afterRedo?.color).toBe("#222222");
      expect(afterRedo?.groupBy).toBe("priority");
      expect(afterRedo?.sortBy).toBe("priority");

      // Untouched field edited later: batch changes only `color`, user later changes `name` -> 0 conflicts!
      advanceMs(1000);
      const colorBatch = "smart-view-color-only";
      core.updateSmartView(view.id, { color: "#333333" }, { batchId: colorBatch });
      advanceMs(1000);
      core.updateSmartView(view.id, { name: "Renamed Again" });

      const colorPreview = core.previewUndoBatch(colorBatch);
      expect(colorPreview.undoableCount).toBe(1);
      expect(colorPreview.skipped).toEqual([]);
      const colorUndo = core.undoBatch(colorBatch);
      expect(colorUndo.undoneCount).toBe(1);
      expect(core.getSmartView(view.id)?.name).toBe("Renamed Again");
      expect(core.getSmartView(view.id)?.color).toBe("#222222");

      // Legacy pre-#98 single-value `filter.spaceId` in event_log normalizes cleanly with 0 false diffs
      const legacyBatch = "legacy-smart-view-batch";
      const legacyBefore = {
        ...core.getSmartView(view.id),
        color: "#222222",
        filter: { spaceId: sp.space.id },
      };
      const legacyAfter = {
        ...core.getSmartView(view.id),
        color: "#444444",
        filter: { spaceId: sp.space.id },
      };
      core.updateSmartView(view.id, { color: "#444444" }, { batchId: legacyBatch });
      core.conn.db
        .prepare(
          "UPDATE event_log SET patch_before_json = ?, patch_after_json = ? WHERE batch_id = ?",
        )
        .run(JSON.stringify(legacyBefore), JSON.stringify(legacyAfter), legacyBatch);

      const legacyPreview = core.previewUndoBatch(legacyBatch);
      expect(legacyPreview.undoableCount).toBe(1);
      expect(legacyPreview.skipped).toEqual([]);
      const legacyUndone = core.undoBatch(legacyBatch);
      expect(legacyUndone.undoneCount).toBe(1);
      expect(core.getSmartView(view.id)?.color).toBe("#222222");
    });
  });

  describe("5. Cmd+Z never wedges in a no-op loop when latest batch has 0 undoable events", () => {
    it("skips a batch whose events are all already back as before and undoes the earlier user action", () => {
      const earlier = core.createItem({ title: "Earlier task", priority: "none" });
      core.updateItem(earlier.id, { priority: "high" });

      const a = core.createItem({ title: "Archive A" });
      const b = core.createItem({ title: "Archive B" });
      const batchId = "user-bulk-archive";
      const archivedAt = core.nowIso();
      core.updateItem(a.id, { archivedAt }, { batchId });
      core.updateItem(b.id, { archivedAt }, { batchId });

      // Revert both items outside the user stack so the batch sits on top with alreadyRevertedCount=2
      core.updateItem(a.id, { archivedAt: null }, AGENT);
      core.updateItem(b.id, { archivedAt: null }, AGENT);

      // Cmd+Z skips the already-reverted batch and undoes the earlier creation of Archive B!
      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(undone?.kind).toBe("event");
      expect(core.getItem(b.id)).toBeNull();
    });

    it("throws CONFLICT in undoBatch when undoneCount is 0 and skipped > 0 even if alreadyRevertedCount > 0", () => {
      const earlier = core.createItem({ title: "Earlier task", priority: "none" });
      core.updateItem(earlier.id, { priority: "low" });

      const one = core.createItem({ title: "One", priority: "none" });
      const two = core.createItem({ title: "Two", priority: "none" });
      const batchId = "mixed-reverted-and-conflicted";
      core.updateItem(one.id, { priority: "high" }, { batchId });
      core.updateItem(two.id, { priority: "high" }, { batchId });

      // One returns to original value (`alreadyRevertedCount: 1`); Two moves to a third value (`skipped: 1`)
      core.updateItem(one.id, { priority: "none" }, AGENT);
      core.updateItem(two.id, { priority: "urgent" }, AGENT);

      expect(() => core.undoBatch(batchId)).toThrow(B4WorkError);

      let caught: B4WorkError | null = null;
      try {
        core.undoLatestUserAction();
      } catch (err) {
        caught = err as B4WorkError;
      }
      expect(caught).toBeInstanceOf(B4WorkError);
      expect(caught?.code).toBe("CONFLICT");
      expect(caught?.details?.targetKey).toBe(`batch:${batchId}`);

      // Passing skipKeys cleanly steps past the conflicted batch
      const next = core.undoLatestUserAction({ skipKeys: [`batch:${batchId}`] });
      expect(next?.status).toBe("undone");
      expect(core.getItem(two.id)).toBeNull();
    });
  });

  describe("6. Undo -> Redo -> Undo preserves origin-action guards", () => {
    it("detaches active item labels on Undo -> Redo -> Undo of label.created and restores them on Redo #2", () => {
      const label = core.createLabel({ name: "CycleTag" });
      const item = core.createItem({ title: "Tagged later" });
      const createdEv = core
        .listEvents({ limit: 10 })
        .find((ev) => ev.action === "label.created" && ev.entityId === label.id);
      expect(createdEv).toBeDefined();
      if (!createdEv) return;

      // Undo #1 -> Redo #1 (produces an `action='event.undone'` row)
      const undo1 = core.undoEvent(createdEv.id);
      const redo1 = core.undoEvent(undo1.id);
      expect(redo1.action).toBe("event.undone");
      expect(core.getLabel(label.id)?.name).toBe("CycleTag");

      // Tag the active item after Redo #1
      core.updateItem(item.id, { labelIds: [label.id] });
      expect(core.getItem(item.id)?.labelIds).toEqual([label.id]);

      // Undo #2 on the `event.undone` row MUST still detach the label from active items!
      const undo2 = core.undoEvent(redo1.id);
      expect(core.getLabel(label.id)).toBeNull();
      expect(core.getItem(item.id)?.labelIds).toEqual([]);
      expect(undo2.batchId).toBeTruthy();
      if (!undo2.batchId) return;

      // Redo #2 restores BOTH the label and the item's tag
      core.redoUndoBatch(undo2.batchId);
      expect(core.getLabel(label.id)?.name).toBe("CycleTag");
      expect(core.getItem(item.id)?.labelIds).toEqual([label.id]);
    });

    it("blocks Undo -> Redo -> Undo of focus.started after the focus timer has ended", () => {
      const session = core.startFocusSession({ label: "Deep work", plannedMinutes: 25 });
      const startEv = core
        .listEvents({ limit: 10 })
        .find((ev) => ev.action === "focus.started" && ev.entityId === session.id);
      expect(startEv).toBeDefined();
      if (!startEv) return;

      // Undo #1 -> Redo #1 (session is running again)
      const undo1 = core.undoEvent(startEv.id);
      const redo1 = core.undoEvent(undo1.id);
      expect(redo1.action).toBe("event.undone");

      // Complete the focus session
      core.completeFocusSession({ id: session.id, actualMinutes: 25 });
      expect(core.listFocusSessions().find((s) => s.id === session.id)?.status).toBe("completed");

      // Undo #2 on the `event.undone` row MUST refuse because the timer has already ended!
      expect(() => core.undoEvent(redo1.id)).toThrow(B4WorkError);
      expect(() => core.undoEvent(redo1.id)).toThrow(
        "Can't undo starting this focus timer because it has already ended. Undo finishing or stopping it first.",
      );
      expect(core.listFocusSessions().find((s) => s.id === session.id)?.status).toBe("completed");
    });

    it("blocks Undo -> Redo -> Undo of a T3 reply (both comment and item) once T3 Code has sent it", () => {
      updateT3Settings(core, { enabled: true });
      const sp = core.createSpace({ name: "Code", template: "project" });
      const item = core.createItem({ spaceId: sp.space.id, title: "Fix parser" });

      // Start T3 chat and have agent ask a question
      core.handoffItemToAgent(
        { itemId: item.id, instructions: "Start" },
        { threadId: "t3:chat-42" },
      );
      core.askHuman(
        { itemId: item.id, question: "Keep old format?" },
        { actor: { type: "agent", id: "codex" }, threadId: "t3:chat-42" },
      );

      // Human replies (queued with WAITING_PREFIX; not sent yet!)
      const reply = core.replyToItem({
        itemId: item.id,
        body: "Yes, keep it",
        handback: "agent",
      });

      // Before T3 sends the reply: Undo #1 and Redo #1 both succeed
      const undone1 = core.undoBatch(reply.batchId);
      expect(undone1.undoneCount).toBe(2);
      const redone1 = core.redoBatch(reply.batchId);
      expect(redone1).toHaveLength(2);

      const redoItemEv = redone1.find((ev) => ev.entityType === "item");
      const redoCommentEv = redone1.find((ev) => ev.entityType === "comment");
      expect(redoItemEv?.action).toBe("event.undone");
      expect(redoCommentEv?.action).toBe("event.undone");
      if (!redoItemEv || !redoCommentEv) return;

      // Now T3 sync takes/delivers the reply (`thread_id` becomes `t3:chat-42`)
      const sent = takeReply(core);
      expect(sent?.commentId).toBe(reply.comment.id);

      // Undo #2 on EITHER `event.undone` row MUST be refused by `assertUnsent`!
      expect(() => core.undoEvent(redoCommentEv.id)).toThrow(
        'The agent that works on "Fix parser" has your reply already, so you can\'t take it back. Write to it if something has changed.',
      );
      expect(() => core.undoEvent(redoItemEv.id)).toThrow(
        'The agent that works on "Fix parser" has your reply already, so you can\'t take it back. Write to it if something has changed.',
      );
    });
  });
});
